import { access } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { CodeBlockReason, Digest, GitOid, RelativePath } from "../../shared/schemas";
import { validateRelativePath } from "../../shared/paths";
import type { ProcessRunner } from "../process";
import { sha256Hex } from "../security/signatures";
import { runGit, splitNulBuffer, toGitPath } from "./exec";

export interface StageIndexEntry {
  mode: string;
  oid: GitOid;
  stage: number;
  path: string;
}

export interface InspectedRepository {
  topLevel: string;
  gitDir: string;
  commonDir: string;
  indexPath: string;
  objectsDir: string;
  objectFormat: "sha1" | "sha256";
  autoCrlf: "true" | "false" | "input";
  repoId: Digest;
  canonicalRemote: string | null;
  workspaceSubdir: RelativePath | null;
  headState: "attached" | "detached" | "unborn";
  sourceBranch: string | null;
  headSha: GitOid | null;
  baseSha: GitOid | null;
  stagedEntries: StageIndexEntry[];
}

export type InspectResult =
  | { status: "ok"; repo: InspectedRepository }
  | { status: "locked" }
  | { status: "blocked"; reason: CodeBlockReason; detail: string };

/**
 * Normalizes SSH, SCP-like, and HTTPS Git remote URLs into a canonical portable identifier:
 * e.g. `git@github.com:Example/Project.git` -> `github.com/Example/Project`.
 * Strips credentials, query strings, fragments, trailing slashes, default ports, and `.git`.
 */
export function normalizeRemoteUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";

  let urlToParse = trimmed;
  // Convert SCP-like syntax: [user@]host:path (avoiding Windows drive letters like C:\...)
  const scpMatch = /^(?:[^/@:\s]+@)?([A-Za-z0-9.-]+):([^/\\].*)$/.exec(trimmed);
  if (scpMatch && !trimmed.includes("://") && scpMatch[1].length > 1) {
    urlToParse = `ssh://${scpMatch[1]}/${scpMatch[2]}`;
  }

  try {
    const parsed = new URL(urlToParse);
    if (parsed.protocol === "file:") {
      // Local bare path (used in tests or local remotes): strip file:// and trailing .git
      let filePath = decodeURIComponent(parsed.pathname).replace(/\\/g, "/");
      filePath = filePath.replace(/\/+$/, "").replace(/\.git$/i, "");
      return `file:${filePath}`;
    }

    const host = parsed.hostname.toLowerCase();
    const port = parsed.port;
    const isDefaultPort =
      !port ||
      (parsed.protocol === "ssh:" && port === "22") ||
      (parsed.protocol === "https:" && port === "443") ||
      (parsed.protocol === "http:" && port === "80") ||
      (parsed.protocol === "git:" && port === "9418");
    const hostPort = isDefaultPort ? host : `${host}:${port}`;

    let pathPart = parsed.pathname.replace(/\/+$/, "");
    if (pathPart.toLowerCase().endsWith(".git")) {
      pathPart = pathPart.slice(0, -4);
    }
    pathPart = pathPart.replace(/^\/+/, "");
    return pathPart ? `${hostPort}/${pathPart}` : hostPort;
  } catch {
    // Plain filesystem path (e.g. `D:\temp\origin.git` or `/tmp/origin.git`)
    const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "").replace(/\.git$/i, "");
    return `local:${normalized}`;
  }
}

export function computeRepoIdFromRemote(rawUrl: string): Digest {
  return sha256Hex(normalizeRemoteUrl(rawUrl));
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function resolveGitPath(baseCwd: string, rawPath: string): string {
  const trimmed = rawPath.trim();
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseCwd, trimmed);
}

export interface InspectOptions {
  runner?: ProcessRunner;
  emptyHooksDir?: string;
  fallbackRepoId?: Digest;
  signal?: AbortSignal;
}

export async function resolveRepoIdentity(
  cwd: string,
  options: InspectOptions = {},
): Promise<{ topLevel: string; repoId: Digest; canonicalRemote: string | null } | null> {
  const topRes = await runGit(["-C", cwd, "rev-parse", "--show-toplevel"], options);
  if (topRes.exitCode !== 0) return null;
  const topLevel = resolve(topRes.stdout.toString("utf8").trim());

  let remoteUrl: string | null = null;
  const originRes = await runGit(["-C", topLevel, "remote", "get-url", "origin"], options);
  if (originRes.exitCode === 0 && originRes.stdout.toString("utf8").trim()) {
    remoteUrl = originRes.stdout.toString("utf8").trim();
  } else {
    // Try upstream remote if configured
    const branchRes = await runGit(["-C", topLevel, "symbolic-ref", "--short", "-q", "HEAD"], options);
    const branchName = branchRes.exitCode === 0 ? branchRes.stdout.toString("utf8").trim() : "";
    if (branchName) {
      const remRes = await runGit(["-C", topLevel, "config", "--get", `branch.${branchName}.remote`], options);
      const remName = remRes.exitCode === 0 ? remRes.stdout.toString("utf8").trim() : "";
      if (remName) {
        const urlRes = await runGit(["-C", topLevel, "remote", "get-url", remName], options);
        if (urlRes.exitCode === 0 && urlRes.stdout.toString("utf8").trim()) {
          remoteUrl = urlRes.stdout.toString("utf8").trim();
        }
      }
    }
  }

  if (remoteUrl) {
    const canonicalRemote = normalizeRemoteUrl(remoteUrl);
    return {
      topLevel,
      canonicalRemote,
      repoId: sha256Hex(canonicalRemote),
    };
  }

  return {
    topLevel,
    canonicalRemote: null,
    repoId: options.fallbackRepoId ?? sha256Hex(`local:${toGitPath(topLevel).toLowerCase()}`),
  };
}

