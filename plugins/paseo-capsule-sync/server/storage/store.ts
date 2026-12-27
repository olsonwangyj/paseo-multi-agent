import { CapsuleSyncError } from "../../shared/errors";
import {
  blobStorageKey,
  capsuleManifestSchema,
  manifestStorageKey,
  revisionStorageKey,
  storageKeySchema,
  type BlobKind,
  type CapsuleManifest,
  type Digest,
  type HostId,
  type RevisionRecord,
  type UUID,
} from "../../shared/schemas";
import { sha256Hex } from "../security/signatures";

export interface StoredObject {
  body: Uint8Array;
  etag: string;
}

export interface ObjectInfo {
  etag: string;
  bytes: number;
}

export type WriteCondition =
  | { type: "create" }
  | { type: "match"; etag: string };

export interface ListPage {
  keys: string[];
  cursor: string | null;
}

export class ConflictError extends CapsuleSyncError {
  readonly currentEtag?: string;

  constructor(message = "Conditional write conflict (ETag mismatch).", currentEtag?: string) {
    super("CONFLICT", message, true);
    this.name = "ConflictError";
    this.currentEtag = currentEtag;
  }
}

export interface SnapshotStore {
  head(key: string, signal?: AbortSignal): Promise<ObjectInfo | null>;
  get(key: string, signal?: AbortSignal): Promise<StoredObject | null>;
  put(
    key: string,
    body: Uint8Array,
    condition: WriteCondition,
    signal?: AbortSignal,
  ): Promise<ObjectInfo>;
  list(prefix: string, cursor?: string, signal?: AbortSignal): Promise<ListPage>;

  // Typed capsule helpers built over the validated key layout
  putBlob(
    kind: BlobKind,
    sha256: Digest,
    ciphertext: Uint8Array,
    signal?: AbortSignal,
  ): Promise<ObjectInfo>;
  getBlob(kind: BlobKind, sha256: Digest, signal?: AbortSignal): Promise<StoredObject | null>;
  headBlob(kind: BlobKind, sha256: Digest, signal?: AbortSignal): Promise<ObjectInfo | null>;
  putRevision(record: RevisionRecord, signal?: AbortSignal): Promise<ObjectInfo>;
  getRevision(sessionId: UUID, rev: Digest, signal?: AbortSignal): Promise<RevisionRecord | null>;
  putManifest(
    manifest: CapsuleManifest,
    condition: WriteCondition,
    signal?: AbortSignal,
  ): Promise<ObjectInfo>;
  getManifest(
    hostId: HostId,
    sessionId: UUID,
    signal?: AbortSignal,
  ): Promise<{ manifest: CapsuleManifest; etag: string } | null>;
  listManifests(hostId?: HostId, signal?: AbortSignal): Promise<string[]>;
}

export function assertValidStorageKey(key: string): string {
  const parsed = storageKeySchema.safeParse(key);
  if (!parsed.success) {
    throw new CapsuleSyncError("INVALID_INPUT", "Invalid capsule storage key.");
  }
  return parsed.data;
}

const MANIFEST_HOST_PREFIX_RE = /^manifests\/[a-z0-9][a-z0-9._-]{0,63}\/$/;

export function assertValidListPrefix(prefix: string): string {
  if (
    prefix !== "" &&
    prefix !== "manifests/" &&
    !MANIFEST_HOST_PREFIX_RE.test(prefix) &&
    !/^revisions\/[0-9a-f-]{36}\/$/.test(prefix) &&
    prefix !== "blobs/"
  ) {
    throw new CapsuleSyncError("INVALID_INPUT", "Invalid storage list prefix.");
  }
  return prefix;
}

/**
 * Shared base class implementing the typed capsule helpers on top of head/get/put/list.
 */
export abstract class BaseSnapshotStore implements SnapshotStore {
  abstract head(key: string, signal?: AbortSignal): Promise<ObjectInfo | null>;
  abstract get(key: string, signal?: AbortSignal): Promise<StoredObject | null>;
  abstract put(
    key: string,
    body: Uint8Array,
    condition: WriteCondition,
    signal?: AbortSignal,
  ): Promise<ObjectInfo>;
  abstract list(prefix: string, cursor?: string, signal?: AbortSignal): Promise<ListPage>;

  async putBlob(
    kind: BlobKind,
    sha256: Digest,
    ciphertext: Uint8Array,
    signal?: AbortSignal,
  ): Promise<ObjectInfo> {
    const actualHash = sha256Hex(ciphertext);
    if (actualHash !== sha256) {
      throw new CapsuleSyncError("INTEGRITY", "Blob ciphertext digest mismatch before upload.");
    }
    const key = blobStorageKey(kind, sha256);
    try {
      return await this.put(key, ciphertext, { type: "create" }, signal);
    } catch (err) {
      if (err instanceof ConflictError) {
        const existing = await this.head(key, signal);
        if (existing && existing.bytes === ciphertext.byteLength) {
          return existing;
        }
      }
      throw err;
    }
  }

  async getBlob(kind: BlobKind, sha256: Digest, signal?: AbortSignal): Promise<StoredObject | null> {
    const key = blobStorageKey(kind, sha256);
    const obj = await this.get(key, signal);
    if (!obj) return null;
    if (sha256Hex(obj.body) !== sha256) {
      throw new CapsuleSyncError("INTEGRITY", "Downloaded ciphertext blob failed SHA-256 verification.");
    }
    return obj;
  }

