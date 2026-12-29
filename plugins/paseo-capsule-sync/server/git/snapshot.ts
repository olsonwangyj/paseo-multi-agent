import { access, copyFile, lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "../../shared/canonical";
import {
  MAX_BLOB_BYTES,
  type CodeBlockReason,
  type CodeSnapshotMeta,
  type ExclusionCounts,
  type GitOid,
} from "../../shared/schemas";
import type { ProcessRunner } from "../process";
import { checkFileEligibility } from "../security/denylist";
import { REDACTION_POLICY_VERSION, scanBufferForSecrets, scanTextForSecrets } from "../security/redact";
import { sha256Hex } from "../security/signatures";
import { runGit, splitNulBuffer, toGitPath, withEmptyHooksDir } from "./exec";
import { inspectRepository, type InspectedRepository } from "./inspect";
import { parseAndSanitizeBundle } from "./validation";

export const SYNTHETIC_BUNDLE_REF = "refs/capsule/work";
const SYNTHETIC_AUTHOR_NAME = "Capsule Sync";
const SYNTHETIC_AUTHOR_EMAIL = "capsule-sync@local";
const SYNTHETIC_TIMESTAMP = "1700000000 +0000";

export interface CaptureCodeOptions {
  captureUntracked?: boolean;
  maxBlobBytes?: number;
  runner?: ProcessRunner;
  fallbackRepoId?: string;
  signal?: AbortSignal;
}

export type CaptureCodeResult =
  | {
      status: "captured";
      meta: CodeSnapshotMeta;
      bundleBytes: Uint8Array | null;
    }
  | { status: "deferred"; reason: "index_locked" }
  | { status: "blocked"; reason: CodeBlockReason; detail: string };

interface IndexEntry {
  mode: string;
  oid: GitOid;
}

async function computeConsistencyToken(repo: InspectedRepository, runner?: ProcessRunner): Promise<string> {
  const headRes = await runGit(["-C", repo.topLevel, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
    runner,
  });
  const headSha = headRes.exitCode === 0 ? headRes.stdout.toString("utf8").trim() : "UNBORN";
  let indexHash = "NO_INDEX";
  try {
    const idxBytes = await readFile(repo.indexPath);
    indexHash = sha256Hex(idxBytes);
  } catch {
    // Unborn empty repo may not have an index file yet.
  }
  return `${headSha}:${indexHash}`;
}

async function readHeadTreeEntries(
  repo: InspectedRepository,
  options: { runner?: ProcessRunner; emptyHooksDir: string; signal?: AbortSignal },
): Promise<{ headTree: GitOid | null; entries: Map<string, IndexEntry> }> {
  const entries = new Map<string, IndexEntry>();
  if (repo.headSha === null) {
    return { headTree: null, entries };
  }
  const treeRes = await runGit(["-C", repo.topLevel, "rev-parse", `${repo.headSha}^{tree}`], options);
  if (treeRes.exitCode !== 0) {
    return { headTree: null, entries };
  }
  const headTree = treeRes.stdout.toString("utf8").trim();

  const lsRes = await runGit(["-C", repo.topLevel, "ls-tree", "-r", "-z", headTree], options);
  if (lsRes.exitCode === 0 && lsRes.stdout.length > 0) {
    for (const record of splitNulBuffer(lsRes.stdout)) {
      const tabIdx = record.indexOf("\t");
      if (tabIdx === -1) continue;
      const metaPart = record.slice(0, tabIdx);
      const path = record.slice(tabIdx + 1);
      const parts = metaPart.split(" ");
      if (parts.length < 3) continue;
      entries.set(path, { mode: parts[0], oid: parts[2] });
    }
  }
  return { headTree, entries };
}

async function writeTreeFromEntries(
  qDir: string,
  indexFilePath: string,
  entries: Map<string, IndexEntry>,
  options: { runner?: ProcessRunner; emptyHooksDir: string; signal?: AbortSignal },
): Promise<GitOid> {
  const env = {
    GIT_DIR: qDir,
    GIT_INDEX_FILE: indexFilePath,
  };
  await runGit(["read-tree", "--empty"], { ...options, env });

  if (entries.size > 0) {
    const sortedPaths = [...entries.keys()].sort();
    const chunks: string[] = [];
    for (const path of sortedPaths) {
      const entry = entries.get(path)!;
      chunks.push(`${entry.mode} ${entry.oid} 0\t${path}\0`);
    }
    const updRes = await runGit(["update-index", "-z", "--index-info"], {
      ...options,
      env,
      stdin: chunks.join(""),
    });
    if (updRes.exitCode !== 0) {
      throw new Error(`git update-index failed: ${updRes.stderr.toString("utf8")}`);
    }
  }

  const wtRes = await runGit(["write-tree"], { ...options, env });
  if (wtRes.exitCode !== 0) {
    throw new Error(`git write-tree failed: ${wtRes.stderr.toString("utf8")}`);
  }
  return wtRes.stdout.toString("utf8").trim();
}

async function validateOutgoingHistory(
  repo: InspectedRepository,
  maxBlobBytes: number,
  options: { runner?: ProcessRunner; emptyHooksDir: string; signal?: AbortSignal },
): Promise<{ ok: true; unpushedCommitCount: number } | { ok: false; detail: string }> {
  if (repo.headSha === null || (repo.baseSha !== null && repo.baseSha === repo.headSha)) {
    return { ok: true, unpushedCommitCount: 0 };
  }

  const revListArgs =
    repo.baseSha !== null
      ? ["-C", repo.topLevel, "rev-list", repo.headSha, `^${repo.baseSha}`]
      : ["-C", repo.topLevel, "rev-list", repo.headSha];
  const revListRes = await runGit(revListArgs, options);
  if (revListRes.exitCode !== 0) {
    return { ok: false, detail: "Unable to enumerate outgoing commits." };
  }
  const commits = revListRes.stdout
    .toString("utf8")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const commit of commits) {
    // 1. Scan commit message for secrets.
    const msgRes = await runGit(["-C", repo.topLevel, "log", "-n", "1", "--format=%B", commit], options);
    if (msgRes.exitCode !== 0) {
      return { ok: false, detail: "Unable to read outgoing commit message." };
    }
    const msgScan = scanTextForSecrets(msgRes.stdout.toString("utf8"));
    if (msgScan.sensitive) {
      return {
        ok: false,
        detail: "Outgoing commit message contains sensitive content.",
      };
    }

    // 2. Inspect every file touched by this commit (including changes later reverted).
    const diffRes = await runGit(
      [
        "-C",
        repo.topLevel,
        "diff-tree",
        "--root",
        "-r",
        "-m",
        "--no-commit-id",
        "--raw",
        "-z",
        "--no-renames",
        commit,
      ],
      options,
    );
    if (diffRes.exitCode !== 0) {
      return { ok: false, detail: "Unable to inspect outgoing commit tree." };
    }

    const tokens = splitNulBuffer(diffRes.stdout);
    // Pairs of: ":oldMode newMode oldOid newOid status" and "path"
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const meta = tokens[i];
      const path = tokens[i + 1];
      if (!meta.startsWith(":")) continue;
      const parts = meta.slice(1).split(" ");
      if (parts.length < 5) continue;
      const newMode = parts[1];
      const newOid = parts[3];
      const status = parts[4];

      // Deletions don't introduce new blobs.
      if (status.startsWith("D")) continue;
      // Submodule gitlinks are not file blobs.
      if (newMode === "160000") continue;

      const sizeRes = await runGit(["-C", repo.topLevel, "cat-file", "-s", newOid], options);
      const byteSize = sizeRes.exitCode === 0 ? Number(sizeRes.stdout.toString("utf8").trim()) : maxBlobBytes + 1;
      const elig = checkFileEligibility(path, byteSize, maxBlobBytes);
      if (!elig.allowed) {
        return {
          ok: false,
          detail: `Outgoing commit history contains ineligible file (${elig.reason}).`,
        };
      }

      const blobRes = await runGit(["-C", repo.topLevel, "cat-file", "blob", newOid], {
        ...options,
        maxStdoutBytes: maxBlobBytes + 4096,
      });
      if (blobRes.exitCode !== 0) {
        return { ok: false, detail: "Unable to read outgoing commit blob." };
      }
      const scan = scanBufferForSecrets(blobRes.stdout);
      if (scan.sensitive || scan.opaqueBinary) {
        return {
          ok: false,
          detail: "Outgoing commit history contains sensitive or uninspectable content.",
        };
      }
    }
  }

  return { ok: true, unpushedCommitCount: commits.length };
}

