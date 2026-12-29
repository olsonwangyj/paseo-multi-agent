import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contributeServer from "../index.server";
import * as rpcModule from "../shared/rpc";
import type { CapsuleManifest, HostId, UnsignedCapsuleManifest, UUID } from "../shared/schemas";
import { DEFAULT_HOST_SETTINGS, hostSettingsSchema, isAgePublicKey, type HostSettings } from "../shared/settings";
import { executeCapturePipeline } from "../server/capture";
import { runGit } from "../server/git/exec";
import { captureCodeSnapshot } from "../server/git/snapshot";
import type { ProcessRunner } from "../server/process";
import { CapsuleSyncRuntime } from "../server/runtime";
import { AgeCipher } from "../server/security/age";
import { REDACTION_MARKER, redactText } from "../server/security/redact";
import { MemorySecretStore } from "../server/security/secrets";
import { computeRecipientId, generateSigningKeyPair, sha256Hex, signManifest } from "../server/security/signatures";
import { BillingCircuitBreaker } from "../server/storage/circuit-breaker";
import { LocalDirSnapshotStore } from "../server/storage/local-dir";
import { PersistentUploadQueue } from "../server/storage/queue";
import { RevisionAncestryTracker } from "../server/storage/revisions";
import { parseListObjectsV2Xml, parseRetryAfterSec } from "../server/storage/s3";
import { InMemorySnapshotStore, type SnapshotStore, type WriteCondition } from "../server/storage/store";

const TEST_AGE_RECIPIENT = "age1" + "q".repeat(58);
const TEST_AGE_IDENTITY = "AGE-SECRET-KEY-1" + "Q".repeat(58);

