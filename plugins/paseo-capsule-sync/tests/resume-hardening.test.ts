import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DaemonRpcError, type PaseoApi } from "@getpaseo/client";
import { fetchMissingBase } from "../server/git/fetch";
import { computeRepoIdFromRemote, hasCommit } from "../server/git/inspect";
import { captureCodeSnapshot } from "../server/git/snapshot";
import { resolveProviderModel } from "../server/providers";
import { resumeCapsuleRpc, statusCapsuleRpc } from "../shared/rpc";
import type { UUID } from "../shared/schemas";
import { createClones, git, sessionOf, TestCluster, waitFor, type TestHost } from "./helpers";

type Ctx = Awaited<ReturnType<typeof setup>>;

/** Host `a` has published one capsule of its repository; host `b` has a clone of it. */
async function setup(options: { newBase?: boolean } = {}) {
  const cluster = await TestCluster.create("a", "b");
  const [repoA, repoB] = await createClones(cluster.root, "repo-a", "repo-b");
  if (options.newBase) {
    // Pushed after b cloned, so b does not have this commit.
    await writeFile(join(repoA, "app.ts"), "export const v = 2;\n", "utf8");
    await git(repoA, "commit", "-am", "second");
    await git(repoA, "push", "origin", "HEAD:main");
  }
  const a = cluster.start("a");
  const b = cluster.start("b", { now: () => Date.now() + 10 * 60_000 });
  a.daemon.projects.push(repoA);
  b.daemon.projects.push(repoB);
  const agent = a.daemon.addAgent({ cwd: repoA });
  a.daemon.turn(agent, "Port the parser", "ok");
  await waitFor(() => Boolean(agent.metadata["capsuleSync.sessionId"]), "session metadata");
  const session = sessionOf(agent);
  const head = await cluster.published("a", session, 1, "completed");
  const request = (extra: Record<string, unknown> = {}) =>
    resumeCapsuleRpc.input.parse({
      sessionId: session,
      rev: head.rev,
      sourceHost: "a",
      operationId: randomUUID(),
      mode: "full",
      acknowledgeWarnings: true,
      ...extra,
    });
  const resume = (input: ReturnType<typeof request>) =>
    b.runtime.resumeCapsule(input, b.daemon.api);
  return { cluster, repoA, repoB, a, b, agent, session, head, request, resume };
}

function scenario(
  name: string,
  run: (ctx: Ctx) => Promise<void>,
  options?: Parameters<typeof setup>[0],
) {
  it(name, async () => {
    const ctx = await setup(options);
    try {
      await run(ctx);
    } finally {
      await ctx.cluster.dispose();
    }
  });
}

const worktrees = async (cluster: TestCluster, host: TestHost) =>
  existsSync(join(cluster.root, `${host.id}-worktrees`))
    ? readdir(join(cluster.root, `${host.id}-worktrees`))
    : [];

/** Everything a fetch could leave behind besides objects. */
const gitState = async (repo: string) => ({
  refs: await git(repo, "for-each-ref"),
  fetchHead: existsSync(join(repo, ".git", "FETCH_HEAD")),
});

describe("Provider resolution", () => {
  const api = (entries: unknown[], models: unknown[] = []) =>
    ({
      providers: {
        snapshot: async () => ({ entries }),
        listModels: async () => ({ models }),
        listAvailable: async () => ({ providers: [] }),
      },
    }) as unknown as PaseoApi;
  const ready = (provider: string, models?: unknown[]) => ({
    provider,
    status: "ready",
    enabled: true,
    models,
  });

  it("turns a bare provider into provider/model and keeps explicit choices", async () => {
    const claude = ready("claude", [{ id: "small" }, { id: "large", isDefault: true }]);
    assert.equal(await resolveProviderModel(api([claude]), "claude"), "claude/large");
    assert.equal(await resolveProviderModel(api([claude]), ""), "claude/large");
    assert.equal(await resolveProviderModel(api([claude]), "claude/small"), "claude/small");
    assert.equal(
      await resolveProviderModel(api([ready("codex")], [{ id: "m1" }]), "codex"),
      "codex/m1",
    );
  });

  it("fails instead of switching away from the provider the user chose", async () => {
    const claude = ready("claude", [{ id: "large" }]);
    await assert.rejects(resolveProviderModel(api([claude]), "codex"), {
      code: "AGENT_CREATE_FAILED",
    });
  });
});

