import crypto from "node:crypto";
import type {
  PaseoAgent,
  PaseoAgentCreateOptions,
  PaseoAgentHandle,
  PaseoAgentRunOptions,
  PaseoAgentRunResult,
  PaseoApi,
  PaseoProviderAvailabilityResult,
  PaseoProviderModelsResult,
  PaseoProviderSnapshotResult,
  PaseoProviderSnapshotUpdate,
  PaseoProviderUsageResult,
  PaseoWorkspace,
  PaseoWorkspaceHandle,
} from "@getpaseo/client";
import type {
  PluginHookAgent,
  PluginHookContext,
  PluginHooks,
  PluginNotificationSendInput,
  PluginNotificationSendResult,
  PluginNotifications,
  PluginServerContext,
  PluginSettings,
  PluginSettingsState,
  PluginSubscriptionContext,
} from "@getpaseo/plugin/server";
import type {
  AgentModelDefinition,
  AgentMode,
  AgentPermissionResponse,
  JsonValue,
  PluginTimelineItem,
} from "@getpaseo/protocol/agent-types";
import type { ZodType, output as ZodOutput } from "zod";
import type {
  PluginRpcContract,
  PluginSubscriptionContract,
} from "@getpaseo/plugin";

export interface FakeProviderConfig {
  provider: string;
  enabled?: boolean;
  status?: "ready" | "loading" | "error" | "unavailable";
  models?: AgentModelDefinition[];
  shownModels?: string[];
  modes?: AgentMode[];
  listModelsResult?: AgentModelDefinition[];
  listModelsError?: string;
  listModelsThrow?: Error;
}

export interface FakeUsageProvider {
  providerId: string;
  displayName: string;
  status: "available" | "unavailable" | "error";
  planLabel: string | null;
  fetchedAt?: string | null;
  nextRefreshAt?: string | null;
  windows: Array<{
    id: string;
    label: string;
    usedPct?: number | null;
    remainingPct?: number | null;
    resetsAt?: string | null;
    durationSeconds?: number;
  }>;
  error?: string | null;
}

export interface FakeWorkspaceRecord {
  id: string;
  directory: string;
  name?: string;
  branch?: string | null;
}

export interface FakeAgentRecord {
  id: string;
  workspaceId: string | null;
  provider: string;
  cwd: string;
  title: string | null;
  background: boolean;
  metadata: Record<string, JsonValue>;
  archivedAt: string | null;
  config: PaseoAgentCreateOptions["config"];
}

export type ScriptedRunHandler = (
  agent: FakeAgentRecord,
  prompt: string,
  turnIndex: number,
  options?: PaseoAgentRunOptions,
) => Promise<PaseoAgentRunResult> | PaseoAgentRunResult;

export interface FakePaseoOptions {
  now?: () => number;
  workspaces?: FakeWorkspaceRecord[];
  providers?: FakeProviderConfig[];
  usage?: FakeUsageProvider[] | Error;
  onCreateAgent?: (
    options: PaseoAgentCreateOptions,
  ) => Promise<void> | void;
  onRunAgent?: ScriptedRunHandler;
  onArchiveAgent?: (agent: FakeAgentRecord) => Promise<void> | void;
  onTimelineAppend?: (
    agentId: string,
    item: Omit<PluginTimelineItem, "pluginId">,
  ) => Promise<void> | void;
  onRespondToPermission?: (
    agentId: string,
    requestId: string,
    response: AgentPermissionResponse,
  ) => Promise<void> | void;
}

export class FakeClock {
  private currentMs: number;

  constructor(initialIso = "2026-06-01T12:00:00.000Z") {
    this.currentMs = Date.parse(initialIso);
  }

  now = (): number => this.currentMs;

  iso(): string {
    return new Date(this.currentMs).toISOString();
  }

  advanceMs(ms: number): void {
    this.currentMs += ms;
  }

