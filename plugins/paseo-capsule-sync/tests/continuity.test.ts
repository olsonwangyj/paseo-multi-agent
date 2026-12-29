import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { buildConversationCapsule } from "../server/context";
import { selectParentHead } from "../server/lineage";
import { MemorySecretStore } from "../server/security/secrets";
import { sha256Hex } from "../server/security/signatures";
import type { SnapshotStore } from "../server/storage/store";
import { statusCapsuleRpc } from "../shared/rpc";
import { capsuleManifestSchema, type ConversationCapsule, type UUID } from "../shared/schemas";
import { sessionOf, settle, TestCluster, waitFor, type TestHost } from "./helpers";

describe("selectParentHead", () => {
  const local = { rev: sha256Hex("local"), generation: 3 };
  const at = (generation: number) => ({ rev: sha256Hex("restored"), generation });

  it("picks the restored head only when its generation is strictly newer", () => {
    assert.equal(selectParentHead(local, at(4))?.generation, 4);
    assert.equal(selectParentHead(local, at(3)), local);
    assert.equal(selectParentHead(local, at(2)), local);
    assert.equal(selectParentHead(null, at(1))?.generation, 1);
    assert.equal(selectParentHead(local, null), local);
    assert.equal(selectParentHead(null, null), null);
  });
});

