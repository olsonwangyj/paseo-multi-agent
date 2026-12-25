import { spawn } from "node:child_process";

export interface ProcessRunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: Uint8Array | string;
  timeoutMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  signal?: AbortSignal;
}

export interface ProcessRunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: Buffer;
  timedOut: boolean;
  spawnErrorCode?: string;
}

export interface ProcessRunner {
  run(
    command: string,
    args: readonly string[],
    options?: ProcessRunOptions,
  ): Promise<ProcessRunResult>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_STDOUT_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_STDERR_BYTES = 1 * 1024 * 1024;

export const defaultProcessRunner: ProcessRunner = {
  run(command, args, options = {}) {
    return new Promise<ProcessRunResult>((resolve) => {
      const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const maxStdoutBytes = options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES;
      const maxStderrBytes = options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;

      let settled = false;
      let timedOut = false;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutLen = 0;
      let stderrLen = 0;
      let overflowed = false;

      const child = spawn(command, [...args], {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });

      const finish = (result: ProcessRunResult) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (options.signal) {
          options.signal.removeEventListener("abort", onAbort);
        }
        resolve(result);
      };

      const killChild = () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      };

      const onAbort = () => {
        timedOut = true;
        killChild();
      };

      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
        } else {
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              killChild();
            }, timeoutMs)
          : null;

      child.stdout.on("data", (chunk: Buffer) => {
        if (overflowed) return;
        stdoutLen += chunk.length;
        if (stdoutLen > maxStdoutBytes) {
          overflowed = true;
          killChild();
          return;
        }
        stdoutChunks.push(chunk);
      });

      child.stderr.on("data", (chunk: Buffer) => {
        if (stderrLen >= maxStderrBytes) return;
        const remaining = maxStderrBytes - stderrLen;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        stderrChunks.push(slice);
        stderrLen += slice.length;
      });

      child.on("error", (err: NodeJS.ErrnoException) => {
        finish({
          exitCode: null,
          signal: null,
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
          timedOut,
          spawnErrorCode: err.code ?? "SPAWN_ERROR",
        });
      });

      child.on("close", (code, signal) => {
        finish({
          exitCode: overflowed ? -1 : code,
          signal,
          stdout: overflowed ? Buffer.alloc(0) : Buffer.concat(stdoutChunks, stdoutLen),
          stderr: Buffer.concat(stderrChunks, stderrLen),
          timedOut,
          spawnErrorCode: overflowed ? "OUTPUT_LIMIT_EXCEEDED" : undefined,
        });
      });

      child.stdin.on("error", () => {
        // Ignore EPIPE when child exits early.
      });

      if (options.stdin !== undefined) {
        child.stdin.end(options.stdin);
      } else {
        child.stdin.end();
      }
    });
  },
};
