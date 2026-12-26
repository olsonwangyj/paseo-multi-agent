import { randomUUID } from "node:crypto";
import { access, chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { CapsuleSyncError } from "../../shared/errors";
import { MAX_BLOB_BYTES } from "../../shared/schemas";
import { isAgePublicKey } from "../../shared/settings";
import { defaultProcessRunner, type ProcessRunner } from "../process";

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Discovers the `age` executable in common OS install locations when a GUI-launched
 * daemon (Windows Explorer cached PATH or macOS LaunchServices PATH) lacks it.
 */
async function discoverHostAgeBinary(): Promise<string | null> {
  const candidates: string[] = [];
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    const packagesDir = join(localAppData, "Microsoft", "WinGet", "Packages");
    candidates.push(join(localAppData, "Microsoft", "WinGet", "Links", "age.exe"));
    try {
      const entries = await readdir(packagesDir);
      for (const entry of entries) {
        if (entry.toLowerCase().startsWith("filosottile.age")) {
          candidates.push(join(packagesDir, entry, "age", "age.exe"));
          candidates.push(join(packagesDir, entry, "age.exe"));
        }
      }
    } catch {
      // WinGet packages folder absent; continue probing other locations.
    }
    candidates.push(join(homedir(), "scoop", "shims", "age.exe"));
    candidates.push(join("C:\\Program Files", "age", "age.exe"));
    candidates.push(join("C:\\ProgramData", "chocolatey", "bin", "age.exe"));
  } else {
    candidates.push("/opt/homebrew/bin/age");
    candidates.push("/usr/local/bin/age");
    candidates.push("/usr/bin/age");
    candidates.push(join(homedir(), ".local", "bin", "age"));
  }

  for (const candidate of candidates) {
    if (await fileExists(candidate)) {
      return candidate;
    }
  }
  return null;
}

export interface AgeCipherOptions {
  binary?: string;
  runner?: ProcessRunner;
  timeoutMs?: number;
  maxOutputBytes?: number;
  scratchBaseDir?: string;
}

export interface AgeAvailability {
  installed: boolean;
  version: string | null;
  diagnostic: string;
}

const DEFAULT_AGE_TIMEOUT_MS = 30_000;

export class AgeCipher {
  private binary: string;
  private readonly allowFallbackDiscovery: boolean;
  private readonly runner: ProcessRunner;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly scratchBaseDir: string;

  constructor(options: AgeCipherOptions = {}) {
    this.binary = options.binary ?? "age";
    this.allowFallbackDiscovery = options.binary === undefined && options.runner === undefined;
    this.runner = options.runner ?? defaultProcessRunner;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_AGE_TIMEOUT_MS;
    this.maxOutputBytes = options.maxOutputBytes ?? MAX_BLOB_BYTES + 1_048_576;
    this.scratchBaseDir = options.scratchBaseDir ?? tmpdir();
  }

  private async runAge(
    args: string[],
    runOptions: Parameters<ProcessRunner["run"]>[2],
  ) {
    let result = await this.runner.run(this.binary, args, runOptions);
    if (result.spawnErrorCode === "ENOENT" && this.allowFallbackDiscovery && this.binary === "age") {
      const discovered = await discoverHostAgeBinary();
      if (discovered) {
        this.binary = discovered;
        result = await this.runner.run(this.binary, args, runOptions);
      }
    }
    return result;
  }

  async checkInstalled(signal?: AbortSignal): Promise<AgeAvailability> {
    const result = await this.runAge(["--version"], {
      timeoutMs: 5_000,
      maxStdoutBytes: 4096,
      maxStderrBytes: 4096,
      signal,
    });
    if (result.spawnErrorCode === "ENOENT") {
      return {
        installed: false,
        version: null,
        diagnostic:
          'The "age" encryption CLI was not found on PATH. Install age (e.g. `brew install age` on macOS or `winget install FiloSottile.age` / `scoop install age` on Windows).',
      };
    }
    if (result.exitCode !== 0) {
      return {
        installed: false,
        version: null,
        diagnostic: 'The "age" CLI returned a non-zero exit code during version check.',
      };
    }
    const version = result.stdout.toString("utf8").trim() || "unknown";
    return {
      installed: true,
      version,
      diagnostic: `age ${version} is available.`,
    };
  }

