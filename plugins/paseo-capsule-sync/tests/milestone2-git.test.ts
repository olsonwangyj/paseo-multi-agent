import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CapsuleSyncError } from "../shared/errors";
import { runGit } from "../server/git/exec";
import { computeRepoIdFromRemote, normalizeRemoteUrl } from "../server/git/inspect";
import { restoreCodeSnapshot } from "../server/git/restore";
import { captureCodeSnapshot } from "../server/git/snapshot";
import { assertSafeRestorePaths } from "../server/git/validation";
import { sha256Hex } from "../server/security/signatures";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await runGit(["-C", cwd, ...args]);
  if (res.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (${res.exitCode}): ${res.stderr.toString("utf8")}`,
    );
  }
  return res.stdout.toString("utf8").trim();
}

async function configureFixtureUser(cwd: string): Promise<void> {
  await git(cwd, "config", "user.name", "Fixture Dev");
  await git(cwd, "config", "user.email", "dev@example.test");
  await git(cwd, "config", "core.autocrlf", "false");
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

describe("Milestone 2: Git remote normalization and path validation", () => {
  it("normalizes SSH, SCP-like, and HTTPS remote URLs to identical repoIds without credentials", () => {
    const variants = [
      "git@github.com:Example/Project.git",
      "ssh://git@github.com/Example/Project.git",
      "ssh://git@github.com:22/Example/Project",
      "https://github.com/Example/Project.git",
      "https://user:supersecret@GITHUB.COM:443/Example/Project.git/",
    ];
    const normalized = variants.map(normalizeRemoteUrl);
    for (const n of normalized) {
      assert.equal(n, "github.com/Example/Project");
      assert.ok(!n.includes("supersecret"));
    }
    const ids = new Set(variants.map(computeRepoIdFromRemote));
    assert.equal(ids.size, 1);
  });

  it("rejects case-folding collisions before worktree materialization", () => {
    assert.throws(
      () => assertSafeRestorePaths(["src/App.ts", "src/app.ts"]),
      (err: unknown) => err instanceof CapsuleSyncError && err.code === "CASE_COLLISION",
    );
  });
});

describe("Milestone 2: Real-Git shadow-index snapshot & fresh worktree 3-layer restore", () => {
  it("round-trips unpushed commits, staged, unstaged, dual-layer, deletions, untracked, binary while excluding .env and leaving source untouched", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-git-rt-"));
    const originDir = join(root, "origin.git");
    const macDir = join(root, "mac");
    const rogDir = join(root, "rog");
    const restoreRoot = join(root, "restored-worktrees");

    try {
      // 1. Setup bare remote + baseline commit + two independent clones (mac & rog).
      await runGit(["init", "--bare", originDir]);
      await runGit(["clone", originDir, macDir]);
      await configureFixtureUser(macDir);

      await writeFile(join(macDir, "base.txt"), "base line 1\n", "utf8");
      await writeFile(join(macDir, "staged-only.txt"), "initial staged\n", "utf8");
      await writeFile(join(macDir, "unstaged-only.txt"), "initial unstaged\n", "utf8");
      await writeFile(join(macDir, "both-layers.txt"), "v0 head\n", "utf8");
      await writeFile(join(macDir, "unstaged-deleted.txt"), "will be unstaged deleted\n", "utf8");
      await writeFile(join(macDir, "recreated.txt"), "original tracked\n", "utf8");
      await mkdir(join(macDir, "assets"), { recursive: true });
      const initialBin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
      await writeFile(join(macDir, "assets", "logo.png"), initialBin);

      await git(macDir, "add", ".");
      await git(macDir, "commit", "-m", "chore: initial baseline");
      const defaultBranch = await git(macDir, "symbolic-ref", "--short", "HEAD");
      await git(macDir, "push", "-u", "origin", defaultBranch);

      // Clone second host (rog) at the shared baseline.
      await runGit(["clone", originDir, rogDir]);
      await configureFixtureUser(rogDir);
      // Make rog checkout slightly dirty to prove restore NEVER touches destination checkout.
      await writeFile(join(rogDir, "rog-local-dirty.txt"), "do not touch rog checkout\n", "utf8");

      // 2. Create rich 3-layer state on mac (WITHOUT pushing to origin).
      // Layer 1: two unpushed commits.
      await writeFile(join(macDir, "commit1.txt"), "unpushed commit 1\n", "utf8");
      await git(macDir, "add", "commit1.txt");
      await git(macDir, "commit", "-m", "feat: add first unpushed commit");

      await writeFile(join(macDir, "commit2.txt"), "unpushed commit 2\n", "utf8");
      await git(macDir, "add", "commit2.txt");
      await git(macDir, "commit", "-m", "feat: add second unpushed commit");

      const sourceHead = await git(macDir, "rev-parse", "HEAD");

      // Layer 2: staged changes + staged deletion + modified binary.
      await writeFile(join(macDir, "staged-only.txt"), "staged v1\n", "utf8");
      await git(macDir, "add", "staged-only.txt");

      await writeFile(join(macDir, "both-layers.txt"), "v1 staged content\n", "utf8");
      await git(macDir, "add", "both-layers.txt");

      const updatedBin = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xde, 0xad, 0xbe, 0xef, 0x42,
      ]);
      await writeFile(join(macDir, "assets", "logo.png"), updatedBin);
      await git(macDir, "add", "assets/logo.png");

      await git(macDir, "rm", "recreated.txt");

      // Layer 3: unstaged changes + unstaged deletion + recreated file + permitted untracked + blocked .env.
      await writeFile(join(macDir, "unstaged-only.txt"), "unstaged edit\n", "utf8");
      await writeFile(join(macDir, "both-layers.txt"), "v2 unstaged working edit\n", "utf8");
      await unlink(join(macDir, "unstaged-deleted.txt"));
      await writeFile(join(macDir, "recreated.txt"), "recreated untracked content\n", "utf8");
      await mkdir(join(macDir, "notes"), { recursive: true });
      await writeFile(join(macDir, "notes", "todo.md"), "- finish milestone 2\n", "utf8");
      await writeFile(join(macDir, ".env"), "DATABASE_URL=postgres://u:p@host/db\n", "utf8");

      // Record exact source invariants before capture.
      const indexBeforeHash = sha256Hex(await readFile(join(macDir, ".git", "index")));
      const refsBefore = await git(macDir, "show-ref");
      const statusBefore = await git(macDir, "status", "--porcelain=v2", "--untracked-files=all");
      const originRefsBefore = await git(originDir, "show-ref");

      // 3. Capture snapshot on mac.
      const captured = await captureCodeSnapshot(macDir);
      assert.equal(captured.status, "captured");
      assert.ok(captured.bundleBytes !== null);
      assert.equal(captured.meta.headSha, sourceHead);
      assert.equal(captured.meta.unpushedCommitCount, 2);
      assert.equal(captured.meta.coverage, "filtered");
      assert.equal(captured.meta.excluded.denied, 1);

      // Verify source repository & origin are 100% untouched.
      assert.equal(sha256Hex(await readFile(join(macDir, ".git", "index"))), indexBeforeHash);
      assert.equal(await git(macDir, "rev-parse", "HEAD"), sourceHead);
      assert.equal(await git(macDir, "show-ref"), refsBefore);
      assert.equal(
        await git(macDir, "status", "--porcelain=v2", "--untracked-files=all"),
        statusBefore,
      );
      assert.equal(await git(originDir, "show-ref"), originRefsBefore);

      // Verify fingerprint is deterministic across a second capture.
      const captured2 = await captureCodeSnapshot(macDir);
      assert.equal(captured2.status, "captured");
      assert.equal(captured2.meta.fingerprint, captured.meta.fingerprint);

      // 4. Restore snapshot into a fresh worktree on rog.
      const restored = await restoreCodeSnapshot({
        destRepoPath: rogDir,
        restoreRoot,
        sessionId: randomUUID(),
        revision: sha256Hex("rev-1"),
        meta: captured.meta,
        bundleBytes: captured.bundleBytes,
      });

      const wt = restored.worktreePath;
      assert.equal(restored.restoredHead, sourceHead);
      assert.equal(restored.restoredIndexTree, captured.meta.indexTree);

      // Verify Layer 1: exact unpushed commits preserved and ZERO synthetic commits in log or object store.
      const logSubjects = (await git(wt, "log", "-n", "3", "--format=%s")).split(/\r?\n/);
      assert.deepEqual(logSubjects, [
        "feat: add second unpushed commit",
        "feat: add first unpushed commit",
        "chore: initial baseline",
      ]);
      const checkSi = await runGit(["-C", rogDir, "cat-file", "-e", captured.meta.indexCommit!]);
      const checkSw = await runGit(["-C", rogDir, "cat-file", "-e", captured.meta.workCommit!]);
      assert.notEqual(checkSi.exitCode, 0, "Synthetic index commit must never enter destination");
      assert.notEqual(checkSw.exitCode, 0, "Synthetic worktree commit must never enter destination");

      // Verify Layer 2 & Layer 3: staged vs unstaged vs untracked vs binary vs excluded .env.
      assert.equal(await git(wt, "show", ":staged-only.txt"), "staged v1");
      assert.equal(await readFile(join(wt, "staged-only.txt"), "utf8"), "staged v1\n");

      assert.equal(await git(wt, "show", ":both-layers.txt"), "v1 staged content");
      assert.equal(
        await readFile(join(wt, "both-layers.txt"), "utf8"),
        "v2 unstaged working edit\n",
      );

      assert.equal(await git(wt, "show", ":unstaged-only.txt"), "initial unstaged");
      assert.equal(await readFile(join(wt, "unstaged-only.txt"), "utf8"), "unstaged edit\n");

      // Unstaged deletion preserved: in index, absent on disk.
      assert.equal(await git(wt, "show", ":unstaged-deleted.txt"), "will be unstaged deleted");
      assert.equal(await exists(join(wt, "unstaged-deleted.txt")), false);

      // Staged deletion + recreated untracked file preserved.
      const stagedRecreated = await runGit(["-C", wt, "cat-file", "-e", ":recreated.txt"]);
      assert.notEqual(stagedRecreated.exitCode, 0, "recreated.txt should remain deleted in index");
      assert.equal(
        await readFile(join(wt, "recreated.txt"), "utf8"),
        "recreated untracked content\n",
      );

      // Permitted untracked file restored byte-for-byte outside index.
      assert.equal(await readFile(join(wt, "notes", "todo.md"), "utf8"), "- finish milestone 2\n");

      // Binary file restored byte-for-byte.
      const restoredBin = await readFile(join(wt, "assets", "logo.png"));
      assert.deepEqual(restoredBin, updatedBin);

      // Blocked .env file MUST be excluded.
      assert.equal(await exists(join(wt, ".env")), false);

      // Destination original checkout remained untouched.
      assert.equal(
        await readFile(join(rogDir, "rog-local-dirty.txt"), "utf8"),
        "do not touch rog checkout\n",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("handles clean repo (no bundle), detached HEAD, unborn HEAD, index.lock deferral, unsafe history, and missing base", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-git-edge-"));
    try {
      // A. Unborn HEAD with staged + untracked files -> restores onto orphan worktree.
      const unbornSrc = join(root, "unborn-src");
      const unbornDst = join(root, "unborn-dst");
      const unbornRestoreRoot = join(root, "unborn-wt");
      await runGit(["init", unbornSrc]);
      await configureFixtureUser(unbornSrc);
      await writeFile(join(unbornSrc, "staged.txt"), "hello unborn staged\n", "utf8");
      await git(unbornSrc, "add", "staged.txt");
      await writeFile(join(unbornSrc, "untracked.txt"), "hello unborn untracked\n", "utf8");

      const sharedFallbackId = sha256Hex("manual-unborn-repo");
      const unbornCap = await captureCodeSnapshot(unbornSrc, { fallbackRepoId: sharedFallbackId });
      assert.equal(unbornCap.status, "captured");
      assert.equal(unbornCap.meta.headState, "unborn");
      assert.equal(unbornCap.meta.headSha, null);
      assert.ok(unbornCap.bundleBytes !== null);

      await runGit(["init", unbornDst]);
      await configureFixtureUser(unbornDst);
      const unbornRestored = await restoreCodeSnapshot({
        destRepoPath: unbornDst,
        restoreRoot: unbornRestoreRoot,
        sessionId: randomUUID(),
        revision: sha256Hex("rev-unborn"),
        meta: unbornCap.meta,
        bundleBytes: unbornCap.bundleBytes,
        verifyRepoId: false,
      });
      assert.equal(unbornRestored.restoredHead, null);
      assert.equal(
        await readFile(join(unbornRestored.worktreePath, "staged.txt"), "utf8"),
        "hello unborn staged\n",
      );
      assert.equal(
        await readFile(join(unbornRestored.worktreePath, "untracked.txt"), "utf8"),
        "hello unborn untracked\n",
      );

      // B. Clean repo at base -> bundleBytes === null.
      const origin = join(root, "edge-origin.git");
      const repoA = join(root, "repo-a");
      const repoB = join(root, "repo-b");
      await runGit(["init", "--bare", origin]);
      await runGit(["clone", origin, repoA]);
      await configureFixtureUser(repoA);
      await writeFile(join(repoA, "readme.txt"), "clean\n", "utf8");
      await git(repoA, "add", "readme.txt");
      await git(repoA, "commit", "-m", "initial");
      const branch = await git(repoA, "symbolic-ref", "--short", "HEAD");
      await git(repoA, "push", "-u", "origin", branch);

      const cleanCap = await captureCodeSnapshot(repoA);
      assert.equal(cleanCap.status, "captured");
      assert.equal(cleanCap.bundleBytes, null);

      // C. Detached HEAD -> preserves exact SHA.
      const headSha = await git(repoA, "rev-parse", "HEAD");
      await git(repoA, "checkout", "--detach", headSha);
      await writeFile(join(repoA, "detached.txt"), "from detached\n", "utf8");
      const detachedCap = await captureCodeSnapshot(repoA);
      assert.equal(detachedCap.status, "captured");
      assert.equal(detachedCap.meta.headState, "detached");
      assert.equal(detachedCap.meta.sourceBranch, null);
      assert.equal(detachedCap.meta.headSha, headSha);

      // D. Index lock quiescence -> deferred without removing lock.
      const lockPath = join(repoA, ".git", "index.lock");
      await writeFile(lockPath, "locked", "utf8");
      const lockedCap = await captureCodeSnapshot(repoA);
      assert.equal(lockedCap.status, "deferred");
      assert.equal(await exists(lockPath), true);
      await unlink(lockPath);

      // E. Missing base prerequisite in destination -> MISSING_BASE without partial worktree.
      await runGit(["clone", origin, repoB]);
      await configureFixtureUser(repoB);
      await git(repoA, "checkout", branch);
      await writeFile(join(repoA, "pushed.txt"), "newer base\n", "utf8");
      await git(repoA, "add", "pushed.txt");
      await git(repoA, "commit", "-m", "feat: advance origin");
      await git(repoA, "push", "origin", branch);
      await writeFile(join(repoA, "local.txt"), "unpushed\n", "utf8");
      const newerCap = await captureCodeSnapshot(repoA);
      assert.equal(newerCap.status, "captured");
      const missingRestoreRoot = join(root, "missing-base-wt");
      await assert.rejects(
        () =>
          restoreCodeSnapshot({
            destRepoPath: repoB,
            restoreRoot: missingRestoreRoot,
            sessionId: randomUUID(),
            revision: sha256Hex("rev-missing"),
            meta: newerCap.meta,
            bundleBytes: newerCap.bundleBytes,
          }),
        (err: unknown) => err instanceof CapsuleSyncError && err.code === "MISSING_BASE",
      );

      // F. Secret in earlier unpushed commit (even after deletion in next commit) -> UNSAFE_HISTORY.
      await writeFile(join(repoA, "leak.txt"), "AWS_KEY=AKIAIOSFODNN7EXAMPLE\n", "utf8");
      await git(repoA, "add", "leak.txt");
      await git(repoA, "commit", "-m", "oops: commit secret");
      await git(repoA, "rm", "leak.txt");
      await git(repoA, "commit", "-m", "fix: remove leak");
      const unsafeCap = await captureCodeSnapshot(repoA);
      assert.equal(unsafeCap.status, "blocked");
      assert.equal(unsafeCap.reason, "UNSAFE_HISTORY");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
