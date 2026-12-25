import { CapsuleSyncError } from "../../shared/errors";
import type { SecretName } from "../../shared/rpc";
import type { HostId } from "../../shared/schemas";
import { defaultProcessRunner, type ProcessRunner } from "../process";
import type { SecretStore } from "./secrets";

const KEYCHAIN_SERVICE = "paseo-capsule-sync";
const B64_PREFIX = "b64:";

export interface MacKeychainSecretStoreOptions {
  hostId: HostId;
  securityBinary?: string;
  runner?: ProcessRunner;
}

/**
 * macOS Keychain secret store via `/usr/bin/security`.
 * Writes secrets via `security -i` interactive stdin (never in process argv).
 */
export class MacKeychainSecretStore implements SecretStore {
  readonly kind = "macos-keychain" as const;
  private readonly hostId: HostId;
  private readonly securityBinary: string;
  private readonly runner: ProcessRunner;

  constructor(options: MacKeychainSecretStoreOptions) {
    this.hostId = options.hostId;
    this.securityBinary = options.securityBinary ?? "/usr/bin/security";
    this.runner = options.runner ?? defaultProcessRunner;
  }

  private account(name: SecretName): string {
    return `${this.hostId}/${name}`;
  }

  async has(name: SecretName): Promise<boolean> {
    const result = await this.runner.run(
      this.securityBinary,
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", this.account(name)],
      {
        timeoutMs: 10_000,
        maxStdoutBytes: 16_384,
        maxStderrBytes: 16_384,
      },
    );
    if (result.spawnErrorCode === "ENOENT") {
      throw new CapsuleSyncError(
        "SECRET_STORE_UNAVAILABLE",
        "macOS Keychain CLI (/usr/bin/security) is unavailable.",
      );
    }
    return result.exitCode === 0;
  }

  async read(name: SecretName): Promise<Buffer> {
    const result = await this.runner.run(
      this.securityBinary,
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", this.account(name), "-w"],
      {
        timeoutMs: 10_000,
        maxStdoutBytes: 256_000,
        maxStderrBytes: 16_384,
      },
    );
    if (result.spawnErrorCode === "ENOENT") {
      throw new CapsuleSyncError(
        "SECRET_STORE_UNAVAILABLE",
        "macOS Keychain CLI (/usr/bin/security) is unavailable.",
      );
    }
    if (result.exitCode === 44) {
      throw new CapsuleSyncError("SECRET_MISSING", `Secret "${name}" is not configured.`);
    }
    if (result.exitCode !== 0) {
      throw new CapsuleSyncError(
        "SECRET_STORE_UNAVAILABLE",
        `Unable to read secret "${name}" from macOS Keychain.`,
      );
    }
    const raw = result.stdout.toString("utf8").trim();
    if (raw.startsWith(B64_PREFIX)) {
      return Buffer.from(raw.slice(B64_PREFIX.length), "base64");
    }
    return Buffer.from(raw, "utf8");
  }

  async write(name: SecretName, value: Buffer): Promise<void> {
    // Encode as restricted base64 alphabet so interactive stdin command has no whitespace/quotes.
    const encoded = `${B64_PREFIX}${value.toString("base64")}`;
    const commandLine = `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${this.account(name)} -w ${encoded}\n`;
    const result = await this.runner.run(this.securityBinary, ["-i"], {
      stdin: commandLine,
      timeoutMs: 10_000,
      maxStdoutBytes: 16_384,
      maxStderrBytes: 16_384,
    });
    if (result.spawnErrorCode === "ENOENT" || result.timedOut || result.exitCode !== 0) {
      throw new CapsuleSyncError(
        "SECRET_STORE_UNAVAILABLE",
        `Unable to write secret "${name}" to macOS Keychain.`,
      );
    }
  }

  async remove(name: SecretName): Promise<void> {
    const result = await this.runner.run(
      this.securityBinary,
      ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", this.account(name)],
      {
        timeoutMs: 10_000,
        maxStdoutBytes: 16_384,
        maxStderrBytes: 16_384,
      },
    );
    if (result.spawnErrorCode === "ENOENT") {
      throw new CapsuleSyncError(
        "SECRET_STORE_UNAVAILABLE",
        "macOS Keychain CLI (/usr/bin/security) is unavailable.",
      );
    }
    // Exit code 44 means item not found (idempotent removal).
    if (result.exitCode !== 0 && result.exitCode !== 44) {
      throw new CapsuleSyncError(
        "SECRET_STORE_UNAVAILABLE",
        `Unable to remove secret "${name}" from macOS Keychain.`,
      );
    }
  }
}
