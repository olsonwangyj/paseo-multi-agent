import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CapsuleSyncError } from "../../shared/errors";
import type { SecretName } from "../../shared/rpc";
import { defaultProcessRunner, type ProcessRunner } from "../process";
import type { SecretStore } from "./secrets";

const PROTECT_SCRIPT = [
  "Add-Type -AssemblyName System.Security;",
  "$in = [Console]::In.ReadToEnd().Trim();",
  "$bytes = [Convert]::FromBase64String($in);",
  "$protected = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);",
  "[Console]::Out.Write([Convert]::ToBase64String($protected))",
].join(" ");

const UNPROTECT_SCRIPT = [
  "Add-Type -AssemblyName System.Security;",
  "$in = [Console]::In.ReadToEnd().Trim();",
  "$protected = [Convert]::FromBase64String($in);",
  "$bytes = [System.Security.Cryptography.ProtectedData]::Unprotect($protected, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);",
  "[Console]::Out.Write([Convert]::ToBase64String($bytes))",
].join(" ");

interface DpapiStoreFile {
  version: 1;
  records: Partial<Record<SecretName, string>>;
}

export interface WindowsDpapiSecretStoreOptions {
  filePath?: string;
  powershellBinary?: string;
  runner?: ProcessRunner;
}

export function defaultWindowsDpapiFilePath(): string {
  return join(homedir(), ".paseo", "paseo-capsule-sync.secrets.dpapi");
}

/**
 * Windows native secret store using DPAPI CurrentUser scope via PowerShell stdin/stdout pipes.
 * Secrets never appear in command arguments, environment variables, or plaintext files.
 */
export class WindowsDpapiSecretStore implements SecretStore {
  readonly kind = "windows-dpapi" as const;
  private readonly filePath: string;
  private readonly powershellBinary: string;
  private readonly runner: ProcessRunner;
  private lock: Promise<void> = Promise.resolve();

  constructor(options: WindowsDpapiSecretStoreOptions = {}) {
    this.filePath = options.filePath ?? defaultWindowsDpapiFilePath();
    this.powershellBinary = options.powershellBinary ?? "powershell.exe";
    this.runner = options.runner ?? defaultProcessRunner;
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.lock;
    let release!: () => void;
    this.lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async loadFile(): Promise<DpapiStoreFile> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        (parsed as { version?: unknown }).version === 1 &&
        typeof (parsed as { records?: unknown }).records === "object" &&
        (parsed as { records?: unknown }).records !== null
      ) {
        return parsed as DpapiStoreFile;
      }
      throw new CapsuleSyncError(
        "SECRET_STORE_UNAVAILABLE",
        "DPAPI secret store file is malformed.",
      );
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { version: 1, records: {} };
      }
      if (err instanceof CapsuleSyncError) throw err;
      throw new CapsuleSyncError(
        "SECRET_STORE_UNAVAILABLE",
        "Unable to read Windows DPAPI secret store.",
      );
    }
  }

  private async saveFile(data: DpapiStoreFile): Promise<void> {
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmpPath, JSON.stringify(data, null, 2) + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
      await rename(tmpPath, this.filePath);
    } catch {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw new CapsuleSyncError(
        "SECRET_STORE_UNAVAILABLE",
        "Unable to persist Windows DPAPI secret store.",
      );
    }
  }

  private async runDpapi(script: string, base64Input: string): Promise<string> {
    const result = await this.runner.run(
      this.powershellBinary,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      {
        stdin: base64Input,
        timeoutMs: 15_000,
        maxStdoutBytes: 256_000,
        maxStderrBytes: 16_384,
      },
    );
    if (result.spawnErrorCode || result.timedOut || result.exitCode !== 0) {
      throw new CapsuleSyncError(
        "SECRET_STORE_UNAVAILABLE",
        "Windows DPAPI protection operation failed.",
      );
    }
    const output = result.stdout.toString("utf8").trim();
    if (!output) {
      throw new CapsuleSyncError(
        "SECRET_STORE_UNAVAILABLE",
        "Windows DPAPI returned an empty result.",
      );
    }
    return output;
  }

  async has(name: SecretName): Promise<boolean> {
    const store = await this.loadFile();
    return typeof store.records[name] === "string" && store.records[name]!.length > 0;
  }

  async read(name: SecretName): Promise<Buffer> {
    const store = await this.loadFile();
    const protectedB64 = store.records[name];
    if (!protectedB64) {
      throw new CapsuleSyncError("SECRET_MISSING", `Secret "${name}" is not configured.`);
    }
    const plainB64 = await this.runDpapi(UNPROTECT_SCRIPT, protectedB64);
    return Buffer.from(plainB64, "base64");
  }

  async write(name: SecretName, value: Buffer): Promise<void> {
    const inputB64 = value.toString("base64");
    const protectedB64 = await this.runDpapi(PROTECT_SCRIPT, inputB64);
    await this.withLock(async () => {
      const store = await this.loadFile();
      store.records[name] = protectedB64;
      await this.saveFile(store);
    });
  }

  async remove(name: SecretName): Promise<void> {
    await this.withLock(async () => {
      const store = await this.loadFile();
      delete store.records[name];
      await this.saveFile(store);
    });
  }
}
