import { randomUUID } from "node:crypto";
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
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
import { KeyedMutex } from "../mutex";
import type { RevisionAncestryTracker, TrustedSigningKeys } from "./revisions";
import { RetryableStorageError } from "./s3";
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
  blocked: z.boolean().default(false),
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
  acceptedHeads: z
    .record(
      z.string(),
      z.strictObject({
        rev: digestSchema,
        generation: z.number().int().min(1),
      }),
    )
    .default({}),
  uploadedBlobs: z.array(z.string()).default([]),
});
export type QueueJournal = z.infer<typeof queueJournalSchema>;

export interface EnqueuePayload {
  manifest: CapsuleManifest;
  conversationCiphertext: Uint8Array | null;
  bundleCiphertext: Uint8Array | null;
  /**
   * When true, replaces earlier unblocked `phase === "blobs"` entries for the same
   * `(sourceHost, sessionId)`, except one that is uploading right now, so offline/intermittent sessions keep only their latest snapshot.
   */
  coalescePending?: boolean;
}

export interface PersistentUploadQueueOptions {
  journalPath?: string;
  blobsDir?: string;
  maxQueueBytes?: number;
  maxBlobBytes?: number;
  breaker: BillingCircuitBreaker;
  now?: () => number;
}

export interface DrainOptions {
  sessionId?: UUID;
  force?: boolean;
  signal?: AbortSignal;
  ancestry?: RevisionAncestryTracker;
  trustedKeys?: TrustedSigningKeys;
}

export interface DrainResult {
  attempted: number;
  published: number;
  remaining: number;
  lastError: CapsuleErrorPayload | null;
}

const MAX_TRACKED_UPLOADED_BLOBS = 1_024;

export function defaultQueuePaths(): { journalPath: string; blobsDir: string } {
  const base = join(homedir(), ".paseo");
  return {
    journalPath: join(base, "capsule-sync-queue.json"),
    blobsDir: join(base, "capsule-sync-queue", "blobs"),
  };
}

