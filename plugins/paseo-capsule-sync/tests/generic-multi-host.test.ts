import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { PluginNotifications, PluginNotificationSendInput } from "@getpaseo/plugin/server";
import { registerCommandCenterItems, registerSlashCommands } from "../client/commands";
import {
  HOST_ID_PATTERN,
  hostIdSchema,
  manifestStorageKey,
  parseManifestStorageKey,
  sanitizeHostId,
  storageKeySchema,
  type CapsuleManifest,
  type ConversationCapsule,
  type HostId,
  type Timestamp,
  type UnsignedCapsuleManifest,
  type UUID,
} from "../shared/schemas";
import {
  DEFAULT_HOST_SETTINGS,
  hostSettingsSchema,
  migrateHostSettings,
  settingsDef,
} from "../shared/settings";
import { defaultProcessRunner, type ProcessRunner } from "../server/process";
import { executeCapturePipeline } from "../server/capture";
import { CapsuleSyncRuntime } from "../server/runtime";
import { AgeCipher } from "../server/security/age";
import { MemorySecretStore } from "../server/security/secrets";
import {
  computeRecipientId,
  generateSigningKeyPair,
  sha256Hex,
  signManifest,
} from "../server/security/signatures";
import { BillingCircuitBreaker } from "../server/storage/circuit-breaker";
import { LocalDirSnapshotStore } from "../server/storage/local-dir";
import { PersistentUploadQueue } from "../server/storage/queue";
import { RevisionAncestryTracker } from "../server/storage/revisions";
import type { SnapshotStore } from "../server/storage/store";

const TEST_AGE_RECIPIENT = "age1" + "q".repeat(58);
const TEST_AGE_IDENTITY = "AGE-SECRET-KEY-1" + "Q".repeat(58);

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