  advanceMinutes(minutes: number): void {
    this.currentMs += minutes * 60_000;
  }
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

export function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export class FakePaseoHarness {
  readonly now: () => number;
  readonly workspaces = new Map<string, FakeWorkspaceRecord>();
  readonly agents = new Map<string, FakeAgentRecord>();
  readonly turnCounts = new Map<string, number>();
  readonly createdAgentCalls: PaseoAgentCreateOptions[] = [];
  readonly archivedAgentIds: string[] = [];
  readonly timelineAppends: Array<{
    agentId: string;
    item: Omit<PluginTimelineItem, "pluginId">;
  }> = [];
  readonly permissionResponses: Array<{
    agentId: string;
    requestId: string;
    response: AgentPermissionResponse;
  }> = [];
  readonly notificationsSent: PluginNotificationSendInput[] = [];
  notificationBehavior: (
    input: PluginNotificationSendInput,
  ) => PluginNotificationSendResult = () => ({
    status: "sent",
    notificationId: crypto.randomUUID(),
  });

  providers: FakeProviderConfig[];
  usage: FakeUsageProvider[] | Error;
  waitForReadyCalls = 0;
  snapshotCalls = 0;
  listModelsCalls = 0;
  refreshCalls = 0;
  providerSubscribers = new Set<(update: PaseoProviderSnapshotUpdate) => void>();

  onCreateAgent?: FakePaseoOptions["onCreateAgent"];
  onRunAgent?: ScriptedRunHandler;
  onArchiveAgent?: FakePaseoOptions["onArchiveAgent"];
  onTimelineAppend?: FakePaseoOptions["onTimelineAppend"];
  onRespondToPermission?: FakePaseoOptions["onRespondToPermission"];

  constructor(options: FakePaseoOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.providers = options.providers ?? [];
    this.usage = options.usage ?? [];
    this.onCreateAgent = options.onCreateAgent;
    this.onRunAgent = options.onRunAgent;
    this.onArchiveAgent = options.onArchiveAgent;
    this.onTimelineAppend = options.onTimelineAppend;
    this.onRespondToPermission = options.onRespondToPermission;

    for (const ws of options.workspaces ?? []) {
      this.workspaces.set(ws.id, ws);
    }
  }

  emitProviderUpdate(): void {
    const payload = this.buildSnapshotPayload();
    for (const sub of this.providerSubscribers) {
      sub(payload as unknown as PaseoProviderSnapshotUpdate);
    }
  }

  seedAgent(record: FakeAgentRecord): void {
    this.agents.set(record.id, record);
  }

  private buildSnapshotPayload(): PaseoProviderSnapshotResult {
    return {
      requestId: crypto.randomUUID(),
      entries: this.providers.map((p) => ({
        provider: p.provider,
        enabled: p.enabled ?? true,
        status: p.status ?? "ready",
        models: p.models,
        shownModels: p.shownModels,
        modes: p.modes,
      })),
    } as unknown as PaseoProviderSnapshotResult;
  }

  private buildAgentHandle(agentId: string): PaseoAgentHandle {
    const getRecord = (): FakeAgentRecord | undefined => this.agents.get(agentId);

    const handle = {
      id: agentId,
      get workspaceId() {
        return getRecord()?.workspaceId ?? null;
      },
      get cwd() {
        return getRecord()?.cwd ?? null;
      },
      get metadata() {
        return getRecord()?.metadata ?? null;
      },
      get archivedAt() {
        return getRecord()?.archivedAt ?? null;
      },
      current: (): PaseoAgent | null => {
        const rec = getRecord();
        if (!rec) return null;
        return {
          id: rec.id,
          workspaceId: rec.workspaceId,
          provider: rec.provider,
          cwd: rec.cwd,
          title: rec.title,
          background: rec.background,
          metadata: rec.metadata,
          archivedAt: rec.archivedAt,
        } as unknown as PaseoAgent;
      },
      refresh: async () => {
        const current = handle.current();
        if (!current) return null;
        return { agent: current, project: null };
      },
      run: async (
        prompt: string,
        options?: PaseoAgentRunOptions,
      ): Promise<PaseoAgentRunResult> => {
        const rec = getRecord();
        if (!rec) {
          return {
            status: "error",
            final: null,
            error: "agent_not_found",
            lastMessage: null,
          };
        }
        const turn = (this.turnCounts.get(agentId) ?? 0) + 1;
        this.turnCounts.set(agentId, turn);
        if (this.onRunAgent) {
          return await this.onRunAgent(rec, prompt, turn, options);
        }
        return {
          status: "idle",
          final: null,
          error: null,
          lastMessage: JSON.stringify({ round: turn }),
        };
      },
      respondToPermission: async ({
        requestId,
        response,
      }: {
        requestId: string;
        response: AgentPermissionResponse;
      }): Promise<void> => {
        this.permissionResponses.push({ agentId, requestId, response });
        if (this.onRespondToPermission) {
          await this.onRespondToPermission(agentId, requestId, response);
        }
      },
      archive: async (): Promise<{ archivedAt: string }> => {
        const rec = getRecord();
        if (rec && this.onArchiveAgent) {
          await this.onArchiveAgent(rec);
        }
        const archivedAt = new Date(this.now()).toISOString();
        if (rec) {
          rec.archivedAt = archivedAt;
        }
        this.archivedAgentIds.push(agentId);
        return { archivedAt };
      },
      timeline: {
        append: async (item: Omit<PluginTimelineItem, "pluginId">) => {
          if (this.onTimelineAppend) {
            await this.onTimelineAppend(agentId, item);
          }
          this.timelineAppends.push({ agentId, item });
          return { seq: this.timelineAppends.length, epoch: "e1" };
        },
        refetch: async () => ({ entries: [] }),
        subscribe: () => (() => undefined),
      },
    };

    return handle as unknown as PaseoAgentHandle;
  }

  private buildWorkspaceHandle(workspaceId: string): PaseoWorkspaceHandle {
    const getWs = (): FakeWorkspaceRecord | undefined =>
      this.workspaces.get(workspaceId);

    const toDescriptor = (ws: FakeWorkspaceRecord): PaseoWorkspace =>
      ({
        id: ws.id,
        workspaceDirectory: ws.directory,
        name: ws.name ?? ws.id,
        branch: ws.branch ?? null,
        status: "ready",
        metadata: {},
      }) as unknown as PaseoWorkspace;

    const handle = {
      id: workspaceId,
      get directory() {
        return getWs()?.directory ?? null;
      },
      get name() {
        return getWs()?.name ?? null;
      },
      current: () => {
        const ws = getWs();
        return ws ? toDescriptor(ws) : null;
      },
      refresh: async () => {
        const ws = getWs();
        return ws ? toDescriptor(ws) : null;
      },
      agents: {
        create: async (
          opts: Omit<PaseoAgentCreateOptions, "cwd">,
        ): Promise<PaseoAgentHandle> => {
          const ws = getWs();
          const fullOpts: PaseoAgentCreateOptions = {
            ...opts,
            cwd: ws?.directory ?? "/workspace",
          };
          return await this.createAgentInternal(fullOpts, workspaceId);
        },
      },
    };

    return handle as unknown as PaseoWorkspaceHandle;
  }

  private async createAgentInternal(
    opts: PaseoAgentCreateOptions,
    workspaceId: string | null,
  ): Promise<PaseoAgentHandle> {
    this.createdAgentCalls.push(opts);
    if (this.onCreateAgent) {
      await this.onCreateAgent(opts);
    }
    const id = opts.agentId ?? crypto.randomUUID();
    const record: FakeAgentRecord = {
      id,
      workspaceId,
      provider: opts.config.provider,
      cwd: opts.cwd,
      title: opts.title ?? null,
      background: Boolean(opts.background),
      metadata: (opts.metadata ?? {}) as Record<string, JsonValue>,
      archivedAt: null,
      config: opts.config,
    };
    this.agents.set(id, record);
    return this.buildAgentHandle(id);
  }

  get notifications(): PluginNotifications {
    return {
      send: async (input) => {
        this.notificationsSent.push(input);
        return this.notificationBehavior(input);
      },
    };
  }

  get paseo(): PaseoApi {
    const api = {
      providers: {
        waitForReady: async () => {
          this.waitForReadyCalls += 1;
          return this.buildSnapshotPayload();
        },
        snapshot: async () => {
          this.snapshotCalls += 1;
          return this.buildSnapshotPayload();
        },
        refresh: async () => {
          this.refreshCalls += 1;
          return this.buildSnapshotPayload();
        },
        listAvailable: async (): Promise<PaseoProviderAvailabilityResult> =>
          ({
            requestId: crypto.randomUUID(),
            providers: this.providers.map((p) => ({
              provider: p.provider,
              available: (p.enabled ?? true) && (p.status ?? "ready") === "ready",
              error: p.status === "error" ? "provider_error" : null,
            })),
          }) as unknown as PaseoProviderAvailabilityResult,
        listModels: async (
          provider: string,
        ): Promise<PaseoProviderModelsResult> => {
          this.listModelsCalls += 1;
          const found = this.providers.find((p) => p.provider === provider);
          if (!found) {
            return {
              requestId: crypto.randomUUID(),
              provider,
              models: [],
              error: "not_found",
            } as unknown as PaseoProviderModelsResult;
          }
          if (found.listModelsThrow) {
            throw found.listModelsThrow;
          }
          return {
            requestId: crypto.randomUUID(),
            provider,
            models: found.listModelsResult ?? found.models ?? [],
            error: found.listModelsError ?? null,
          } as unknown as PaseoProviderModelsResult;
        },
        listModes: async (provider: string) => {
          const found = this.providers.find((p) => p.provider === provider);
          return {
            requestId: crypto.randomUUID(),
            provider,
            modes: found?.modes ?? [],
          };
        },
        listUsage: async (): Promise<PaseoProviderUsageResult> => {
          if (this.usage instanceof Error) {
            throw this.usage;
          }
          return {
            requestId: crypto.randomUUID(),
            fetchedAt: new Date(this.now()).toISOString(),
            providers: this.usage,
          } as unknown as PaseoProviderUsageResult;
        },
        subscribe: (handler: (update: PaseoProviderSnapshotUpdate) => void) => {
          this.providerSubscribers.add(handler);
          return () => {
            this.providerSubscribers.delete(handler);
          };
        },
      },
      workspaces: {
        list: async () => ({
          requestId: crypto.randomUUID(),
          entries: Array.from(this.workspaces.values()).map((ws) => ({
            id: ws.id,
            workspaceDirectory: ws.directory,
            name: ws.name ?? ws.id,
            branch: ws.branch ?? null,
            status: "ready",
            metadata: {},
          })),
          pageInfo: { hasMore: false },
        }),
        ref: (ws: string | PaseoWorkspace) =>
          this.buildWorkspaceHandle(typeof ws === "string" ? ws : ws.id),
      },
      agents: {
        list: async (opts?: { includeBackground?: boolean; workspaceId?: string }) => {
          const entries = Array.from(this.agents.values())
            .filter((a) => !a.archivedAt)
            .filter((a) => opts?.includeBackground || !a.background)
            .filter(
              (a) => !opts?.workspaceId || a.workspaceId === opts.workspaceId,
            )
            .map((a) => ({
              agent: {
                id: a.id,
                workspaceId: a.workspaceId,
                provider: a.provider,
                cwd: a.cwd,
                title: a.title,
                background: a.background,
                metadata: a.metadata,
                archivedAt: a.archivedAt,
              },
            }));
          return {
            requestId: crypto.randomUUID(),
            entries,
            pageInfo: { hasMore: false },
          };
        },
        ref: (agent: string | PaseoAgent) =>
          this.buildAgentHandle(typeof agent === "string" ? agent : agent.id),
        create: async (opts: PaseoAgentCreateOptions) =>
          this.createAgentInternal(opts, null),
      },
    };
    return api as unknown as PaseoApi;
  }
}

export class FakePluginServerHost {
  readonly harness: FakePaseoHarness;
  readonly hooks = new Map<
    string,
    Array<(payload: unknown, ctx: PluginHookContext) => Promise<unknown>>
  >();
  readonly rpcs = new Map<
    string,
    {
      contract: PluginRpcContract;
      handler: (input: unknown, ctx: { paseo: PaseoApi }) => Promise<unknown> | unknown;
    }
  >();
  readonly subscriptions = new Map<
    string,
    {
      contract: PluginSubscriptionContract;
      handler: (
        input: unknown,
        ctx: PluginSubscriptionContext<unknown>,
      ) => void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>;
    }
  >();