  async headBlob(kind: BlobKind, sha256: Digest, signal?: AbortSignal): Promise<ObjectInfo | null> {
    return this.head(blobStorageKey(kind, sha256), signal);
  }

  async putRevision(record: RevisionRecord, signal?: AbortSignal): Promise<ObjectInfo> {
    const validated = capsuleManifestSchema.parse(record);
    const key = revisionStorageKey(validated.sessionId, validated.rev);
    const body = Buffer.from(JSON.stringify(validated), "utf8");
    try {
      return await this.put(key, body, { type: "create" }, signal);
    } catch (err) {
      if (err instanceof ConflictError) {
        const existing = await this.head(key, signal);
        if (existing) return existing;
      }
      throw err;
    }
  }

  async getRevision(
    sessionId: UUID,
    rev: Digest,
    signal?: AbortSignal,
  ): Promise<RevisionRecord | null> {
    const obj = await this.get(revisionStorageKey(sessionId, rev), signal);
    if (!obj) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(Buffer.from(obj.body).toString("utf8"));
    } catch {
      throw new CapsuleSyncError("INTEGRITY", "Revision record JSON is malformed.");
    }
    const parsed = capsuleManifestSchema.safeParse(raw);
    if (!parsed.success || parsed.data.rev !== rev || parsed.data.sessionId !== sessionId) {
      throw new CapsuleSyncError("INTEGRITY", "Revision record failed schema or identity check.");
    }
    return parsed.data;
  }

  async putManifest(
    manifest: CapsuleManifest,
    condition: WriteCondition,
    signal?: AbortSignal,
  ): Promise<ObjectInfo> {
    const validated = capsuleManifestSchema.parse(manifest);
    const key = manifestStorageKey(validated.sourceHost, validated.sessionId);
    const body = Buffer.from(JSON.stringify(validated), "utf8");
    return this.put(key, body, condition, signal);
  }

  async getManifest(
    hostId: HostId,
    sessionId: UUID,
    signal?: AbortSignal,
  ): Promise<{ manifest: CapsuleManifest; etag: string } | null> {
    const obj = await this.get(manifestStorageKey(hostId, sessionId), signal);
    if (!obj) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(Buffer.from(obj.body).toString("utf8"));
    } catch {
      throw new CapsuleSyncError("INTEGRITY", "Manifest JSON is malformed.");
    }
    const parsed = capsuleManifestSchema.safeParse(raw);
    if (!parsed.success || parsed.data.sourceHost !== hostId || parsed.data.sessionId !== sessionId) {
      throw new CapsuleSyncError("INTEGRITY", "Manifest failed schema or namespace check.");
    }
    return { manifest: parsed.data, etag: obj.etag };
  }

  async listManifests(hostId?: HostId, signal?: AbortSignal): Promise<string[]> {
    const prefix = hostId ? `manifests/${hostId}/` : "manifests/";
    const keys: string[] = [];
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    do {
      const page = await this.list(prefix, cursor, signal);
      for (const k of page.keys) {
        if (storageKeySchema.safeParse(k).success) {
          keys.push(k);
        }
      }
      if (!page.cursor || seenCursors.has(page.cursor)) break;
      seenCursors.add(page.cursor);
      cursor = page.cursor;
    } while (cursor);
    return keys.sort();
  }
}

/**
 * Deterministic in-memory SnapshotStore for automated tests.
 */
export class InMemorySnapshotStore extends BaseSnapshotStore {
  private readonly objects = new Map<string, { body: Uint8Array; etag: string }>();
  private readonly pageSize: number;

  constructor(options?: { pageSize?: number }) {
    super();
    this.pageSize = options?.pageSize ?? 100;
  }

  async head(key: string): Promise<ObjectInfo | null> {
    assertValidStorageKey(key);
    const entry = this.objects.get(key);
    if (!entry) return null;
    return { etag: entry.etag, bytes: entry.body.byteLength };
  }

  async get(key: string): Promise<StoredObject | null> {
    assertValidStorageKey(key);
    const entry = this.objects.get(key);
    if (!entry) return null;
    return { body: Uint8Array.from(entry.body), etag: entry.etag };
  }

  async put(key: string, body: Uint8Array, condition: WriteCondition): Promise<ObjectInfo> {
    assertValidStorageKey(key);
    const existing = this.objects.get(key);
    if (condition.type === "create") {
      if (existing) {
        throw new ConflictError("Object already exists (If-None-Match failed).", existing.etag);
      }
    } else {
      if (!existing || existing.etag !== condition.etag) {
        throw new ConflictError("Object ETag mismatch (If-Match failed).", existing?.etag);
      }
    }
    const copy = Uint8Array.from(body);
    const etag = `"${sha256Hex(copy)}"`;
    this.objects.set(key, { body: copy, etag });
    return { etag, bytes: copy.byteLength };
  }

  async list(prefix: string, cursor?: string): Promise<ListPage> {
    assertValidListPrefix(prefix);
    const all = [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
    const startIdx = cursor ? all.findIndex((k) => k > cursor) : 0;
    if (startIdx === -1) return { keys: [], cursor: null };
    const slice = all.slice(startIdx, startIdx + this.pageSize);
    const hasMore = startIdx + this.pageSize < all.length;
    return {
      keys: slice,
      cursor: hasMore && slice.length > 0 ? slice[slice.length - 1] : null,
    };
  }
}
