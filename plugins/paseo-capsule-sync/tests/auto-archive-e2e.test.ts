import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createClones, sessionOf, settle, TestCluster, waitFor } from "./helpers";

/** A works, B continues, and A is ready to take the session back. */
async function handToB() {
  const cluster = await TestCluster.create("a", "b");
  const clock = { skewMs: 0 };
  const [repoA, repoB] = await createClones(cluster.root, "repo-a", "repo-b");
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
  const first = await cluster.published("a", session, 1, "completed");
  const { agent: onB } = await cluster.resume(b, "a", session);
  b.daemon.turn(onB, "Continue on b", "ok");
  await cluster.published("b", session, first.generation + 1, "completed");
  return { cluster, clock, a, b, old, onB, session, first };
}

function scenario(name: string, run: (ctx: Awaited<ReturnType<typeof handToB>>) => Promise<void>) {
  it(name, async () => {
    const ctx = await handToB();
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
});