function createMockAgeCipher(): { cipher: AgeCipher; encryptCalls: number } {
  const stats = { encryptCalls: 0 };
  const runner: ProcessRunner = {
    async run(_cmd, args, options = {}) {
      if (args[0] === "--version") {
        return { exitCode: 0, signal: null, stdout: Buffer.from("v1.2.0\n"), stderr: Buffer.alloc(0), timedOut: false };
      }
      if (args[0] === "--encrypt") {
        stats.encryptCalls += 1;
        const key = createHash("sha256").update(args[2]).digest();
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        const input = Buffer.isBuffer(options.stdin) ? options.stdin : Buffer.from(options.stdin ?? "");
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
          return { exitCode: 1, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.from("bad key"), timedOut: false };
        }
        const blob = await readFile(args[3]);
        const key = createHash("sha256").update(TEST_AGE_RECIPIENT).digest();
        const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(8, 20));
        decipher.setAuthTag(blob.subarray(20, 36));
        const dec = Buffer.concat([decipher.update(blob.subarray(36)), decipher.final()]);
        return { exitCode: 0, signal: null, stdout: dec, stderr: Buffer.alloc(0), timedOut: false };
      }
      return { exitCode: 1, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false };
    },
  };
  return {
    cipher: new AgeCipher({ runner }),
    get encryptCalls() {
      return stats.encryptCalls;
    },
  };
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await runGit(["-C", cwd, ...args]);
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString("utf8")}`);
  }
  return res.stdout.toString("utf8").trim();
}

function makeSigned(
  opts: {
    sessionId: UUID;
    sourceHost: HostId;
    parentRev: string | null;
    generation: number;
    payload: string;
  },
  privateKeyPem: string,
): { manifest: CapsuleManifest; convBytes: Uint8Array } {
  const convBytes = new Uint8Array(Buffer.from(opts.payload, "utf8"));
  const unsigned: UnsignedCapsuleManifest = {
    version: 1,
    sessionId: opts.sessionId,
    sourceHost: opts.sourceHost,
    parentRev: opts.parentRev,
    generation: opts.generation,
    capturedAt: `2026-12-25T18:00:0${opts.generation}.000Z`,
    state: "completed",
    codeStatus: "none",
    recipientId: computeRecipientId(TEST_AGE_RECIPIENT),
    conversation: { kind: "conversation", sha256: sha256Hex(convBytes), bytes: convBytes.byteLength },
    bundle: null,
  };
  return { manifest: signManifest(unsigned, privateKeyPem), convBytes };
}

describe("Review Regressions: Findings #1 - #7", () => {
  it("Finding #1: redacts underscore-prefixed env vars including 32/64-char hex Cloudflare R2 keys", () => {
    const r2Id = "0123456789abcdef0123456789abcdef"; // 32 hex
    const r2Secret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"; // 64 hex
    const awsSecret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    const dbPass = "correcthorsebatterystaple99";
    const ghToken = "0123456789abcdef1234567890abcdef";
    const apiToken = "tok_live_abcdefghijklmnop";

    const input = [
      `R2_ACCESS_KEY_ID=${r2Id}`,
      `R2_SECRET_ACCESS_KEY=${r2Secret}`,
      `AWS_SECRET_ACCESS_KEY="${awsSecret}"`,
      `DB_PASSWORD=${dbPass}`,
      `GITHUB_TOKEN=${ghToken}`,
      `API_TOKEN=${apiToken}`,
    ].join("\n");

    const res = redactText(input);
    assert.ok(res.redactionCount >= 6, `Expected >= 6 redactions, got ${res.redactionCount}`);
    for (const secret of [r2Id, r2Secret, awsSecret, dbPass, ghToken, apiToken]) {
      assert.ok(!res.text.includes(secret), `Secret value leaked: ${secret}`);
    }
    assert.ok(res.text.includes(`R2_ACCESS_KEY_ID=${REDACTION_MARKER}`));
    assert.ok(res.text.includes(`R2_SECRET_ACCESS_KEY=${REDACTION_MARKER}`));
  });

  it("Finding #2: produces zero unhandled rejections on missing secrets/age and zero leaked timers when disposed before init settles", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    const root = await mkdtemp(join(tmpdir(), "paseo-lifecycle-"));
    let runtime: CapsuleSyncRuntime | null = null;
    try {
      const missingAgeRunner: ProcessRunner = {
        async run() {
          return {
            exitCode: null,
            signal: null,
            stdout: Buffer.alloc(0),
            stderr: Buffer.alloc(0),
            timedOut: false,
            spawnErrorCode: "ENOENT",
          };
        },
      };
      runtime = new CapsuleSyncRuntime({
        initialSettings: {
          ...DEFAULT_HOST_SETTINGS,
          enabled: true,
          hostId: "rog",
          backend: "local-dir",
          localDirPath: join(root, "store"),
          agePublicKey: TEST_AGE_RECIPIENT,
        },
        secretStore: new MemorySecretStore(), // Missing manifestSigningKey!
        ageCipher: new AgeCipher({ runner: missingAgeRunner }),
        journalPath: join(root, "queue.json"),
        blobsDir: join(root, "blobs"),
        enableFsWatch: false,
      });

      const mockPaseo = {
        agents: {
          ref: () => ({
            timeline: { refetch: async () => ({ entries: [] }) },
          }),
        },
      } as unknown as PaseoApi;

      runtime.onTurnBefore(
        {
          id: "a1",
          workspaceId: "w1",
          parentAgentId: null,
          provider: "claude",
          cwd: root,
          title: "Test",
          background: false,
          metadata: {},
        },
        "t1",
        mockPaseo,
      );

      let status = await runtime.getStatus();
      for (let i = 0; i < 400 && status.lastError === null; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        status = await runtime.getStatus();
      }
      assert.ok(status.lastError !== null, "Expected sanitized runtime error recorded in status");
      await runtime.dispose();

      // Dispose BEFORE settingsHandle.read() resolves must NOT leak background drain timer!
      let resolveSettings!: (val: { status: "ready"; revision: string; values: HostSettings }) => void;
      const deferredRead = new Promise<{ status: "ready"; revision: string; values: HostSettings }>(
        (resolve) => {
          resolveSettings = resolve;
        },
      );
      const fakeServer = {
        registerSettings: () => ({
          read: () => deferredRead,
          subscribe: () => () => {},
        }),
        addHook: () => () => {},
        handle: () => {},
      } as unknown as PluginServerContext;

      const cleanup = contributeServer(fakeServer);
      await cleanup();
      // Now settle settings read AFTER cleanup.
      resolveSettings({ status: "ready", revision: "1", values: DEFAULT_HOST_SETTINGS });
      await new Promise((r) => setTimeout(r, 30));

      // Also verify runtime.startBackgroundDrain() after dispose() creates zero timers.
      const r2 = new CapsuleSyncRuntime({
        journalPath: join(root, "q2.json"),
        blobsDir: join(root, "b2"),
        enableFsWatch: false,
      });
      await r2.dispose();
      r2.startBackgroundDrain();
      assert.equal(r2.hasActiveDrainTimer(), false);

      assert.equal(unhandled.length, 0, `Unhandled rejections occurred: ${String(unhandled[0])}`);
    } finally {
      await runtime?.dispose();
      process.off("unhandledRejection", onUnhandled);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("Finding #3: does not falsely exclude clean unmodified committed secrets.ts with Windows CRLF", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-crlf-"));
    const originDir = join(root, "origin.git");
    const repoDir = join(root, "repo");
    try {
      await runGit(["init", "--bare", originDir]);
      await runGit(["clone", originDir, repoDir]);
      await git(repoDir, "config", "user.name", "Dev");
      await git(repoDir, "config", "user.email", "dev@example.test");
      await git(repoDir, "config", "core.autocrlf", "true");

      await mkdir(join(repoDir, "src"), { recursive: true });
      await writeFile(join(repoDir, "src", "secrets.ts"), "export const kind = 'ok';\r\n", "utf8");
      await writeFile(join(repoDir, "src", "app.ts"), "export const v = 1;\r\n", "utf8");
      await git(repoDir, "add", ".");
      await git(repoDir, "commit", "-m", "chore: baseline with secrets.ts");
      const branch = await git(repoDir, "symbolic-ref", "--short", "HEAD");
      await git(repoDir, "push", "-u", "origin", branch);

      // Modify ONLY app.ts; leave src/secrets.ts clean & unmodified on disk with CRLF!
      await writeFile(join(repoDir, "src", "app.ts"), "export const v = 2;\r\n", "utf8");

      const cap = await captureCodeSnapshot(repoDir);
      assert.equal(cap.status, "captured");
      assert.equal(cap.meta.coverage, "exact", "Clean committed secrets.ts must NOT mark capture filtered");
      assert.equal(cap.meta.excluded.denied, 0);
      assert.equal(cap.meta.excluded.oversized, 0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("Finding #4: enforces single-flight drain() and resolves 412 ancestor vs non-retryable true divergence", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-queue-conc-"));
    try {
      const kpMac = generateSigningKeyPair();
      const trusted = { mac: kpMac.publicKeyBase64Url, rog: null };
      const sessionId = randomUUID() as UUID;
      const r1 = makeSigned({ sessionId, sourceHost: "mac", parentRev: null, generation: 1, payload: "r1" }, kpMac.privateKeyPem);
      const r2 = makeSigned({ sessionId, sourceHost: "mac", parentRev: r1.manifest.rev, generation: 2, payload: "r2" }, kpMac.privateKeyPem);
      const r3 = makeSigned({ sessionId, sourceHost: "mac", parentRev: r2.manifest.rev, generation: 3, payload: "r3" }, kpMac.privateKeyPem);
      const r4Fork = makeSigned({ sessionId, sourceHost: "mac", parentRev: r1.manifest.rev, generation: 2, payload: "r4-fork" }, kpMac.privateKeyPem);

      // Part A: Single-flight drain() lock — two concurrent calls publish only ONCE.
      const baseStore = new InMemorySnapshotStore();
      let manifestPutCount = 0;
      const slowStore: SnapshotStore = {
        head: baseStore.head.bind(baseStore),
        get: baseStore.get.bind(baseStore),
        put: baseStore.put.bind(baseStore),
        list: baseStore.list.bind(baseStore),
        putBlob: baseStore.putBlob.bind(baseStore),
        getBlob: baseStore.getBlob.bind(baseStore),
        headBlob: baseStore.headBlob.bind(baseStore),
        putRevision: baseStore.putRevision.bind(baseStore),
        getRevision: baseStore.getRevision.bind(baseStore),
        getManifest: baseStore.getManifest.bind(baseStore),
        listManifests: baseStore.listManifests.bind(baseStore),
        putManifest: async (m: CapsuleManifest, cond: WriteCondition, signal?: AbortSignal) => {
          manifestPutCount += 1;
          await new Promise((r) => setTimeout(r, 40));
          return baseStore.putManifest(m, cond, signal);
        },
      };

      const breakerA = new BillingCircuitBreaker({ maxDailyPuts: 100 });
      const queueA = new PersistentUploadQueue({
        journalPath: join(dir, "qa.json"),
        blobsDir: join(dir, "ba"),
        breaker: breakerA,
      });
      await queueA.enqueue({ manifest: r1.manifest, conversationCiphertext: r1.convBytes, bundleCiphertext: null });

      const [d1, d2] = await Promise.all([queueA.drain(slowStore), queueA.drain(slowStore)]);
      assert.equal(manifestPutCount, 1, "Concurrent drain() calls must execute single-flight");
      assert.equal(d1.published, 1);
      assert.equal(d2.published, 1);

      // Part B: 412 conflict where remote is strict ancestor (remote=R1, queued=R3 whose parent is R2->R1).
      const storeB = new InMemorySnapshotStore();
      await storeB.putRevision(r1.manifest);
      await storeB.putRevision(r2.manifest);
      await storeB.putManifest(r1.manifest, { type: "create" });

      const ancestry = new RevisionAncestryTracker();
      const breakerB = new BillingCircuitBreaker({ maxDailyPuts: 100 });
      const queueB = new PersistentUploadQueue({
        journalPath: join(dir, "qb.json"),
        blobsDir: join(dir, "bb"),
        breaker: breakerB,
      });
      await queueB.enqueue({ manifest: r3.manifest, conversationCiphertext: r3.convBytes, bundleCiphertext: null });
      const resB = await queueB.drain(storeB, { ancestry, trustedKeys: trusted });
      assert.equal(resB.published, 1, "412 against strict ancestor R1 must recover cleanly");
      assert.equal((await storeB.getManifest("mac", sessionId))?.manifest.rev, r3.manifest.rev);

      // Part C: 412 conflict where remote is TRULY DIVERGED (remote=R4Fork, queued=R3).
      const storeC = new InMemorySnapshotStore();
      await storeC.putRevision(r1.manifest);
      await storeC.putRevision(r2.manifest);
      await storeC.putRevision(r4Fork.manifest);
      await storeC.putManifest(r4Fork.manifest, { type: "create" });

      const breakerC = new BillingCircuitBreaker({ maxDailyPuts: 100 });
      const queueC = new PersistentUploadQueue({
        journalPath: join(dir, "qc.json"),
        blobsDir: join(dir, "bc"),
        breaker: breakerC,
      });
      await queueC.enqueue({ manifest: r3.manifest, conversationCiphertext: r3.convBytes, bundleCiphertext: null });
      const resC1 = await queueC.drain(storeC, { ancestry, trustedKeys: trusted });
      assert.equal(resC1.published, 0);
      assert.equal(resC1.lastError?.code, "DIVERGED");
      assert.equal(queueC.getEntries()[0]?.blocked, true);

      const putsAfterFirst = breakerC.getBudgetSnapshot().putsReserved;
      const resC2 = await queueC.drain(storeC, { force: true, ancestry, trustedKeys: trusted });
      assert.equal(resC2.attempted, 0, "Blocked diverged entry must NOT loop forever burning PUTs");
      assert.equal(breakerC.getBudgetSnapshot().putsReserved, putsAfterFirst);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("Finding #5: avoids stale cachedCapsule.code mismatch when code blocked and recovers from pruned local blob cache", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-cap-int-"));
    const repoDir = join(root, "repo");
    const blobsDir = join(root, "blobs");
    try {
      await runGit(["init", repoDir]);
      await git(repoDir, "config", "user.name", "Dev");
      await git(repoDir, "config", "user.email", "dev@example.test");
      await writeFile(join(repoDir, "a.txt"), "hello\n", "utf8");
      await git(repoDir, "add", ".");
      await git(repoDir, "commit", "-m", "init");

      const kpMac = generateSigningKeyPair();
      const secretStore = new MemorySecretStore({ manifestSigningKey: kpMac.privateKeyPem });
      const ageMock = createMockAgeCipher();
      const breaker = new BillingCircuitBreaker({ maxDailyPuts: 100 });
      const queue = new PersistentUploadQueue({
        journalPath: join(root, "queue.json"),
        blobsDir,
        breaker,
      });
      const settings: HostSettings = {
        ...DEFAULT_HOST_SETTINGS,
        enabled: true,
        hostId: "mac",
        backend: "local-dir",
        localDirPath: join(root, "store"),
        agePublicKey: TEST_AGE_RECIPIENT,
        trustedSigningKeys: { mac: kpMac.publicKeyBase64Url },
      };
      const sessionId = randomUUID() as UUID;

      // Capture 1: normal capture with bundle.
      const out1 = await executeCapturePipeline(
        { settings, secretStore, ageCipher: ageMock.cipher, breaker, queue },
        {
          sessionId,
          agentId: "a1",
          cwd: repoDir,
          agentTitle: "Test",
          state: "active",
          activeTurnId: "t1",
          interrupted: false,
          parentRev: null,
          generation: 1,
          timelineEntriesOverride: [
            { turnId: "t1", timestamp: "2026-12-25T12:00:00.000Z", item: { type: "user_message", text: "Hi" } },
          ],
        },
      );
      assert.ok(out1.manifest.bundle !== null);
      assert.ok(out1.capsule.code !== null);

      // Capture 2: prune local blobsDir (simulating missing cached file) -> capture must re-encrypt cleanly!
      await rm(blobsDir, { recursive: true, force: true });
      const encryptBefore = ageMock.encryptCalls;
      const out2 = await executeCapturePipeline(
        { settings, secretStore, ageCipher: ageMock.cipher, breaker, queue },
        {
          sessionId,
          agentId: "a1",
          cwd: repoDir,
          agentTitle: "Test",
          state: "active",
          activeTurnId: "t1",
          interrupted: false,
          parentRev: out1.manifest.rev,
          generation: 2,
          timelineEntriesOverride: [
            { turnId: "t1", timestamp: "2026-12-25T12:00:00.000Z", item: { type: "user_message", text: "Hi" } },
          ],
        },
      );
      assert.ok(ageMock.encryptCalls > encryptBefore, "Must re-encrypt when local cached blob was pruned");
      assert.ok(out2.manifest.bundle !== null);

      // Drain so blobs are confirmed uploaded -> Capture 3 with identical content reuses BOTH bundle & conversation dedupe!
      const memStore = new InMemorySnapshotStore();
      // Remove out1 (whose blob we deleted above) by testing dedupe on a fresh queue drain of out2
      await queue.drain(memStore, { force: true });
      // Write back out1's missing blob or simply test out3 on out2's confirmed blobs:
      const encryptBeforeDedupe = ageMock.encryptCalls;
      const out3 = await executeCapturePipeline(
        { settings, secretStore, ageCipher: ageMock.cipher, breaker, queue },
        {
          sessionId,
          agentId: "a1",
          cwd: repoDir,
          agentTitle: "Test",
          state: "active",
          activeTurnId: "t1",
          interrupted: false,
          parentRev: out2.manifest.rev,
          generation: 3,
          timelineEntriesOverride: [
            { turnId: "t1", timestamp: "2026-12-25T12:00:00.000Z", item: { type: "user_message", text: "Hi" } },
          ],
        },
      );
      assert.equal(ageMock.encryptCalls, encryptBeforeDedupe, "Identical state must reuse deduped bundle & conversation refs");
      assert.equal(out3.manifest.conversation.sha256, out2.manifest.conversation.sha256);

      // Capture 4: lock index (so code capture is deferred/blocked) AND pass cachedCapsule with no timeline ->
      // capsule.code MUST be null (matching manifest.bundle === null) instead of stale cachedCapsule.code!
      await writeFile(join(repoDir, ".git", "index.lock"), "lock", "utf8");
      const out4 = await executeCapturePipeline(
        { settings, secretStore, ageCipher: ageMock.cipher, breaker, queue },
        {
          sessionId,
          agentId: "a1",
          cwd: repoDir,
          agentTitle: "Test",
          state: "interrupted",
          activeTurnId: null,
          interrupted: true,
          parentRev: out3.manifest.rev,
          generation: 4,
          cachedCapsule: out1.capsule,
        },
      );
      assert.equal(out4.manifest.bundle, null);
      assert.equal(out4.capsule.code, null);
      assert.equal(out4.capsule.codeBlockReason, "UNSTABLE_CAPTURE");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("Finding #6: removes secrets.set RPC and raw secret inputs from Settings UI", async () => {
    assert.equal("secretsSetRpc" in rpcModule, false, "secretsSetRpc must not exist");
    const settingsSrc = await readFile(join(process.cwd(), "client", "settings-screen.tsx"), "utf8");
    assert.equal(settingsSrc.includes("secureTextEntry"), false);
    assert.equal(settingsSrc.includes("secrets.set"), false);
    assert.ok(settingsSrc.includes("settings.reload"));
    assert.ok(settingsSrc.includes("settings.reset"));
  });

  it("Finding #7 & Medium polish: picks first available provider, fails cleanly & cleans up worktree if none available or create fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-provider-"));
    const originDir = join(root, "origin.git");
    const macRepo = join(root, "mac");
    const rogRepo = join(root, "rog");
    const storeDir = join(root, "store");
    const restoreRoot = join(root, "wt");

    try {
      await runGit(["init", "--bare", originDir]);
      await runGit(["clone", originDir, macRepo]);
      await git(macRepo, "config", "user.name", "Dev");
      await git(macRepo, "config", "user.email", "dev@example.test");
      await writeFile(join(macRepo, "f.txt"), "base\n", "utf8");
      await git(macRepo, "add", ".");
      await git(macRepo, "commit", "-m", "init");
      const branch = await git(macRepo, "symbolic-ref", "--short", "HEAD");
      await git(macRepo, "push", "-u", "origin", branch);
      await runGit(["clone", originDir, rogRepo]);
      await writeFile(join(macRepo, "f.txt"), "edited\n", "utf8");

      const kpMac = generateSigningKeyPair();
      const kpRog = generateSigningKeyPair();
      const trusted = { mac: kpMac.publicKeyBase64Url, rog: kpRog.publicKeyBase64Url };
      const store = new LocalDirSnapshotStore({ directory: storeDir });
      const ageMock = createMockAgeCipher();

      const macRuntime = new CapsuleSyncRuntime({
        initialSettings: {
          ...DEFAULT_HOST_SETTINGS,
          enabled: true,
          hostId: "mac",
          backend: "local-dir",
          localDirPath: storeDir,
          agePublicKey: TEST_AGE_RECIPIENT,
          trustedSigningKeys: trusted,
        },
        secretStore: new MemorySecretStore({ manifestSigningKey: kpMac.privateKeyPem }),
        ageCipher: ageMock.cipher,
        storeOverride: store,
        journalPath: join(root, "mq.json"),
        blobsDir: join(root, "mb"),
        enableFsWatch: false,
      });

      const cap = await macRuntime.captureNow("a1", {
        agents: {
          ref: () => ({
            refresh: async () => ({
              agent: { id: "a1", workspaceId: "w1", provider: "claude", cwd: macRepo, title: "T", background: false, metadata: {} },
            }),
            timeline: { refetch: async () => ({ entries: [] }) },
          }),
        },
      } as unknown as PaseoApi);
      await macRuntime.tryDrainQueue({ force: true });

      const rogRuntime = new CapsuleSyncRuntime({
        initialSettings: {
          ...DEFAULT_HOST_SETTINGS,
          enabled: true,
          hostId: "rog",
          backend: "local-dir",
          localDirPath: storeDir,
          agePublicKey: TEST_AGE_RECIPIENT,
          trustedSigningKeys: trusted,
          restoreRoot,
        },
        secretStore: new MemorySecretStore({
          manifestSigningKey: kpRog.privateKeyPem,
          ageIdentity: TEST_AGE_IDENTITY,
        }),
        ageCipher: ageMock.cipher,
        storeOverride: store,
        journalPath: join(root, "rq.json"),
        blobsDir: join(root, "rb"),
        enableFsWatch: false,
      });

      // Case A: providers[0].available = false, providers[1].available = true -> selects providers[1]!
      let selectedProvider: string | null = null;
      const resA = await rogRuntime.resumeCapsule(
        {
          sessionId: cap.sessionId!,
          rev: cap.rev!,
          sourceHost: "mac",
          operationId: randomUUID() as UUID,
          mode: "full",
          acknowledgeWarnings: true,
        },
        {
          projects: { list: async () => ({ projects: [{ projectDisplayName: "R", projectRootPath: rogRepo }] }) },
          workspaces: { list: async () => ({ entries: [] }) },
          providers: {
            listAvailable: async () => ({
              providers: [
                { provider: "broken-provider", available: false },
                { provider: "codex", available: true },
              ],
            }),
            listModels: async () => ({ models: [{ id: "gpt-5" }] }),
          },
          agents: {
            create: async (opts: { config: { provider: string } }) => {
              selectedProvider = opts.config.provider;
              return { id: "new-agent", workspaceId: "new-ws" };
            },
            ref: () => ({ timeline: { append: async () => ({ seq: 1, epoch: "e" }) } }),
          },
        } as unknown as PaseoApi,
      );
      assert.equal(resA.ok, true);
      assert.equal(selectedProvider, "codex/gpt-5");

      // Case B: no available provider -> returns AGENT_CREATE_FAILED and cleans up worktree!
      const wtCountBefore = (await git(rogRepo, "worktree", "list", "--porcelain"))
        .split(/\r?\n/)
        .filter((l) => l.startsWith("worktree ")).length;
      const resB = await rogRuntime.resumeCapsule(
        {
          sessionId: cap.sessionId!,
          rev: cap.rev!,
          sourceHost: "mac",
          operationId: randomUUID() as UUID,
          mode: "full",
          acknowledgeWarnings: true,
        },
        {
          projects: { list: async () => ({ projects: [{ projectDisplayName: "R", projectRootPath: rogRepo }] }) },
          workspaces: { list: async () => ({ entries: [] }) },
          providers: {
            listAvailable: async () => ({
              providers: [{ provider: "only-offline", available: false }],
            }),
          },
          agents: { create: async () => { throw new Error("should not be called"); } },
        } as unknown as PaseoApi,
      );
      assert.equal(resB.ok, false);
      assert.equal(resB.error?.code, "AGENT_CREATE_FAILED");
      const wtCountAfter = (await git(rogRepo, "worktree", "list", "--porcelain"))
        .split(/\r?\n/)
        .filter((l) => l.startsWith("worktree ")).length;
      assert.equal(wtCountAfter, wtCountBefore, "Orphaned worktree must be cleaned up on failure");

      // Also verify XML code-point clamping & Retry-After parser polish.
      const xmlOut = parseListObjectsV2Xml(
        "<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>&#99999999;ok</Key></Contents></ListBucketResult>",
      );
      assert.equal(xmlOut.keys[0], "&#99999999;ok");
      assert.equal(parseRetryAfterSec("45"), 45);
      assert.equal(parseRetryAfterSec("invalid"), undefined);

      // Verify clean access check helper doesn't leave stray dirs
      assert.equal(await access(restoreRoot).then(() => true, () => false), true);

      await macRuntime.dispose();
      await rogRuntime.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("supports age v1.4 post-quantum hybrid keys (age1pq1... and AGE-SECRET-KEY-PQ-1...)", () => {
    const pqPub = "age1pq1" + "q".repeat(1952);
    const pqPriv = "AGE-SECRET-KEY-PQ-1" + "Q".repeat(58);
    assert.equal(pqPub.length, 1959);
    assert.equal(pqPriv.length, 77);
    assert.equal(isAgePublicKey(pqPub), true);

    const parsed = hostSettingsSchema.parse({ agePublicKey: pqPub });
    assert.equal(parsed.agePublicKey, pqPub);

    const redacted = redactText(`pub=${pqPub}\npriv=${pqPriv}`);
    assert.ok(redacted.text.includes(pqPub), "PQ public key must not be falsely redacted");
    assert.ok(!redacted.text.includes(pqPriv), "PQ private key must be redacted");
    assert.ok(redacted.text.includes(REDACTION_MARKER));
    assert.ok(redacted.categories.includes("age_identity"));
  });

  it("registers unique client slash command names (no duplicate /resume across contexts)", async () => {
    const { registerSlashCommands } = await import("../client/commands");
    const seen = new Set<string>();
    const mockClient = {
      addSlashCommand(cmd: { name: string }) {
        assert.equal(seen.has(cmd.name), false, `Duplicate slash command registered: ${cmd.name}`);
        seen.add(cmd.name);
        return () => {};
      },
    };
    const cleanup = registerSlashCommands(mockClient as unknown as Parameters<typeof registerSlashCommands>[0]);
    assert.deepEqual([...seen].sort(), ["capture", "resume"]);
    cleanup();
  });
});
