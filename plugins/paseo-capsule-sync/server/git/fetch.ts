import type { Digest, GitOid } from "../../shared/schemas";
import { runGit, withEmptyHooksDir } from "./exec";
import { computeRepoIdFromRemote, hasCommit } from "./inspect";

const FETCH_BUDGET_MS = 15_000;

/** Credential helpers and SSH must fail instead of prompting: nobody is watching this process. */
const NON_INTERACTIVE_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  SSH_ASKPASS_REQUIRE: "never",
};

/** Picks the configured remote that is the capsule's repository, else `origin`. */
async function selectRemote(
  repoPath: string,
  repoId: Digest,
  signal: AbortSignal,
): Promise<string | null> {
  const listed = await runGit(["-C", repoPath, "remote"], { signal });
  if (listed.exitCode !== 0) return null;
  const names = listed.stdout
    .toString("utf8")
    .split(/\r?\n/)
    .map((name) => name.trim())
    .filter((name) => name && !name.startsWith("-"));
  for (const name of names) {
    const url = await runGit(["-C", repoPath, "remote", "get-url", name], { signal });
    if (url.exitCode === 0 && computeRepoIdFromRemote(url.stdout.toString("utf8")) === repoId) {
      return name;
    }
  }
  return names.includes("origin") ? "origin" : null;
}

/**
 * Downloads a missing base commit without touching refs, FETCH_HEAD, hooks, tags, or maintenance.
 * Returns whether the commit exists locally afterwards. The whole attempt shares one 15 s budget.
 *
 * Only takeover and resume may call this; read-only paths such as inspect must stay offline.
 */
export async function fetchMissingBase(input: {
  repoPath: string;
  repoId: Digest;
  baseSha: GitOid;
  signal?: AbortSignal;
  budgetMs?: number;
}): Promise<boolean> {
  const { repoPath, repoId, baseSha } = input;
  if (input.signal?.aborted) return false;
  const controller = new AbortController();
  const { signal } = controller;
  const abort = () => controller.abort();
  const timer = setTimeout(abort, input.budgetMs ?? FETCH_BUDGET_MS);
  input.signal?.addEventListener("abort", abort, { once: true });
  try {
    const remote = await selectRemote(repoPath, repoId, signal);
    return remote !== null && (await fetchFrom(repoPath, remote, baseSha, signal));
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", abort);
  }
}

function fetchFrom(
  repoPath: string,
  remote: string,
  baseSha: GitOid,
  signal: AbortSignal,
): Promise<boolean> {
  return withEmptyHooksDir(async (emptyHooksDir) => {
    // Most servers allow requesting a commit by ID; fall back to all branch tips for those that
    // do not. The empty refmap keeps remote-tracking refs unchanged either way.
    for (const refspec of [baseSha, "refs/heads/*"]) {
      if (signal.aborted) return false;
      await runGit(
        [
          "-c",
          "maintenance.auto=0",
          "-C",
          repoPath,
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-write-fetch-head",
          "--no-recurse-submodules",
          "--refmap=",
          remote,
          refspec,
        ],
        { emptyHooksDir, env: NON_INTERACTIVE_ENV, timeoutMs: FETCH_BUDGET_MS, signal },
      );
      if (await hasCommit(repoPath, baseSha)) return true;
    }
    return false;
  });
}
