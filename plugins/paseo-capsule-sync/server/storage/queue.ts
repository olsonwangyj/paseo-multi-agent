import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { CapsuleSyncError, type CapsuleErrorPayload, toErrorPayload } from "../../shared/errors";
import {
  capsuleManifestSchema,
  digestSchema,
  hostIdSchema,
  MAX_BLOB_BYTES,
  timestampSchema,
  uuidSchema,
  type BlobKind,
  type CapsuleManifest,
  type Digest,
  type HostId,
  type UUID,
} from "../../shared/schemas";
import { BillingCircuitBreaker, currentUtcDay } from "./circuit-breaker";
import { ConflictError, type SnapshotStore } from "./store";

export const queueEntrySchema = z.strictObject({
  id: uuidSchema,
  sessionId: uuidSchema,
  sourceHost: hostIdSchema,
  parentRev: digestSchema.nullable(),
  expectedLocalRev: digestSchema.nullable(),
  expectedETag: z.string().nullable(),
  manifest: capsuleManifestSchema,
  phase: z.enum(["blobs", "revision", "manifest", "confirm"]),
  attempts: z.number().int().min(0),
  nextAttemptAt: timestampSchema,
  createdAt: timestampSchema,
  lastErrorCode: z.string().nullable(),
});
export type QueueEntry = z.infer<typeof queueEntrySchema>;

export const queueJournalSchema = z.strictObject({
  version: z.literal(1),
  entries: z.array(queueEntrySchema),
  utcDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  putsReserved: z.number().int().min(0),
  acknowledgedHeads: z
    .record(
      z.string(),
      z.strictObject({
        rev: digestSchema,
        etag: z.string(),
        generation: z.number().int().min(1),
      }),
    )
    .default({}),
});
export type QueueJournal = z.infer<typeof queueJournalSchema>;

export interface EnqueuePayload {
  manifest: CapsuleManifest;
  conversationCiphertext: Uint8Array;
  bundleCiphertext: Uint8Array | null;
}

export interface PersistentUploadQueueOptions {
  journalPath?: string;
  blobsDir?: string;
  maxQueueBytes?: number;
  maxBlobBytes?: number;
  breaker: BillingCircuitBreaker;
  now?: () => number;
}

export interface DrainResult {
  attempted: number;
  published: number;
  remaining: number;
  lastError: CapsuleErrorPayload | null;
}

export function defaultQueuePaths(): { journalPath: string; blobsDir: string } {
  const base = join(homedir(), ".paseo");
  return {
    journalPath: join(base, "capsule-sync-queue.json"),
    blobsDir: join(base, "capsule-sync-queue", "blobs"),
  };
}

/**
 * Durable offline publication queue storing ONLY encrypted payloads and signed manifests.
 * Enforces mandatory publication order: blobs -> immutable revision -> host manifest.
 */
export class PersistentUploadQueue {
  private readonly journalPath: string;
  private readonly blobsDir: string;
  private maxQueueBytes: number;
  private maxBlobBytes: number;
  private readonly breaker: BillingCircuitBreaker;
  private readonly now: () => number;

  private journal: QueueJournal;
  private loaded = false;
  private writeLock: Promise<void> = Promise.resolve();
  private lastError: CapsuleErrorPayload | null = null;
  private lastSyncAt: string | null = null;

  constructor(options: PersistentUploadQueueOptions) {
    const defaults = defaultQueuePaths();
    this.journalPath = options.journalPath ?? defaults.journalPath;
    this.blobsDir = options.blobsDir ?? defaults.blobsDir;
    this.maxQueueBytes = options.maxQueueBytes ?? 268_435_456;
    this.maxBlobBytes = Math.min(options.maxBlobBytes ?? MAX_BLOB_BYTES, MAX_BLOB_BYTES);
    this.breaker = options.breaker;
    this.now = options.now ?? (() => Date.now());
    this.journal = {
      version: 1,
      entries: [],
      utcDay: currentUtcDay(this.now()),
      putsReserved: 0,
      acknowledgedHeads: {},
    };
  }