export async function hasCommit(
  repoPath: string,
  sha: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const res = await runGit(["-C", repoPath, "cat-file", "-e", `${sha}^{commit}`], { signal });
  return res.exitCode === 0;
}

export async function inspectRepository(
  cwd: string,
  options: InspectOptions = {},
): Promise<InspectResult> {
  const identity = await resolveRepoIdentity(cwd, options);
  if (!identity) {
    return {
      status: "blocked",
      reason: "REPOSITORY_UNAVAILABLE",
      detail: "Working directory is not inside a Git repository.",
    };
  }
  const { topLevel, repoId, canonicalRemote } = identity;

  const [gitDirRes, commonDirRes, indexRes, objectsRes, formatRes, autocrlfRes] = await Promise.all([
    runGit(["-C", topLevel, "rev-parse", "--absolute-git-dir"], options),
    runGit(["-C", topLevel, "rev-parse", "--git-common-dir"], options),
    runGit(["-C", topLevel, "rev-parse", "--git-path", "index"], options),
    runGit(["-C", topLevel, "rev-parse", "--git-path", "objects"], options),
    runGit(["-C", topLevel, "rev-parse", "--show-object-format=storage"], options),
    runGit(["-C", topLevel, "config", "--get", "core.autocrlf"], options),
  ]);

  if (gitDirRes.exitCode !== 0 || indexRes.exitCode !== 0 || objectsRes.exitCode !== 0) {
    return {
      status: "blocked",
      reason: "REPOSITORY_UNAVAILABLE",
      detail: "Unable to resolve Git repository metadata paths.",
    };
  }

  const gitDir = resolveGitPath(topLevel, gitDirRes.stdout.toString("utf8"));
  const commonDir = resolveGitPath(topLevel, commonDirRes.stdout.toString("utf8"));
  const indexPath = resolveGitPath(topLevel, indexRes.stdout.toString("utf8"));
  const objectsDir = resolveGitPath(topLevel, objectsRes.stdout.toString("utf8"));

  const fmtRaw = formatRes.exitCode === 0 ? formatRes.stdout.toString("utf8").trim() : "sha1";
  const objectFormat: "sha1" | "sha256" = fmtRaw === "sha256" ? "sha256" : "sha1";

  const crlfRaw = autocrlfRes.exitCode === 0 ? autocrlfRes.stdout.toString("utf8").trim().toLowerCase() : "false";
  const autoCrlf: "true" | "false" | "input" =
    crlfRaw === "true" ? "true" : crlfRaw === "input" ? "input" : "false";

  // Quiescence check: never delete or wait on index.lock.
  if (await pathExists(`${indexPath}.lock`)) {
    return { status: "locked" };
  }

  // Reject in-progress merge, rebase, cherry-pick, or revert states.
  const inProgressMarkers = [
    "MERGE_HEAD",
    "REBASE_HEAD",
    "rebase-merge",
    "rebase-apply",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
  ];
  for (const marker of inProgressMarkers) {
    if (await pathExists(resolve(gitDir, marker))) {
      return {
        status: "blocked",
        reason: "UNSUPPORTED_INDEX",
        detail: `Repository has an in-progress Git operation (${marker}).`,
      };
    }
  }

  // Check unresolved merge conflicts.
  const unmergedRes = await runGit(["-C", topLevel, "ls-files", "--unmerged", "-z"], options);
  if (unmergedRes.exitCode === 0 && unmergedRes.stdout.length > 0) {
    return {
      status: "blocked",
      reason: "UNSUPPORTED_INDEX",
      detail: "Repository contains unresolved merge conflicts.",
    };
  }

  // Check sparse / skip-worktree entries.
  const flagsRes = await runGit(["-C", topLevel, "ls-files", "-v", "-z"], options);
  if (flagsRes.exitCode === 0 && flagsRes.stdout.length > 0) {
    for (const item of splitNulBuffer(flagsRes.stdout)) {
      if (item.startsWith("S ")) {
        return {
          status: "blocked",
          reason: "UNSUPPORTED_INDEX",
          detail: "Sparse or skip-worktree index entries are not supported.",
        };
      }
    }
  }

  // Determine HEAD state and branch.
  const symRes = await runGit(["-C", topLevel, "symbolic-ref", "-q", "HEAD"], options);
  const headRes = await runGit(["-C", topLevel, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], options);

  let headState: "attached" | "detached" | "unborn";
  let sourceBranch: string | null = null;
  let headSha: GitOid | null = null;

  if (headRes.exitCode !== 0 || !headRes.stdout.toString("utf8").trim()) {
    headState = "unborn";
    if (symRes.exitCode === 0) {
      const ref = symRes.stdout.toString("utf8").trim();
      sourceBranch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref || null;
    }
  } else {
    headSha = headRes.stdout.toString("utf8").trim();
    if (symRes.exitCode === 0) {
      headState = "attached";
      const ref = symRes.stdout.toString("utf8").trim();
      sourceBranch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref || null;
    } else {
      headState = "detached";
      sourceBranch = null;
    }
  }

  // Determine base commit (merge-base with upstream or remote default branch).
  let baseSha: GitOid | null = null;
  if (headSha !== null) {
    const candidateRefs = [
      "@{upstream}^{commit}",
      "refs/remotes/origin/HEAD^{commit}",
      "refs/remotes/origin/main^{commit}",
      "refs/remotes/origin/master^{commit}",
    ];
    for (const ref of candidateRefs) {
      const refRes = await runGit(["-C", topLevel, "rev-parse", "--verify", "--quiet", ref], options);
      const remoteCommit = refRes.exitCode === 0 ? refRes.stdout.toString("utf8").trim() : "";
      if (remoteCommit) {
        const mbRes = await runGit(["-C", topLevel, "merge-base", headSha, remoteCommit], options);
        const mb = mbRes.exitCode === 0 ? mbRes.stdout.toString("utf8").trim() : "";
        if (mb) {
          baseSha = mb;
          break;
        }
      }
    }
  }

  // Parse stage entries from `git ls-files --stage -z`.
  const stageRes = await runGit(["-C", topLevel, "ls-files", "--stage", "-z"], options);
  if (stageRes.exitCode !== 0) {
    return {
      status: "blocked",
      reason: "REPOSITORY_UNAVAILABLE",
      detail: "Unable to read repository index.",
    };
  }
  const stagedEntries: StageIndexEntry[] = [];
  for (const record of splitNulBuffer(stageRes.stdout)) {
    const tabIdx = record.indexOf("\t");
    if (tabIdx === -1) continue;
    const metaPart = record.slice(0, tabIdx);
    const path = record.slice(tabIdx + 1);
    const parts = metaPart.split(" ");
    if (parts.length < 3) continue;
    const stage = Number(parts[2]);
    if (stage !== 0) {
      return {
        status: "blocked",
        reason: "UNSUPPORTED_INDEX",
        detail: "Repository index contains non-zero merge stages.",
      };
    }
    stagedEntries.push({
      mode: parts[0],
      oid: parts[1],
      stage,
      path,
    });
  }

  // Check gitattributes for unsupported clean/smudge filters, working-tree-encoding, or ident.
  if (stagedEntries.length > 0) {
    const attrInput = stagedEntries.map((e) => e.path).join("\0") + "\0";
    const attrRes = await runGit(
      ["-C", topLevel, "check-attr", "-z", "--stdin", "filter", "working-tree-encoding", "ident"],
      { ...options, stdin: attrInput },
    );
    if (attrRes.exitCode === 0 && attrRes.stdout.length > 0) {
      const tokens = splitNulBuffer(attrRes.stdout);
      // Output triplets: path, attr, value
      for (let i = 0; i + 2 < tokens.length; i += 3) {
        const attr = tokens[i + 1];
        const value = tokens[i + 2];
        if (value === "unspecified" || value === "unset" || value === "false") continue;
        if (attr === "filter" || attr === "working-tree-encoding" || attr === "ident") {
          return {
            status: "blocked",
            reason: "UNSUPPORTED_FILTER",
            detail: `Unsupported gitattribute "${attr}=${value}" cannot be safely reproduced.`,
          };
        }
      }
    }
  }

  // Resolve optional workspace subdirectory relative to topLevel.
  const relCwd = toGitPath(relative(topLevel, resolve(cwd)));
  let workspaceSubdir: RelativePath | null = null;
  if (relCwd && relCwd !== ".") {
    const check = validateRelativePath(relCwd);
    if (check.ok) {
      workspaceSubdir = relCwd;
    }
  }

  return {
    status: "ok",
    repo: {
      topLevel,
      gitDir,
      commonDir,
      indexPath,
      objectsDir,
      objectFormat,
      autoCrlf,
      repoId,
      canonicalRemote,
      workspaceSubdir,
      headState,
      sourceBranch,
      headSha,
      baseSha,
      stagedEntries,
    },
  };
}
