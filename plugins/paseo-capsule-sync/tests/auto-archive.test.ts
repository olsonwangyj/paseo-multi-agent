import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import {
  SupersededAgentArchiver,
  type AutoArchiveDeps,
  type SyncedReference,
} from "../server/auto-archive";
import { captureCodeSnapshot } from "../server/git/snapshot";
import { META_SESSION_ID } from "../server/lineage";
import type { CapsuleSyncRuntime } from "../server/runtime";
import { sha256Hex } from "../server/security/signatures";
import type { CapsuleManifest, UUID } from "../shared/schemas";
import { createClones, FakeDaemon, type FakeAgent } from "./helpers";

const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const secondsAgo = (s: number) => new Date(NOW - s * 1000).toISOString();
const sessionId = randomUUID() as UUID;
const successor = { sessionId, rev: sha256Hex("successor") } as CapsuleManifest;

describe("Auto-archive guards", () => {
  let root: string;
  let repo: string;
  let daemon: FakeDaemon;
  let old: FakeAgent;
  let reference: SyncedReference;
  let closeHooks: boolean[];
  let sent: { key?: string; open?: unknown }[];
  let state: {
    superseded: boolean;
    descendant: boolean;
    unsent: boolean;
    turnActive: boolean;
    lastTurnEndedAtMs: number | null;
  };
  let archiver: SupersededAgentArchiver;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "paseo-archive-"));
    await mkdir(join(root, "plain"));
    [repo] = await createClones(root, "repo");
  });
  after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  beforeEach(() => {
    state = {
      superseded: true,
      descendant: true,
      unsent: false,
      turnActive: false,
      lastTurnEndedAtMs: NOW - 30_000,
    };
    reference = {
      rev: sha256Hex("old"),
      capturedAt: secondsAgo(30),
      code: null,
      restoredCopy: false,
    };
    sent = [];
    closeHooks = [];
    daemon = new FakeDaemon("srv");
    old = daemon.addAgent({
      cwd: join(root, "plain"),
      metadata: { [META_SESSION_ID]: sessionId },
      lastUserMessageAt: secondsAgo(30),
    });
    archiver = build();
    daemon.runtime = {
      onAgentArchive: () => closeHooks.push(archiver.isRetiring(old.id)),
      onAgentClose: () => closeHooks.push(archiver.isRetiring(old.id)),
    } as unknown as CapsuleSyncRuntime;
  });

  function build(overrides: Partial<AutoArchiveDeps> = {}): SupersededAgentArchiver {
    return new SupersededAgentArchiver({
      signal: new AbortController().signal,
      notifications: {
        send: async (input) => {
          sent.push(input as (typeof sent)[number]);
          return { status: "sent", notificationId: "n" };
        },
      },
      hasUnsentEntries: () => state.unsent,
      isSuperseded: () => state.superseded,
      getActivity: () => state,
      loadSyncedReference: async () => reference,
      isStrictDescendant: async () => state.descendant,
      captureSettings: () => ({ captureUntracked: true, maxBlobBytes: 10_000_000 }),
      withWorktreeLock: (_cwd, fn) => fn(),
      startedAtMs: NOW - 3_600_000,
      now: () => NOW,
      ...overrides,
    });
  }

  async function retire(): Promise<string> {
    const [listed] = await archiver.findSessionAgents(daemon.api, sessionId);
    const outcome = await archiver.retire(daemon.api, sessionId, listed, successor);
    assert.equal(outcome.archived, daemon.archiveCalls.length === 1);
    return outcome.archived ? "archived" : outcome.reason;
  }

  it("archives when all guards hold and suppresses captures until the close hook ran", async () => {
    assert.equal(await retire(), "archived");
    assert.deepEqual(daemon.hooks, [`archive:${old.id}`, `close:${old.id}`]);
    assert.deepEqual(closeHooks, [true, true], "still retiring in both hooks");
    assert.equal(archiver.isRetiring(old.id), true, "only the close handler releases it");
    assert.equal(sent.length, 0);
  });

  const blockers: [string, string, () => void][] = [
    ["the agent moved to its own session", "session_changed", () => (state.superseded = false)],
    ["the successor diverged", "not_strict_descendant", () => (state.descendant = false)],
    ["the agent is running", "not_idle", () => (old.status = "running")],
    ["the agent failed", "not_idle", () => (old.status = "error")],
    ["a turn is active in this process", "not_idle", () => (state.turnActive = true)],
    ["a permission is pending", "pending_work", () => old.pendingPermissions.push({})],
    ["a turn is about to start", "pending_work", () => (old.nextTurnPending = true)],
    ["a message is queued", "pending_work", () => old.queued.push({})],
    ["the agent wants attention", "pending_work", () => (old.requiresAttention = true)],
    ["background work is running", "pending_work", () => (old.waitingOn = 1)],
    [
      "the last message is 29 s old",
      "not_quiescent",
      () => (old.lastUserMessageAt = secondsAgo(29)),
    ],
    ["the last turn ended 29 s ago", "not_quiescent", () => (state.lastTurnEndedAtMs = NOW - 29_000)],
    ["a checkpoint is not uploaded", "unsent_checkpoints", () => (state.unsent = true)],
    [
      "its last message is newer than the last upload",
      "unsent_checkpoints",
      () => (reference.capturedAt = new Date(NOW - 30_001).toISOString()),
    ],
    [
      "the upload time is unreadable",
      "unsent_checkpoints",
      () => (reference.capturedAt = "not a time"),
    ],
    [
      "a restored copy got a message nobody observed",
      "unsent_checkpoints",
      () => (reference.restoredCopy = true),
    ],
  ];
  for (const [when, reason, arrange] of blockers) {
    it(`keeps the agent when ${when}`, async () => {
      arrange();
      assert.equal(await retire(), reason);
      assert.equal(archiver.isRetiring(old.id), false);
    });
  }

  it("archives agents without any message, whatever the upload time", async () => {
    old.lastUserMessageAt = null;
    reference.capturedAt = secondsAgo(3_600);
    assert.equal(await retire(), "archived");
  });

  it("keeps the agent when its last message time is unreadable", async () => {
    old.lastUserMessageAt = "not a time";
    assert.notEqual(await retire(), "archived");
  });

  it("finds unarchived children on later pages and ignores archived ones", async () => {
    for (let i = 0; i < 4; i += 1) daemon.addAgent({ cwd: root });
    const child = daemon.addAgent({
      cwd: root,
      background: true,
      labels: { "paseo.parent-agent-id": old.id },
    });
    assert.equal(await retire(), "has_children");
    child.archivedAt = secondsAgo(1);
    assert.equal(await retire(), "archived");
  });

  it("requires the working tree to equal the last uploaded snapshot and notifies once", async () => {
    const snapshot = await captureCodeSnapshot(repo, {
      captureUntracked: true,
      maxBlobBytes: 10_000_000,
    });
    assert.equal(snapshot.status, "captured");
    old.cwd = repo;
    assert.equal(await retire(), "unsynced_code", "code that was never captured counts as dirty");

    reference.code = snapshot.status === "captured" ? snapshot.meta : null;
    const extra = join(repo, "extra.ts");
    await writeFile(extra, "export {};\n", "utf8");
    assert.equal(await retire(), "unsynced_code");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].key, `capsule-archive-skipped:${old.id}`);
    assert.deepEqual(sent[0].open, { type: "agent", agentId: old.id });

    await rm(extra);
    assert.equal(await retire(), "archived");
  });

  it("reports a message that arrives during the archive call and does not resend it", async () => {
    daemon.onArchive = (agent) => (agent.lastUserMessageAt = secondsAgo(0));
    assert.equal(await retire(), "archived");
    assert.equal(sent.length, 1);
    assert.match(sent[0].key!, /^capsule-archive-race:/);
    assert.deepEqual(sent[0].open, { type: "agent", agentId: old.id });
  });

  it("keeps the agent when anything cannot be verified", async () => {
    archiver = build({ loadSyncedReference: async () => null });
    assert.equal(await retire(), "unverifiable");
    archiver = build({
      loadSyncedReference: async () => {
        throw new Error("offline");
      },
    });
    assert.equal(await retire(), "unverifiable");
  });

  it("waits out one quiet period when a restart hid the last turn's end", async () => {
    state.lastTurnEndedAtMs = null;
    const startedAtMs = Date.now();
    archiver = build({ startedAtMs, now: () => Date.now(), quiescenceMs: 200 });
    assert.equal(await retire(), "archived");
    assert.ok(Date.now() - startedAtMs >= 195);
  });
});
