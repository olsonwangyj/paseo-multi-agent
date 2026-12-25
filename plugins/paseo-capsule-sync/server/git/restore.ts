import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CapsuleSyncError } from "../../shared/errors";
import { validateRelativePath } from "../../shared/paths";
import type { CodeSnapshotMeta, Digest, GitOid, UUID } from "../../shared/schemas";
import type { ProcessRunner } from "../process";
import { isDeniedPath } from "../security/denylist";
import { runGit, splitNulBuffer, toGitPath, withEmptyHooksDir } from "./exec";
import { resolveRepoIdentity } from "./inspect";
import { SYNTHETIC_BUNDLE_REF } from "./snapshot";
import { assertSafeRestorePaths, parseAndSanitizeBundle } from "./validation";

export interface RestoreCodeOptions {
  destRepoPath: string;
  restoreRoot: string;
  sessionId: UUID;
  revision: Digest;
  meta: CodeSnapshotMeta;
  bundleBytes: Uint8Array | null;
  verifyRepoId?: boolean;
  runner?: ProcessRunner;
  signal?: AbortSignal;
}

export interface RestoreCodeResult {
  worktreePath: string;
  workspaceCwd: string;
  branchName: string;
  restoredHead: GitOid | null;
  restoredIndexTree: GitOid;
  diffStat: string;
}

interface TreeEntry {
  mode: string;
  oid: GitOid;
}

async function readTreeMap(
  gitDirOrCwd: string,
  treeSha: GitOid,
  useGitDir: boolean,
  options: { runner?: ProcessRunner; emptyHooksDir: string; signal?: AbortSignal },
): Promise<Map<string, TreeEntry>> {
  const args = useGitDir
    ? ["--git-dir", gitDirOrCwd, "ls-tree", "-r", "-z", treeSha]
    : ["-C", gitDirOrCwd, "ls-tree", "-r", "-z", treeSha];
  const res = await runGit(args, options);
  if (res.exitCode !== 0) {
    throw new CapsuleSyncError("RESTORE_FAILED", "Unable to inspect snapshot tree.");
  }
  const map = new Map<string, TreeEntry>();
  for (const record of splitNulBuffer(res.stdout)) {
    const tabIdx = record.indexOf("\t");
    if (tabIdx === -1) continue;
    const parts = record.slice(0, tabIdx).split(" ");
    if (parts.length < 3) continue;
    map.set(record.slice(tabIdx + 1), { mode: parts[0], oid: parts[2] });
  }
  return map;
}

async function ensureNoSymlinkAncestors(rootDir: string, relPath: string): Promise<string> {
  const check = validateRelativePath(relPath);
  if (!check.ok) {
    throw new CapsuleSyncError("UNSAFE_PATH", `Refused unsafe path (${check.reason}).`);
  }
  const segments = relPath.split("/");
  let current = resolve(rootDir);
  for (let i = 0; i < segments.length - 1; i += 1) {
    current = join(current, segments[i]);
    try {
      const st = await lstat(current);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new CapsuleSyncError(
          "UNSAFE_PATH",
          "Refused traversal through symbolic link or non-directory.",
        );
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        await mkdir(current, { recursive: false });
      } else {
        throw err;
      }
    }
  }
  return join(current, segments[segments.length - 1]);
}

