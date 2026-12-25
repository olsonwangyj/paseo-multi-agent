import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapsuleSyncError } from "../../shared/errors";
import { defaultProcessRunner, type ProcessRunner, type ProcessRunResult } from "../process";

export interface GitExecOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdin?: Uint8Array | string;
  timeoutMs?: number;
  maxStdoutBytes?: number;
  signal?: AbortSignal;
  runner?: ProcessRunner;
  emptyHooksDir?: string;
}

const DEFAULT_GIT_TIMEOUT_MS = 60_000;

/**
 * Builds a clean child environment stripped of inherited `GIT_*` overrides so external
 * Git variables never interfere with shadow-index or quarantine operations.
 */
export function buildSafeGitEnv(
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase().startsWith("GIT_")) continue;
    if (value !== undefined) env[key] = value;
  }
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_NO_REPLACE_OBJECTS = "1";
  env.GIT_NO_LAZY_FETCH = "1";
  env.LC_ALL = "C";

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

export async function runGit(
  args: readonly string[],
  options: GitExecOptions = {},
): Promise<ProcessRunResult> {
  const runner = options.runner ?? defaultProcessRunner;
  const prefixArgs: string[] = [
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.untrackedCache=false",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "tag.gpgsign=false",
    "-c",
    "gc.auto=0",
    "-c",
    "diff.external=",
  ];
  if (options.emptyHooksDir) {
    prefixArgs.push("-c", `core.hooksPath=${options.emptyHooksDir}`);
  }
  return runner.run("git", [...prefixArgs, ...args], {
    cwd: options.cwd,
    env: buildSafeGitEnv(options.env),
    stdin: options.stdin,
    timeoutMs: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    maxStdoutBytes: options.maxStdoutBytes ?? 64 * 1024 * 1024,
    maxStderrBytes: 1 * 1024 * 1024,
    signal: options.signal,
  });
}

export async function runGitOrThrow(
  args: readonly string[],
  options: GitExecOptions = {},
  errorCode: "REPOSITORY_UNAVAILABLE" | "RESTORE_FAILED" = "REPOSITORY_UNAVAILABLE",
  errorMessage = "Git operation failed.",
): Promise<Buffer> {
  const res = await runGit(args, options);
  if (res.spawnErrorCode || res.timedOut || res.exitCode !== 0) {
    throw new CapsuleSyncError(errorCode, errorMessage, res.timedOut);
  }
  return res.stdout;
}

export function splitNulBuffer(buf: Buffer): string[] {
  if (buf.length === 0) return [];
  const items: string[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0) {
      items.push(buf.subarray(start, i).toString("utf8"));
      start = i + 1;
    }
  }
  if (start < buf.length) {
    items.push(buf.subarray(start).toString("utf8"));
  }
  return items;
}

export function toGitPath(fsPath: string): string {
  return fsPath.replace(/\\/g, "/");
}

export async function withEmptyHooksDir<T>(fn: (hooksDir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-git-hooks-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
