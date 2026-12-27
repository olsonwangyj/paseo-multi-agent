import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  cleanupRecordSchema,
  COUNCIL_LIMITS,
  councilRunSchema,
  type CleanupRecord,
  type CouncilRun,
} from "../shared/council";
import {
  auditEntrySchema,
  MAX_AUDIT_ENTRIES,
  type AuditEntry,
} from "../shared/guardrails";
import { cooldownSchema, type Cooldown } from "../shared/models";

export const STATE_SCHEMA_VERSION = 1 as const;

export const stateV1Schema = z.strictObject({
  version: z.literal(STATE_SCHEMA_VERSION),
  revision: z.int().min(0),
  updatedAt: z.iso.datetime(),
  cooldowns: z.array(cooldownSchema),
  audit: z.array(auditEntrySchema),
  councils: z.array(councilRunSchema),
  cleanupQueue: z.array(cleanupRecordSchema),
});
export type StateV1 = z.output<typeof stateV1Schema>;

export type StateStoreErrorCode = "corrupt-state" | "unknown-version" | "lock-timeout";

export class StateStoreError extends Error {
  readonly code: StateStoreErrorCode;

  constructor(code: StateStoreErrorCode, message: string) {
    super(message);
    this.name = "StateStoreError";
    this.code = code;
  }
}

export interface StateStoreOptions {
  filePath?: string;
  now?: () => number;
  lockTimeoutMs?: number;
  staleLockMs?: number;
  maxAuditEntries?: number;
  maxPersistedCouncilBytes?: number;
}

function defaultStatePath(): string {
  return path.join(os.homedir(), ".paseo", "orchestrator-kit-state.json");
}

function createEmptyState(nowIso: string): StateV1 {
  return {
    version: STATE_SCHEMA_VERSION,
    revision: 0,
    updatedAt: nowIso,
    cooldowns: [],
    audit: [],
    councils: [],
    cleanupQueue: [],
  };
}