async function verifySyntheticGraph(
  qDir: string,
  meta: CodeSnapshotMeta,
  options: { runner?: ProcessRunner; emptyHooksDir: string; signal?: AbortSignal },
): Promise<void> {
  if (!meta.indexCommit || !meta.workCommit) {
    throw new CapsuleSyncError("INTEGRITY", "Bundle metadata missing synthetic commit IDs.");
  }

  const checkCommit = async (oid: GitOid) => {
    const treeRes = await runGit(["--git-dir", qDir, "rev-parse", `${oid}^{tree}`], options);
    if (treeRes.exitCode !== 0) {
      throw new CapsuleSyncError("INTEGRITY", "Quarantine bundle missing expected commit tree.");
    }
    const parentRes = await runGit(["--git-dir", qDir, "rev-list", "--parents", "-n", "1", oid], options);
    if (parentRes.exitCode !== 0) {
      throw new CapsuleSyncError("INTEGRITY", "Unable to verify synthetic commit ancestry.");
    }
    const parts = parentRes.stdout.toString("utf8").trim().split(/\s+/);
    return {
      tree: treeRes.stdout.toString("utf8").trim(),
      parents: parts.slice(1),
    };
  };

  const sw = await checkCommit(meta.workCommit);
  if (sw.tree !== meta.workTree) {
    throw new CapsuleSyncError("INTEGRITY", "Synthetic worktree commit tree mismatch.");
  }
  if (sw.parents.length !== 1 || sw.parents[0] !== meta.indexCommit) {
    throw new CapsuleSyncError("INTEGRITY", "Synthetic worktree commit parent mismatch.");
  }

  const si = await checkCommit(meta.indexCommit);
  if (si.tree !== meta.indexTree) {
    throw new CapsuleSyncError("INTEGRITY", "Synthetic index commit tree mismatch.");
  }
  if (meta.headState === "unborn") {
    if (si.parents.length !== 0) {
      throw new CapsuleSyncError("INTEGRITY", "Unborn synthetic index commit must have 0 parents.");
    }
  } else {
    if (si.parents.length !== 1 || si.parents[0] !== meta.headSha) {
      throw new CapsuleSyncError("INTEGRITY", "Synthetic index commit parent does not match HEAD.");
    }
  }
}

/**
 * Restores a verified Git snapshot into a brand-new isolated Git worktree without touching
 * the destination repository's existing branches, index, or working files, and without
 * importing synthetic snapshot commits into destination history.
 */