  /**
   * Encrypts plaintext using ONLY the public age recipient.
   * Never reads or requires the private identity.
   */
  async encrypt(
    plaintext: Uint8Array,
    recipient: string,
    options?: { maxCiphertextBytes?: number; signal?: AbortSignal },
  ): Promise<Uint8Array> {
    const trimmed = recipient.trim();
    if (!isAgePublicKey(trimmed)) {
      throw new CapsuleSyncError("INVALID_INPUT", "Invalid age public recipient key.");
    }
    const maxBytes = options?.maxCiphertextBytes ?? this.maxOutputBytes;
    const result = await this.runAge(["--encrypt", "--recipient", trimmed], {
      stdin: plaintext,
      timeoutMs: this.timeoutMs,
      maxStdoutBytes: maxBytes,
      maxStderrBytes: 16_384,
      signal: options?.signal,
    });

    if (result.spawnErrorCode === "ENOENT") {
      throw new CapsuleSyncError(
        "AGE_NOT_INSTALLED",
        'The "age" CLI is not installed or not on PATH. Install age before enabling capsule sync.',
      );
    }
    if (result.spawnErrorCode === "OUTPUT_LIMIT_EXCEEDED") {
      throw new CapsuleSyncError(
        "PAYLOAD_TOO_LARGE",
        "Encrypted payload exceeded the maximum allowed blob size.",
      );
    }
    if (result.timedOut) {
      throw new CapsuleSyncError("AGE_FAILED", "age encryption timed out.", true);
    }
    if (result.exitCode !== 0 || result.stdout.length === 0) {
      throw new CapsuleSyncError("AGE_FAILED", "age encryption failed.");
    }
    return new Uint8Array(result.stdout);
  }

  /**
   * Decrypts ciphertext by writing ciphertext ONLY to an owner-only temporary file
   * and piping the private age identity safely over stdin (`--identity -`).
   * The private identity never appears in argv, filenames, or error messages.
   */
  async decrypt(
    ciphertext: Uint8Array,
    identity: Uint8Array | string,
    options?: { maxPlaintextBytes?: number; signal?: AbortSignal },
  ): Promise<Uint8Array> {
    if (ciphertext.length === 0) {
      throw new CapsuleSyncError("INTEGRITY", "Ciphertext payload is empty.");
    }
    const identityBuf = Buffer.from(
      typeof identity === "string" ? identity.trim() + "\n" : identity,
    );
    if (identityBuf.length === 0) {
      throw new CapsuleSyncError("SECRET_MISSING", "age private identity is empty.");
    }

    const scratchDir = await mkdtemp(join(this.scratchBaseDir, "paseo-capsule-age-"));
    const cipherPath = join(scratchDir, `${randomUUID()}.age`);
    try {
      await writeFile(cipherPath, ciphertext, { mode: 0o600 });
      try {
        await chmod(cipherPath, 0o600);
      } catch {
        // Windows ignores POSIX mode bits; directory is user-owned.
      }

      const maxBytes = options?.maxPlaintextBytes ?? this.maxOutputBytes;
      const result = await this.runAge(["--decrypt", "--identity", "-", cipherPath], {
        stdin: identityBuf,
        timeoutMs: this.timeoutMs,
        maxStdoutBytes: maxBytes,
        maxStderrBytes: 16_384,
        signal: options?.signal,
      });

      if (result.spawnErrorCode === "ENOENT") {
        throw new CapsuleSyncError(
          "AGE_NOT_INSTALLED",
          'The "age" CLI is not installed or not on PATH.',
        );
      }
      if (result.spawnErrorCode === "OUTPUT_LIMIT_EXCEEDED") {
        throw new CapsuleSyncError(
          "PAYLOAD_TOO_LARGE",
          "Decrypted payload exceeded the maximum allowed size.",
        );
      }
      if (result.timedOut) {
        throw new CapsuleSyncError("AGE_FAILED", "age decryption timed out.", true);
      }
      if (result.exitCode !== 0) {
        throw new CapsuleSyncError(
          "AGE_FAILED",
          "age decryption failed (wrong identity or corrupted ciphertext).",
        );
      }
      return new Uint8Array(result.stdout);
    } finally {
      identityBuf.fill(0);
      await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