// Each scenario owns its hosts and repositories, so they can overlap.
describe("Resume hardening", { concurrency: 3 }, () => {
  scenario(
    "resolves the provider before it creates a worktree",
    async ({ cluster, b, request, resume }) => {
      const failed = await resume(request({ provider: "missing" }));
      assert.equal(failed.error?.code, "AGENT_CREATE_FAILED");
      assert.deepEqual(await worktrees(cluster, b), []);
      assert.equal(b.daemon.createCount, 0);

      const ok = await resume(request());
      assert.equal(ok.ok, true);
      assert.equal(b.daemon.agents.get(ok.agentId!)?.provider, "claude/large");
    },
  );

  scenario(
    "captures a freshly restored worktree on the first try without touching its index",
    async ({ cluster, b, session }) => {
      const { agent } = await cluster.resume(b, "a", session);
      const index = await git(agent.cwd, "rev-parse", "--git-path", "index");
      const before = await readFile(index);
      const snapshot = await captureCodeSnapshot(agent.cwd, {
        captureUntracked: true,
        maxBlobBytes: 10_000_000,
      });
      assert.equal(snapshot.status, "captured");
      assert.deepEqual(await readFile(index), before);
    },
  );

  scenario(
    "rejects a repository that is not a candidate for this capsule",
    async ({ cluster, b, request, resume }) => {
      const failed = await resume(request({ selectedRepoCandidateId: "not-a-candidate" }));
      assert.equal(failed.ok, false);
      assert.deepEqual(await worktrees(cluster, b), []);
    },
  );

  scenario(
    "rejects a rolled-back revision even when the client asks for it",
    async ({ cluster, a, b, agent, session, head, request, resume }) => {
      a.daemon.turn(agent, "Newer work", "ok");
      await cluster.published("a", session, head.generation + 1, "completed");
      await b.runtime.listCapsules({}); // b has now accepted the newer head.
      const failed = await resume(request());
      assert.equal(failed.error?.code, "ROLLBACK");
      assert.equal(b.daemon.createCount, 0);
    },
  );

  scenario(
    "keeps the worktree when creation is ambiguous and reuses it on the same operation",
    async ({ cluster, b, request, resume }) => {
      b.daemon.onCreate = (phase) => {
        if (phase === "before") throw new Error("Connection closed");
      };
      const input = request();
      const failed = await resume(input);
      assert.equal(failed.error?.code, "AGENT_CREATE_FAILED");
      assert.equal(failed.error?.retryable, true);
      const kept = await worktrees(cluster, b);
      assert.equal(kept.length, 1);
      assert.ok(existsSync(failed.worktreePath!));

      b.daemon.onCreate = null;
      const retried = await resume(input);
      assert.equal(retried.ok, true);
      assert.equal(retried.worktreePath, failed.worktreePath);
      assert.deepEqual(await worktrees(cluster, b), kept);
    },
  );

  scenario(
    "adopts the agent when only the create reply was lost",
    async ({ b, request, resume }) => {
      b.daemon.onCreate = (phase) => {
        if (phase === "after") throw new Error("Connection closed");
      };
      const input = request();
      const result = await resume(input);
      assert.equal(result.ok, true);
      assert.deepEqual([...b.daemon.agents.keys()], [result.agentId]);
      assert.deepEqual(await resume(input), result, "a repeated request is idempotent");
      assert.equal(b.daemon.createCount, 1);
    },
  );

  scenario(
    "removes the worktree when the daemon definitely rejected the agent",
    async ({ cluster, repoB, b, request, resume }) => {
      b.daemon.onCreate = () => {
        throw new DaemonRpcError({ requestId: "r", error: "rejected" });
      };
      const failed = await resume(request());
      assert.equal(failed.error?.code, "AGENT_CREATE_FAILED");
      assert.deepEqual(await worktrees(cluster, b), []);
      assert.equal(await git(repoB, "branch", "--list", "capsule/*"), "");
    },
  );

  scenario(
    "fetches a missing base only when resuming, and leaves no trace but objects",
    async ({ cluster, repoA, repoB, b, session, head, resume, request }) => {
      const hookRan = join(cluster.root, "hook-ran");
      const hook = `#!/bin/sh\necho x > "${hookRan.replaceAll("\\", "/")}"\n`;
      for (const name of ["reference-transaction", "post-checkout"]) {
        await writeFile(join(repoB, ".git", "hooks", name), hook, { mode: 0o755 });
      }
      const before = await gitState(repoB);
      const inspected = await b.runtime.inspectCapsule(
        { sessionId: session as UUID, rev: head.rev, sourceHost: "a" },
        b.daemon.api,
      );
      assert.equal(inspected.repoCandidates[0].hasBase, false);
      const baseSha = await git(repoA, "rev-parse", "HEAD");
      assert.equal(await hasCommit(repoB, baseSha), false, "inspect stays offline");

      const repoId = computeRepoIdFromRemote(await git(repoB, "remote", "get-url", "origin"))!;
      assert.equal(await fetchMissingBase({ repoPath: repoB, repoId, baseSha }), true);
      assert.deepEqual(await gitState(repoB), before);

      const result = await resume(request());
      assert.equal(result.ok, true);
      assert.equal(
        await readFile(join(result.worktreePath!, "app.ts"), "utf8"),
        "export const v = 2;\n",
      );
      assert.equal(existsSync(hookRan), false);
    },
    { newBase: true },
  );

  scenario(
    "auto-restores after fetching the missing base",
    async ({ b, session }) => {
      b.daemon.hostRows = [];
      await b.runtime.pollPeerCapsules();
      assert.equal(b.daemon.createCount, 1);
      assert.equal(sessionOf([...b.daemon.agents.values()][0]), session);
    },
    { newBase: true },
  );

  scenario(
    "reports a missing base when the remote is unreachable or the fetch is cancelled",
    async ({ cluster, repoB, b, head, request, resume }) => {
      await rename(join(cluster.root, "origin.git"), join(cluster.root, "gone.git"));
      const failed = await resume(request());
      assert.equal(failed.error?.code, "MISSING_BASE");
      assert.deepEqual(await worktrees(cluster, b), []);

      await rename(join(cluster.root, "gone.git"), join(cluster.root, "origin.git"));
      const controller = new AbortController();
      controller.abort();
      const cancelled = await fetchMissingBase({
        repoPath: repoB,
        repoId: head.rev,
        baseSha: "1".repeat(40),
        signal: controller.signal,
      });
      assert.equal(cancelled, false);
    },
    { newBase: true },
  );
});

describe("Conversation-only resume", () => {
  it("creates the configured restore root when it does not exist yet", async () => {
    const cluster = await TestCluster.create("a", "b");
    try {
      const cwd = join(cluster.root, "plain");
      await mkdir(cwd);
      const a = cluster.start("a");
      const agent = a.daemon.addAgent({ cwd });
      a.daemon.turn(agent, "Just talk", "ok");
      await waitFor(() => Boolean(agent.metadata["capsuleSync.sessionId"]), "session metadata");
      await cluster.published("a", sessionOf(agent), 1, "completed");
      const b = cluster.start("b");
      const resumed = await cluster.resume(b, "a", sessionOf(agent));
      assert.equal(existsSync(resumed.agent.cwd), true);
      assert.equal(statusCapsuleRpc.output.safeParse(await b.runtime.getStatus()).success, true);
    } finally {
      await cluster.dispose();
    }
  });
});