function recordExclusion(excluded: ExclusionCounts, kind: keyof ExclusionCounts): void {
  excluded[kind] += 1;
}

/**
 * Captures a 3-layer shadow-index Git snapshot without modifying source `.git/index`,
 * `HEAD`, branches, object store, or working files.
 */
export async function captureCodeSnapshot(
  cwd: string,
  options: CaptureCodeOptions = {},
): Promise<CaptureCodeResult> {
  const maxBlobBytes = Math.min(options.maxBlobBytes ?? MAX_BLOB_BYTES, MAX_BLOB_BYTES);
  const captureUntracked = options.captureUntracked ?? true;

  return withEmptyHooksDir(async (emptyHooksDir) => {
    const execOpts = {
      runner: options.runner,
      emptyHooksDir,
      signal: options.signal,
    };

    const inspected = await inspectRepository(cwd, {
      ...execOpts,
      fallbackRepoId: options.fallbackRepoId,
    });
    if (inspected.status === "locked") {
      return { status: "deferred", reason: "index_locked" };
    }
    if (inspected.status === "blocked") {
      return inspected;
    }

    const repo = inspected.repo;
    const tokenBefore = await computeConsistencyToken(repo, options.runner);

    // 1. Validate outgoing immutable history first.
    const historyCheck = await validateOutgoingHistory(repo, maxBlobBytes, execOpts);
    if (!historyCheck.ok) {
      return {
        status: "blocked",
        reason: "UNSAFE_HISTORY",
        detail: historyCheck.detail,
      };
    }

    // 2. Create private isolated bare repository Q with source objects as read-only alternates.
    const scratchDir = await mkdtemp(join(tmpdir(), "paseo-capsule-shadow-"));
    const qDir = join(scratchDir, "shadow.git");
    const indexStagedPath = join(scratchDir, "index.staged");
    const indexWorkPath = join(scratchDir, "index.work");
    const bundleFilePath = join(scratchDir, "snapshot.bundle");

    try {
      const initRes = await runGit(
        ["init", "--bare", `--object-format=${repo.objectFormat}`, qDir],
        execOpts,
      );
      if (initRes.exitCode !== 0) {
        return {
          status: "blocked",
          reason: "REPOSITORY_UNAVAILABLE",
          detail: "Failed to initialize shadow Git repository.",
        };
      }
      // Configure read-only alternates via objects/info/alternates (portable across Windows & macOS).
      await writeFile(
        join(qDir, "objects", "info", "alternates"),
        `${toGitPath(repo.objectsDir)}\n`,
        "utf8",
      );

      const { headTree, entries: headEntries } = await readHeadTreeEntries(repo, execOpts);
      const excluded: ExclusionCounts = {
        denied: 0,
        oversized: 0,
        sensitive: 0,
        binary: 0,
        unsupported: 0,
      };
      const excludedPaths = new Set<string>();

      // 3. Build staged entry map (Layer 2) with security filtering.
      const stagedMap = new Map<string, IndexEntry>();
      for (const entry of repo.stagedEntries) {
        const headEntry = headEntries.get(entry.path);
        const unchangedFromHead =
          headEntry !== undefined && headEntry.mode === entry.mode && headEntry.oid === entry.oid;

        if (unchangedFromHead) {
          stagedMap.set(entry.path, { mode: entry.mode, oid: entry.oid });
          continue;
        }

        // Submodule gitlinks are not file blobs.
        if (entry.mode === "160000") {
          recordExclusion(excluded, "unsupported");
          excludedPaths.add(entry.path);
          if (headEntry) stagedMap.set(entry.path, headEntry);
          continue;
        }

        // Symlinks cannot be safely projected across Windows/macOS.
        if (entry.mode === "120000") {
          recordExclusion(excluded, "unsupported");
          excludedPaths.add(entry.path);
          if (headEntry) stagedMap.set(entry.path, headEntry);
          continue;
        }

        const sizeRes = await runGit(["-C", repo.topLevel, "cat-file", "-s", entry.oid], execOpts);
        const sizeBytes =
          sizeRes.exitCode === 0 ? Number(sizeRes.stdout.toString("utf8").trim()) : maxBlobBytes + 1;
        const elig = checkFileEligibility(entry.path, sizeBytes, maxBlobBytes);
        if (!elig.allowed) {
          recordExclusion(
            excluded,
            elig.reason === "denied"
              ? "denied"
              : elig.reason === "oversized"
                ? "oversized"
                : "unsupported",
          );
          excludedPaths.add(entry.path);
          if (headEntry) stagedMap.set(entry.path, headEntry);
          continue;
        }

        const blobRes = await runGit(["-C", repo.topLevel, "cat-file", "blob", entry.oid], {
          ...execOpts,
          maxStdoutBytes: maxBlobBytes + 4096,
        });
        if (blobRes.exitCode !== 0) {
          return {
            status: "blocked",
            reason: "MISSING_OBJECT",
            detail: "Unable to read staged Git blob.",
          };
        }

        const scan = scanBufferForSecrets(blobRes.stdout);
        if (scan.opaqueBinary) {
          recordExclusion(excluded, "binary");
          excludedPaths.add(entry.path);
          if (headEntry) stagedMap.set(entry.path, headEntry);
          continue;
        }
        if (scan.sensitive) {
          recordExclusion(excluded, "sensitive");
          excludedPaths.add(entry.path);
          if (headEntry) stagedMap.set(entry.path, headEntry);
          continue;
        }

        stagedMap.set(entry.path, { mode: entry.mode, oid: entry.oid });
      }

      // 4. Build working tree map (Layer 3): inspect ONLY tracked paths differing on disk via diff-files.
      const workMap = new Map<string, IndexEntry>(stagedMap);
      const qObjectsDir = join(qDir, "objects");

      // `git diff` refreshes the index it reads even with GIT_OPTIONAL_LOCKS=0. On the real index
      // that would modify the user's repository and fail the consistency check below.
      let scratchIndex: string | null = null;
      const getScratchIndex = async (): Promise<string> => {
        if (scratchIndex === null) {
          scratchIndex = join(scratchDir, "index.source");
          await copyFile(repo.indexPath, scratchIndex);
        }
        return scratchIndex;
      };

      const diffFilesRes = await runGit(
        ["-C", repo.topLevel, "diff-files", "--raw", "-z", "--no-renames"],
        execOpts,
      );
      if (diffFilesRes.exitCode !== 0) {
        return {
          status: "blocked",
          reason: "REPOSITORY_UNAVAILABLE",
          detail: "Unable to inspect working-tree differences.",
        };
      }

      const diffTokens = splitNulBuffer(diffFilesRes.stdout);
      for (let i = 0; i + 1 < diffTokens.length; i += 2) {
        const metaPart = diffTokens[i];
        const relPath = diffTokens[i + 1];
        if (!metaPart.startsWith(":") || !relPath) continue;
        if (excludedPaths.has(relPath)) continue;

        const stagedEntry = stagedMap.get(relPath);
        if (!stagedEntry) continue;
        if (stagedEntry.mode === "160000" || stagedEntry.mode === "120000") continue;

        const parts = metaPart.slice(1).split(" ");
        if (parts.length < 5) continue;
        const statusCode = parts[4];

        if (statusCode.startsWith("D")) {
          // Unstaged deletion on disk.
          workMap.delete(relPath);
          continue;
        }

        // Confirm content/mode actually differs under repo CRLF/gitattributes rules before scanning
        // (avoids false positives on clean unmodified committed files whose mtime/CRLF stat differs).
        const quietDiffRes = await runGit(
          ["-C", repo.topLevel, "diff", "--quiet", "--", relPath],
          { ...execOpts, env: { GIT_INDEX_FILE: await getScratchIndex() } },
        );
        if (quietDiffRes.exitCode === 0) {
          continue;
        }

        const absPath = join(repo.topLevel, relPath);
        let st;
        try {
          st = await lstat(absPath);
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
            workMap.delete(relPath);
            continue;
          }
          recordExclusion(excluded, "unsupported");
          continue;
        }

        if (!st.isFile() || st.isSymbolicLink()) {
          recordExclusion(excluded, "unsupported");
          continue;
        }

        const headEntry = headEntries.get(relPath);
        const elig = checkFileEligibility(relPath, st.size, maxBlobBytes);
        if (!elig.allowed) {
          recordExclusion(
            excluded,
            elig.reason === "denied"
              ? "denied"
              : elig.reason === "oversized"
                ? "oversized"
                : "unsupported",
          );
          excludedPaths.add(relPath);
          if (headEntry) {
            stagedMap.set(relPath, headEntry);
            workMap.set(relPath, headEntry);
          } else {
            stagedMap.delete(relPath);
            workMap.delete(relPath);
          }
          continue;
        }

        // Read and scan BEFORE writing any object into Q/objects.
        const diskBytes = await readFile(absPath);
        const scan = scanBufferForSecrets(diskBytes);
        if (scan.opaqueBinary || scan.sensitive) {
          recordExclusion(excluded, scan.opaqueBinary ? "binary" : "sensitive");
          excludedPaths.add(relPath);
          // Suppress affected mutable file from BOTH layers; preserve HEAD baseline if any.
          if (headEntry) {
            stagedMap.set(relPath, headEntry);
            workMap.set(relPath, headEntry);
          } else {
            stagedMap.delete(relPath);
            workMap.delete(relPath);
          }
          continue;
        }

        // Hash using source repo normalization rules (`--path`) into Q/objects.
        const hashRes = await runGit(
          ["-C", repo.topLevel, "hash-object", "-w", `--path=${relPath}`, "--stdin"],
          {
            ...execOpts,
            env: {
              GIT_OBJECT_DIRECTORY: qObjectsDir,
            },
            stdin: diskBytes,
          },
        );
        if (hashRes.exitCode !== 0) {
          return {
            status: "blocked",
            reason: "REPOSITORY_UNAVAILABLE",
            detail: "Unable to hash working-tree file into shadow object store.",
          };
        }
        const workOid = hashRes.stdout.toString("utf8").trim();
        const workMode =
          process.platform === "win32"
            ? stagedEntry.mode
            : (st.mode & 0o111) !== 0
              ? "100755"
              : "100644";

        if (workOid !== stagedEntry.oid || workMode !== stagedEntry.mode) {
          workMap.set(relPath, { mode: workMode, oid: workOid });
        }
      }

      // Permitted untracked files (including files recreated on disk after staged deletion).
      let untrackedCount = 0;
      if (captureUntracked) {
        const untrackedRes = await runGit(
          ["-C", repo.topLevel, "ls-files", "--others", "--exclude-standard", "-z"],
          execOpts,
        );
        if (untrackedRes.exitCode === 0 && untrackedRes.stdout.length > 0) {
          for (const relPath of splitNulBuffer(untrackedRes.stdout)) {
            if (!relPath) continue;
            if (excludedPaths.has(relPath)) continue;

            const absPath = join(repo.topLevel, relPath);
            let st;
            try {
              st = await lstat(absPath);
            } catch {
              continue;
            }
            if (!st.isFile() || st.isSymbolicLink()) {
              recordExclusion(excluded, "unsupported");
              continue;
            }

            const elig = checkFileEligibility(relPath, st.size, maxBlobBytes);
            if (!elig.allowed) {
              recordExclusion(
                excluded,
                elig.reason === "denied"
                  ? "denied"
                  : elig.reason === "oversized"
                    ? "oversized"
                    : "unsupported",
              );
              continue;
            }

            const rawBytes = await readFile(absPath);
            const scan = scanBufferForSecrets(rawBytes);
            if (scan.opaqueBinary) {
              recordExclusion(excluded, "binary");
              continue;
            }
            if (scan.sensitive) {
              recordExclusion(excluded, "sensitive");
              continue;
            }

            // Preserve original raw bytes for untracked files (`--no-filters`).
            const hashRes = await runGit(["hash-object", "-w", "--no-filters", "--stdin"], {
              ...execOpts,
              env: {
                GIT_DIR: qDir,
                GIT_OBJECT_DIRECTORY: qObjectsDir,
              },
              stdin: rawBytes,
            });
            if (hashRes.exitCode !== 0) {
              return {
                status: "blocked",
                reason: "REPOSITORY_UNAVAILABLE",
                detail: "Unable to hash untracked file into shadow object store.",
              };
            }
            const oid = hashRes.stdout.toString("utf8").trim();
            const mode = process.platform !== "win32" && (st.mode & 0o111) !== 0 ? "100755" : "100644";
            workMap.set(relPath, { mode, oid });
            untrackedCount += 1;
          }
        }
      }

      // 5. Write staged tree I and working tree W inside isolated shadow repo Q.
      const indexTree = await writeTreeFromEntries(qDir, indexStagedPath, stagedMap, execOpts);
      const workTree = await writeTreeFromEntries(qDir, indexWorkPath, workMap, execOpts);

      // 6. Re-check source consistency token & lock quiescence before producing bundle.
      let lockPresent = false;
      try {
        await access(`${repo.indexPath}.lock`);
        lockPresent = true;
      } catch {
        lockPresent = false;
      }
      const tokenAfter = await computeConsistencyToken(repo, options.runner);
      if (lockPresent || tokenBefore !== tokenAfter) {
        return {
          status: "blocked",
          reason: "UNSTABLE_CAPTURE",
          detail: "Repository state changed while capturing snapshot.",
        };
      }

      const totalExcluded =
        excluded.denied +
        excluded.oversized +
        excluded.sensitive +
        excluded.binary +
        excluded.unsupported;
      const coverage: "exact" | "filtered" = totalExcluded > 0 ? "filtered" : "exact";

      const fingerprint = sha256Hex(
        canonicalJson({
          repoId: repo.repoId,
          objectFormat: repo.objectFormat,
          baseSha: repo.baseSha,
          headSha: repo.headSha,
          indexTree,
          workTree,
          headState: repo.headState,
          sourceBranch: repo.sourceBranch,
          coverage,
          excluded,
          policyVersion: REDACTION_POLICY_VERSION,
        }),
      );

      // Check whether destination can reconstruct completely without a bundle.
      const emptyTreeSha =
        repo.objectFormat === "sha256"
          ? "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321"
          : "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

      const isEmptyUnborn =
        repo.headState === "unborn" && indexTree === emptyTreeSha && workTree === emptyTreeSha;
      const isCleanAtBase =
        repo.headSha !== null &&
        repo.baseSha !== null &&
        repo.baseSha === repo.headSha &&
        headTree !== null &&
        indexTree === headTree &&
        workTree === headTree &&
        untrackedCount === 0;

      if (isEmptyUnborn || isCleanAtBase) {
        const meta: CodeSnapshotMeta = {
          version: 1,
          repoId: repo.repoId,
          objectFormat: repo.objectFormat,
          sourceBranch: repo.sourceBranch,
          headState: repo.headState,
          baseSha: repo.baseSha,
          headSha: repo.headSha,
          indexTree,
          workTree,
          indexCommit: null,
          workCommit: null,
          bundle: null,
          fingerprint,
          workspaceSubdir: repo.workspaceSubdir,
          coverage,
          untrackedCount,
          unpushedCommitCount: historyCheck.unpushedCommitCount,
          excluded,
          sourceAutoCrlf: repo.autoCrlf,
        };
        return { status: "captured", meta, bundleBytes: null };
      }

      // 7. Create deterministic synthetic commits SI and SW strictly inside Q.
      const synthEnv = {
        GIT_DIR: qDir,
        GIT_AUTHOR_NAME: SYNTHETIC_AUTHOR_NAME,
        GIT_AUTHOR_EMAIL: SYNTHETIC_AUTHOR_EMAIL,
        GIT_AUTHOR_DATE: SYNTHETIC_TIMESTAMP,
        GIT_COMMITTER_NAME: SYNTHETIC_AUTHOR_NAME,
        GIT_COMMITTER_EMAIL: SYNTHETIC_AUTHOR_EMAIL,
        GIT_COMMITTER_DATE: SYNTHETIC_TIMESTAMP,
      };

      const siArgs =
        repo.headSha !== null
          ? ["commit-tree", indexTree, "-p", repo.headSha, "-m", "Capsule index"]
          : ["commit-tree", indexTree, "-m", "Capsule index"];
      const siRes = await runGit(siArgs, { ...execOpts, env: synthEnv });
      if (siRes.exitCode !== 0) {
        return {
          status: "blocked",
          reason: "REPOSITORY_UNAVAILABLE",
          detail: "Failed to create synthetic index commit.",
        };
      }
      const indexCommit = siRes.stdout.toString("utf8").trim();

      const swRes = await runGit(
        ["commit-tree", workTree, "-p", indexCommit, "-m", "Capsule worktree"],
        { ...execOpts, env: synthEnv },
      );
      if (swRes.exitCode !== 0) {
        return {
          status: "blocked",
          reason: "REPOSITORY_UNAVAILABLE",
          detail: "Failed to create synthetic worktree commit.",
        };
      }
      const workCommit = swRes.stdout.toString("utf8").trim();

      const refRes = await runGit(["update-ref", SYNTHETIC_BUNDLE_REF, workCommit], {
        ...execOpts,
        env: synthEnv,
      });
      if (refRes.exitCode !== 0) {
        return {
          status: "blocked",
          reason: "REPOSITORY_UNAVAILABLE",
          detail: "Failed to update synthetic bundle ref.",
        };
      }

      // 8. Create thin v3 Git bundle in Q.
      const bundleArgs =
        repo.baseSha !== null
          ? ["bundle", "create", "--version=3", bundleFilePath, SYNTHETIC_BUNDLE_REF, `^${repo.baseSha}`]
          : ["bundle", "create", "--version=3", bundleFilePath, SYNTHETIC_BUNDLE_REF];
      const bundleRes = await runGit(bundleArgs, { ...execOpts, env: { GIT_DIR: qDir } });
      if (bundleRes.exitCode !== 0) {
        return {
          status: "blocked",
          reason: "REPOSITORY_UNAVAILABLE",
          detail: "Failed to create Git snapshot bundle.",
        };
      }

      const rawBundle = await readFile(bundleFilePath);
      const { sanitized } = parseAndSanitizeBundle(
        rawBundle,
        SYNTHETIC_BUNDLE_REF,
        workCommit,
        repo.objectFormat,
      );

      if (sanitized.byteLength > maxBlobBytes) {
        return {
          status: "blocked",
          reason: "BUNDLE_TOO_LARGE",
          detail: `Git bundle (${sanitized.byteLength} bytes) exceeds ${maxBlobBytes} byte cap.`,
        };
      }

      const meta: CodeSnapshotMeta = {
        version: 1,
        repoId: repo.repoId,
        objectFormat: repo.objectFormat,
        sourceBranch: repo.sourceBranch,
        headState: repo.headState,
        baseSha: repo.baseSha,
        headSha: repo.headSha,
        indexTree,
        workTree,
        indexCommit,
        workCommit,
        bundle: null, // Populated by encryption layer with ciphertext sha256 + bytes
        fingerprint,
        workspaceSubdir: repo.workspaceSubdir,
        coverage,
        untrackedCount,
        unpushedCommitCount: historyCheck.unpushedCommitCount,
        excluded,
        sourceAutoCrlf: repo.autoCrlf,
      };

      return { status: "captured", meta, bundleBytes: sanitized };
    } finally {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
    }
  });
}
