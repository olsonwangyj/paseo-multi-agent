import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import type {
  PluginNotifications,
  PluginNotificationSendInput,
  PluginNotificationSendResult,
} from "@getpaseo/plugin/server";
import type {
  CapsuleManifest,
  ConversationCapsule,
  HostId,
  Timestamp,
  UnsignedCapsuleManifest,
  UUID,
} from "../shared/schemas";
import {
  DEFAULT_HOST_SETTINGS,
  hostSettingsSchema,
  type HostSettings,
} from "../shared/settings";
import { AutoResumeStateStore } from "../server/auto-resume";
import { runGit } from "../server/git/exec";
import type { ProcessRunner } from "../server/process";
import { CapsuleSyncRuntime } from "../server/runtime";
import { AgeCipher } from "../server/security/age";
import { MemorySecretStore } from "../server/security/secrets";
import {
  computeRecipientId,
  generateSigningKeyPair,
  sha256Hex,
  signManifest,
} from "../server/security/signatures";
import { LocalDirSnapshotStore } from "../server/storage/local-dir";
import type { SnapshotStore } from "../server/storage/store";

const TEST_AGE_RECIPIENT = "age1" + "q".repeat(58);
const TEST_AGE_IDENTITY = "AGE-SECRET-KEY-1" + "Q".repeat(58);

/** Puts just-captured capsules past the 10 min quiet period unregistered peers must meet. */
const laterNow = () => Date.now() + 60 * 60_000;

