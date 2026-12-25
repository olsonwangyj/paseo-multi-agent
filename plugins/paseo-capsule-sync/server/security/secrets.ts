import { CapsuleSyncError } from "../../shared/errors";
import type { SecretName } from "../../shared/rpc";
import type { HostId } from "../../shared/schemas";
import { WindowsDpapiSecretStore } from "./dpapi";
import { MacKeychainSecretStore } from "./keychain";

export type SecretStoreKind = "windows-dpapi" | "macos-keychain" | "memory" | "unsupported";

export interface SecretStore {
  readonly kind: SecretStoreKind;
  has(name: SecretName): Promise<boolean>;
  read(name: SecretName): Promise<Buffer>;
  write(name: SecretName, value: Buffer): Promise<void>;
  remove(name: SecretName): Promise<void>;
}

/**
 * In-memory secret store strictly for automated tests.
 * Production code must NEVER fall back to this store.
 */
export class MemorySecretStore implements SecretStore {
  readonly kind = "memory" as const;
  private readonly map = new Map<SecretName, Buffer>();

  constructor(initial?: Partial<Record<SecretName, Buffer | string>>) {
    if (initial) {
      for (const [key, val] of Object.entries(initial)) {
        if (val !== undefined) {
          this.map.set(key as SecretName, Buffer.isBuffer(val) ? Buffer.from(val) : Buffer.from(val, "utf8"));
        }
      }
    }
  }

  async has(name: SecretName): Promise<boolean> {
    return this.map.has(name);
  }

  async read(name: SecretName): Promise<Buffer> {
    const val = this.map.get(name);
    if (!val) {
      throw new CapsuleSyncError("SECRET_MISSING", `Secret "${name}" is not configured.`);
    }
    return Buffer.from(val);
  }

  async write(name: SecretName, value: Buffer): Promise<void> {
    this.map.set(name, Buffer.from(value));
  }

  async remove(name: SecretName): Promise<void> {
    this.map.delete(name);
  }
}

class UnsupportedSecretStore implements SecretStore {
  readonly kind = "unsupported" as const;

  async has(): Promise<boolean> {
    return false;
  }

  async read(): Promise<Buffer> {
    throw new CapsuleSyncError(
      "SECRET_STORE_UNAVAILABLE",
      `Unsupported platform "${process.platform}" for native secret storage.`,
    );
  }

  async write(): Promise<void> {
    throw new CapsuleSyncError(
      "SECRET_STORE_UNAVAILABLE",
      `Unsupported platform "${process.platform}" for native secret storage.`,
    );
  }

  async remove(): Promise<void> {
    throw new CapsuleSyncError(
      "SECRET_STORE_UNAVAILABLE",
      `Unsupported platform "${process.platform}" for native secret storage.`,
    );
  }
}

export function createNativeSecretStore(
  hostId: HostId,
  platform: NodeJS.Platform = process.platform,
): SecretStore {
  if (platform === "win32") {
    return new WindowsDpapiSecretStore();
  }
  if (platform === "darwin") {
    return new MacKeychainSecretStore({ hostId });
  }
  return new UnsupportedSecretStore();
}