/**
 * Durable offline publication queue storing ONLY encrypted payloads and signed manifests.
 * Enforces single-flight draining and mandatory publication order:
 * blobs -> immutable revision -> conditional host manifest.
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
  private inFlightDrain: Promise<DrainResult> | null = null;
  private lastError: CapsuleErrorPayload | null = null;
  /** Entry whose upload is running. Its revision may already be public, so it is never coalesced. */
  private inFlightEntryId: string | null = null;
  private readonly sessionLocks = new KeyedMutex();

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
      acceptedHeads: {},
      uploadedBlobs: [],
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

  /**
   * Serializes parent selection + enqueue, upload claims, and takeovers for one session.
   * Never acquire it from an `agent.open.before` handler: a takeover holds it while creating
   * the agent whose open it would then be waiting for.
   */
  withSessionLock<T>(sessionId: UUID, fn: () => Promise<T>): Promise<T> {
    return this.sessionLocks.run(sessionId, fn);
  }

  private blobFileName(kind: BlobKind, sha256: Digest): string {
    return `${sha256}.${kind}.age`;
  }

  private blobFilePath(kind: BlobKind, sha256: Digest): string {
    return join(this.blobsDir, this.blobFileName(kind, sha256));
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

  /**
   * Returns true iff a deduped encrypted blob is either confirmed uploaded remotely
   * OR still staged on local disk in `blobsDir`.
   */
  async isBlobAvailableForReuse(kind: BlobKind, sha256: Digest): Promise<boolean> {
    await this.load();
    const name = this.blobFileName(kind, sha256);
    if (this.journal.uploadedBlobs.includes(name)) {
      return true;
    }
    try {
      await access(this.blobFilePath(kind, sha256));
      return true;
    } catch {
      return false;
    }
  }

  private markBlobUploadedLocked(kind: BlobKind, sha256: Digest): void {
    const name = this.blobFileName(kind, sha256);
    if (!this.journal.uploadedBlobs.includes(name)) {
      this.journal.uploadedBlobs.push(name);
      if (this.journal.uploadedBlobs.length > MAX_TRACKED_UPLOADED_BLOBS) {
        this.journal.uploadedBlobs = this.journal.uploadedBlobs.slice(-MAX_TRACKED_UPLOADED_BLOBS);
      }
    }
  }

  getAcceptedHeads(): Record<string, { rev: Digest; generation: number }> {
    return { ...this.journal.acceptedHeads };
  }

  async persistAcceptedHeads(
    heads: Record<string, { rev: Digest; generation: number }>,
  ): Promise<void> {
    await this.load();
    await this.withWriteLock(async () => {
      let changed = false;
      for (const [key, val] of Object.entries(heads)) {
        const prev = this.journal.acceptedHeads[key];
        if (!prev || val.generation > prev.generation) {
          this.journal.acceptedHeads[key] = { rev: val.rev, generation: val.generation };
          changed = true;
        }
      }
      if (changed) {
        await this.persistLocked();
      }
    });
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
    for (let i = this.journal.entries.length - 1; i >= 0; i -= 1) {
      const e = this.journal.entries[i];
      if (!e.blocked && e.sourceHost === hostId && e.sessionId === sessionId) {
        return { rev: e.manifest.rev, generation: e.manifest.generation };
      }
    }
    const ack = this.getAcknowledgedHead(hostId, sessionId);
    return ack ? { rev: ack.rev, generation: ack.generation } : null;
  }

  /**
   * Returns the latest non-coalescable parent head (an entry already past `blobs` phase or
   * currently uploading, or the last acknowledged remote head) so coalescing unpublished `blobs` entries never
   * creates a dangling `parentRev`.
   */
  getStableParentHead(
    hostId: HostId,
    sessionId: UUID,
  ): { rev: Digest; generation: number } | null {
    for (let i = this.journal.entries.length - 1; i >= 0; i -= 1) {
      const e = this.journal.entries[i];
      if (
        !e.blocked &&
        !this.isCoalescable(e) &&
        e.sourceHost === hostId &&
        e.sessionId === sessionId
      ) {
        return { rev: e.manifest.rev, generation: e.manifest.generation };
      }
    }
    const ack = this.getAcknowledgedHead(hostId, sessionId);
    return ack ? { rev: ack.rev, generation: ack.generation } : null;
  }

  private isCoalescable(entry: QueueEntry): boolean {
    return entry.phase === "blobs" && entry.id !== this.inFlightEntryId;
  }

  /** True while any checkpoint of the session, including a blocked one, is not published. */
  hasUnsentEntries(sessionId: UUID): boolean {
    return this.journal.entries.some((e) => e.sessionId === sessionId);
  }

  getLatestQueuedManifest(hostId: HostId, sessionId: UUID): CapsuleManifest | null {
    for (let i = this.journal.entries.length - 1; i >= 0; i -= 1) {
      const e = this.journal.entries[i];
      if (!e.blocked && e.sourceHost === hostId && e.sessionId === sessionId) {
        return e.manifest;
      }
    }
    return null;
  }

  getStatus(): { depth: number; lastError: CapsuleErrorPayload | null } {
    return { depth: this.journal.entries.length, lastError: this.lastError };
  }

  async enqueue(payload: EnqueuePayload): Promise<QueueEntry> {
    await this.load();
    const manifest = capsuleManifestSchema.parse(payload.manifest);

    if (
      payload.conversationCiphertext &&
      payload.conversationCiphertext.byteLength > this.maxBlobBytes
    ) {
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
        (payload.conversationCiphertext?.byteLength ?? 0) +
        (payload.bundleCiphertext?.byteLength ?? 0);
      if (currentBytes + incomingBytes > this.maxQueueBytes) {
        throw new CapsuleSyncError(
          "BUDGET_EXHAUSTED",
          "Offline queue storage budget exceeded; upload or retry pending checkpoints.",
        );
      }

      await mkdir(this.blobsDir, { recursive: true });
      if (payload.conversationCiphertext) {
        const convPath = this.blobFilePath("conversation", manifest.conversation.sha256);
        await writeFile(convPath, payload.conversationCiphertext, { mode: 0o600 });
      }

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
        blocked: false,
      };

      let coalescedAny = false;
      if (payload.coalescePending) {
        const beforeCount = this.journal.entries.length;
        this.journal.entries = this.journal.entries.filter(
          (e) =>
            !(
              !e.blocked &&
              this.isCoalescable(e) &&
              e.sourceHost === manifest.sourceHost &&
              e.sessionId === manifest.sessionId
            ),
        );
        coalescedAny = this.journal.entries.length < beforeCount;
      }

      this.journal.entries.push(entry);
      if (coalescedAny) {
        await this.pruneUnreferencedBlobsLocked();
      }
      await this.persistLocked();
      return entry;
    });
  }

  private async pruneUnreferencedBlobsLocked(): Promise<void> {
    const referenced = new Set<string>();
    for (const entry of this.journal.entries) {
      referenced.add(this.blobFileName("conversation", entry.manifest.conversation.sha256));
      if (entry.manifest.bundle) {
        referenced.add(this.blobFileName("bundle", entry.manifest.bundle.sha256));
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
   * Single-flight drain: concurrent callers share the active in-flight drain promise so
   * overlapping timers, post-capture triggers, and manual retries never publish the same
   * queue entry concurrently.
   */
  async drain(store: SnapshotStore, options?: DrainOptions): Promise<DrainResult> {
    if (this.inFlightDrain) {
      return this.inFlightDrain;
    }
    const run = this.drainInternal(store, options).finally(() => {
      if (this.inFlightDrain === run) {
        this.inFlightDrain = null;
      }
    });
    this.inFlightDrain = run;
    return run;
  }

  private async drainInternal(store: SnapshotStore, options?: DrainOptions): Promise<DrainResult> {
    await this.load();

    let attempted = 0;
    let published = 0;
    let drainError: CapsuleErrorPayload | null = null;

    const blockedSessions = new Set<string>();
    const visited = new Set<string>();

    while (!options?.signal?.aborted) {
      // Picked live, not from a snapshot: a capture that lands during this drain joins it, and it
      // may just have replaced the entry this loop was about to upload.
      const queued = this.journal.entries.find(
        (e) =>
          !e.blocked &&
          !visited.has(e.id) &&
          !blockedSessions.has(e.sessionId) &&
          (!options?.sessionId || e.sessionId === options.sessionId),
      );
      if (!queued) break;
      const entryId = queued.id;
      visited.add(entryId);

      if (!options?.force && Date.parse(queued.nextAttemptAt) > this.now()) {
        blockedSessions.add(queued.sessionId);
        continue;
      }

      // Claim under the session lock: a capture that already chose its parent finishes enqueueing
      // first and may coalesce this entry away; later captures chain onto the claimed revision.
      const entry = await this.withSessionLock(queued.sessionId, async () => {
        const current = this.journal.entries.find((e) => e.id === entryId && !e.blocked);
        if (current) this.inFlightEntryId = current.id;
        return current;
      });
      if (!entry) continue;

      attempted += 1;
      try {
        await this.publishEntry(store, entry, options);
        this.inFlightEntryId = null;
        published += 1;
        this.breaker.recordSuccess();
        this.lastError = null;
      } catch (err) {
        this.inFlightEntryId = null;
        const payload = toErrorPayload(err);
        drainError = payload;
        this.lastError = payload;
        blockedSessions.add(entry.sessionId);

        const isNonRetryableConflict =
          payload.code === "DIVERGED" || (payload.code === "CONFLICT" && !payload.retryable);
        const retryAfterSec =
          err instanceof RetryableStorageError ? err.retryAfterSec : undefined;

        if (
          payload.retryable &&
          payload.code !== "BUDGET_EXHAUSTED" &&
          payload.code !== "CIRCUIT_OPEN" &&
          !isNonRetryableConflict
        ) {
          this.breaker.recordTransientFailure();
        }

        await this.withWriteLock(async () => {
          const target = this.journal.entries.find((e) => e.id === entryId);
          if (target) {
            target.attempts += 1;
            target.lastErrorCode = payload.code;
            if (isNonRetryableConflict) {
              target.blocked = true;
            } else {
              const delayMs = this.breaker.computeBackoffMs(target.attempts, retryAfterSec);
              target.nextAttemptAt = new Date(this.now() + delayMs).toISOString();
            }
            await this.persistLocked();
          }
        });

        if (
          payload.code === "STORAGE_AUTH" ||
          payload.code === "BUDGET_EXHAUSTED" ||
          payload.code === "CIRCUIT_OPEN"
        ) {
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
    options?: DrainOptions,
  ): Promise<void> {
    const { manifest } = entry;
    const signal = options?.signal;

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
        this.markBlobUploadedLocked("conversation", manifest.conversation.sha256);
        if (manifest.bundle) {
          this.markBlobUploadedLocked("bundle", manifest.bundle.sha256);
        }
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
        const remote = await store.getManifest(manifest.sourceHost, manifest.sessionId, signal);
        if (remote && remote.manifest.rev === manifest.rev) {
          // Previous attempt succeeded remotely before response arrived.
          publishedEtag = remote.etag;
        } else if (remote) {
          // Only retry if remote head is proven to be a strict ancestor of this manifest.
          let remoteIsAncestor = remote.manifest.rev === manifest.parentRev;
          if (!remoteIsAncestor && options?.ancestry && options?.trustedKeys) {
            remoteIsAncestor = await options.ancestry.isStrictAncestor(
              store,
              options.trustedKeys,
              remote.manifest,
              manifest,
              signal,
            );
          }

          if (remoteIsAncestor) {
            this.breaker.reservePut();
            await this.withWriteLock(() => this.persistLocked());
            const retryInfo = await store.putManifest(
              manifest,
              { type: "match", etag: remote.etag },
              signal,
            );
            publishedEtag = retryInfo.etag;
          } else {
            // Truly diverged remote head — mark non-retryable instead of burning PUTs forever.
            throw new CapsuleSyncError(
              "DIVERGED",
              "Remote host manifest diverged from this local checkpoint; resolve fork before publishing.",
              false,
            );
          }
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }

    // Phase 4: Persist acknowledgement, accepted head, and prune unreferenced local ciphertext blobs.
    await this.withWriteLock(async () => {
      const hKey = this.headKey(manifest.sourceHost, manifest.sessionId);
      this.journal.acknowledgedHeads[hKey] = {
        rev: manifest.rev,
        etag: publishedEtag,
        generation: manifest.generation,
      };
      this.journal.acceptedHeads[hKey] = {
        rev: manifest.rev,
        generation: manifest.generation,
      };
      this.journal.entries = this.journal.entries.filter((e) => e.id !== entry.id);
      await this.pruneUnreferencedBlobsLocked();
      await this.persistLocked();
    });
  }
}