  private settingsState: PluginSettingsState<ZodType> | null = null;
  private settingsListeners = new Set<
    (state: PluginSettingsState<ZodType>) => void | Promise<void>
  >();
  private settingsSchema: ZodType | null = null;
  private settingsReadGate: Deferred<void> | null = null;

  constructor(harness: FakePaseoHarness) {
    this.harness = harness;
  }

  delayInitialSettingsRead(): Deferred<void> {
    this.settingsReadGate = createDeferred<void>();
    return this.settingsReadGate;
  }

  setSettings(raw: unknown, revision = "rev-1"): void {
    if (!this.settingsSchema) {
      throw new Error("Settings not registered yet.");
    }
    const parsed = this.settingsSchema.safeParse(raw);
    if (parsed.success) {
      this.settingsState = {
        status: "ready",
        revision,
        values: parsed.data,
      };
    } else {
      this.settingsState = {
        status: "invalid",
        revision,
        error: parsed.error.issues[0]?.message ?? "invalid settings",
      };
    }
    for (const listener of this.settingsListeners) {
      void listener(this.settingsState);
    }
  }

  get context(): PluginServerContext {
    const ctx = {
      notifications: this.harness.notifications,
      registerSettings: <Schema extends ZodType>(def: {
        schema: Schema;
      }): PluginSettings<Schema> => {
        this.settingsSchema = def.schema;
        if (!this.settingsState) {
          this.settingsState = {
            status: "ready",
            revision: "rev-0",
            values: def.schema.parse({}),
          };
        }
        return {
          read: async () => {
            if (this.settingsReadGate) {
              await this.settingsReadGate.promise;
            }
            return this.settingsState as PluginSettingsState<Schema>;
          },
          subscribe: (listener) => {
            const wrapped = listener as (
              state: PluginSettingsState<ZodType>,
            ) => void | Promise<void>;
            this.settingsListeners.add(wrapped);
            return () => {
              this.settingsListeners.delete(wrapped);
            };
          },
        };
      },
      addHook: (
        name: keyof PluginHooks,
        handler: (payload: unknown, ctx: PluginHookContext) => Promise<unknown>,
      ) => {
        const list = this.hooks.get(name) ?? [];
        list.push(handler);
        this.hooks.set(name, list);
        return () => {
          const cur = this.hooks.get(name);
          if (!cur) return;
          const idx = cur.indexOf(handler);
          if (idx >= 0) cur.splice(idx, 1);
        };
      },
      handle: (
        contract: PluginRpcContract | PluginSubscriptionContract,
        handler: (...args: never[]) => unknown,
      ) => {
        if ("output" in contract) {
          this.rpcs.set(contract.name, {
            contract,
            handler: handler as (
              input: unknown,
              ctx: { paseo: PaseoApi },
            ) => Promise<unknown> | unknown,
          });
        } else {
          this.subscriptions.set(contract.name, {
            contract,
            handler: handler as (
              input: unknown,
              ctx: PluginSubscriptionContext<unknown>,
            ) =>
              | void
              | (() => void | Promise<void>)
              | Promise<void | (() => void | Promise<void>)>,
          });
        }
      },
    };
    return ctx as unknown as PluginServerContext;
  }

