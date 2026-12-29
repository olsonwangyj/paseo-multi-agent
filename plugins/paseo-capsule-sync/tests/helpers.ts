import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type {
  PluginHookAgent,
  PluginNotifications,
  PluginNotificationSendInput,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import type { RawTimelineEntry } from "../server/context";
import { runGit } from "../server/git/exec";
import type { ProcessRunner } from "../server/process";
import { CapsuleSyncRuntime, type CapsuleSyncRuntimeOptions } from "../server/runtime";
import { AgeCipher } from "../server/security/age";
import { MemorySecretStore } from "../server/security/secrets";
import { generateSigningKeyPair } from "../server/security/signatures";
import { LocalDirSnapshotStore } from "../server/storage/local-dir";
import type { UUID } from "../shared/schemas";
import { DEFAULT_HOST_SETTINGS, type HostSettings } from "../shared/settings";

export const TEST_AGE_RECIPIENT = "age1" + "q".repeat(58);
export const TEST_AGE_IDENTITY = "AGE-SECRET-KEY-1" + "Q".repeat(58);
export const RESUME_LABEL = "paseo-capsule-sync/resume";

export function createMockAgeCipher(): AgeCipher {
  const result = (exitCode: number, stdout: Uint8Array = Buffer.alloc(0)) => ({
    exitCode,
    signal: null,
    stdout: Buffer.from(stdout),
    stderr: Buffer.alloc(0),
    timedOut: false,
  });
  const runner: ProcessRunner = {
    async run(_cmd, args, options = {}) {
      const stdin = Buffer.from(options.stdin ?? "");
      const key = createHash("sha256").update(TEST_AGE_RECIPIENT).digest();
      if (args[0] === "--version") return result(0, Buffer.from("v1.2.0\n"));
      if (args[0] === "--encrypt") {
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        const body = Buffer.concat([cipher.update(stdin), cipher.final()]);
        return result(0, Buffer.concat([Buffer.from("MOCKAGE1"), iv, cipher.getAuthTag(), body]));
      }
      if (args[0] === "--decrypt" && stdin.toString("utf8").trim() === TEST_AGE_IDENTITY) {
        const blob = await readFile(args[3]);
        const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(8, 20));
        decipher.setAuthTag(blob.subarray(20, 36));
        return result(0, Buffer.concat([decipher.update(blob.subarray(36)), decipher.final()]));
      }
      return result(1);
    },
  };
  return new AgeCipher({ runner });
}

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await runGit(["-C", cwd, ...args]);
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString("utf8")}`);
  }
  return res.stdout.toString("utf8").trim();
}

export async function waitFor(
  condition: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

/** Long enough for wrongly scheduled background work to show up. */
export const settle = (ms = 250) => new Promise<void>((r) => setTimeout(r, ms));

export interface FakeAgent {
  id: string;
  cwd: string;
  title: string | null;
  provider: string;
  workspaceId: string;
  background: boolean;
  labels: Record<string, string>;
  metadata: Record<string, unknown>;
  status: "idle" | "running" | "closed" | "error" | "initializing";
  lastUserMessageAt: string | null;
  pendingPermissions: unknown[];
  nextTurnPending?: boolean;
  requiresAttention?: boolean;
  waitingOn?: number;
  archivedAt: string | null;
  queued: unknown[];
  timeline: RawTimelineEntry[];
  systemPrompts: string[];
}

type HostRow = Record<string, unknown> & {
  registrationId: string;
  serverId: string | null;
  label: string | null;
  status: string;
};

/**
 * In-memory Paseo daemon with the behaviors this plugin depends on: `provider/model` is
 * mandatory, creation runs the open hook, lists are paginated and hide archived agents, and
 * archiving emits `agent.archive.after` before `agent.close.after`.
 */
export class FakeDaemon {
  readonly agents = new Map<string, FakeAgent>();
  readonly hooks: string[] = [];
  readonly archiveCalls: string[] = [];
  readonly projects: string[] = [];
  runtime!: CapsuleSyncRuntime;
  hostRows: HostRow[] | null = null;
  observeCount = 0;
  releaseCount = 0;
  supportsSystemPrompt = true;
  pageSize = 2;
  /** Runs before create registers an agent; may throw to simulate a failure. */
  onCreate: ((phase: "before" | "after") => void) | null = null;
  /** Makes timeline reads fail, as during a daemon reconnect. */
  timelineFails = false;
  onArchive: ((agent: FakeAgent) => void) | null = null;
  createCount = 0;
  private readonly observers = new Set<{ update(message: unknown): void }>();
  readonly api: PaseoApi;

  constructor(readonly serverId: string) {
    this.api = this.buildApi() as unknown as PaseoApi;
  }

  addAgent(partial: Partial<FakeAgent> & { cwd: string }): FakeAgent {
    const agent: FakeAgent = {
      id: `agent-${randomUUID().slice(0, 8)}`,
      title: "Task",
      provider: "claude",
      workspaceId: "ws",
      background: false,
      labels: {},
      metadata: {},
      status: "idle",
      lastUserMessageAt: null,
      pendingPermissions: [],
      archivedAt: null,
      queued: [],
      timeline: [],
      systemPrompts: [],
      ...partial,
    };
    this.agents.set(agent.id, agent);
    return agent;
  }

  hook(agent: FakeAgent): PluginHookAgent {
    return {
      id: agent.id,
      workspaceId: agent.workspaceId,
      parentAgentId: agent.labels["paseo.parent-agent-id"] ?? null,
      provider: agent.provider,
      cwd: agent.cwd,
      title: agent.title,
      background: agent.background,
      metadata: structuredClone(agent.metadata) as PluginHookAgent["metadata"],
    };
  }

  /** Runs one complete user turn through the lifecycle hooks. */
  turn(agent: FakeAgent, user: string, assistant: string): void {
    const turnId = `turn-${agent.timeline.length + 1}`;
    const timestamp = new Date().toISOString();
    agent.lastUserMessageAt = timestamp;
    agent.status = "running";
    agent.timeline.push({ turnId, timestamp, item: { type: "user_message", text: user } });
    this.runtime.onTurnBefore(this.hook(agent), turnId, this.api);
    agent.timeline.push({
      turnId,
      timestamp,
      item: { type: "assistant_message", text: assistant },
    });
    agent.status = "idle";
    this.runtime.onTurnAfter(this.hook(agent), turnId, { kind: "completed" }, this.api);
  }

  close(agent: FakeAgent): void {
    agent.status = "closed";
    this.hooks.push(`close:${agent.id}`);
    this.runtime.onAgentClose(this.hook(agent), this.api);
  }

  /** Reopens a closed runtime and returns the system prompts the plugin appended. */
  async open(agent: FakeAgent): Promise<string[]> {
    const request = {
      agentId: agent.id,
      workspaceId: agent.workspaceId,
      provider: agent.provider,
      cwd: agent.cwd,
      reason: "resume",
      purpose: "interactive",
      title: agent.title,
      background: agent.background,
      labels: agent.labels,
      metadata: structuredClone(agent.metadata),
      capabilities: {
        tools: true,
        disabledTools: [],
        appendSystemPrompt: this.supportsSystemPrompt,
        mcpServers: true,
      },
      appendSystemPrompt: [],
      tools: [],
      env: {},
      mcpServers: {},
    } as unknown as PluginSessionOpenRequest;
    const result = await this.runtime.prepareAgentOpen(request);
    agent.status = "idle";
    agent.systemPrompts = result?.appendSystemPrompt ?? [];
    return agent.systemPrompts;
  }

  setHost(serverId: string | null, label: string | null, status: string, errorCode?: string): void {
    const registrationId = `reg-${serverId ?? label}`;
    const row: HostRow = {
      registrationId,
      serverId,
      label,
      status,
      enabled: status !== "disabled",
      // The connection time, deliberately ancient: it says nothing about how long a peer is gone.
      lastOnlineAt: "2020-01-01T00:00:00.000Z",
      error: errorCode ? { code: errorCode, message: errorCode } : null,
    };
    this.hostRows = [
      ...(this.hostRows ?? []).filter((r) => r.registrationId !== registrationId),
      row,
    ];
    for (const observer of this.observers) {
      observer.update({
        type: "hosts.changed",
        payload: { subscriptionId: "s", directory: this.directory() },
      });
    }
  }

  private directory() {
    if (!this.hostRows) throw new Error("Unsupported request: hosts");
    return {
      self: { serverId: this.serverId, label: this.serverId },
      hosts: structuredClone(this.hostRows),
    };
  }

  private buildApi() {
    const snapshot = (agent: FakeAgent) =>
      structuredClone({ ...agent, queued: undefined, timeline: undefined });
    return {
      hosts: {
        list: async () => this.directory(),
        observe: () => {
          this.observeCount += 1;
          const initial = this.directory();
          return {
            subscriptionId: "s",
            ready: Promise.resolve(initial),
            subscribe: (observer: {
              snapshot(d: unknown): void;
              update(message: unknown): void;
            }) => {
              observer.snapshot(initial);
              this.observers.add(observer);
              return () => this.observers.delete(observer);
            },
            release: async () => {
              this.releaseCount += 1;
            },
          };
        },
      },
      projects: {
        list: async () => ({
          projects: this.projects.map((path) => ({
            projectDisplayName: "Repo",
            projectRootPath: path,
          })),
        }),
      },
      workspaces: { list: async () => ({ entries: [] }) },
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "booting", status: "loading", enabled: true },
            {
              provider: "claude",
              status: "ready",
              enabled: true,
              models: [{ id: "small" }, { id: "large", isDefault: true }],
            },
          ],
        }),
        listModels: async () => ({ models: [] }),
        listAvailable: async () => ({ providers: [] }),
      },
      agents: {
        create: async (opts: {
          cwd: string;
          title?: string;
          config: { provider: string };
          labels?: Record<string, string>;
          metadata?: Record<string, unknown>;
        }) => {
          this.createCount += 1;
          if (!/^[^/]+\/.+$/.test(opts.config.provider)) {
            throw new Error("Expected provider/model");
          }
          this.onCreate?.("before");
          const agent = this.addAgent({
            cwd: opts.cwd,
            title: opts.title ?? null,
            provider: opts.config.provider,
            labels: opts.labels ?? {},
            metadata: structuredClone(opts.metadata ?? {}),
          });
          await this.open(agent);
          this.onCreate?.("after");
          return { id: agent.id, workspaceId: agent.workspaceId };
        },
        list: async (query: {
          includeBackground?: boolean;
          filter?: { labels?: Record<string, string> };
          page?: { limit: number; cursor?: string };
        }) => {
          const matching = [...this.agents.values()].filter(
            (agent) =>
              !agent.archivedAt &&
              (query.includeBackground || !agent.background) &&
              Object.entries(query.filter?.labels ?? {}).every(([k, v]) => agent.labels[k] === v),
          );
          const start = Number(query.page?.cursor ?? 0);
          const end = start + this.pageSize;
          return {
            entries: matching.slice(start, end).map((a) => ({ agent: snapshot(a), project: null })),
            pageInfo: { nextCursor: end < matching.length ? String(end) : null },
          };
        },
        ref: (id: string) => {
          const get = () => {
            const agent = this.agents.get(id);
            if (!agent) throw new Error(`Unknown agent ${id}`);
            return agent;
          };
          return {
            refresh: async () => {
              const agent = this.agents.get(id);
              return agent ? { agent: snapshot(agent), project: null } : null;
            },
            setMetadata: async (patch: Record<string, unknown>) => {
              const agent = get();
              for (const [key, value] of Object.entries(patch)) {
                if (value === null) delete agent.metadata[key];
                else agent.metadata[key] = structuredClone(value);
              }
            },
            queue: { list: async () => ({ held: false, items: [...get().queued] }) },
            archive: async () => {
              const agent = get();
              this.archiveCalls.push(id);
              const wasOpen = agent.status !== "closed";
              agent.archivedAt = new Date().toISOString();
              this.onArchive?.(agent);
              this.hooks.push(`archive:${id}`);
              this.runtime.onAgentArchive(this.hook(agent));
              if (wasOpen) this.close(agent);
            },
            timeline: {
              refetch: async () => {
                if (this.timelineFails) throw new Error("Timeline unavailable");
                return { entries: structuredClone(get().timeline) };
              },
              append: async () => ({ seq: 1, epoch: "e" }),
            },
          };
        },
      },
    };
  }
}

export interface TestHost {
  id: string;
  daemon: FakeDaemon;
  runtime: CapsuleSyncRuntime;
  notifications: PluginNotificationSendInput[];
}

/** Several hosts sharing one encrypted store, each with its own daemon and plugin runtime. */
export class TestCluster {
  private readonly hosts: TestHost[] = [];
  readonly store: LocalDirSnapshotStore;
  private readonly keys: Record<string, ReturnType<typeof generateSigningKeyPair>>;
  private readonly ageCipher = createMockAgeCipher();

  private constructor(
    readonly root: string,
    hostIds: string[],
  ) {
    this.store = new LocalDirSnapshotStore({ directory: join(root, "store") });
    this.keys = Object.fromEntries(hostIds.map((id) => [id, generateSigningKeyPair()]));
  }

  static async create(...hostIds: string[]): Promise<TestCluster> {
    return new TestCluster(await mkdtemp(join(tmpdir(), "paseo-cluster-")), hostIds);
  }

  settings(id: string, overrides: Partial<HostSettings> = {}): HostSettings {
    return {
      ...DEFAULT_HOST_SETTINGS,
      enabled: true,
      hostId: id,
      backend: "local-dir",
      localDirPath: join(this.root, "store"),
      agePublicKey: TEST_AGE_RECIPIENT,
      trustedSigningKeys: Object.fromEntries(
        Object.entries(this.keys).map(([host, key]) => [host, key.publicKeyBase64Url]),
      ),
      restoreRoot: join(this.root, `${id}-worktrees`),
      ...overrides,
    };
  }

  /** Starting the same host again models a plugin or daemon restart: files stay, memory does not. */
  start(
    id: string,
    options: Partial<CapsuleSyncRuntimeOptions> & {
      daemon?: FakeDaemon;
      settings?: Partial<HostSettings>;
    } = {},
  ): TestHost {
    const { daemon = new FakeDaemon(`srv-${id}`), settings, ...runtimeOptions } = options;
    const notifications: PluginNotificationSendInput[] = [];
    const recorder: PluginNotifications = {
      async send(input) {
        notifications.push(input);
        return { status: "sent", notificationId: String(notifications.length) };
      },
    };
    const runtime = new CapsuleSyncRuntime({
      initialSettings: this.settings(id, settings),
      secretStore: new MemorySecretStore({
        manifestSigningKey: this.keys[id].privateKeyPem,
        ageIdentity: TEST_AGE_IDENTITY,
      }),
      ageCipher: this.ageCipher,
      storeOverride: this.store,
      notifications: recorder,
      journalPath: join(this.root, `${id}-queue.json`),
      blobsDir: join(this.root, `${id}-blobs`),
      autoResumeStatePath: join(this.root, `${id}-auto-resume.json`),
      enableFsWatch: false,
      archiveQuiescenceMs: 0,
      ...runtimeOptions,
    });
    daemon.runtime = runtime;
    runtime.attachPaseo(daemon.api);
    const host = { id, daemon, runtime, notifications };
    this.hosts.push(host);
    return host;
  }

  async head(hostId: string, sessionId: string) {
    return (await this.store.getManifest(hostId, sessionId as UUID))?.manifest ?? null;
  }

  /** Waits until the host's published head for the session reaches a state. */
  async published(hostId: string, sessionId: string, generation: number, state?: string) {
    let head = await this.head(hostId, sessionId);
    await waitFor(async () => {
      head = await this.head(hostId, sessionId);
      return (
        head !== null && head.generation >= generation && (state === undefined || head.state === state)
      );
    }, `${hostId} head at generation ${generation} (${state ?? "any state"})`).catch(async (err) => {
      const host = this.hosts.filter((h) => h.id === hostId).at(-1);
      const status = await host?.runtime.getStatus();
      throw new Error(
        `${(err as Error).message}; have ${head?.generation} (${head?.state}), queued ` +
          `${status?.queueDepth}, error ${JSON.stringify(status?.lastError)}`,
      );
    });
    return head!;
  }

  async resume(host: TestHost, sourceHost: string, sessionId: string, mode = "full" as const) {
    const head = await this.head(sourceHost, sessionId);
    if (!head) throw new Error(`No capsule from ${sourceHost}`);
    const result = await host.runtime.resumeCapsule(
      {
        sessionId: sessionId as UUID,
        rev: head.rev,
        sourceHost,
        operationId: randomUUID() as UUID,
        mode,
        acknowledgeWarnings: true,
      },
      host.daemon.api,
    );
    if (!result.ok || !result.agentId) throw new Error(result.error?.message ?? "Resume failed");
    return { result, head, agent: host.daemon.agents.get(result.agentId)! };
  }

  async decrypt(host: TestHost, sourceHost: string, sessionId: string) {
    const head = await this.head(sourceHost, sessionId);
    return host.runtime.inspectCapsule(
      { sessionId: sessionId as UUID, rev: head!.rev, sourceHost },
      host.daemon.api,
    );
  }

  async dispose(): Promise<void> {
    for (const host of this.hosts) await host.runtime.dispose();
    await rm(this.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

export const sessionOf = (agent: FakeAgent) => String(agent.metadata["capsuleSync.sessionId"]);

/** A bare origin plus one clone per name, all on the same pushed commit. */
export async function createClones(root: string, ...names: string[]): Promise<string[]> {
  const origin = join(root, "origin.git");
  await runGit(["init", "--bare", "-b", "main", origin]);
  const [first, ...rest] = names.map((name) => join(root, name));
  await runGit(["clone", origin, first]);
  await git(first, "config", "user.name", "Dev");
  await git(first, "config", "user.email", "dev@example.test");
  await git(first, "config", "core.autocrlf", "false");
  await writeFile(join(first, "app.ts"), "export const v = 1;\n", "utf8");
  await git(first, "add", ".");
  await git(first, "commit", "-m", "init");
  await git(first, "push", "-u", "origin", "HEAD:main");
  for (const path of rest) await cp(first, path, { recursive: true });
  return [first, ...rest];
}