function createMockAgeCipher(): AgeCipher {
  const runner: ProcessRunner = {
    async run(_cmd, args, options = {}) {
      if (args[0] === "--version") {
        return {
          exitCode: 0,
          signal: null,
          stdout: Buffer.from("v1.2.0\n"),
          stderr: Buffer.alloc(0),
          timedOut: false,
        };
      }
      if (args[0] === "--encrypt") {
        const key = createHash("sha256").update(args[2]).digest();
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        const input = Buffer.isBuffer(options.stdin)
          ? options.stdin
          : Buffer.from(options.stdin ?? "");
        const enc = Buffer.concat([cipher.update(input), cipher.final()]);
        return {
          exitCode: 0,
          signal: null,
          stdout: Buffer.concat([Buffer.from("MOCKAGE1"), iv, cipher.getAuthTag(), enc]),
          stderr: Buffer.alloc(0),
          timedOut: false,
        };
      }
      if (args[0] === "--decrypt") {
        const identity = Buffer.isBuffer(options.stdin)
          ? options.stdin.toString("utf8").trim()
          : String(options.stdin ?? "").trim();
        if (identity !== TEST_AGE_IDENTITY) {
          return {
            exitCode: 1,
            signal: null,
            stdout: Buffer.alloc(0),
            stderr: Buffer.from("bad key"),
            timedOut: false,
          };
        }
        const blob = await readFile(args[3]);
        const key = createHash("sha256").update(TEST_AGE_RECIPIENT).digest();
        const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(8, 20));
        decipher.setAuthTag(blob.subarray(20, 36));
        const dec = Buffer.concat([decipher.update(blob.subarray(36)), decipher.final()]);
        return {
          exitCode: 0,
          signal: null,
          stdout: dec,
          stderr: Buffer.alloc(0),
          timedOut: false,
        };
      }
      return {
        exitCode: 1,
        signal: null,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        timedOut: false,
      };
    },
  };
  return new AgeCipher({ runner });
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await runGit(["-C", cwd, ...args]);
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString("utf8")}`);
  }
  return res.stdout.toString("utf8").trim();
}

function createNotificationRecorder(
  resultFactory?: (input: PluginNotificationSendInput, index: number) => PluginNotificationSendResult,
): { notifications: PluginNotifications; sent: PluginNotificationSendInput[] } {
  const sent: PluginNotificationSendInput[] = [];
  const notifications: PluginNotifications = {
    async send(input) {
      const idx = sent.length;
      sent.push(input);
      if (resultFactory) {
        return resultFactory(input, idx);
      }
      return { status: "sent", notificationId: `notif-${idx + 1}` };
    },
  };
  return { notifications, sent };
}

async function publishChatCapsule(params: {
  store: SnapshotStore;
  ageCipher: AgeCipher;
  privateKeyPem: string;
  sessionId: UUID;
  sourceHost: HostId;
  parentRev: string | null;
  generation: number;
  capturedAt: Timestamp;
  title: string;
  objective?: string;
  summary?: string;
}): Promise<CapsuleManifest> {
  const capsule: ConversationCapsule = {
    version: 1,
    sessionId: params.sessionId,
    sourceHost: params.sourceHost,
    sourceOS: params.sourceHost === "mac" ? "darwin" : "win32",
    sourceShell: params.sourceHost === "mac" ? "zsh" : "powershell",
    capturedAt: params.capturedAt,
    cwd: "${WORKSPACE_ROOT}",
    title: params.title,
    objective: params.objective ?? `Continue ${params.title}`,
    summary: params.summary ?? `Summary for ${params.title}`,
    recentEntries: [
      {
        role: "user",
        turnId: "t1",
        text: `Work on ${params.title}`,
        at: params.capturedAt,
      },
    ],
    pendingItems: ["Verify next steps"],
    lastTurn: { id: "t1", state: "completed" },
    code: null,
    codeBlockReason: null,
    redactionCount: 0,
  };

  const convCiphertext = await params.ageCipher.encrypt(
    new Uint8Array(Buffer.from(JSON.stringify(capsule), "utf8")),
    TEST_AGE_RECIPIENT,
  );
  const convSha = sha256Hex(convCiphertext);
  await params.store.putBlob("conversation", convSha, convCiphertext);

  const unsigned: UnsignedCapsuleManifest = {
    version: 1,
    sessionId: params.sessionId,
    sourceHost: params.sourceHost,
    parentRev: params.parentRev,
    generation: params.generation,
    capturedAt: params.capturedAt,
    state: "completed",
    codeStatus: "none",
    recipientId: computeRecipientId(TEST_AGE_RECIPIENT),
    conversation: { kind: "conversation", sha256: convSha, bytes: convCiphertext.byteLength },
    bundle: null,
  };
  const manifest = signManifest(unsigned, params.privateKeyPem);
  await params.store.putRevision(manifest);
  const existing = await params.store.getManifest(params.sourceHost, params.sessionId);
  await params.store.putManifest(
    manifest,
    existing ? { type: "match", etag: existing.etag } : { type: "create" },
  );
  return manifest;
}

async function createCodeCapsuleFixture(root: string) {
  const originDir = join(root, "origin.git");
  const macRepo = join(root, "mac-repo");
  const rogRepo = join(root, "rog-repo");
  const sharedStoreDir = join(root, "shared-store");
  const rogRestoreRoot = join(root, "rog-worktrees");

  await runGit(["init", "--bare", originDir]);
  await runGit(["clone", originDir, macRepo]);
  await git(macRepo, "config", "user.name", "Dev");
  await git(macRepo, "config", "user.email", "dev@example.test");
  await git(macRepo, "config", "core.autocrlf", "false");
  await writeFile(join(macRepo, "app.ts"), "export const v = 1;\n", "utf8");
  await git(macRepo, "add", ".");
  await git(macRepo, "commit", "-m", "init");
  const branch = await git(macRepo, "symbolic-ref", "--short", "HEAD");
  await git(macRepo, "push", "-u", "origin", branch);

  await runGit(["clone", originDir, rogRepo]);
  await git(rogRepo, "config", "user.name", "Dev");
  await git(rogRepo, "config", "user.email", "dev@example.test");
  await git(rogRepo, "config", "core.autocrlf", "false");

  // Unpushed commit + dirty working tree on mac.
  await writeFile(join(macRepo, "wake.ts"), "export const autoRestored = true;\n", "utf8");
  await git(macRepo, "add", "wake.ts");
  await git(macRepo, "commit", "-m", "feat: wake handoff");
  await writeFile(join(macRepo, "app.ts"), "export const v = 42;\n", "utf8");

  const kpMac = generateSigningKeyPair();
  const kpRog = generateSigningKeyPair();
  const trusted = {
    mac: kpMac.publicKeyBase64Url,
    rog: kpRog.publicKeyBase64Url,
  };
  const store = new LocalDirSnapshotStore({ directory: sharedStoreDir });
  const ageCipher = createMockAgeCipher();

  const macRuntime = new CapsuleSyncRuntime({
    initialSettings: {
      ...DEFAULT_HOST_SETTINGS,
      enabled: true,
      hostId: "mac",
      backend: "local-dir",
      localDirPath: sharedStoreDir,
      agePublicKey: TEST_AGE_RECIPIENT,
      trustedSigningKeys: trusted,
    },
    secretStore: new MemorySecretStore({ manifestSigningKey: kpMac.privateKeyPem }),
    ageCipher,
    storeOverride: store,
    journalPath: join(root, "mac-queue.json"),
    blobsDir: join(root, "mac-blobs"),
    autoResumeStatePath: join(root, "mac-auto-resume.json"),
    enableFsWatch: false,
  });

  const macPaseo = {
    agents: {
      ref: () => ({
        refresh: async () => ({
          agent: {
            id: "mac-agent-1",
            workspaceId: "ws-mac",
            parentAgentId: null,
            provider: "claude",
            cwd: macRepo,
            title: "Build wake auto-resume",
            background: false,
            metadata: {},
          },
        }),
        timeline: {
          refetch: async () => ({
            entries: [
              {
                turnId: "t1",
                timestamp: "2026-12-26T10:00:00.000Z",
                item: { type: "user_message", text: "Implement wake auto-restore cleanly." },
              },
              {
                turnId: "t1",
                timestamp: "2026-12-26T10:00:05.000Z",
                item: { type: "assistant_message", text: "Added wake.ts and updated app.ts." },
              },
            ],
          }),
        },
      }),
    },
  } as unknown as PaseoApi;

  const cap = await macRuntime.captureNow("mac-agent-1", macPaseo);
  assert.equal(cap.scheduled, true);
  assert.ok(cap.sessionId && cap.rev);
  const drain = await macRuntime.tryDrainQueue({ force: true });
  assert.equal(drain.published, 1);

  return {
    macRepo,
    rogRepo,
    sharedStoreDir,
    rogRestoreRoot,
    kpMac,
    kpRog,
    trusted,
    store,
    ageCipher,
    macRuntime,
    sessionId: cap.sessionId!,
    rev: cap.rev!,
  };
}

describe("Wake Auto-Restore & Notifications", () => {
  it("validates new host settings defaults and peerPollIntervalSec bounds", () => {
    assert.equal(DEFAULT_HOST_SETTINGS.autoRestoreOnWake, true);
    assert.equal(DEFAULT_HOST_SETTINGS.notifyOnPeerCapsule, true);
    assert.equal(DEFAULT_HOST_SETTINGS.peerPollIntervalSec, 120);

    assert.equal(hostSettingsSchema.safeParse({ peerPollIntervalSec: 29 }).success, false);
    assert.equal(hostSettingsSchema.safeParse({ peerPollIntervalSec: 3601 }).success, false);
    assert.equal(hostSettingsSchema.safeParse({ peerPollIntervalSec: 30 }).success, true);
    assert.equal(hostSettingsSchema.safeParse({ peerPollIntervalSec: 3600 }).success, true);
  });

  it("Invariant 1 & 2: auto-restores peer_ahead capsule from mac on rog with zero LLM burn, timeline card, notification, and strict idempotency across restarts", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-auto-resume-1-"));
    try {
      const fx = await createCodeCapsuleFixture(root);
      const statePath = join(root, "rog-auto-resume.json");
      const notif = createNotificationRecorder();

      const createCalls: Array<{ cwd: string; prompt?: string; title?: string; labels?: Record<string, string> }> = [];
      const sendCalls: unknown[] = [];
      const runCalls: unknown[] = [];
      const appendedCards: Array<{ kind: string; data: Record<string, unknown> }> = [];
      let injectedPrompts: string[] = [];

      const rogSettings: HostSettings = {
        ...DEFAULT_HOST_SETTINGS,
        enabled: true,
        hostId: "rog",
        backend: "local-dir",
        localDirPath: fx.sharedStoreDir,
        agePublicKey: TEST_AGE_RECIPIENT,
        trustedSigningKeys: fx.trusted,
        restoreRoot: fx.rogRestoreRoot,
        autoRestoreOnWake: true,
        notifyOnPeerCapsule: true,
      };

      const makeRogPaseo = (runtimeRef: { current: CapsuleSyncRuntime }, supportsSystemPrompt = true) =>
        ({
          projects: {
            list: async () => ({
              projects: [{ projectDisplayName: "Demo", projectRootPath: fx.rogRepo }],
            }),
          },
          workspaces: { list: async () => ({ entries: [] }) },
          providers: {
            listAvailable: async () => ({
              providers: [{ provider: "antigravity", available: true }],
            }),
            listModels: async () => ({ models: [{ id: "gemini-4-neon" }] }),
          },
          agents: {
            create: async (opts: { cwd: string; prompt?: string; title?: string; labels?: Record<string, string> }) => {
              createCalls.push(opts);
              const agentId = `standby-agent-${createCalls.length}`;
              const openRes = await runtimeRef.current.prepareAgentOpen({
                agentId,
                workspaceId: `ws-${createCalls.length}`,
                provider: "antigravity/gemini-4-neon",
                cwd: opts.cwd,
                reason: "create",
                purpose: "interactive",
                title: opts.title ?? null,
                background: false,
                labels: opts.labels ?? {},
                metadata: {},
                capabilities: {
                  tools: true,
                  disabledTools: [],
                  appendSystemPrompt: supportsSystemPrompt,
                  mcpServers: true,
                },
                appendSystemPrompt: [],
                tools: [],
                env: {},
                mcpServers: {},
              });
              injectedPrompts = openRes?.appendSystemPrompt ?? [];
              return {
                id: agentId,
                workspaceId: `ws-${createCalls.length}`,
                send: async (...args: unknown[]) => {
                  sendCalls.push(args);
                },
                run: async (...args: unknown[]) => {
                  runCalls.push(args);
                },
              };
            },
            ref: () => ({
              send: async (...args: unknown[]) => {
                sendCalls.push(args);
              },
              run: async (...args: unknown[]) => {
                runCalls.push(args);
              },
              timeline: {
                append: async (item: { kind: string; data: Record<string, unknown> }) => {
                  appendedCards.push(item);
                  return { seq: 1, epoch: "e1" };
                },
              },
            }),
          },
        }) as unknown as PaseoApi;

      const runtimeRef = { current: null as unknown as CapsuleSyncRuntime };
      const rogRuntime1 = new CapsuleSyncRuntime({
        initialSettings: rogSettings,
        secretStore: new MemorySecretStore({
          manifestSigningKey: fx.kpRog.privateKeyPem,
          ageIdentity: TEST_AGE_IDENTITY,
        }),
        ageCipher: fx.ageCipher,
        storeOverride: fx.store,
        notifications: notif.notifications,
        journalPath: join(root, "rog-queue.json"),
        blobsDir: join(root, "rog-blobs"),
        autoResumeStatePath: statePath,
        enableFsWatch: false,
        now: laterNow,
      });
      runtimeRef.current = rogRuntime1;
      const rogPaseo = makeRogPaseo(runtimeRef, true);

      // First poll auto-restores the peer_ahead capsule from mac.
      const res1 = await rogRuntime1.pollPeerCapsules(rogPaseo);
      assert.equal(res1.skipped, false);
      assert.equal(res1.actions.length, 1);
      assert.equal(res1.actions[0].outcome, "restored");
      assert.equal(res1.actions[0].agentId, "standby-agent-1");
      assert.equal(res1.actions[0].notificationStatus, "sent");
      assert.ok(res1.actions[0].worktreePath);

      // Verify ZERO LLM burn: no prompt in agents.create, zero send()/run() calls!
      assert.equal(createCalls.length, 1);
      assert.equal(createCalls[0].prompt, undefined);
      assert.equal(sendCalls.length, 0);
      assert.equal(runCalls.length, 0);

      // Verify restored code in fresh worktree.
      const wt = res1.actions[0].worktreePath!;
      assert.equal(await readFile(join(wt, "wake.ts"), "utf8"), "export const autoRestored = true;\n");
      assert.equal(await readFile(join(wt, "app.ts"), "utf8"), "export const v = 42;\n");

      // Verify one-time agent.open.before context injection and capsule-resume timeline card.
      assert.equal(injectedPrompts.length, 1);
      assert.ok(injectedPrompts[0].includes("Paseo cross-machine handoff"));
      assert.equal(appendedCards.length, 1);
      assert.equal(appendedCards[0].kind, "capsule-resume");
      assert.equal(appendedCards[0].data.autoRestored, true);
      assert.equal(typeof appendedCards[0].data.summary, "string");

      // Verify notification payload targets { type: "agent", agentId }.
      assert.equal(notif.sent.length, 1);
      assert.equal(notif.sent[0].title, "Ready from mac: Build wake auto-resume");
      assert.equal(notif.sent[0].key, `capsule-restored:${fx.sessionId}:${fx.rev}`);
      assert.deepEqual(notif.sent[0].open, { type: "agent", agentId: "standby-agent-1" });

      // Verify atomic persisted state on disk.
      const persisted = JSON.parse(await readFile(statePath, "utf8")) as {
        processed: Record<string, { rev: string; outcome: string; agentId?: string; processedAt: string }>;
      };
      assert.equal(persisted.processed[fx.sessionId]?.rev, fx.rev);
      assert.equal(persisted.processed[fx.sessionId]?.outcome, "restored");
      assert.equal(persisted.processed[fx.sessionId]?.agentId, "standby-agent-1");

      // Invariant 2A: Re-polling same runtime is strictly idempotent.
      const res2 = await rogRuntime1.pollPeerCapsules(rogPaseo);
      assert.equal(res2.actions.length, 0);
      assert.equal(createCalls.length, 1);
      assert.equal(notif.sent.length, 1);
      await rogRuntime1.dispose();

      // Invariant 2B: Restarting runtime with same statePath is strictly idempotent.
      const rogRuntime2 = new CapsuleSyncRuntime({
        initialSettings: rogSettings,
        secretStore: new MemorySecretStore({
          manifestSigningKey: fx.kpRog.privateKeyPem,
          ageIdentity: TEST_AGE_IDENTITY,
        }),
        ageCipher: fx.ageCipher,
        storeOverride: fx.store,
        notifications: notif.notifications,
        journalPath: join(root, "rog-queue.json"),
        blobsDir: join(root, "rog-blobs"),
        autoResumeStatePath: statePath,
        enableFsWatch: false,
        now: laterNow,
      });
      runtimeRef.current = rogRuntime2;
      const res3 = await rogRuntime2.pollPeerCapsules(makeRogPaseo(runtimeRef, true));
      assert.equal(res3.actions.length, 0);
      assert.equal(createCalls.length, 1);
      assert.equal(notif.sent.length, 1);

      // Bonus: Chat-only capsule with provider lacking appendSystemPrompt attaches full summary to card & still sends zero auto-prompt.
      const chatSessionId = randomUUID() as UUID;
      await publishChatCapsule({
        store: fx.store,
        ageCipher: fx.ageCipher,
        privateKeyPem: fx.kpMac.privateKeyPem,
        sessionId: chatSessionId,
        sourceHost: "mac",
        parentRev: null,
        generation: 1,
        capturedAt: "2026-12-26T11:00:00.000Z",
        title: "Design discussion",
        objective: "Finalize API contract",
        summary: "Agreed on zero-LLM standby auto-restore.",
      });
      const resChat = await rogRuntime2.pollPeerCapsules(makeRogPaseo(runtimeRef, false));
      assert.equal(resChat.actions.length, 1);
      assert.equal(resChat.actions[0].outcome, "restored");
      assert.equal(resChat.actions[0].worktreePath, null);
      assert.equal(createCalls.length, 2);
      assert.equal(createCalls[1].prompt, undefined);
      assert.equal(sendCalls.length, 0);
      assert.equal(appendedCards.length, 2);
      assert.ok(String(appendedCards[1].data.summary).includes("Finalize API contract"));
      assert.ok(String(appendedCards[1].data.summary).includes("Agreed on zero-LLM standby auto-restore."));

      await fx.macRuntime.dispose();
      await rogRuntime2.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("Invariant 3: own-host capsules (sourceHost === rog) are never auto-restored", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-auto-resume-3-"));
    try {
      const kpMac = generateSigningKeyPair();
      const kpRog = generateSigningKeyPair();
      const trusted = { mac: kpMac.publicKeyBase64Url, rog: kpRog.publicKeyBase64Url };
      const store = new LocalDirSnapshotStore({ directory: join(root, "store") });
      const ageCipher = createMockAgeCipher();
      const notif = createNotificationRecorder();

      await publishChatCapsule({
        store,
        ageCipher,
        privateKeyPem: kpRog.privateKeyPem,
        sessionId: randomUUID() as UUID,
        sourceHost: "rog",
        parentRev: null,
        generation: 1,
        capturedAt: "2026-12-26T12:00:00.000Z",
        title: "Own Windows session",
      });

      let createCount = 0;
      const mockPaseo = {
        providers: {
          listAvailable: async () => ({ providers: [{ provider: "claude", available: true }] }),
          listModels: async () => ({ models: [{ id: "claude-opus-5-6" }] }),
        },
        agents: {
          create: async () => {
            createCount += 1;
            return { id: "unexpected", workspaceId: "ws" };
          },
          ref: () => ({ timeline: { append: async () => ({ seq: 1, epoch: "e" }) } }),
        },
      } as unknown as PaseoApi;

      const rogRuntime = new CapsuleSyncRuntime({
        initialSettings: {
          ...DEFAULT_HOST_SETTINGS,
          enabled: true,
          hostId: "rog",
          backend: "local-dir",
          localDirPath: join(root, "store"),
          agePublicKey: TEST_AGE_RECIPIENT,
          trustedSigningKeys: trusted,
        },
        secretStore: new MemorySecretStore({
          manifestSigningKey: kpRog.privateKeyPem,
          ageIdentity: TEST_AGE_IDENTITY,
        }),
        ageCipher,
        storeOverride: store,
        notifications: notif.notifications,
        journalPath: join(root, "q.json"),
        blobsDir: join(root, "b"),
        autoResumeStatePath: join(root, "state.json"),
        enableFsWatch: false,
        now: laterNow,
      });

      const res = await rogRuntime.pollPeerCapsules(mockPaseo);
      assert.equal(res.skipped, false);
      assert.equal(res.actions.length, 0);
      assert.equal(createCount, 0);
      assert.equal(notif.sent.length, 0);
      await rogRuntime.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("Invariant 4: diverged capsule is never auto-restored and sends a single notification targeting screen resume", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-auto-resume-4-"));
    try {
      const kpMac = generateSigningKeyPair();
      const kpRog = generateSigningKeyPair();
      const trusted = { mac: kpMac.publicKeyBase64Url, rog: kpRog.publicKeyBase64Url };
      const store = new LocalDirSnapshotStore({ directory: join(root, "store") });
      const ageCipher = createMockAgeCipher();
      const notif = createNotificationRecorder();

      const sessionId = randomUUID() as UUID;
      // Common ancestor gen 1 on mac.
      const r1 = await publishChatCapsule({
        store,
        ageCipher,
        privateKeyPem: kpMac.privateKeyPem,
        sessionId,
        sourceHost: "mac",
        parentRev: null,
        generation: 1,
        capturedAt: "2026-12-26T12:00:00.000Z",
        title: "Divergent feature",
      });
      // Rog branches off gen 1 -> gen 2.
      await publishChatCapsule({
        store,
        ageCipher,
        privateKeyPem: kpRog.privateKeyPem,
        sessionId,
        sourceHost: "rog",
        parentRev: r1.rev,
        generation: 2,
        capturedAt: "2026-12-26T12:05:00.000Z",
        title: "Divergent feature",
        summary: "Windows edit",
      });
      // Mac independently advances gen 1 -> gen 2'.
      const r2Mac = await publishChatCapsule({
        store,
        ageCipher,
        privateKeyPem: kpMac.privateKeyPem,
        sessionId,
        sourceHost: "mac",
        parentRev: r1.rev,
        generation: 2,
        capturedAt: "2026-12-26T12:06:00.000Z",
        title: "Divergent feature",
        summary: "macOS edit",
      });

      let createCount = 0;
      const mockPaseo = {
        providers: {
          listAvailable: async () => ({ providers: [{ provider: "claude", available: true }] }),
          listModels: async () => ({ models: [{ id: "claude-opus-5-6" }] }),
        },
        agents: {
          create: async () => {
            createCount += 1;
            return { id: "should-not-happen", workspaceId: "ws" };
          },
          ref: () => ({ timeline: { append: async () => ({ seq: 1, epoch: "e" }) } }),
        },
      } as unknown as PaseoApi;

      const statePath = join(root, "state.json");
      const rogRuntime = new CapsuleSyncRuntime({
        initialSettings: {
          ...DEFAULT_HOST_SETTINGS,
          enabled: true,
          hostId: "rog",
          backend: "local-dir",
          localDirPath: join(root, "store"),
          agePublicKey: TEST_AGE_RECIPIENT,
          trustedSigningKeys: trusted,
        },
        secretStore: new MemorySecretStore({
          manifestSigningKey: kpRog.privateKeyPem,
          ageIdentity: TEST_AGE_IDENTITY,
        }),
        ageCipher,
        storeOverride: store,
        notifications: notif.notifications,
        journalPath: join(root, "q.json"),
        blobsDir: join(root, "b"),
        autoResumeStatePath: statePath,
        enableFsWatch: false,
        now: laterNow,
      });

      const res1 = await rogRuntime.pollPeerCapsules(mockPaseo);
      assert.equal(res1.actions.length, 1);
      assert.equal(res1.actions[0].outcome, "notified_diverged");
      assert.equal(createCount, 0, "Diverged capsule must NEVER auto-restore");
      assert.equal(notif.sent.length, 1);
      assert.equal(notif.sent[0].title, "Capsule diverged: Divergent feature");
      assert.equal(
        notif.sent[0].body,
        "Both mac and rog updated this session. Pick which branch to continue.",
      );
      assert.equal(notif.sent[0].key, `capsule-diverged:${sessionId}:${r2Mac.rev}`);
      assert.deepEqual(notif.sent[0].open, {
        type: "screen",
        screenId: "resume",
        params: { host: "mac" },
      });

      // Re-poll must not duplicate notification.
      const res2 = await rogRuntime.pollPeerCapsules(mockPaseo);
      assert.equal(res2.actions.length, 0);
      assert.equal(notif.sent.length, 1);

      await rogRuntime.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("Invariant 5: autoRestoreOnWake=false notifies without creating worktree/agent and handles all notification result statuses", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-auto-resume-5-"));
    try {
      const kpMac = generateSigningKeyPair();
      const kpRog = generateSigningKeyPair();
      const trusted = { mac: kpMac.publicKeyBase64Url, rog: kpRog.publicKeyBase64Url };
      const store = new LocalDirSnapshotStore({ directory: join(root, "store") });
      const ageCipher = createMockAgeCipher();

      const statuses: PluginNotificationSendResult[] = [
        { status: "sent", notificationId: "n1" },
        { status: "suppressed", reason: "focused" },
        { status: "deduplicated" },
        { status: "rate_limited" },
      ];
      const notif = createNotificationRecorder((_input, idx) => statuses[idx % statuses.length]);

      for (let i = 0; i < 4; i += 1) {
        await publishChatCapsule({
          store,
          ageCipher,
          privateKeyPem: kpMac.privateKeyPem,
          sessionId: randomUUID() as UUID,
          sourceHost: "mac",
          parentRev: null,
          generation: 1,
          capturedAt: `2026-12-26T13:0${i}:00.000Z` as Timestamp,
          title: `Peer task ${i + 1}`,
        });
      }

      let createCount = 0;
      const mockPaseo = {
        providers: {
          listAvailable: async () => ({ providers: [{ provider: "claude", available: true }] }),
          listModels: async () => ({ models: [{ id: "claude-opus-5-6" }] }),
        },
        agents: {
          create: async () => {
            createCount += 1;
            return { id: "unexpected", workspaceId: "ws" };
          },
          ref: () => ({ timeline: { append: async () => ({ seq: 1, epoch: "e" }) } }),
        },
      } as unknown as PaseoApi;

      const rogRuntime = new CapsuleSyncRuntime({
        initialSettings: {
          ...DEFAULT_HOST_SETTINGS,
          enabled: true,
          hostId: "rog",
          backend: "local-dir",
          localDirPath: join(root, "store"),
          agePublicKey: TEST_AGE_RECIPIENT,
          trustedSigningKeys: trusted,
          autoRestoreOnWake: false,
          notifyOnPeerCapsule: true,
        },
        secretStore: new MemorySecretStore({
          manifestSigningKey: kpRog.privateKeyPem,
          ageIdentity: TEST_AGE_IDENTITY,
        }),
        ageCipher,
        storeOverride: store,
        notifications: notif.notifications,
        journalPath: join(root, "q.json"),
        blobsDir: join(root, "b"),
        autoResumeStatePath: join(root, "state.json"),
        enableFsWatch: false,
        now: laterNow,
      });

      const res = await rogRuntime.pollPeerCapsules(mockPaseo);
      assert.equal(createCount, 0);
      assert.equal(res.actions.length, 4);
      assert.deepEqual(
        res.actions.map((a) => a.outcome),
        ["notified_available", "notified_available", "notified_available", "notified_available"],
      );
      assert.deepEqual(
        res.actions.map((a) => a.notificationStatus),
        ["sent", "suppressed", "deduplicated", "rate_limited"],
      );
      assert.equal(notif.sent.length, 4);
      for (const n of notif.sent) {
        assert.deepEqual(n.open, { type: "screen", screenId: "resume", params: { host: "mac" } });
      }

      await rogRuntime.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("Invariant 6: unmapped local repo records skipped_unmapped and notifies cleanly without crash or retry loop", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-auto-resume-6-"));
    try {
      const fx = await createCodeCapsuleFixture(root);
      const statePath = join(root, "rog-unmapped-state.json");
      const notif = createNotificationRecorder();

      let createCount = 0;
      const unmappedPaseo = {
        projects: { list: async () => ({ projects: [] }) },
        workspaces: { list: async () => ({ entries: [] }) },
        providers: {
          listAvailable: async () => ({ providers: [{ provider: "claude", available: true }] }),
          listModels: async () => ({ models: [{ id: "claude-opus-5-6" }] }),
        },
        agents: {
          create: async () => {
            createCount += 1;
            return { id: "unexpected", workspaceId: "ws" };
          },
          ref: () => ({ timeline: { append: async () => ({ seq: 1, epoch: "e" }) } }),
        },
      } as unknown as PaseoApi;

      const rogRuntime = new CapsuleSyncRuntime({
        initialSettings: {
          ...DEFAULT_HOST_SETTINGS,
          enabled: true,
          hostId: "rog",
          backend: "local-dir",
          localDirPath: fx.sharedStoreDir,
          agePublicKey: TEST_AGE_RECIPIENT,
          trustedSigningKeys: fx.trusted,
          restoreRoot: fx.rogRestoreRoot,
          autoRestoreOnWake: true,
          notifyOnPeerCapsule: true,
        },
        secretStore: new MemorySecretStore({
          manifestSigningKey: fx.kpRog.privateKeyPem,
          ageIdentity: TEST_AGE_IDENTITY,
        }),
        ageCipher: fx.ageCipher,
        storeOverride: fx.store,
        notifications: notif.notifications,
        journalPath: join(root, "rq.json"),
        blobsDir: join(root, "rb"),
        autoResumeStatePath: statePath,
        enableFsWatch: false,
        now: laterNow,
      });

      const res1 = await rogRuntime.pollPeerCapsules(unmappedPaseo);
      assert.equal(res1.actions.length, 1);
      assert.equal(res1.actions[0].outcome, "skipped_unmapped");
      assert.equal(createCount, 0);
      assert.equal(notif.sent.length, 1);
      assert.deepEqual(notif.sent[0].open, {
        type: "screen",
        screenId: "resume",
        params: { host: "mac" },
      });

      const persisted = JSON.parse(await readFile(statePath, "utf8")) as {
        processed: Record<string, { rev: string; outcome: string }>;
      };
      assert.equal(persisted.processed[fx.sessionId]?.outcome, "skipped_unmapped");

      // Re-poll does not fail-loop or re-notify.
      const res2 = await rogRuntime.pollPeerCapsules(unmappedPaseo);
      assert.equal(res2.actions.length, 0);
      assert.equal(notif.sent.length, 1);

      await fx.macRuntime.dispose();
      await rogRuntime.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("Invariant 7: enforces single-flight concurrency, per-poll cap of 3, bounded 500-entry state, and clean dispose with zero unhandled rejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    const root = await mkdtemp(join(tmpdir(), "paseo-auto-resume-7-"));
    try {
      const kpMac = generateSigningKeyPair();
      const kpRog = generateSigningKeyPair();
      const trusted = { mac: kpMac.publicKeyBase64Url, rog: kpRog.publicKeyBase64Url };
      const store = new LocalDirSnapshotStore({ directory: join(root, "store") });
      const ageCipher = createMockAgeCipher();
      const notif = createNotificationRecorder();

      // Publish 5 unseen peer_ahead capsules with distinct timestamps (cap = 3 most recent per poll).
      const publishedSessions: { sessionId: UUID; title: string }[] = [];
      for (let i = 1; i <= 5; i += 1) {
        const sessionId = randomUUID() as UUID;
        const title = `Task #${i}`;
        publishedSessions.push({ sessionId, title });
        await publishChatCapsule({
          store,
          ageCipher,
          privateKeyPem: kpMac.privateKeyPem,
          sessionId,
          sourceHost: "mac",
          parentRev: null,
          generation: 1,
          capturedAt: `2026-12-26T14:0${i}:00.000Z` as Timestamp,
          title,
        });
      }

      const createdTitles: string[] = [];
      const slowPaseo = {
        providers: {
          listAvailable: async () => ({ providers: [{ provider: "claude", available: true }] }),
          listModels: async () => ({ models: [{ id: "claude-opus-5-6" }] }),
        },
        agents: {
          create: async (opts: { title?: string }) => {
            await new Promise((r) => setTimeout(r, 35));
            createdTitles.push(opts.title ?? "");
            return { id: `agent-${createdTitles.length}`, workspaceId: "ws-chat" };
          },
          ref: () => ({ timeline: { append: async () => ({ seq: 1, epoch: "e" }) } }),
        },
      } as unknown as PaseoApi;

      const rogRuntime = new CapsuleSyncRuntime({
        initialSettings: {
          ...DEFAULT_HOST_SETTINGS,
          enabled: true,
          hostId: "rog",
          backend: "local-dir",
          localDirPath: join(root, "store"),
          agePublicKey: TEST_AGE_RECIPIENT,
          trustedSigningKeys: trusted,
          autoRestoreOnWake: true,
          notifyOnPeerCapsule: true,
          peerPollIntervalSec: 60,
        },
        secretStore: new MemorySecretStore({
          manifestSigningKey: kpRog.privateKeyPem,
          ageIdentity: TEST_AGE_IDENTITY,
        }),
        ageCipher,
        storeOverride: store,
        notifications: notif.notifications,
        paseo: slowPaseo,
        journalPath: join(root, "q.json"),
        blobsDir: join(root, "b"),
        autoResumeStatePath: join(root, "state.json"),
        startupPollDelayMs: 5_000,
        enableFsWatch: false,
        now: laterNow,
      });

      // Fire 5 concurrent pollPeerCapsules() calls -> single-flight ensures only 1 execution runs and restores at most 3!
      const concurrentResults = await Promise.all([
        rogRuntime.pollPeerCapsules(),
        rogRuntime.pollPeerCapsules(),
        rogRuntime.pollPeerCapsules(),
        rogRuntime.pollPeerCapsules(),
        rogRuntime.pollPeerCapsules(),
      ]);
      for (const r of concurrentResults) {
        assert.equal(r.actions.length, 3);
      }
      // Must prioritize the 3 most recently updated capsules: Task #5, Task #4, Task #3.
      assert.deepEqual(createdTitles, ["Task #5", "Task #4", "Task #3"]);
      assert.equal(notif.sent.length, 3);

      // Start timers, update settings interval, then dispose() -> all timers cleared cleanly!
      rogRuntime.startBackgroundDrain();
      assert.equal(rogRuntime.hasActiveDrainTimer(), true);
      assert.equal(rogRuntime.hasActivePeerPollTimer(), true);

      rogRuntime.updateSettings({
        ...rogRuntime.getSettings(),
        peerPollIntervalSec: 90,
      });
      assert.equal(rogRuntime.hasActivePeerPollTimer(), true);

      await rogRuntime.dispose();
      assert.equal(rogRuntime.hasActiveDrainTimer(), false);
      assert.equal(rogRuntime.hasActivePeerPollTimer(), false);

      // Polling after dispose skips cleanly without throwing.
      const postDispose = await rogRuntime.pollPeerCapsules();
      assert.equal(postDispose.skipped, true);
      assert.equal(postDispose.skipReason, "aborted");

      // Missing secrets / missing age binary skips cleanly with zero unhandled rejections.
      const brokenRuntime = new CapsuleSyncRuntime({
        initialSettings: {
          ...DEFAULT_HOST_SETTINGS,
          enabled: true,
          hostId: "rog",
          backend: "r2",
          r2Endpoint: "https://example.r2.cloudflarestorage.com",
          r2Bucket: "bucket",
          agePublicKey: TEST_AGE_RECIPIENT,
        },
        secretStore: new MemorySecretStore(),
        ageCipher,
        journalPath: join(root, "bq.json"),
        blobsDir: join(root, "bb"),
        autoResumeStatePath: join(root, "bstate.json"),
        startupPollDelayMs: 10,
        enableFsWatch: false,
        now: laterNow,
      });
      brokenRuntime.startBackgroundDrain();
      const brokenPoll = await brokenRuntime.pollPeerCapsules();
      assert.equal(brokenPoll.skipped, true);
      assert.equal(brokenPoll.skipReason, "not_ready");
      await new Promise((r) => setTimeout(r, 30));
      await brokenRuntime.dispose();

      // Verify state store bounds persisted records to max 500 entries (keeping newest).
      const boundedPath = join(root, "bounded-state.json");
      const boundedStore = new AutoResumeStateStore({ statePath: boundedPath, maxEntries: 5 });
      const ids: UUID[] = [];
      for (let i = 0; i < 8; i += 1) {
        const id = randomUUID() as UUID;
        ids.push(id);
        await boundedStore.record(id, {
          rev: sha256Hex(`rev-${i}`),
          outcome: "restored",
          agentId: `a-${i}`,
          processedAt: `2026-12-26T15:00:0${i}.000Z` as Timestamp,
        });
      }
      const reloaded = new AutoResumeStateStore({ statePath: boundedPath, maxEntries: 5 });
      await reloaded.load();
      const snap = reloaded.getSnapshot();
      assert.equal(Object.keys(snap.processed).length, 5);
      assert.equal(snap.processed[ids[0]], undefined);
      assert.equal(snap.processed[ids[1]], undefined);
      assert.equal(snap.processed[ids[2]], undefined);
      assert.ok(snap.processed[ids[7]]);

      assert.equal(unhandled.length, 0, `Unhandled rejections occurred: ${String(unhandled[0])}`);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("Review Regressions: shrinks oversized escaped timeline card without failing resume, and short-circuits missing base commit without retry loop", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-auto-resume-reg-"));
    try {
      const kpMac = generateSigningKeyPair();
      const kpRog = generateSigningKeyPair();
      const trusted = { mac: kpMac.publicKeyBase64Url, rog: kpRog.publicKeyBase64Url };
      const store = new LocalDirSnapshotStore({ directory: join(root, "store") });
      const ageCipher = createMockAgeCipher();
      const notif = createNotificationRecorder();

      // 1. Capsule with valid 1,500-byte objective containing control chars that expand 6x in JSON (9,000 B > 4,096 B card cap)
      const sessionId1 = randomUUID() as UUID;
      const heavyEscapedSummary = "\u0007".repeat(1_500);
      await publishChatCapsule({
        store,
        ageCipher,
        privateKeyPem: kpMac.privateKeyPem,
        sessionId: sessionId1,
        sourceHost: "mac",
        parentRev: null,
        generation: 1,
        capturedAt: "2026-12-26T16:00:00.000Z",
        title: "Heavy escape summary test",
        objective: heavyEscapedSummary,
      });

      const appendedCards: unknown[] = [];
      let agentCreateCount = 0;
      const mockPaseo1 = {
        providers: {
          listAvailable: async () => ({ providers: [{ provider: "antigravity", available: true }] }),
          listModels: async () => ({ models: [{ id: "gemini-4-neon" }] }),
        },
        agents: {
          create: async () => {
            agentCreateCount += 1;
            return { id: `agent-esc-${agentCreateCount}`, workspaceId: "ws-1" };
          },
          ref: () => ({
            timeline: {
              append: async (item: unknown) => {
                appendedCards.push(item);
                return { seq: 1, epoch: "e" };
              },
            },
          }),
        },
      } as unknown as PaseoApi;

      const rogRuntime = new CapsuleSyncRuntime({
        initialSettings: {
          ...DEFAULT_HOST_SETTINGS,
          enabled: true,
          hostId: "rog",
          backend: "local-dir",
          localDirPath: join(root, "store"),
          agePublicKey: TEST_AGE_RECIPIENT,
          trustedSigningKeys: trusted,
        },
        secretStore: new MemorySecretStore({
          manifestSigningKey: kpRog.privateKeyPem,
          ageIdentity: TEST_AGE_IDENTITY,
        }),
        ageCipher,
        storeOverride: store,
        notifications: notif.notifications,
        journalPath: join(root, "q.json"),
        blobsDir: join(root, "b"),
        autoResumeStatePath: join(root, "state.json"),
        enableFsWatch: false,
        now: laterNow,
      });

      const poll1 = await rogRuntime.pollPeerCapsules(mockPaseo1);
      assert.equal(poll1.actions.length, 1);
      assert.equal(poll1.actions[0].outcome, "restored");
      assert.equal(agentCreateCount, 1);
      assert.equal(appendedCards.length, 1);
      // Re-poll must NOT create a duplicate agent.
      const poll1Again = await rogRuntime.pollPeerCapsules(mockPaseo1);
      assert.equal(poll1Again.actions.length, 0);
      assert.equal(agentCreateCount, 1);

      // 2. Real git repo where mac pushed a newer base commit that rog has NOT fetched yet (hasBase === false)
      const originBare = join(root, "origin.git");
      const macRepo = join(root, "mac-repo");
      const rogRepo = join(root, "rog-repo");
      await mkdir(originBare, { recursive: true });
      await git(originBare, "init", "--bare", "-b", "main");
      await git(root, "clone", originBare, macRepo);
      await git(macRepo, "config", "user.name", "Test");
      await git(macRepo, "config", "user.email", "t@example.com");
      await writeFile(join(macRepo, "a.txt"), "v1\n");
      await git(macRepo, "add", ".");
      await git(macRepo, "commit", "-m", "init");
      await git(macRepo, "push", "-u", "origin", "main");

      // Clone rog BEFORE mac pushes v2
      await git(root, "clone", originBare, rogRepo);
      // Mac commits & pushes v2 so mac's baseSha is v2, which rog does NOT have locally
      await writeFile(join(macRepo, "a.txt"), "v2\n");
      await git(macRepo, "add", ".");
      await git(macRepo, "commit", "-m", "v2");
      await git(macRepo, "push", "origin", "main");
      await writeFile(join(macRepo, "a.txt"), "v3-dirty\n");

      const macRuntime = new CapsuleSyncRuntime({
        initialSettings: {
          ...DEFAULT_HOST_SETTINGS,
          enabled: true,
          hostId: "mac",
          backend: "local-dir",
          localDirPath: join(root, "store"),
          agePublicKey: TEST_AGE_RECIPIENT,
          trustedSigningKeys: trusted,
        },
        secretStore: new MemorySecretStore({
          manifestSigningKey: kpMac.privateKeyPem,
          ageIdentity: TEST_AGE_IDENTITY,
        }),
        ageCipher,
        storeOverride: store,
        journalPath: join(root, "mq.json"),
        blobsDir: join(root, "mb"),
        autoResumeStatePath: join(root, "mstate.json"),
        enableFsWatch: false,
      });

      const sessionId2 = randomUUID() as UUID;
      const macMockPaseo = {
        agents: {
          ref: () => ({
            refresh: async () => ({
              agent: {
                id: sessionId2,
                workspaceId: "ws-mac",
                parentAgentId: null,
                provider: "antigravity",
                cwd: macRepo,
                title: "Needs git fetch on rog",
                background: false,
                metadata: {},
              },
            }),
            timeline: {
              refetch: async () => ({
                entries: [
                  {
                    turnId: "t1",
                    timestamp: "2026-12-26T16:05:00.000Z",
                    item: { type: "user_message", text: "Updated a.txt to v3" },
                  },
                ],
              }),
            },
          }),
        },
      } as unknown as PaseoApi;

      const cap2 = await macRuntime.captureNow(sessionId2, macMockPaseo);
      assert.equal(cap2.scheduled, true);
      await macRuntime.tryDrainQueue({ force: true });

      const rogMockPaseo2 = {
        projects: { list: async () => ({ projects: [{ projectDisplayName: "Repo", projectRootPath: rogRepo }] }) },
        workspaces: { list: async () => ({ entries: [] }) },
        providers: {
          listAvailable: async () => ({ providers: [{ provider: "antigravity", available: true }] }),
          listModels: async () => ({ models: [{ id: "gemini-4-neon" }] }),
        },
        agents: {
          create: async () => {
            throw new Error("Should not create agent when base commit is missing");
          },
          ref: () => ({ timeline: { append: async () => ({ seq: 1, epoch: "e" }) } }),
        },
      } as unknown as PaseoApi;

      // The origin is unreachable, so the isolated fetch cannot supply the missing base either.
      await rename(originBare, join(root, "origin-offline.git"));
      const poll2 = await rogRuntime.pollPeerCapsules(rogMockPaseo2);
      assert.equal(poll2.actions.length, 1);
      assert.equal(poll2.actions[0].outcome, "skipped_blocked");
      assert.equal(poll2.actions[0].notificationStatus, "sent");
      const lastNotif = notif.sent[notif.sent.length - 1];
      assert.deepEqual(lastNotif.open, { type: "screen", screenId: "resume", params: { host: "mac" } });

      // Subsequent poll must NOT retry-loop or spam notifications!
      const poll2Again = await rogRuntime.pollPeerCapsules(rogMockPaseo2);
      assert.equal(poll2Again.actions.length, 0);

      await macRuntime.dispose();
      await rogRuntime.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