  async invokeHook(
    name: keyof PluginHooks,
    payload: unknown,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<unknown> {
    const handlers = this.hooks.get(name) ?? [];
    let current = payload;
    let lastResult: unknown = undefined;
    for (const handler of handlers) {
      const result = await handler(current, {
        paseo: this.harness.paseo,
        signal,
      });
      if (result !== undefined) {
        lastResult = result;
        if (typeof current === "object" && current !== null && "request" in current) {
          current = { request: result };
        }
      }
    }
    return lastResult;
  }

  async callRpc<Input extends ZodType, Output extends ZodType>(
    contract: PluginRpcContract<Input, Output>,
    input: unknown,
  ): Promise<ZodOutput<Output>> {
    const entry = this.rpcs.get(contract.name);
    if (!entry) {
      throw new Error(`RPC not registered: ${contract.name}`);
    }
    const parsedInput = contract.input.parse(input);
    const rawOutput = await entry.handler(parsedInput, {
      paseo: this.harness.paseo,
    });
    return contract.output.parse(rawOutput);
  }

  async openSubscription<Input extends ZodType, Event extends ZodType>(
    contract: PluginSubscriptionContract<Input, Event>,
    input: unknown,
  ): Promise<{
    events: Array<ZodOutput<Event>>;
    close: () => Promise<void>;
  }> {
    const entry = this.subscriptions.get(contract.name);
    if (!entry) {
      throw new Error(`Subscription not registered: ${contract.name}`);
    }
    const parsedInput = contract.input.parse(input);
    const controller = new AbortController();
    const events: Array<ZodOutput<Event>> = [];
    const cleanup = await entry.handler(parsedInput, {
      paseo: this.harness.paseo,
      signal: controller.signal,
      push: async (ev: unknown) => {
        if (controller.signal.aborted) return;
        events.push(contract.event.parse(ev));
      },
    });
    return {
      events,
      close: async () => {
        controller.abort();
        if (typeof cleanup === "function") {
          await cleanup();
        }
      },
    };
  }
}

export function makeHookAgent(overrides: Partial<PluginHookAgent> = {}): PluginHookAgent {
  return {
    id: overrides.id ?? "agent-1",
    workspaceId: overrides.workspaceId ?? "ws-1",
    parentAgentId: overrides.parentAgentId ?? null,
    provider: overrides.provider ?? "alpha",
    cwd: overrides.cwd ?? "/workspace/app",
    title: overrides.title ?? "Main Agent",
    background: overrides.background ?? false,
    metadata: overrides.metadata ?? {},
  };
}
