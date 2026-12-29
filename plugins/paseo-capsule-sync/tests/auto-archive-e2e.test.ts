import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  createClones,
  sessionOf,
  settle,
  TestCluster,
  waitFor,
  type FakeAgent,
} from "./helpers";

/** A works, B continues, and A is ready to take the session back. */
async function handToB(options: { chatOnly?: boolean; unreadTurn?: boolean } = {}) {
  const cluster = await TestCluster.create("a", "b");
  const clock = { skewMs: 0 };
  const plain = join(cluster.root, "plain-dir");
  if (options.chatOnly) await mkdir(plain);
  const [repoA, repoB] = options.chatOnly
    ? [plain, plain]
    : await createClones(cluster.root, "repo-a", "repo-b");
  const a = cluster.start("a", {
    archiveQuiescenceMs: 30_000,
    now: () => Date.now() + clock.skewMs,
  });
  const b = cluster.start("b");
  a.daemon.projects.push(repoA);
  b.daemon.projects.push(repoB);

  const old = a.daemon.addAgent({ cwd: repoA });
  a.daemon.turn(old, "Start on a", "ok");
  await waitFor(() => Boolean(old.metadata["capsuleSync.sessionId"]), "session metadata");
  const session = sessionOf(old);
  let first = await cluster.published("a", session, 1, "completed");
  if (options.unreadTurn) {
    // An idle close drops the cached conversation, so the next capture has nothing to fall back on.
    a.daemon.close(old);
    first = await cluster.published("a", session, first.generation, "closed");
    await settle(50);
    a.daemon.timelineFails = true;
    a.daemon.turn(old, "Not in the capsule", "ok");
    first = await cluster.published("a", session, first.generation + 1, "completed");
    a.daemon.timelineFails = false;
  }
  const { agent: onB } = await cluster.resume(b, "a", session);
  b.daemon.turn(onB, "Continue on b", "ok");
  await cluster.published("b", session, first.generation + 1, "completed");
  return { cluster, clock, a, b, old, onB, session, first };
}

type Ctx = Awaited<ReturnType<typeof handToB>>;

/** One more real turn on host A whose capture fails before anything reaches the queue. */
async function turnWithoutCapture({ cluster, a }: Ctx, agent: FakeAgent) {
  a.runtime.updateSettings(cluster.settings("a", { agePublicKey: "" }));
  a.daemon.turn(agent, "Never uploaded", "ok");
  await settle();
  a.runtime.updateSettings(cluster.settings("a"));
  assert.equal((await a.runtime.getStatus()).queueDepth, 0);
}

function scenario(
  name: string,
  run: (ctx: Ctx) => Promise<void>,
  options?: Parameters<typeof handToB>[0],
) {
  it(name, async () => {
    const ctx = await handToB(options);
    try {
      await run(ctx);
    } finally {
      await ctx.cluster.dispose();
    }
  });
}

// Each scenario owns its hosts and repositories, so they can overlap.
describe("Auto-archive after a local takeover", { concurrency: 3 }, () => {
  scenario("never archives just because a peer is ahead", async ({ clock, a, old }) => {
    clock.skewMs = 60_000;
    a.daemon.setHost("srv-b", "b", "online");
    await a.runtime.pollPeerCapsules();
    await settle();
    assert.equal(old.archivedAt, null);
    assert.deepEqual(a.daemon.archiveCalls, []);
  });

  scenario(
    "archives the old agent after a quiet period without publishing its close",
    async ({ cluster, clock, a, old, session, first }) => {
      clock.skewMs = 30_001;
      await cluster.resume(a, "b", session);
      await waitFor(() => old.archivedAt !== null, "the old agent to be archived");
      await settle();
      assert.equal((await cluster.head("a", session))?.rev, first.rev);
      assert.deepEqual(a.daemon.archiveCalls, [old.id]);
    },
  );

  scenario(
    "keeps the old agent and notifies when its worktree has unsynced edits",
    async ({ cluster, clock, a, old, session }) => {
      clock.skewMs = 30_001;
      await writeFile(join(old.cwd, "app.ts"), "export const v = 2;\n", "utf8");
      await cluster.resume(a, "b", session);
      await waitFor(
        () => a.notifications.some((n) => n.key === `capsule-archive-skipped:${old.id}`),
        "the unsynced notification",
      );
      assert.deepEqual(a.daemon.archiveCalls, []);
    },
  );

  scenario(
    "does not archive when the successor only got its context as a first prompt",
    async ({ cluster, clock, a, session }) => {
      clock.skewMs = 30_001;
      a.daemon.supportsSystemPrompt = false;
      const { result } = await cluster.resume(a, "b", session);
      assert.equal(result.delivery, "initial-prompt");
      await settle(1_500);
      assert.deepEqual(a.daemon.archiveCalls, []);
    },
  );

  scenario(
    "archives an unused standby copy once a newer revision replaces it",
    async ({ cluster, clock, a, b, onB, session }) => {
      clock.skewMs = 30_001;
      const standby = await cluster.resume(a, "b", session);
      await waitFor(() => a.daemon.archiveCalls.length === 1, "the original agent's archive");
      b.daemon.turn(onB, "More on b", "ok");
      await cluster.published("b", session, standby.head.generation + 1, "completed");
      await cluster.resume(a, "b", session);
      await waitFor(() => standby.agent.archivedAt !== null, "the unused standby copy's archive");
    },
  );

  // Without code there is no working tree to compare, so only the conversation guards can object.
  scenario(
    "archives a fully uploaded chat-only agent",
    async ({ cluster, clock, a, old, session }) => {
      clock.skewMs = 30_001;
      await cluster.resume(a, "b", session);
      await waitFor(() => old.archivedAt !== null, "the old agent to be archived");
    },
    { chatOnly: true },
  );

  scenario(
    "keeps a chat-only agent whose latest turn was never captured",
    async (ctx) => {
      const { cluster, clock, a, old, session, first } = ctx;
      await turnWithoutCapture(ctx, old);
      assert.equal((await cluster.head("a", session))?.rev, first.rev);
      clock.skewMs = 30_001;
      await cluster.resume(a, "b", session);
      await settle(1_000);
      assert.deepEqual(a.daemon.archiveCalls, []);
    },
    { chatOnly: true },
  );

  scenario(
    "keeps a chat-only agent whose timeline could not be read for its last upload",
    async ({ cluster, clock, a, session }) => {
      clock.skewMs = 30_001;
      await cluster.resume(a, "b", session);
      await settle(1_000);
      assert.deepEqual(a.daemon.archiveCalls, []);
    },
    { chatOnly: true, unreadTurn: true },
  );

  scenario(
    "keeps a restored agent when this host's only upload predates it",
    async (ctx) => {
      const { cluster, clock, a, b, onB, old, session, first } = ctx;
      old.requiresAttention = true; // Keeps the original agent out of this scenario.
      const { agent: old2, head } = await cluster.resume(a, "b", session);
      await turnWithoutCapture(ctx, old2);
      await waitFor(
        () => !("capsuleSync.awaitingFirstTurn" in old2.metadata),
        "the first-turn flag to clear",
      );
      // Leaves the stale generation as the only sign that the turn is missing.
      old2.lastUserMessageAt = null;
      assert.equal((await cluster.head("a", session))?.rev, first.rev);

      b.daemon.turn(onB, "More on b", "ok");
      await cluster.published("b", session, head.generation + 1, "completed");
      clock.skewMs = 30_001;
      await cluster.resume(a, "b", session);
      await settle(1_000);
      assert.deepEqual(a.daemon.archiveCalls, []);
    },
    { chatOnly: true },
  );
});