  updateLimits(maxQueueBytes: number, maxBlobBytes: number): void {
    this.maxQueueBytes = maxQueueBytes;
    this.maxBlobBytes = Math.min(maxBlobBytes, MAX_BLOB_BYTES);
  }

  private async withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.writeLock;
    let release!: () => void;
    this.writeLock = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private blobFilePath(kind: BlobKind, sha256: Digest): string {
    return join(this.blobsDir, `${sha256}.${kind}.age`);
  }

  private headKey(hostId: HostId, sessionId: UUID): string {
    return `${hostId}:${sessionId}`;
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    await this.withWriteLock(async () => {
      if (this.loaded) return;
      try {
        const raw = await readFile(this.journalPath, "utf8");
        const parsed = queueJournalSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          this.journal = parsed.data;
          this.breaker.restoreBudget({
            utcDay: this.journal.utcDay,
            putsReserved: this.journal.putsReserved,
          });
        }
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          // Corrupted journal starts clean rather than crashing daemon.
        }
      }
      this.loaded = true;
    });
  }

  private async persistLocked(): Promise<void> {
    const budget = this.breaker.getBudgetSnapshot();
    this.journal.utcDay = budget.utcDay;
    this.journal.putsReserved = budget.putsReserved;
    await mkdir(dirname(this.journalPath), { recursive: true });
    const tmp = `${this.journalPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(this.journal, null, 2) + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
      await rename(tmp, this.journalPath);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  async getQueueDiskBytes(): Promise<number> {
    try {
      const files = await readdir(this.blobsDir);
      let total = 0;
      for (const name of files) {
        try {
          const st = await stat(join(this.blobsDir, name));
          if (st.isFile()) total += st.size;
        } catch {
          // File removed concurrently.
        }
      }
      return total;
    } catch {
      return 0;
    }
  }

  getEntries(): readonly QueueEntry[] {
    return this.journal.entries;
  }

  getAcknowledgedHead(
    hostId: HostId,
    sessionId: UUID,
  ): { rev: Digest; etag: string; generation: number } | null {
    return this.journal.acknowledgedHeads[this.headKey(hostId, sessionId)] ?? null;
  }

  getLatestLocalHead(
    hostId: HostId,
    sessionId: UUID,
  ): { rev: Digest; generation: number } | null {
    // Prefer newest queued entry for this session so child revisions chain properly while offline.
    for (let i = this.journal.entries.length - 1; i >= 0; i -= 1) {
      const e = this.journal.entries[i];
      if (e.sourceHost === hostId && e.sessionId === sessionId) {
        return { rev: e.manifest.rev, generation: e.manifest.generation };
      }
    }
    const ack = this.getAcknowledgedHead(hostId, sessionId);
    return ack ? { rev: ack.rev, generation: ack.generation } : null;
  }

  getStatus(): {
    depth: number;
    lastError: CapsuleErrorPayload | null;
    lastSyncAt: string | null;
  } {
    return {
      depth: this.journal.entries.length,
      lastError: this.lastError,
      lastSyncAt: this.lastSyncAt,
    };
  }

  async enqueue(payload: EnqueuePayload): Promise<QueueEntry> {
    await this.load();
    const manifest = capsuleManifestSchema.parse(payload.manifest);

    if (payload.conversationCiphertext.byteLength > this.maxBlobBytes) {
      throw new CapsuleSyncError(
        "PAYLOAD_TOO_LARGE",
        "Encrypted conversation blob exceeds maximum blob size.",
      );
    }
    if (payload.bundleCiphertext && payload.bundleCiphertext.byteLength > this.maxBlobBytes) {
      throw new CapsuleSyncError(
        "PAYLOAD_TOO_LARGE",
        "Encrypted Git bundle exceeds maximum blob size.",
      );
    }

    return this.withWriteLock(async () => {
      const currentBytes = await this.getQueueDiskBytes();
      const incomingBytes =
        payload.conversationCiphertext.byteLength + (payload.bundleCiphertext?.byteLength ?? 0);
      if (currentBytes + incomingBytes > this.maxQueueBytes) {
        throw new CapsuleSyncError(
          "BUDGET_EXHAUSTED",
          "Offline queue storage budget exceeded; upload or retry pending checkpoints.",
        );
      }

      await mkdir(this.blobsDir, { recursive: true });
      const convPath = this.blobFilePath("conversation", manifest.conversation.sha256);
      await writeFile(convPath, payload.conversationCiphertext, { mode: 0o600 });

      if (manifest.bundle && payload.bundleCiphertext) {
        const bundlePath = this.blobFilePath("bundle", manifest.bundle.sha256);
        await writeFile(bundlePath, payload.bundleCiphertext, { mode: 0o600 });
      }

      const ack = this.getAcknowledgedHead(manifest.sourceHost, manifest.sessionId);
      const nowIso = new Date(this.now()).toISOString();

      const entry: QueueEntry = {
        id: randomUUID() as UUID,
        sessionId: manifest.sessionId,
        sourceHost: manifest.sourceHost,
        parentRev: manifest.parentRev,
        expectedLocalRev: ack?.rev ?? null,
        expectedETag: ack?.etag ?? null,
        manifest,
        phase: "blobs",
        attempts: 0,
        nextAttemptAt: nowIso,
        createdAt: nowIso,
        lastErrorCode: null,
      };

      this.journal.entries.push(entry);
      await this.persistLocked();
      return entry;
    });
  }

  private async pruneUnreferencedBlobsLocked(): Promise<void> {
    const referenced = new Set<string>();
    for (const entry of this.journal.entries) {
      referenced.add(`${entry.manifest.conversation.sha256}.conversation.age`);
      if (entry.manifest.bundle) {
        referenced.add(`${entry.manifest.bundle.sha256}.bundle.age`);
      }
    }
    try {
      const files = await readdir(this.blobsDir);
      for (const file of files) {
        if (!referenced.has(file)) {
          await rm(join(this.blobsDir, file), { force: true }).catch(() => {});
        }
      }
    } catch {
      // Blobs dir may not exist yet.
    }
  }

  /**
   * Drains eligible queued entries in per-session FIFO order against `store`.
   */
  async drain(
    store: SnapshotStore,
    options?: { sessionId?: UUID; force?: boolean; signal?: AbortSignal },
  ): Promise<DrainResult> {
    await this.load();

    let attempted = 0;
    let published = 0;
    let drainError: CapsuleErrorPayload | null = null;

    // Pick eligible entries in FIFO order, preserving per-session ordering (stop a session on first failure).
    const blockedSessions = new Set<string>();
    const entryIds = this.journal.entries
      .filter((e) => !options?.sessionId || e.sessionId === options.sessionId)
      .map((e) => e.id);

    for (const entryId of entryIds) {
      if (options?.signal?.aborted) break;

      const entry = this.journal.entries.find((e) => e.id === entryId);
      if (!entry) continue;
      if (blockedSessions.has(entry.sessionId)) continue;

      if (!options?.force && Date.parse(entry.nextAttemptAt) > this.now()) {
        blockedSessions.add(entry.sessionId);
        continue;
      }

      attempted += 1;
      try {
        await this.publishEntry(store, entry, options?.signal);
        published += 1;
        this.breaker.recordSuccess();
        this.lastSyncAt = new Date(this.now()).toISOString();
        this.lastError = null;
      } catch (err) {
        const payload = toErrorPayload(err);
        drainError = payload;
        this.lastError = payload;
        blockedSessions.add(entry.sessionId);

        if (payload.retryable && payload.code !== "BUDGET_EXHAUSTED" && payload.code !== "CIRCUIT_OPEN") {
          this.breaker.recordTransientFailure();
        }

        await this.withWriteLock(async () => {
          const target = this.journal.entries.find((e) => e.id === entryId);
          if (target) {
            target.attempts += 1;
            target.lastErrorCode = payload.code;
            const delayMs = this.breaker.computeBackoffMs(target.attempts);
            target.nextAttemptAt = new Date(this.now() + delayMs).toISOString();
            await this.persistLocked();
          }
        });

        if (payload.code === "STORAGE_AUTH" || payload.code === "BUDGET_EXHAUSTED" || payload.code === "CIRCUIT_OPEN") {
          break;
        }
      }
    }

    return {
      attempted,
      published,
      remaining: this.journal.entries.length,
      lastError: drainError,
    };
  }

  private async publishEntry(
    store: SnapshotStore,
    entry: QueueEntry,
    signal?: AbortSignal,
  ): Promise<void> {
    const { manifest } = entry;

    // Phase 1: Upload missing immutable blobs (conversation + optional bundle).
    if (entry.phase === "blobs") {
      const convExisting = await store.headBlob("conversation", manifest.conversation.sha256, signal);
      if (!convExisting) {
        const convBytes = new Uint8Array(
          await readFile(this.blobFilePath("conversation", manifest.conversation.sha256)),
        );
        this.breaker.reservePut();
        await this.withWriteLock(() => this.persistLocked());
        await store.putBlob("conversation", manifest.conversation.sha256, convBytes, signal);
      }

      if (manifest.bundle) {
        const bundleExisting = await store.headBlob("bundle", manifest.bundle.sha256, signal);
        if (!bundleExisting) {
          const bundleBytes = new Uint8Array(
            await readFile(this.blobFilePath("bundle", manifest.bundle.sha256)),
          );
          this.breaker.reservePut();
          await this.withWriteLock(() => this.persistLocked());
          await store.putBlob("bundle", manifest.bundle.sha256, bundleBytes, signal);
        }
      }

      await this.withWriteLock(async () => {
        entry.phase = "revision";
        await this.persistLocked();
      });
    }

    // Phase 2: Upload immutable signed revision record.
    if (entry.phase === "revision") {
      this.breaker.reservePut();
      await this.withWriteLock(() => this.persistLocked());
      await store.putRevision(manifest, signal);
      await this.withWriteLock(async () => {
        entry.phase = "manifest";
        await this.persistLocked();
      });
    }

    // Phase 3: Conditional PUT host manifest LAST.
    let publishedEtag: string;
    const ack = this.getAcknowledgedHead(manifest.sourceHost, manifest.sessionId);
    const condition = ack
      ? ({ type: "match", etag: ack.etag } as const)
      : entry.expectedETag
        ? ({ type: "match", etag: entry.expectedETag } as const)
        : ({ type: "create" } as const);

    try {
      this.breaker.reservePut();
      await this.withWriteLock(() => this.persistLocked());
      const info = await store.putManifest(manifest, condition, signal);
      publishedEtag = info.etag;
    } catch (err) {
      if (err instanceof ConflictError) {
        // Check if a previous lost response already published this exact revision.
        const remote = await store.getManifest(manifest.sourceHost, manifest.sessionId, signal);
        if (remote && remote.manifest.rev === manifest.rev) {
          publishedEtag = remote.etag;
        } else if (remote && remote.manifest.rev === manifest.parentRev) {
          // Remote is our exact expected parent; retry once with fresh ETag.
          this.breaker.reservePut();
          await this.withWriteLock(() => this.persistLocked());
          const retryInfo = await store.putManifest(
            manifest,
            { type: "match", etag: remote.etag },
            signal,
          );
          publishedEtag = retryInfo.etag;
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }

    // Phase 4: Persist acknowledgement and prune unreferenced local ciphertext blobs.
    await this.withWriteLock(async () => {
      this.journal.acknowledgedHeads[this.headKey(manifest.sourceHost, manifest.sessionId)] = {
        rev: manifest.rev,
        etag: publishedEtag,
        generation: manifest.generation,
      };
      this.journal.entries = this.journal.entries.filter((e) => e.id !== entry.id);
      await this.pruneUnreferencedBlobsLocked();
      await this.persistLocked();
    });
  }
}