describe("Session continuity across hosts", () => {
  let cluster: TestCluster;
  let cwd: string;

  beforeEach(async () => {
    cluster = await TestCluster.create("a", "b", "c");
    cwd = join(cluster.root, "plain-dir");
    await mkdir(cwd);
  });
  afterEach(() => cluster.dispose());

  async function startSession(host: TestHost, text = "Original goal: port the parser") {
    const agent = host.daemon.addAgent({ cwd });
    host.daemon.turn(agent, text, "Parser ported.");
    await waitFor(() => Boolean(agent.metadata["capsuleSync.sessionId"]), "session metadata");
    const sessionId = sessionOf(agent);
    const head = await cluster.published(host.id, sessionId, 1, "completed");
    return { agent, sessionId, head };
  }

  /** Continues the session on another host and publishes one completed turn there. */
  async function continueOn(host: TestHost, from: TestHost, sessionId: string, text: string) {
    const resumed = await cluster.resume(host, from.id, sessionId);
    host.daemon.turn(resumed.agent, text, `Done: ${text}`);
    const head = await cluster.published(
      host.id,
      sessionId,
      resumed.head.generation + 1,
      "completed",
    );
    return { ...resumed, head, source: resumed.head };
  }

  it("keeps an A -> B -> A handback linear by parenting on the newest generation", async () => {
    const a = cluster.start("a");
    const b = cluster.start("b");
    const first = await startSession(a);
    const second = await continueOn(b, a, first.sessionId, "Second hop");
    const third = await continueOn(a, b, first.sessionId, "Third hop");

    assert.ok(third.head.generation > second.head.generation);
    for (const host of [a, b]) {
      const { items } = await host.runtime.listCapsules({});
      assert.equal(items.length, 1);
      assert.equal(items[0].sourceHost, "a");
      assert.equal(items[0].relation, host === a ? "local_ahead" : "peer_ahead");
    }
  });

  it("persists the session ID and reuses it after an idle close and a restart", async () => {
    const a = cluster.start("a");
    const { agent, sessionId, head } = await startSession(a);
    a.daemon.close(agent);
    const closed = await cluster.published("a", sessionId, head.generation, "closed");

    a.daemon.turn(agent, "Same runtime", "ok");
    const reopened = await cluster.published(
      "a",
      sessionId,
      closed.generation + 1,
      "completed",
    );
    await a.runtime.dispose();

    const restarted = cluster.start("a", { daemon: a.daemon });
    restarted.daemon.turn(agent, "After restart", "ok");
    await cluster.published("a", sessionId, reopened.generation + 1, "completed");
    assert.equal(sessionOf(agent), sessionId);
    assert.equal((await restarted.runtime.listCapsules({})).items.length, 1);
  });

  it("does not mark an agent closed when it reopens while its closing capture runs", async () => {
    const a = cluster.start("a");
    const { agent, sessionId, head } = await startSession(a);
    const isClosed = () =>
      (a.runtime as unknown as { agents: Map<string, { closed: boolean }> }).agents.get(agent.id)
        ?.closed;

    a.daemon.close(agent);
    a.daemon.turn(agent, "Quick follow-up", "ok"); // Starts and ends before the close is captured.
    await cluster.published("a", sessionId, head.generation + 1, "completed");
    await settle();
    assert.equal(isClosed(), false);

    a.daemon.close(agent);
    await a.daemon.open(agent); // Reopened, but no turn yet.
    await settle();
    assert.equal(isClosed(), false);

    a.daemon.close(agent);
    await waitFor(() => isClosed() === true, "the undisturbed close to finish");
  });

  it("ignores background agents and child agents in every hook and in /capture", async () => {
    const a = cluster.start("a");
    const child = a.daemon.addAgent({ cwd, labels: { "paseo.parent-agent-id": "parent" } });
    const background = a.daemon.addAgent({ cwd, background: true });
    for (const agent of [child, background]) {
      a.daemon.turn(agent, "Helper work", "ok");
      a.daemon.close(agent);
      const captured = await a.runtime.captureNow(agent.id, a.daemon.api);
      assert.equal(captured.scheduled, false);
      assert.match(captured.message, /top-level/);
      assert.deepEqual(agent.metadata, {});
    }
    await settle();
    assert.equal((await a.runtime.listCapsules({})).items.length, 0);
  });

  it("never captures a restored agent before its first user turn", async () => {
    const a = cluster.start("a");
    const b = cluster.start("b");
    const { sessionId, head } = await startSession(a);
    const { agent } = await cluster.resume(b, "a", sessionId);
    assert.equal(agent.metadata["capsuleSync.awaitingFirstTurn"], true);

    b.daemon.close(agent);
    const manual = await b.runtime.captureNow(agent.id, b.daemon.api);
    assert.equal(manual.scheduled, false);
    await b.runtime.dispose();
    const restarted = cluster.start("b", { daemon: b.daemon });
    restarted.daemon.close(agent);
    await settle();
    assert.equal(await cluster.head("b", sessionId), null);
    assert.equal((await cluster.head("a", sessionId))?.rev, head.rev);

    restarted.daemon.turn(agent, "Now continue", "ok");
    const own = await cluster.published("b", sessionId, head.generation + 1, "completed");
    assert.ok(own.generation > head.generation);
    await waitFor(
      () => !("capsuleSync.awaitingFirstTurn" in agent.metadata),
      "the first-turn flag to clear",
    );
  });

  it("rebuilds the handoff context when a standby agent reopens before its first turn", async () => {
    const a = cluster.start("a");
    const b = cluster.start("b");
    const { sessionId } = await startSession(a);
    const { agent } = await cluster.resume(b, "a", sessionId);
    const original = agent.systemPrompts;
    assert.equal(original.length, 1);
    assert.match(original[0], /port the parser/);

    b.daemon.close(agent);
    assert.deepEqual(await b.daemon.open(agent), original, "cached context after an idle close");

    await b.runtime.dispose();
    const restarted = cluster.start("b", { daemon: b.daemon });
    const [rebuilt] = await restarted.daemon.open(agent);
    assert.match(rebuilt, /Paseo cross-machine handoff/);
    assert.match(rebuilt, /port the parser/);

    restarted.daemon.turn(agent, "First real message", "ok");
    assert.deepEqual(await restarted.daemon.open(agent), [], "history lives in the session now");
  });

  it("lets a standby agent open even when its context cannot be loaded", async () => {
    const a = cluster.start("a");
    const b = cluster.start("b");
    const { sessionId } = await startSession(a);
    const { agent } = await cluster.resume(b, "a", sessionId);
    await b.runtime.dispose();

    const broken = new Proxy({} as SnapshotStore, {
      get: () => async () => {
        throw new Error("offline");
      },
    });
    const restarted = cluster.start("b", { daemon: b.daemon, storeOverride: broken });
    assert.deepEqual(await restarted.daemon.open(agent), []);
  });

  it("carries A's context through A -> B -> C", async () => {
    const [a, b, c] = [cluster.start("a"), cluster.start("b"), cluster.start("c")];
    const { sessionId } = await startSession(a);
    await continueOn(b, a, sessionId, "Add fuzz tests");
    const { agent } = await cluster.resume(c, "b", sessionId);
    const [context] = agent.systemPrompts;
    assert.match(context, /port the parser/);
    assert.match(context, /Add fuzz tests/);

    const inspected = await cluster.decrypt(c, "b", sessionId);
    assert.match(inspected.summary, /Earlier context:\n- \[a /);
  });

  it("starts a separate session when the user continues a superseded agent", async () => {
    const a = cluster.start("a");
    const b = cluster.start("b");
    const first = await startSession(a);
    await continueOn(b, a, first.sessionId, "Second hop");
    first.agent.requiresAttention = true; // Keeps the auto-archiver away from this agent.
    const successor = await cluster.resume(a, "b", first.sessionId);
    const before = await cluster.head("a", first.sessionId);

    // Passive events and /capture on the stale agent must not touch the shared session.
    a.daemon.close(first.agent);
    const manual = await a.runtime.captureNow(first.agent.id, a.daemon.api);
    assert.equal(manual.scheduled, false);
    await settle();
    assert.equal((await cluster.head("a", first.sessionId))?.rev, before?.rev);

    a.daemon.turn(first.agent, "Different direction", "ok");
    await waitFor(() => sessionOf(first.agent) !== first.sessionId, "a new session ID");
    const forked = await cluster.published("a", sessionOf(first.agent), 1, "completed");
    let root = forked;
    while (root.parentRev) {
      root = (await cluster.store.getRevision(root.sessionId, root.parentRev))!;
    }
    assert.equal(root.generation, 1);
    assert.equal(sessionOf(successor.agent), first.sessionId);
    assert.equal((await cluster.head("a", first.sessionId))?.rev, before?.rev);
  });

  it("keeps a superseded agent contained after a restart", async () => {
    const a = cluster.start("a");
    const b = cluster.start("b");
    const first = await startSession(a);
    await continueOn(b, a, first.sessionId, "Second hop");
    first.agent.requiresAttention = true;
    await cluster.resume(a, "b", first.sessionId);
    await waitFor(
      () => Boolean(first.agent.metadata["capsuleSync.supersededBy"]),
      "the superseded marker",
    );
    await a.runtime.dispose();

    const restarted = cluster.start("a", { daemon: a.daemon });
    restarted.daemon.turn(first.agent, "Different direction", "ok");
    await waitFor(() => sessionOf(first.agent) !== first.sessionId, "a new session ID");
    await cluster.published("a", sessionOf(first.agent), 1, "completed");
  });

  it("does not fork a session with an idle close after a peer continued it", async () => {
    const a = cluster.start("a");
    const b = cluster.start("b");
    const first = await startSession(a);
    await continueOn(b, a, first.sessionId, "Second hop");
    await a.runtime.listCapsules({}); // A's regular poll has now seen B's newer head.
    a.daemon.close(first.agent);
    await settle();
    assert.equal((await cluster.head("a", first.sessionId))?.rev, first.head.rev);
    const { items } = await a.runtime.listCapsules({});
    assert.equal(items[0].relation, "peer_ahead");
  });

  it("chains a new capture onto an upload in progress instead of replacing it", async () => {
    let releaseUpload!: () => void;
    const gate = new Promise<void>((r) => (releaseUpload = r));
    let uploads = 0;
    const slowStore = new Proxy(cluster.store, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (typeof value !== "function") return value;
        if (key !== "putBlob") return value.bind(target);
        return async (...args: unknown[]) => {
          uploads += 1;
          if (uploads === 1) await gate;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    }) as unknown as SnapshotStore;
    const a = cluster.start("a", { storeOverride: slowStore });
    const agent = a.daemon.addAgent({ cwd });
    const first = await a.runtime.captureNow(agent.id, a.daemon.api);
    await waitFor(() => uploads === 1, "the first upload to start");
    agent.timeline.push({
      turnId: "t2",
      timestamp: new Date().toISOString(),
      item: { type: "user_message", text: "More work" },
    });
    const second = await a.runtime.captureNow(agent.id, a.daemon.api);
    releaseUpload();
    await waitFor(async () => {
      await a.runtime.tryDrainQueue({ force: true });
      return (await a.runtime.getStatus()).queueDepth === 0;
    }, "the queue to drain");

    const head = await cluster.head("a", second.sessionId!);
    assert.equal(head?.rev, second.rev);
    assert.equal(head?.parentRev, first.rev);
    assert.ok(await cluster.store.getRevision(first.sessionId!, first.rev!));
  });

  it("records the Paseo server ID when known and omits the key otherwise", async () => {
    const a = cluster.start("a");
    a.daemon.hostRows = [];
    const b = cluster.start("b"); // This daemon has no host directory.
    const known = await startSession(a);
    const unknown = await startSession(b);
    assert.equal(known.head.sourceServerId, "srv-a");
    assert.equal("sourceServerId" in unknown.head, false);
    assert.equal(capsuleManifestSchema.safeParse(known.head).success, true);
  });
});

describe("Inherited history bounds", () => {
  it("stays within every schema limit after many verbose hops", () => {
    let capsule: ConversationCapsule | null = null;
    for (let hop = 1; hop <= 12; hop += 1) {
      const at = new Date(Date.UTC(2026, 11, hop)).toISOString();
      capsule = buildConversationCapsule({
        sessionId: randomUUID() as UUID,
        sourceHost: `host-${hop}`,
        sourceOS: "linux",
        sourceShell: "bash",
        capturedAt: at,
        cwd: "/tmp/x",
        repoTopLevel: null,
        agentTitle: null,
        timelineEntries: Array.from({ length: 6 }, (_, i) => ({
          turnId: `t${i}`,
          timestamp: at,
          item: {
            type: i % 2 ? "assistant_message" : "user_message",
            text: `hop${hop} `.repeat(1_500),
          },
        })),
        activeTurnId: null,
        interrupted: false,
        code: null,
        codeBlockReason: null,
        inherited: capsule,
      });
    }
    assert.equal(capsule!.recentEntries.length <= 24, true);
    const hops = capsule!.summary.split("Earlier context:\n")[1].split("\n");
    assert.deepEqual(
      hops.map((line) => /\[(host-\d+) /.exec(line)?.[1]),
      ["host-1", "host-9", "host-10", "host-11"],
    );
    assert.match(capsule!.summary, /Latest request: hop12/);
    assert.match(capsule!.recentEntries.at(-1)!.text, /^hop12/);
  });

  it("keeps the inherited objective and open items when the agent has no messages of its own", () => {
    const base = {
      sessionId: randomUUID() as UUID,
      sourceHost: "a",
      sourceOS: "linux" as const,
      sourceShell: "bash" as const,
      capturedAt: "2026-12-01T00:00:00.000Z",
      cwd: "/tmp/x",
      repoTopLevel: null,
      agentTitle: null,
      activeTurnId: null,
      interrupted: false,
      code: null,
      codeBlockReason: null,
    };
    const inherited = buildConversationCapsule({
      ...base,
      timelineEntries: [
        { turnId: "t", item: { type: "user_message", text: "Ship the release" } },
        { turnId: "t", item: { type: "todo", items: [{ text: "Tag it", status: "pending" }] } },
      ],
    });
    const next = buildConversationCapsule({ ...base, timelineEntries: [], inherited });
    assert.equal(next.objective, "Ship the release");
    assert.deepEqual(next.pendingItems, ["Tag it"]);
    assert.equal(next.recentEntries.length, 1);
  });
});

describe("Local status", () => {
  it("never touches storage and reports true secrets readiness per backend", async () => {
    const cluster = await TestCluster.create("a");
    try {
      let storeCalls = 0;
      const counting = new Proxy({} as SnapshotStore, {
        get: () => async () => {
          storeCalls += 1;
          throw new Error("storage must not be used");
        },
      });
      const ready = cluster.start("a", { storeOverride: counting });
      const status = statusCapsuleRpc.output.parse(await ready.runtime.getStatus());
      assert.equal(status.secrets.ready, true);
      assert.deepEqual(status.secrets.missingSecrets, []);
      assert.equal(status.secrets.storeKind, "memory");
      assert.match(status.secrets.signingKeyFingerprint ?? "", /^[0-9a-f]{16}$/);
      for (const dead of ["divergedCount", "latestPeer", "queueBytes", "lastSyncAt"]) {
        assert.equal(dead in status, false);
      }

      const r2 = {
        backend: "r2" as const,
        r2Endpoint: "https://example.r2.cloudflarestorage.com",
        r2Bucket: "bucket",
      };
      const noR2Keys = cluster.start("a", { storeOverride: counting, settings: r2 });
      assert.deepEqual((await noR2Keys.runtime.getStatus()).secrets.missingSecrets, [
        "accessKeyId",
        "secretAccessKey",
      ]);

      // The age identity is required on both backends, and an unusable signing key counts as missing.
      const corrupt = cluster.start("a", {
        storeOverride: counting,
        secretStore: new MemorySecretStore({ manifestSigningKey: "not a key" }),
      });
      const { secrets } = await corrupt.runtime.getStatus();
      assert.equal(secrets.ready, false);
      assert.deepEqual(secrets.missingSecrets, ["ageIdentity", "manifestSigningKey"]);
      assert.equal(secrets.signingPublicKey, null);
      assert.equal(storeCalls, 0);
    } finally {
      await cluster.dispose();
    }
  });
});
