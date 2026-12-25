import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { CapsuleSyncError } from "../../shared/errors";
import { sha256Hex } from "../security/signatures";
import {
  assertValidListPrefix,
  assertValidStorageKey,
  BaseSnapshotStore,
  ConflictError,
  type ListPage,
  type ObjectInfo,
  type StoredObject,
  type WriteCondition,
} from "./store";

export interface LocalDirSnapshotStoreOptions {
  directory: string;
  prefix?: string;
  pageSize?: number;
}

/**
 * Local filesystem SnapshotStore with atomic `.tmp` + fsync + rename writes,
 * SHA-256 ETag conditional checks (`If-None-Match` / `If-Match`), and root containment.
 */
export class LocalDirSnapshotStore extends BaseSnapshotStore {
  private readonly rootDir: string;
  private readonly pageSize: number;
  private readonly keyLocks = new Map<string, Promise<void>>();

  constructor(options: LocalDirSnapshotStoreOptions) {
    super();
    const prefix = (options.prefix ?? "paseo-capsule-sync/v1").replace(/^\/+|\/+$/g, "");
    this.rootDir = prefix ? resolve(options.directory, prefix) : resolve(options.directory);
    this.pageSize = options.pageSize ?? 100;
  }

  private async withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.keyLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolveLock) => {
      release = resolveLock;
    });
    this.keyLocks.set(key, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.keyLocks.get(key) === next) {
        this.keyLocks.delete(key);
      }
    }
  }

  private resolveContainedPath(key: string): string {
    const abs = resolve(this.rootDir, ...key.split("/"));
    const rel = relative(this.rootDir, abs);
    if (rel.startsWith("..") || rel.includes("..\\") || rel.includes("../")) {
      throw new CapsuleSyncError("UNSAFE_PATH", "Storage path escaped root directory.");
    }
    return abs;
  }

  private async assertNoSymlinks(targetPath: string): Promise<void> {
    const rel = relative(this.rootDir, targetPath);
    const segments = rel.split(/[\\/]/).filter(Boolean);
    let curr = this.rootDir;
    for (const seg of segments) {
      curr = join(curr, seg);
      try {
        const st = await lstat(curr);
        if (st.isSymbolicLink()) {
          throw new CapsuleSyncError("UNSAFE_PATH", "Refused symbolic link in local storage directory.");
        }
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          break;
        }
        throw err;
      }
    }
  }

  private async computeExisting(absPath: string): Promise<{ bytes: Uint8Array; etag: string } | null> {
    try {
      await this.assertNoSymlinks(absPath);
      const data = await readFile(absPath);
      const bytes = new Uint8Array(data);
      return { bytes, etag: `"${sha256Hex(bytes)}"` };
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      throw err;
    }
  }

  async head(key: string): Promise<ObjectInfo | null> {
    assertValidStorageKey(key);
    const absPath = this.resolveContainedPath(key);
    const existing = await this.computeExisting(absPath);
    if (!existing) return null;
    return { etag: existing.etag, bytes: existing.bytes.byteLength };
  }

  async get(key: string): Promise<StoredObject | null> {
    assertValidStorageKey(key);
    const absPath = this.resolveContainedPath(key);
    const existing = await this.computeExisting(absPath);
    if (!existing) return null;
    return { body: existing.bytes, etag: existing.etag };
  }

  async put(key: string, body: Uint8Array, condition: WriteCondition): Promise<ObjectInfo> {
    assertValidStorageKey(key);
    const absPath = this.resolveContainedPath(key);

    return this.withKeyLock(key, async () => {
      const existing = await this.computeExisting(absPath);
      if (condition.type === "create") {
        if (existing) {
          throw new ConflictError("Local object already exists.", existing.etag);
        }
      } else {
        if (!existing || existing.etag !== condition.etag) {
          throw new ConflictError("Local object ETag mismatch.", existing?.etag);
        }
      }

      const parentDir = dirname(absPath);
      await mkdir(parentDir, { recursive: true });
      await this.assertNoSymlinks(parentDir);

      const tmpPath = join(parentDir, `.tmp-${randomUUID()}`);
      const fh = await open(tmpPath, "wx", 0o600);
      try {
        await fh.writeFile(body);
        await fh.sync();
      } catch (err) {
        await fh.close().catch(() => {});
        await rm(tmpPath, { force: true }).catch(() => {});
        throw err;
      }
      await fh.close();

      try {
        await rename(tmpPath, absPath);
      } catch (err) {
        await rm(tmpPath, { force: true }).catch(() => {});
        throw err;
      }

      return {
        etag: `"${sha256Hex(body)}"`,
        bytes: body.byteLength,
      };
    });
  }

  async list(prefix: string, cursor?: string): Promise<ListPage> {
    assertValidListPrefix(prefix);
    const startDir = prefix ? resolve(this.rootDir, ...prefix.replace(/\/+$/, "").split("/")) : this.rootDir;
    const found: string[] = [];

    const walk = async (dir: string) => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
        throw err;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".tmp-")) continue;
        const full = join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          const rel = relative(this.rootDir, full).replace(/\\/g, "/");
          if (rel.startsWith(prefix)) {
            found.push(rel);
          }
        }
      }
    };

    try {
      const st = await stat(startDir);
      if (st.isDirectory()) {
        await walk(startDir);
      }
    } catch {
      return { keys: [], cursor: null };
    }

    found.sort();
    const startIdx = cursor ? found.findIndex((k) => k > cursor) : 0;
    if (startIdx === -1) return { keys: [], cursor: null };
    const slice = found.slice(startIdx, startIdx + this.pageSize);
    const hasMore = startIdx + this.pageSize < found.length;
    return {
      keys: slice,
      cursor: hasMore && slice.length > 0 ? slice[slice.length - 1] : null,
    };
  }
}