function isErrno(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function enforceStateBudgets(
  state: StateV1,
  options: {
    keepRuns?: number;
    maxAuditEntries?: number;
    maxPersistedCouncilBytes?: number;
  } = {},
): StateV1 {
  const maxAudit = options.maxAuditEntries ?? MAX_AUDIT_ENTRIES;
  const maxCouncilBytes =
    options.maxPersistedCouncilBytes ?? COUNCIL_LIMITS.maxPersistedCouncilBytes;

  // Keep newest audit entries up to cap
  const audit =
    state.audit.length > maxAudit
      ? state.audit.slice(state.audit.length - maxAudit)
      : [...state.audit];

  // Keep newest council runs up to keepRuns (if provided) and byte budget.
  // Cleanup records are NEVER trimmed by council history retention.
  let councils = [...state.councils];
  if (typeof options.keepRuns === "number") {
    const active = councils.filter(
      (c) =>
        c.status !== "completed" &&
        c.status !== "failed" &&
        c.status !== "aborted",
    );
    const finished = councils.filter(
      (c) =>
        c.status === "completed" ||
        c.status === "failed" ||
        c.status === "aborted",
    );
    const retainedFinished =
      options.keepRuns === 0
        ? []
        : finished.slice(Math.max(0, finished.length - options.keepRuns));
    councils = [...retainedFinished, ...active].sort(
      (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
    );
  }

  while (councils.length > 0) {
    const bytes = Buffer.byteLength(JSON.stringify(councils), "utf8");
    if (bytes <= maxCouncilBytes) break;
    // Drop oldest completed/failed/aborted run first, otherwise oldest overall
    const oldestFinishedIdx = councils.findIndex(
      (c) =>
        c.status === "completed" ||
        c.status === "failed" ||
        c.status === "aborted",
    );
    if (oldestFinishedIdx >= 0) {
      councils.splice(oldestFinishedIdx, 1);
    } else {
      councils.shift();
    }
  }

  return {
    ...state,
    audit,
    councils,
  };
}

export class StateStore {
  readonly filePath: string;
  private readonly now: () => number;
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;
  private readonly maxAuditEntries: number;
  private readonly maxPersistedCouncilBytes: number;
  private queue: Promise<void> = Promise.resolve();
  private stateWarning: string | null = null;

  constructor(options: StateStoreOptions = {}) {
    this.filePath = options.filePath ?? defaultStatePath();
    this.now = options.now ?? (() => Date.now());
    this.lockTimeoutMs = options.lockTimeoutMs ?? 5000;
    this.staleLockMs = options.staleLockMs ?? 15000;
    this.maxAuditEntries = options.maxAuditEntries ?? MAX_AUDIT_ENTRIES;
    this.maxPersistedCouncilBytes =
      options.maxPersistedCouncilBytes ?? COUNCIL_LIMITS.maxPersistedCouncilBytes;
  }

  getWarning(): string | null {
    return this.stateWarning;
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async readFromDisk(): Promise<StateV1> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, "utf8");
    } catch (err) {
      if (isErrno(err, "ENOENT")) {
        this.stateWarning = null;
        return createEmptyState(this.nowIso());
      }
      this.stateWarning = "State file could not be read; preserved for recovery.";
      throw new StateStoreError("corrupt-state", "State file is unreadable.");
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      this.stateWarning = "State file contains invalid JSON; preserved for recovery.";
      throw new StateStoreError(
        "corrupt-state",
        "State file contains malformed JSON and was preserved without overwriting.",
      );
    }

    if (
      typeof parsedJson === "object" &&
      parsedJson !== null &&
      "version" in parsedJson &&
      (parsedJson as { version?: unknown }).version !== STATE_SCHEMA_VERSION
    ) {
      this.stateWarning = "State file uses an unsupported schema version; preserved for recovery.";
      throw new StateStoreError(
        "unknown-version",
        `Unsupported state schema version: ${String((parsedJson as { version?: unknown }).version)}`,
      );
    }

    const validated = stateV1Schema.safeParse(parsedJson);
    if (!validated.success) {
      this.stateWarning = "State file failed schema validation; preserved for recovery.";
      throw new StateStoreError(
        "corrupt-state",
        "State file failed schema validation and was preserved without overwriting.",
      );
    }

    this.stateWarning = null;
    return validated.data;
  }

  private async withFileLock<T>(fn: () => Promise<T>): Promise<T> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const lockPath = `${this.filePath}.lock`;
    const deadline = Date.now() + this.lockTimeoutMs;

    let acquired = false;
    while (!acquired) {
      try {
        const fh = await fs.open(lockPath, "wx", 0o600);
        try {
          await fh.writeFile(
            JSON.stringify({ pid: process.pid, at: this.nowIso() }),
            "utf8",
          );
        } finally {
          await fh.close();
        }
        acquired = true;
      } catch (err) {
        if (!isErrno(err, "EEXIST")) {
          throw err;
        }
        // Check for stale lock
        try {
          const stat = await fs.stat(lockPath);
          if (Date.now() - stat.mtimeMs > this.staleLockMs) {
            await fs.unlink(lockPath).catch(() => undefined);
            continue;
          }
        } catch {
          // Lock disappeared; retry immediately
          continue;
        }
        if (Date.now() >= deadline) {
          throw new StateStoreError(
            "lock-timeout",
            "Timed out acquiring exclusive state file lock.",
          );
        }
        await sleep(15);
      }
    }

    try {
      return await fn();
    } finally {
      await fs.unlink(lockPath).catch(() => undefined);
    }
  }

  private async writeAtomically(nextState: StateV1): Promise<void> {
    const validated = stateV1Schema.parse(nextState);
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });

    const tmpPath = `${this.filePath}.${crypto.randomUUID()}.tmp`;
    const payload = `${JSON.stringify(validated, null, 2)}\n`;

    let fh: fs.FileHandle | null = null;
    try {
      fh = await fs.open(tmpPath, "w", 0o600);
      await fh.writeFile(payload, "utf8");
      await fh.sync();
      await fh.close();
      fh = null;

      await this.renameWithRetry(tmpPath, this.filePath);
      if (process.platform !== "win32") {
        await fs.chmod(this.filePath, 0o600).catch(() => undefined);
      }
    } catch (err) {
      if (fh) {
        await fh.close().catch(() => undefined);
      }
      await fs.unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  private async renameWithRetry(src: string, dest: string): Promise<void> {
    let attempt = 0;
    while (true) {
      try {
        await fs.rename(src, dest);
        return;
      } catch (err) {
        if ((isErrno(err, "EPERM") || isErrno(err, "EBUSY")) && attempt < 5) {
          attempt += 1;
          await sleep(15 * attempt);
          continue;
        }
        throw err;
      }
    }
  }

  async load(): Promise<StateV1> {
    return this.enqueue(() => this.readFromDisk());
  }

  async loadSafe(): Promise<StateV1> {
    try {
      return await this.load();
    } catch (err) {
      if (err instanceof StateStoreError) {
        return createEmptyState(this.nowIso());
      }
      throw err;
    }
  }

  async mutate<R>(
    updater: (draft: StateV1) => { state: StateV1; result: R } | Promise<{ state: StateV1; result: R }>,
    options: { keepRuns?: number } = {},
  ): Promise<{ state: StateV1; result: R }> {
    return this.enqueue(() =>
      this.withFileLock(async () => {
        const current = await this.readFromDisk();
        const cloned: StateV1 = structuredClone(current);
        const { state: updated, result } = await updater(cloned);
        const budgeted = enforceStateBudgets(updated, {
          keepRuns: options.keepRuns,
          maxAuditEntries: this.maxAuditEntries,
          maxPersistedCouncilBytes: this.maxPersistedCouncilBytes,
        });
        const finalState: StateV1 = {
          ...budgeted,
          version: STATE_SCHEMA_VERSION,
          revision: current.revision + 1,
          updatedAt: this.nowIso(),
        };
        await this.writeAtomically(finalState);
        return { state: finalState, result };
      }),
    );
  }

  async appendAudit(entry: AuditEntry): Promise<StateV1> {
    const validated = auditEntrySchema.parse(entry);
    const { state } = await this.mutate((draft) => ({
      state: {
        ...draft,
        audit: [...draft.audit, validated],
      },
      result: undefined,
    }));
    return state;
  }

  async updateAuditOutcome(
    entryId: string,
    outcome: AuditEntry["outcome"],
  ): Promise<StateV1> {
    const { state } = await this.mutate((draft) => ({
      state: {
        ...draft,
        audit: draft.audit.map((item) =>
          item.id === entryId ? { ...item, outcome } : item,
        ),
      },
      result: undefined,
    }));
    return state;
  }

  async upsertCooldown(cooldown: Cooldown): Promise<StateV1> {
    const validated = cooldownSchema.parse(cooldown);
    const { state } = await this.mutate((draft) => {
      const idx = draft.cooldowns.findIndex(
        (c) => c.scope === validated.scope && c.key === validated.key,
      );
      const next = [...draft.cooldowns];
      if (idx >= 0) {
        next[idx] = validated;
      } else {
        next.push(validated);
      }
      return {
        state: { ...draft, cooldowns: next },
        result: undefined,
      };
    });
    return state;
  }

  async addCleanupRecord(record: CleanupRecord): Promise<StateV1> {
    const validated = cleanupRecordSchema.parse(record);
    const { state } = await this.mutate((draft) => {
      const exists = draft.cleanupQueue.some(
        (r) => r.runId === validated.runId && r.agentId === validated.agentId,
      );
      if (exists) {
        return { state: draft, result: undefined };
      }
      return {
        state: {
          ...draft,
          cleanupQueue: [...draft.cleanupQueue, validated],
        },
        result: undefined,
      };
    });
    return state;
  }

  async removeCleanupRecord(runId: string, agentId: string): Promise<StateV1> {
    const { state } = await this.mutate((draft) => ({
      state: {
        ...draft,
        cleanupQueue: draft.cleanupQueue.filter(
          (r) => !(r.runId === runId && r.agentId === agentId),
        ),
      },
      result: undefined,
    }));
    return state;
  }

  async upsertCouncilRun(run: CouncilRun, keepRuns?: number): Promise<StateV1> {
    const validated = councilRunSchema.parse(run);
    const { state } = await this.mutate(
      (draft) => {
        const idx = draft.councils.findIndex((c) => c.id === validated.id);
        const next = [...draft.councils];
        if (idx >= 0) {
          next[idx] = validated;
        } else {
          next.push(validated);
        }
        return {
          state: { ...draft, councils: next },
          result: undefined,
        };
      },
      { keepRuns },
    );
    return state;
  }
}