export async function restoreCodeSnapshot(
  options: RestoreCodeOptions,
): Promise<RestoreCodeResult> {
  const { destRepoPath, restoreRoot, sessionId, revision, meta, bundleBytes } = options;

  return withEmptyHooksDir(async (emptyHooksDir) => {
    const execOpts = {
      runner: options.runner,
      emptyHooksDir,
      signal: options.signal,
    };

    // 1. Validate destination repository identity and object format.
    const destIdentity = await resolveRepoIdentity(destRepoPath, execOpts);
    if (!destIdentity) {
      throw new CapsuleSyncError(
        "REPOSITORY_UNAVAILABLE",
        "Destination path is not a valid Git repository.",
      );
    }
    if (options.verifyRepoId !== false && destIdentity.repoId !== meta.repoId) {
      throw new CapsuleSyncError(
        "REPOSITORY_UNAVAILABLE",
        "Destination repository identity does not match the capsule.",
      );
    }
    const destTop = destIdentity.topLevel;

    const [destObjRes, destFmtRes] = await Promise.all([
      runGit(["-C", destTop, "rev-parse", "--git-path", "objects"], execOpts),
      runGit(["-C", destTop, "rev-parse", "--show-object-format=storage"], execOpts),
    ]);
    if (destObjRes.exitCode !== 0) {
      throw new CapsuleSyncError("REPOSITORY_UNAVAILABLE", "Unable to locate destination Git objects.");
    }
    const destObjectsDir = resolve(destTop, destObjRes.stdout.toString("utf8").trim());
    const destFormat = destFmtRes.exitCode === 0 ? destFmtRes.stdout.toString("utf8").trim() : "sha1";
    if (destFormat !== meta.objectFormat) {
      throw new CapsuleSyncError(
        "OBJECT_FORMAT_MISMATCH",
        `Destination uses ${destFormat} objects, but snapshot uses ${meta.objectFormat}.`,
      );
    }

    // 2. Verify required baseline commit exists locally in destination.
    if (meta.baseSha !== null) {
      const baseCheck = await runGit(
        ["-C", destTop, "cat-file", "-e", `${meta.baseSha}^{commit}`],
        execOpts,
      );
      if (baseCheck.exitCode !== 0) {
        throw new CapsuleSyncError(
          "MISSING_BASE",
          "Destination repository does not have the required base commit. Fetch upstream changes or resume conversation-only.",
        );
      }
    }

    // 3. Quarantine, verify, and promote ONLY approved objects (never SI or SW).
    const scratchDir = await mkdtemp(join(tmpdir(), "paseo-capsule-restore-"));
    let createdWorktreePath: string | null = null;
    let createdBranchName: string | null = null;

    try {
      let indexTreeEntries: Map<string, TreeEntry>;
      let workTreeEntries: Map<string, TreeEntry>;

      if (bundleBytes !== null) {
        if (!meta.indexCommit || !meta.workCommit) {
          throw new CapsuleSyncError("INTEGRITY", "Bundle provided without synthetic commit references.");
        }
        const { parsed } = parseAndSanitizeBundle(
          bundleBytes,
          SYNTHETIC_BUNDLE_REF,
          meta.workCommit,
          meta.objectFormat,
        );
        if (meta.baseSha === null) {
          if (parsed.prerequisites.length !== 0) {
            throw new CapsuleSyncError(
              "INTEGRITY",
              "Self-contained Git bundle unexpectedly declared prerequisites.",
            );
          }
        } else if (
          parsed.prerequisites.length !== 1 ||
          parsed.prerequisites[0] !== meta.baseSha
        ) {
          throw new CapsuleSyncError(
            "INTEGRITY",
            "Git bundle prerequisites did not match signed base commit.",
          );
        }

        const qDir = join(scratchDir, "quarantine.git");
        const bundleFile = join(scratchDir, "incoming.bundle");
        await writeFile(bundleFile, bundleBytes, { mode: 0o600 });

        const qInit = await runGit(
          ["init", "--bare", `--object-format=${meta.objectFormat}`, qDir],
          execOpts,
        );
        if (qInit.exitCode !== 0) {
          throw new CapsuleSyncError("RESTORE_FAILED", "Unable to initialize quarantine repository.");
        }
        await writeFile(
          join(qDir, "objects", "info", "alternates"),
          `${toGitPath(destObjectsDir)}\n`,
          "utf8",
        );

        const verifyRes = await runGit(["--git-dir", qDir, "bundle", "verify", bundleFile], execOpts);
        if (verifyRes.exitCode !== 0) {
          throw new CapsuleSyncError(
            "MISSING_BASE",
            "Git bundle verification failed (missing prerequisite or corrupted bundle).",
          );
        }

        const headsRes = await runGit(["--git-dir", qDir, "bundle", "list-heads", bundleFile], execOpts);
        if (headsRes.exitCode !== 0) {
          throw new CapsuleSyncError("INTEGRITY", "Unable to list Git bundle heads.");
        }
        const headLines = headsRes.stdout
          .toString("utf8")
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        if (
          headLines.length !== 1 ||
          headLines[0] !== `${meta.workCommit} ${SYNTHETIC_BUNDLE_REF}`
        ) {
          throw new CapsuleSyncError("INTEGRITY", "Git bundle heads did not match signed metadata.");
        }

        const unbundleRes = await runGit(["--git-dir", qDir, "bundle", "unbundle", bundleFile], execOpts);
        if (unbundleRes.exitCode !== 0) {
          throw new CapsuleSyncError("RESTORE_FAILED", "Failed to unbundle snapshot in quarantine.");
        }

        await verifySyntheticGraph(qDir, meta, execOpts);

        // Validate every path in I and W before promoting or materializing.
        indexTreeEntries = await readTreeMap(qDir, meta.indexTree, true, execOpts);
        workTreeEntries = await readTreeMap(qDir, meta.workTree, true, execOpts);
        const allPaths = [...new Set([...indexTreeEntries.keys(), ...workTreeEntries.keys()])];
        assertSafeRestorePaths(allPaths);

        // Verify no newly added untracked/modified denied paths snuck in via forged bundle.
        for (const [path] of workTreeEntries) {
          if (!indexTreeEntries.has(path) && isDeniedPath(path)) {
            throw new CapsuleSyncError("UNSAFE_PATH", "Quarantine bundle contained a denied path.");
          }
        }

        // Enumerate ONLY approved object closure (H, I, W, excluding B, and explicitly excluding SI and SW).
        const revListArgs = ["--git-dir", qDir, "rev-list", "--objects", "--no-object-names"];
        if (meta.headSha !== null) revListArgs.push(meta.headSha);
        revListArgs.push(meta.indexTree, meta.workTree);
        if (meta.baseSha !== null) revListArgs.push(`^${meta.baseSha}`);

        const closureRes = await runGit(revListArgs, execOpts);
        if (closureRes.exitCode !== 0) {
          throw new CapsuleSyncError("RESTORE_FAILED", "Failed to enumerate approved object closure.");
        }

        const approvedOids = closureRes.stdout
          .toString("utf8")
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter((oid) => oid.length > 0 && oid !== meta.indexCommit && oid !== meta.workCommit);

        // Enforce quarantine resource bounds (object count and total decompressed bytes).
        const MAX_QUARANTINE_OBJECTS = 50_000;
        const MAX_QUARANTINE_EXPANDED_BYTES = 256 * 1024 * 1024;
        if (approvedOids.length > MAX_QUARANTINE_OBJECTS) {
          throw new CapsuleSyncError(
            "PAYLOAD_TOO_LARGE",
            "Quarantine object count exceeded safety limit.",
          );
        }
        if (approvedOids.length > 0) {
          const sizeCheckRes = await runGit(
            ["--git-dir", qDir, "cat-file", "--batch-check=%(objectsize)"],
            {
              ...execOpts,
              stdin: approvedOids.join("\n") + "\n",
            },
          );
          if (sizeCheckRes.exitCode !== 0) {
            throw new CapsuleSyncError("INTEGRITY", "Unable to inspect quarantine object sizes.");
          }
          let totalExpanded = 0;
          for (const line of sizeCheckRes.stdout.toString("utf8").split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            const n = Number(trimmed);
            if (!Number.isFinite(n) || n < 0) {
              throw new CapsuleSyncError("INTEGRITY", "Quarantine contains missing or invalid object.");
            }
            totalExpanded += n;
            if (totalExpanded > MAX_QUARANTINE_EXPANDED_BYTES) {
              throw new CapsuleSyncError(
                "PAYLOAD_TOO_LARGE",
                "Quarantine expanded byte size exceeded safety limit.",
              );
            }
          }
        }

        if (approvedOids.length > 0) {
          const packRes = await runGit(["--git-dir", qDir, "pack-objects", "--stdout"], {
            ...execOpts,
            stdin: approvedOids.join("\n") + "\n",
          });
          if (packRes.exitCode !== 0) {
            throw new CapsuleSyncError("RESTORE_FAILED", "Failed to pack approved objects.");
          }
          const idxRes = await runGit(["-C", destTop, "index-pack", "--stdin", "--strict"], {
            ...execOpts,
            stdin: packRes.stdout,
          });
          if (idxRes.exitCode !== 0) {
            throw new CapsuleSyncError(
              "RESTORE_FAILED",
              "Destination rejected promoted Git object pack.",
            );
          }
        }
      } else {
        // No bundle: destination already has the objects (clean at base or empty unborn).
        indexTreeEntries =
          meta.headState === "unborn"
            ? new Map()
            : await readTreeMap(destTop, meta.indexTree, false, execOpts);
        workTreeEntries =
          meta.headState === "unborn"
            ? new Map()
            : await readTreeMap(destTop, meta.workTree, false, execOpts);
        const allPaths = [...new Set([...indexTreeEntries.keys(), ...workTreeEntries.keys()])];
        assertSafeRestorePaths(allPaths);
      }

      // 4. Create fresh isolated Git worktree with unique branch.
      const nonce = randomBytes(4).toString("hex");
      const sessionPrefix = sessionId.slice(0, 8);
      const revPrefix = revision.slice(0, 8);
      const branchName = `capsule/${sessionPrefix}/${revPrefix}-${nonce}`;
      await mkdir(restoreRoot, { recursive: true });
      const worktreePath = join(restoreRoot, `capsule-${sessionPrefix}-${revPrefix}-${nonce}`);

      const wtArgs =
        meta.headState === "unborn"
          ? ["-C", destTop, "worktree", "add", "--orphan", "-b", branchName, worktreePath]
          : [
              "-C",
              destTop,
              "worktree",
              "add",
              "--no-checkout",
              "--no-track",
              "-b",
              branchName,
              worktreePath,
              meta.headSha!,
            ];
      const wtRes = await runGit(wtArgs, execOpts);
      if (wtRes.exitCode !== 0) {
        throw new CapsuleSyncError("RESTORE_FAILED", "Failed to create fresh Git worktree.");
      }
      createdWorktreePath = worktreePath;
      createdBranchName = branchName;

      // 5. Layer 2 — Materialize working files (tracked intersection via checkout-index, untracked via raw blob write).
      const trackedWorkingPaths: string[] = [];
      const untrackedEntries: [string, TreeEntry][] = [];
      for (const [path, entry] of workTreeEntries) {
        if (indexTreeEntries.has(path)) {
          trackedWorkingPaths.push(path);
        } else {
          untrackedEntries.push([path, entry]);
        }
      }

      if (trackedWorkingPaths.length > 0) {
        const tempWorkIndex = join(scratchDir, "restore-work.index");
        const tempEnv = { GIT_INDEX_FILE: tempWorkIndex };
        const rtRes = await runGit(["-C", worktreePath, "read-tree", meta.workTree], {
          ...execOpts,
          env: tempEnv,
        });
        if (rtRes.exitCode !== 0) {
          throw new CapsuleSyncError("RESTORE_FAILED", "Failed to load working tree into temp index.");
        }
        const coRes = await runGit(["-C", worktreePath, "checkout-index", "-f", "-z", "--stdin"], {
          ...execOpts,
          env: tempEnv,
          stdin: trackedWorkingPaths.join("\0") + "\0",
        });
        if (coRes.exitCode !== 0) {
          throw new CapsuleSyncError("RESTORE_FAILED", "Failed to materialize tracked working files.");
        }
      }

      for (const [relPath, entry] of untrackedEntries) {
        const targetPath = await ensureNoSymlinkAncestors(worktreePath, relPath);
        const blobRes = await runGit(["-C", worktreePath, "cat-file", "blob", entry.oid], execOpts);
        if (blobRes.exitCode !== 0) {
          throw new CapsuleSyncError("RESTORE_FAILED", "Failed to read untracked blob during restore.");
        }
        await mkdir(dirname(targetPath), { recursive: true });
        await writeFile(targetPath, blobRes.stdout, { flag: "wx" });
        if (process.platform !== "win32" && entry.mode === "100755") {
          await chmod(targetPath, 0o755);
        }
      }

      // 6. Layer 3 — Populate real worktree staged index I without touching materialized working files.
      if (meta.headState !== "unborn" || indexTreeEntries.size > 0) {
        const readIndexRes = await runGit(["-C", worktreePath, "read-tree", meta.indexTree], execOpts);
        if (readIndexRes.exitCode !== 0) {
          throw new CapsuleSyncError("RESTORE_FAILED", "Failed to restore staged Git index.");
        }
      }

      // 7. Verify restored integrity.
      let restoredHead: GitOid | null = null;
      if (meta.headState === "unborn") {
        const checkHead = await runGit(["-C", worktreePath, "rev-parse", "--verify", "--quiet", "HEAD"], execOpts);
        if (checkHead.exitCode === 0) {
          throw new CapsuleSyncError("RESTORE_FAILED", "Expected unborn HEAD after restore.");
        }
      } else {
        const checkHead = await runGit(["-C", worktreePath, "rev-parse", "--verify", "HEAD"], execOpts);
        if (checkHead.exitCode !== 0) {
          throw new CapsuleSyncError("RESTORE_FAILED", "Unable to verify restored HEAD.");
        }
        restoredHead = checkHead.stdout.toString("utf8").trim();
        if (restoredHead !== meta.headSha) {
          throw new CapsuleSyncError("RESTORE_FAILED", "Restored HEAD SHA mismatch.");
        }
      }

      const checkIndexTreeRes = await runGit(["-C", worktreePath, "write-tree"], execOpts);
      if (checkIndexTreeRes.exitCode !== 0) {
        throw new CapsuleSyncError("RESTORE_FAILED", "Unable to verify restored index tree.");
      }
      const restoredIndexTree = checkIndexTreeRes.stdout.toString("utf8").trim();
      if (restoredIndexTree !== meta.indexTree) {
        throw new CapsuleSyncError("RESTORE_FAILED", "Restored staged index tree mismatch.");
      }

      // Verify reconstructed working projection matches captured workTree (W).
      const verifyWorkIndex = join(scratchDir, "verify-work.index");
      const verifyEnv = { GIT_INDEX_FILE: verifyWorkIndex };
      await runGit(["-C", worktreePath, "read-tree", "--empty"], { ...execOpts, env: verifyEnv });
      const verifyLines: string[] = [];
      for (const [relPath, expectedEntry] of workTreeEntries) {
        if (expectedEntry.mode === "160000" || expectedEntry.mode === "120000") {
          verifyLines.push(`${expectedEntry.mode} ${expectedEntry.oid} 0\t${relPath}\0`);
          continue;
        }
        const diskPath = join(worktreePath, relPath);
        const hashArgs = indexTreeEntries.has(relPath)
          ? ["-C", worktreePath, "hash-object", `--path=${relPath}`, diskPath]
          : ["-C", worktreePath, "hash-object", "--no-filters", diskPath];
        const hRes = await runGit(hashArgs, execOpts);
        if (hRes.exitCode !== 0) {
          throw new CapsuleSyncError(
            "RESTORE_FAILED",
            "Unable to verify materialized working file.",
          );
        }
        const actualOid = hRes.stdout.toString("utf8").trim();
        verifyLines.push(`${expectedEntry.mode} ${actualOid} 0\t${relPath}\0`);
      }
      if (verifyLines.length > 0) {
        const updVerify = await runGit(["-C", worktreePath, "update-index", "-z", "--index-info"], {
          ...execOpts,
          env: verifyEnv,
          stdin: verifyLines.join(""),
        });
        if (updVerify.exitCode !== 0) {
          throw new CapsuleSyncError("RESTORE_FAILED", "Unable to build verification working index.");
        }
      }
      const checkWorkTreeRes = await runGit(["-C", worktreePath, "write-tree"], {
        ...execOpts,
        env: verifyEnv,
      });
      if (checkWorkTreeRes.exitCode !== 0 || checkWorkTreeRes.stdout.toString("utf8").trim() !== meta.workTree) {
        throw new CapsuleSyncError("RESTORE_FAILED", "Restored working tree did not match captured snapshot.");
      }

      // Compute compact diff stat for resume context.
      const statRes = await runGit(["-C", worktreePath, "status", "--short"], execOpts);
      const diffStat = statRes.exitCode === 0 ? statRes.stdout.toString("utf8").trim() : "";

      // Resolve optional workspaceSubdir inside restored worktree.
      let workspaceCwd = worktreePath;
      if (meta.workspaceSubdir) {
        const candidate = join(worktreePath, meta.workspaceSubdir);
        try {
          const st = await lstat(candidate);
          if (st.isDirectory() && !st.isSymbolicLink()) {
            workspaceCwd = candidate;
          }
        } catch {
          // Fall back to worktree root if subdir does not exist.
        }
      }

      return {
        worktreePath,
        workspaceCwd,
        branchName,
        restoredHead,
        restoredIndexTree,
        diffStat,
      };
    } catch (err) {
      // Clean up incomplete plugin-owned worktree on failure.
      if (createdWorktreePath) {
        await runGit(["-C", destTop, "worktree", "remove", "--force", createdWorktreePath], execOpts).catch(
          () => {},
        );
        await rm(createdWorktreePath, { recursive: true, force: true }).catch(() => {});
      }
      if (createdBranchName) {
        await runGit(["-C", destTop, "branch", "-D", createdBranchName], execOpts).catch(() => {});
      }
      throw err;
    } finally {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
    }
  });
}