async function publishSignedCapsule(params: {
  store: SnapshotStore;
  ageCipher: AgeCipher;
  privateKeyPem: string;
  sessionId: UUID;
  sourceHost: HostId;
  parentRev: string | null;
  generation: number;
  capturedAt: Timestamp;
  title: string;
  sourceOS?: "darwin" | "win32" | "linux";
  sourceShell?: "zsh" | "powershell" | "bash" | "sh";
}): Promise<CapsuleManifest> {
  const capsule: ConversationCapsule = {
    version: 1,
    sessionId: params.sessionId,
    sourceHost: params.sourceHost,
    sourceOS: params.sourceOS ?? "darwin",
    sourceShell: params.sourceShell ?? "zsh",
    capturedAt: params.capturedAt,
    cwd: "${WORKSPACE_ROOT}",
    title: params.title,
    objective: `Continue ${params.title}`,
    summary: `Summary from ${params.sourceHost}`,
    recentEntries: [
      {
        role: "user",
        turnId: "t1",
        text: `Work on ${params.title} from ${params.sourceHost}`,
        at: params.capturedAt,
      },
    ],
    pendingItems: [],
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

describe("Generic Multi-Host Support & Migration", () => {
  it("validates arbitrary lowercase host IDs, sanitizes hostnames, and parses generic manifest keys", () => {
    assert.equal(hostIdSchema.parse("work-laptop"), "work-laptop");
    assert.equal(hostIdSchema.parse("  Home_Desktop.01 "), "home_desktop.01");
    assert.equal(hostIdSchema.parse("rog"), "rog");
    assert.equal(hostIdSchema.parse("mac"), "mac");

    assert.equal(hostIdSchema.safeParse("").success, false);
    assert.equal(hostIdSchema.safeParse("-leading-dash").success, false);
    assert.equal(hostIdSchema.safeParse("has spaces").success, false);
    assert.equal(hostIdSchema.safeParse("a/b").success, false);
    assert.equal(hostIdSchema.safeParse("a".repeat(65)).success, false);

    assert.equal(sanitizeHostId("My MacBook Pro.local"), "my-macbook-pro.local");
    assert.equal(sanitizeHostId("  WORK_DESKTOP-02!  "), "work_desktop-02");
    assert.equal(sanitizeHostId("---"), "my-device");
    assert.equal(sanitizeHostId(""), "my-device");
    assert.match(sanitizeHostId("A".repeat(80)), HOST_ID_PATTERN);

    const sid = randomUUID() as UUID;
    const key = manifestStorageKey("work-laptop", sid);
    assert.equal(key, `manifests/work-laptop/${sid}.json`);
    assert.equal(storageKeySchema.safeParse(key).success, true);
    assert.deepEqual(parseManifestStorageKey(key), { hostId: "work-laptop", sessionId: sid });
    assert.equal(parseManifestStorageKey(`manifests/../${sid}.json`), null);
  });

  it("migrates v1 saved settings ({ mac: null, rog: '...' }) to v2 automatically without invalidation", async () => {
    const kpRog = generateSigningKeyPair();
    const kpLaptop = generateSigningKeyPair();

    assert.equal(settingsDef.version, 2);
    assert.equal(typeof settingsDef.migrate, "function");

    const v1Saved = {
      enabled: true,
      hostId: "rog",
      backend: "r2",
      r2Endpoint: "https://example.r2.cloudflarestorage.com",
      r2Bucket: "paseo-capsules",
      r2Region: "auto",
      r2Prefix: "paseo-capsule-sync/v1",
      localDirPath: "",
      agePublicKey: TEST_AGE_RECIPIENT,
      trustedSigningKeys: {
        mac: null,
        rog: kpRog.publicKeyBase64Url,
      },
      repoRootMap: {},
      restoreRoot: "",
      resumeProvider: null,
      captureCode: true,
      captureUntracked: true,
      autoRestoreOnWake: true,
      notifyOnPeerCapsule: true,
      peerPollIntervalSec: 120,
      activeIntervalSec: 15,
      debounceSec: 3,
      maxDailyPuts: 4096,
      maxBlobBytes: 10_000_000,
      maxQueueBytes: 268_435_456,
      maxContextBytes: 16_384,
    };

    // Migration via settingsDef.migrate (Paseo daemon upgrade path)
    const migratedRaw = await settingsDef.migrate!(v1Saved, 1);
    const migrated = hostSettingsSchema.parse(migratedRaw);
    assert.equal(migrated.hostId, "rog");
    assert.deepEqual(migrated.trustedSigningKeys, { rog: kpRog.publicKeyBase64Url });

    // Direct schema parse also strips null and empty-string entries safely
    const directParsed = hostSettingsSchema.parse({
      hostId: "ROG",
      trustedSigningKeys: {
        mac: null,
        rog: kpRog.publicKeyBase64Url,
        "work-laptop": `  ${kpLaptop.publicKeyBase64Url}  `,
        unused: "",
      },
    });
    assert.equal(directParsed.hostId, "rog");
    assert.deepEqual(directParsed.trustedSigningKeys, {
      rog: kpRog.publicKeyBase64Url,
      "work-laptop": kpLaptop.publicKeyBase64Url,
    });

    // Helper export behaves identically
    const migratedHelper = migrateHostSettings(v1Saved, 1) as { trustedSigningKeys: Record<string, string> };
    assert.deepEqual(migratedHelper.trustedSigningKeys, { rog: kpRog.publicKeyBase64Url });

    // Rejects malformed keys and invalid host IDs cleanly
    assert.equal(
      hostSettingsSchema.safeParse({
        trustedSigningKeys: { "work-laptop": "not-a-valid-key" },
      }).success,
      false,
    );
    assert.equal(
      hostSettingsSchema.safeParse({
        trustedSigningKeys: { "BAD HOST!": kpLaptop.publicKeyBase64Url },
      }).success,
      false,
    );
  });

  it("supports 3 custom hosts ('work-laptop', 'home-desktop', 'studio-box') for linear handoff, divergence, and auto-resume", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-3host-"));
    try {
      const storeDir = join(root, "store");
      const store = new LocalDirSnapshotStore({ directory: storeDir });
      const ageCipher = createMockAgeCipher();

      const kpLaptop = generateSigningKeyPair();
      const kpDesktop = generateSigningKeyPair();
      const kpStudio = generateSigningKeyPair();
      const trustedKeys = {
        "work-laptop": kpLaptop.publicKeyBase64Url,
        "home-desktop": kpDesktop.publicKeyBase64Url,
        "studio-box": kpStudio.publicKeyBase64Url,
      };

      // Session 1: clean 3-host linear chain: work-laptop (gen 1) -> home-desktop (gen 2) -> studio-box (gen 3)
      const linearSession = randomUUID() as UUID;
      const lin1 = await publishSignedCapsule({
        store,
        ageCipher,
        privateKeyPem: kpLaptop.privateKeyPem,
        sessionId: linearSession,
        sourceHost: "work-laptop",
        parentRev: null,
        generation: 1,
        capturedAt: "2026-12-26T10:00:00.000Z",
        title: "Three-host linear task",
        sourceOS: "darwin",
        sourceShell: "zsh",
      });
      const lin2 = await publishSignedCapsule({
        store,
        ageCipher,
        privateKeyPem: kpDesktop.privateKeyPem,
        sessionId: linearSession,
        sourceHost: "home-desktop",
        parentRev: lin1.rev,
        generation: 2,
        capturedAt: "2026-12-26T10:10:00.000Z",
        title: "Three-host linear task",
        sourceOS: "win32",
        sourceShell: "powershell",
      });
      const lin3 = await publishSignedCapsule({
        store,
        ageCipher,
        privateKeyPem: kpStudio.privateKeyPem,
        sessionId: linearSession,
        sourceHost: "studio-box",
        parentRev: lin2.rev,
        generation: 3,
        capturedAt: "2026-12-26T10:20:00.000Z",
        title: "Three-host linear task",
        sourceOS: "linux",
        sourceShell: "bash",
      });

      // Session 2: 3-host divergence: work-laptop (gen 1) -> home-desktop (gen 2a) AND studio-box (gen 2b)
      const forkedSession = randomUUID() as UUID;
      const forkBase = await publishSignedCapsule({
        store,
        ageCipher,
        privateKeyPem: kpLaptop.privateKeyPem,
        sessionId: forkedSession,
        sourceHost: "work-laptop",
        parentRev: null,
        generation: 1,
        capturedAt: "2026-12-26T11:00:00.000Z",
        title: "Three-host fork",
      });
      const forkDesktop = await publishSignedCapsule({
        store,
        ageCipher,
        privateKeyPem: kpDesktop.privateKeyPem,
        sessionId: forkedSession,
        sourceHost: "home-desktop",
        parentRev: forkBase.rev,
        generation: 2,
        capturedAt: "2026-12-26T11:05:00.000Z",
        title: "Three-host fork (desktop branch)",
      });
      const forkStudio = await publishSignedCapsule({
        store,
        ageCipher,
        privateKeyPem: kpStudio.privateKeyPem,
        sessionId: forkedSession,
        sourceHost: "studio-box",
        parentRev: forkBase.rev,
        generation: 2,
        capturedAt: "2026-12-26T11:06:00.000Z",
        title: "Three-host fork (studio branch)",
      });

      const sentNotifications: PluginNotificationSendInput[] = [];
      const notifications: PluginNotifications = {
        async send(input) {
          sentNotifications.push(input);
          return { status: "sent", notificationId: `n-${sentNotifications.length}` };
        },
      };

      const desktopRuntime = new CapsuleSyncRuntime({
        initialSettings: {
          ...DEFAULT_HOST_SETTINGS,
          enabled: true,
          hostId: "home-desktop",
          backend: "local-dir",
          localDirPath: storeDir,
          agePublicKey: TEST_AGE_RECIPIENT,
          trustedSigningKeys: trustedKeys,
          autoRestoreOnWake: true,
          notifyOnPeerCapsule: true,
        },
        secretStore: new MemorySecretStore({
          manifestSigningKey: kpDesktop.privateKeyPem,
          ageIdentity: TEST_AGE_IDENTITY,
        }),
        ageCipher,
        storeOverride: store,
        notifications,
        journalPath: join(root, "desktop-queue.json"),
        blobsDir: join(root, "desktop-blobs"),
        autoResumeStatePath: join(root, "desktop-auto-resume.json"),
        enableFsWatch: false,
      });

      const listed = await desktopRuntime.listCapsules({});
      assert.deepEqual(listed.knownHosts, ["home-desktop", "studio-box", "work-laptop"]);
      assert.equal(listed.items.length, 2);

      const linearItem = listed.items.find((i) => i.sessionId === linearSession);
      assert.ok(linearItem);
      assert.equal(linearItem.relation, "peer_ahead");
      assert.equal(linearItem.sourceHost, "studio-box");
      assert.equal(linearItem.rev, lin3.rev);
      assert.deepEqual(Object.keys(linearItem.headsByHost).sort(), [
        "home-desktop",
        "studio-box",
        "work-laptop",
      ]);

      const forkItem = listed.items.find((i) => i.sessionId === forkedSession);
      assert.ok(forkItem);
      assert.equal(forkItem.relation, "diverged");
      assert.equal(forkItem.badgeStatus, "diverged");
      assert.deepEqual(Object.keys(forkItem.headsByHost).sort(), [
        "home-desktop",
        "studio-box",
        "work-laptop",
      ]);
      assert.equal(forkItem.headsByHost["home-desktop"].rev, forkDesktop.rev);
      assert.equal(forkItem.headsByHost["studio-box"].rev, forkStudio.rev);

      // Host filtering works for any custom host ID while preserving knownHosts
      const filtered = await desktopRuntime.listCapsules({ hostFilter: "work-laptop" });
      assert.equal(filtered.items.length, 2);
      assert.deepEqual(filtered.knownHosts, ["home-desktop", "studio-box", "work-laptop"]);

      // Auto-resume on home-desktop restores linear peer_ahead from studio-box and notifies diverged fork
      const createdAgents: string[] = [];
      const mockPaseo = {
        providers: {
          listAvailable: async () => ({
            providers: [{ provider: "antigravity", available: true }],
          }),
          listModels: async () => ({ models: [{ id: "gemini-4-neon" }] }),
        },
        agents: {
          create: async (opts: { title?: string }) => {
            const id = `agent-${createdAgents.length + 1}`;
            createdAgents.push(`${id}:${opts.title ?? ""}`);
            return { id, workspaceId: "ws-desktop" };
          },
          ref: () => ({
            timeline: { append: async () => ({ seq: 1, epoch: "e1" }) },
          }),
        },
      } as unknown as PaseoApi;

      const poll = await desktopRuntime.pollPeerCapsules(mockPaseo);
      assert.equal(poll.skipped, false);
      assert.equal(poll.actions.length, 2);

      const restoredAction = poll.actions.find((a) => a.sessionId === linearSession);
      assert.equal(restoredAction?.outcome, "restored");
      assert.equal(restoredAction?.sourceHost, "studio-box");

      const divergedAction = poll.actions.find((a) => a.sessionId === forkedSession);
      assert.equal(divergedAction?.outcome, "notified_diverged");

      const divergedNotif = sentNotifications.find((n) => n.key?.startsWith("capsule-diverged:"));
      assert.ok(divergedNotif);
      assert.ok(divergedNotif.body.includes("home-desktop"));
      assert.ok(divergedNotif.body.includes("studio-box"));
      assert.equal(divergedNotif.body.includes("mac"), false);
      assert.equal(divergedNotif.body.includes("rog"), false);

      await desktopRuntime.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("registers zero sidebar header items in index.client.tsx and supports Command Center + generic /resume [host-id]", async () => {
    const indexClientSrc = await readFile(join(process.cwd(), "index.client.tsx"), "utf8");
    assert.equal(
      indexClientSrc.includes("addSidebarHeaderItem"),
      false,
      "index.client.tsx must not register sidebar header items",
    );
    assert.equal(
      indexClientSrc.includes("addSidebarItem"),
      false,
      "index.client.tsx must not register legacy sidebar items",
    );
    assert.equal(
      indexClientSrc.includes("./client/sidebar"),
      false,
      "index.client.tsx must not import client/sidebar",
    );
    assert.ok(indexClientSrc.includes("client.addScreen"));
    assert.ok(indexClientSrc.includes("registerCommandCenterItems"));
    assert.ok(indexClientSrc.includes("client.addSettingsScreen"));
    assert.ok(indexClientSrc.includes("registerSlashCommands"));
    assert.ok(indexClientSrc.includes("client.addTimelineRenderer"));

    const calls = {
      commandCenterItems: [] as Array<{
        id: string;
        context: string;
        onSelect: (ctx: { openScreen: (i: unknown) => void }) => void;
      }>,
      slashCommands: [] as Array<{
        name: string;
        argumentHint: string;
        onSubmit: (ctx: { args: string; openScreen: (i: unknown) => void }) => void;
      }>,
    };

    const mockClient = {
      addCommandCenterItem(c: {
        id: string;
        context: string;
        onSelect: (ctx: { openScreen: (i: unknown) => void }) => void;
      }) {
        calls.commandCenterItems.push(c);
        return () => {};
      },
      addSlashCommand(c: {
        name: string;
        argumentHint: string;
        onSubmit: (ctx: { args: string; openScreen: (i: unknown) => void }) => void;
      }) {
        calls.slashCommands.push(c);
        return () => {};
      },
    } as unknown as PluginClientContext;

    const stopCommandCenter = registerCommandCenterItems(mockClient);
    const stopSlash = registerSlashCommands(mockClient);

    assert.equal(calls.commandCenterItems.length, 1);
    assert.equal(calls.commandCenterItems[0].id, "open-capsule-sync");
    assert.equal(calls.commandCenterItems[0].context, "global");

    const openedScreens: unknown[] = [];
    calls.commandCenterItems[0].onSelect({
      openScreen: (input) => openedScreens.push(input),
    });
    assert.deepEqual(openedScreens[0], { screenId: "resume" });

    assert.deepEqual(
      calls.slashCommands.map((c) => c.name),
      ["resume", "capture"],
    );
    assert.equal(calls.slashCommands[0].argumentHint, "[host-id]");
    calls.slashCommands[0].onSubmit({
      args: "Work-Laptop",
      openScreen: (input) => openedScreens.push(input),
    });
    assert.deepEqual(openedScreens[1], {
      screenId: "resume",
      params: { host: "work-laptop" },
    });

    calls.slashCommands[0].onSubmit({
      args: "",
      openScreen: (input) => openedScreens.push(input),
    });
    assert.deepEqual(openedScreens[2], { screenId: "resume", params: {} });

    stopSlash();
    stopCommandCenter();
  });

  it("supports custom --host slugs in setup-secrets.mjs --status and rejects invalid host IDs", async () => {
    const okRes = await defaultProcessRunner.run(
      process.execPath,
      [join(process.cwd(), "scripts", "setup-secrets.mjs"), "--host", "Work-Laptop", "--status"],
      { timeoutMs: 15_000 },
    );
    assert.equal(okRes.exitCode, 0, okRes.stderr.toString("utf8"));
    const parsed = JSON.parse(okRes.stdout.toString("utf8")) as { hostId: string };
    assert.equal(parsed.hostId, "work-laptop");

    const badRes = await defaultProcessRunner.run(
      process.execPath,
      [join(process.cwd(), "scripts", "setup-secrets.mjs"), "--host", "BAD HOST!", "--status"],
      { timeoutMs: 15_000 },
    );
    assert.notEqual(badRes.exitCode, 0);
  });

  it("meets English-only public release & Paseo registry metadata standards", async () => {
    const pluginRoot = process.cwd();

    // Deleted legacy files must stay gone
    assert.equal(
      await access(join(pluginRoot, "OVERVIEW.zh-CN.md")).then(() => true, () => false),
      false,
    );
    assert.equal(
      await access(join(pluginRoot, "client", "sidebar.tsx")).then(() => true, () => false),
      false,
    );

    // paseo-plugin.json has no translations key
    const manifest = JSON.parse(await readFile(join(pluginRoot, "paseo-plugin.json"), "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal("translations" in manifest, false);

    // OVERVIEW.md has zero forbidden registry strings or hardcoded mac/rog device IDs
    const overview = await readFile(join(pluginRoot, "OVERVIEW.md"), "utf8");
    assert.equal(overview.includes("paseo plugin add"), false);
    assert.equal(overview.includes("npm install"), false);
    assert.equal(/\bnpm i\b/.test(overview), false);
    assert.equal(overview.includes("\u2014"), false, "OVERVIEW.md must not contain em dashes");
    assert.equal(/\bmac\b/.test(overview), false, "OVERVIEW.md must not reference hardcoded 'mac'");
    assert.equal(/\brog\b/i.test(overview), false, "OVERVIEW.md must not reference hardcoded 'rog'");
  });

  it("skips unchanged captures and coalesces same-session offline queue entries without dangling parentRev", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-coalesce-"));
    try {
      const kp = generateSigningKeyPair();
      const store = new LocalDirSnapshotStore({ directory: join(root, "store") });
      const ageCipher = createMockAgeCipher();
      const breaker = new BillingCircuitBreaker({ maxDailyPuts: 100 });
      const queue = new PersistentUploadQueue({
        journalPath: join(root, "queue.json"),
        blobsDir: join(root, "blobs"),
        breaker,
      });
      const secretStore = new MemorySecretStore({
        manifestSigningKey: kp.privateKeyPem,
        ageIdentity: TEST_AGE_IDENTITY,
      });
      const settings = {
        ...DEFAULT_HOST_SETTINGS,
        enabled: true,
        hostId: "work-laptop",
        backend: "local-dir" as const,
        localDirPath: join(root, "store"),
        agePublicKey: TEST_AGE_RECIPIENT,
        trustedSigningKeys: { "work-laptop": kp.publicKeyBase64Url },
        captureCode: false,
      };
      const sessionId = randomUUID() as UUID;
      const deps = { settings, secretStore, ageCipher, breaker, queue };

      // 1. Initial capture and drain so we have an acknowledged head on remote storage
      const first = await executeCapturePipeline(deps, {
        sessionId,
        agentId: "agent-1",
        cwd: root,
        agentTitle: "Queue Coalesce Test",
        state: "active",
        activeTurnId: "t1",
        interrupted: false,
        parentRev: null,
        generation: 1,
        coalescePending: true,
        timelineEntriesOverride: [
          {
            turnId: "t1",
            timestamp: "2026-12-26T10:00:00.000Z",
            item: { type: "user_message", text: "Step 1" },
          },
        ],
      });
      assert.equal(first.queued, true);
      assert.equal(first.skippedUnchanged, false);
      assert.equal(queue.getStatus().depth, 1);

      const tracker = new RevisionAncestryTracker();
      await queue.drain(store, {
        ancestry: tracker,
        trustedKeys: { "work-laptop": kp.publicKeyBase64Url },
      });
      assert.equal(queue.getStatus().depth, 0);
      const ackHead = queue.getStableParentHead("work-laptop", sessionId);
      assert.ok(ackHead);
      assert.equal(ackHead.rev, first.manifest.rev);
      assert.equal(ackHead.generation, 1);

      // 2. Identical second capture while active MUST skip without enqueueing
      const unchanged = await executeCapturePipeline(deps, {
        sessionId,
        agentId: "agent-1",
        cwd: root,
        agentTitle: "Queue Coalesce Test",
        state: "active",
        activeTurnId: "t1",
        interrupted: false,
        parentRev: ackHead.rev,
        generation: ackHead.generation + 1,
        previousManifest: first.manifest,
        coalescePending: true,
        timelineEntriesOverride: [
          {
            turnId: "t1",
            timestamp: "2026-12-26T10:00:00.000Z",
            item: { type: "user_message", text: "Step 1" },
          },
        ],
      });
      assert.equal(unchanged.skippedUnchanged, true);
      assert.equal(unchanged.queued, false);
      assert.equal(unchanged.manifest.rev, first.manifest.rev);
      assert.equal(queue.getStatus().depth, 0);

      // 3. Three distinct offline captures while disconnected MUST coalesce to 1 pending entry
      //    anchored to the stable acknowledged head (no dangling parentRev!)
      const offline1 = await executeCapturePipeline(deps, {
        sessionId,
        agentId: "agent-1",
        cwd: root,
        agentTitle: "Queue Coalesce Test",
        state: "active",
        activeTurnId: "t2",
        interrupted: false,
        parentRev: ackHead.rev,
        generation: ackHead.generation + 1,
        previousManifest: first.manifest,
        coalescePending: true,
        timelineEntriesOverride: [
          {
            turnId: "t2",
            timestamp: "2026-12-26T10:01:00.000Z",
            item: { type: "user_message", text: "Offline edit A" },
          },
        ],
      });
      assert.equal(offline1.queued, true);
      assert.equal(queue.getStatus().depth, 1);

      const stableAfter1 = queue.getStableParentHead("work-laptop", sessionId);
      assert.equal(stableAfter1?.rev, first.manifest.rev);

      const offline2 = await executeCapturePipeline(deps, {
        sessionId,
        agentId: "agent-1",
        cwd: root,
        agentTitle: "Queue Coalesce Test",
        state: "active",
        activeTurnId: "t2",
        interrupted: false,
        parentRev: stableAfter1?.rev ?? null,
        generation: (stableAfter1?.generation ?? 0) + 1,
        previousManifest: offline1.manifest,
        coalescePending: true,
        timelineEntriesOverride: [
          {
            turnId: "t2",
            timestamp: "2026-12-26T10:02:00.000Z",
            item: { type: "user_message", text: "Offline edit B" },
          },
        ],
      });
      assert.equal(offline2.queued, true);
      assert.equal(queue.getStatus().depth, 1);

      const offline3 = await executeCapturePipeline(deps, {
        sessionId,
        agentId: "agent-1",
        cwd: root,
        agentTitle: "Queue Coalesce Test",
        state: "completed",
        activeTurnId: null,
        interrupted: false,
        parentRev: stableAfter1?.rev ?? null,
        generation: (stableAfter1?.generation ?? 0) + 1,
        previousManifest: offline2.manifest,
        coalescePending: true,
        timelineEntriesOverride: [
          {
            turnId: "t2",
            timestamp: "2026-12-26T10:03:00.000Z",
            item: { type: "user_message", text: "Offline edit C" },
          },
        ],
      });
      assert.equal(offline3.queued, true);
      assert.equal(queue.getStatus().depth, 1);
      assert.equal(offline3.manifest.parentRev, first.manifest.rev);
      assert.equal(offline3.manifest.generation, 2);

      // 4. Reconnect and drain: single coalesced entry uploads cleanly and advances remote manifest
      const drainRes = await queue.drain(store, {
        ancestry: tracker,
        trustedKeys: { "work-laptop": kp.publicKeyBase64Url },
      });
      assert.equal(drainRes.published, 1);
      assert.equal(drainRes.remaining, 0);
      assert.equal(drainRes.lastError, null);
      assert.equal(queue.getStatus().depth, 0);

      const remoteHead = await store.getManifest("work-laptop", sessionId);
      assert.ok(remoteHead);
      assert.equal(remoteHead.manifest.rev, offline3.manifest.rev);
      assert.equal(remoteHead.manifest.parentRev, first.manifest.rev);

      // 5. Force capture bypasses unchanged check when explicitly requested
      const forced = await executeCapturePipeline(deps, {
        sessionId,
        agentId: "agent-1",
        cwd: root,
        agentTitle: "Queue Coalesce Test",
        state: "completed",
        activeTurnId: null,
        interrupted: false,
        parentRev: offline3.manifest.rev,
        generation: offline3.manifest.generation + 1,
        previousManifest: offline3.manifest,
        force: true,
        coalescePending: true,
        timelineEntriesOverride: [
          {
            turnId: "t2",
            timestamp: "2026-12-26T10:03:00.000Z",
            item: { type: "user_message", text: "Offline edit C" },
          },
        ],
      });
      assert.equal(forced.queued, true);
      assert.equal(forced.skippedUnchanged, false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("extracts full age private key match from age-keygen output in setup-secrets.mjs", async () => {
    const setupSrc = await readFile(join(process.cwd(), "scripts", "setup-secrets.mjs"), "utf8");
    assert.equal(setupSrc.includes("privMatch[1]"), false, "must use privMatch[0] because regex has no capturing group");
    assert.ok(setupSrc.includes("privMatch[0]"));
  });
});
