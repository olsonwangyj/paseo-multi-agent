import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import type { CleanupRecord, CleanupStatus } from "../../shared/council";
import type { StateStore } from "../state-store";

export const COUNCIL_PURPOSE_KEY = "orchestratorKit.purpose" as const;
export const COUNCIL_RUN_ID_KEY = "orchestratorKit.runId" as const;
export const COUNCIL_PURPOSE_VALUE = "council" as const;

export interface CleanupManagerOptions {
  store: StateStore;
  now?: () => number;
  onCleanupChanged?: () => void;
}

export interface ArchiveAgentOptions {
  /**
   * True when the coordinator knows the agent creation call already rejected/settled
   * (so if agents.list confirms the agent does not exist, the record can be dropped cleanly).
   */
  creationSettled?: boolean;
}

export interface ReconcileOptions {
  force?: boolean;
}

export class CouncilCleanupManager {
  private readonly store: StateStore;
  private readonly now: () => number;
  private readonly onCleanupChanged?: () => void;

  constructor(options: CleanupManagerOptions) {
    this.store = options.store;
    this.now = options.now ?? (() => Date.now());
    this.onCleanupChanged = options.onCleanupChanged;
  }

  async registerPendingAgent(
    runId: string,
    agentId: string,
    workspaceId: string,
  ): Promise<CleanupRecord> {
    const record: CleanupRecord = {
      runId,
      agentId,
      workspaceId,
      createdAt: new Date(this.now()).toISOString(),
      attempts: 0,
    };
    await this.store.addCleanupRecord(record);
    this.onCleanupChanged?.();
    return record;
  }

  async markAgentArchivedExternally(agentId: string): Promise<void> {
    const state = await this.store.loadSafe();
    const matches = state.cleanupQueue.filter((r) => r.agentId === agentId);
    if (matches.length === 0) return;

    await this.store.mutate((draft) => ({
      state: {
        ...draft,
        cleanupQueue: draft.cleanupQueue.filter((r) => r.agentId !== agentId),
      },
      result: undefined,
    }));
    this.onCleanupChanged?.();
  }

  private async markRecordRetry(record: CleanupRecord): Promise<void> {
    const nextAttempts = record.attempts + 1;
    const backoffMs = Math.min(300_000, 10_000 * 2 ** Math.min(nextAttempts, 5));
    const retryAfter = new Date(this.now() + backoffMs).toISOString();

    await this.store.mutate((draft) => ({
      state: {
        ...draft,
        cleanupQueue: draft.cleanupQueue.map((item) =>
          item.runId === record.runId && item.agentId === record.agentId
            ? { ...item, attempts: nextAttempts, retryAfter }
            : item,
        ),
      },
      result: undefined,
    }));
    this.onCleanupChanged?.();
  }

  private verifyOwnership(snapshot: PaseoAgent, runId: string): boolean {
    const meta = snapshot.metadata ?? {};
    return (
      meta[COUNCIL_PURPOSE_KEY] === COUNCIL_PURPOSE_VALUE &&
      meta[COUNCIL_RUN_ID_KEY] === runId
    );
  }

  async archiveOwnedAgent(
    paseo: PaseoApi,
    record: CleanupRecord,
    protectedAgentIds: ReadonlySet<string>,
    options: ArchiveAgentOptions = {},
  ): Promise<boolean> {
    // Hard invariant: never archive a triggering user agent
    if (protectedAgentIds.has(record.agentId)) {
      await this.store.removeCleanupRecord(record.runId, record.agentId);
      this.onCleanupChanged?.();
      return false;
    }

    const handle = paseo.agents.ref(record.agentId);
    try {
      const refreshed = await handle.refresh().catch(() => null);
      let snapshot: PaseoAgent | null = refreshed?.agent ?? handle.current();

      // If direct snapshot is null, NEVER blindly call archive().
      // Verify via agents.list({ includeBackground: true }) instead.
      if (!snapshot) {
        let listedEntries: Array<{ agent: PaseoAgent }> | null = null;
        try {
          const listed = await paseo.agents.list({ includeBackground: true });
          listedEntries = listed.entries ?? [];
        } catch {
          // Daemon/list unavailable: keep record queued with backoff for safe retry
          await this.markRecordRetry(record);
          return false;
        }

        const matched = listedEntries.find((e) => e.agent?.id === record.agentId);
        if (!matched) {
          // Agent does not exist in daemon list.
          // Drop cleanly ONLY if creation has settled (failed/rejected or already retried after settlement);
          // otherwise retain with backoff in case a late creation finishes shortly.
          if (options.creationSettled || record.attempts >= 1) {
            await this.store.removeCleanupRecord(record.runId, record.agentId);
            this.onCleanupChanged?.();
            return true;
          }
          await this.markRecordRetry(record);
          return false;
        }

        snapshot = matched.agent;
      }

      if (!this.verifyOwnership(snapshot, record.runId)) {
        // Do not archive an agent we do not provably own; drop stale record
        await this.store.removeCleanupRecord(record.runId, record.agentId);
        this.onCleanupChanged?.();
        return false;
      }

      if (snapshot.archivedAt) {
        await this.store.removeCleanupRecord(record.runId, record.agentId);
        this.onCleanupChanged?.();
        return true;
      }

      await handle.archive();
      await this.store.removeCleanupRecord(record.runId, record.agentId);
      this.onCleanupChanged?.();
      return true;
    } catch {
      await this.markRecordRetry(record);
      return false;
    }
  }

  async cleanupRun(
    paseo: PaseoApi,
    runId: string,
    protectedAgentIds: ReadonlySet<string>,
    settledMissingAgentIds: ReadonlySet<string> = new Set(),
  ): Promise<CleanupStatus> {
    const state = await this.store.loadSafe();
    const records = state.cleanupQueue.filter((r) => r.runId === runId);
    if (records.length === 0) {
      return "complete";
    }

    const results = await Promise.all(
      records.map((rec) =>
        this.archiveOwnedAgent(paseo, rec, protectedAgentIds, {
          creationSettled: settledMissingAgentIds.has(rec.agentId),
        }),
      ),
    );
    const allDone = results.every(Boolean);
    return allDone ? "complete" : "retry-required";
  }

  async reconcile(
    paseo: PaseoApi,
    activeRunIds: ReadonlySet<string>,
    protectedAgentIds: ReadonlySet<string> = new Set(),
    options: ReconcileOptions = {},
  ): Promise<{ archived: number; remaining: number; deferred: number }> {
    const state = await this.store.loadSafe();
    const nowMs = this.now();
    let archived = 0;
    let deferred = 0;

    // 1. Discover any orphaned background council agents via agents.list
    const discoveredOrphans = new Map<string, CleanupRecord>();
    try {
      const listed = await paseo.agents.list({ includeBackground: true });
      for (const entry of listed.entries ?? []) {
        const agent = entry.agent;
        if (!agent || agent.archivedAt || !agent.background) continue;
        if (protectedAgentIds.has(agent.id)) continue;
        const meta = agent.metadata ?? {};
        if (meta[COUNCIL_PURPOSE_KEY] !== COUNCIL_PURPOSE_VALUE) continue;
        const runId = meta[COUNCIL_RUN_ID_KEY];
        if (typeof runId !== "string" || activeRunIds.has(runId)) continue;
        const existing = state.cleanupQueue.find((r) => r.agentId === agent.id);
        if (!existing) {
          discoveredOrphans.set(agent.id, {
            runId,
            agentId: agent.id,
            workspaceId: agent.workspaceId ?? "unknown",
            createdAt: new Date(nowMs).toISOString(),
            attempts: 0,
          });
        }
      }
    } catch {
      // Proceed with persisted cleanupQueue even if agents.list fails
    }

    for (const orphan of discoveredOrphans.values()) {
      await this.store.addCleanupRecord(orphan).catch(() => undefined);
    }

    // 2. Process all non-active persisted cleanup records respecting retryAfter backoff
    const refreshedState = await this.store.loadSafe();
    const pending = refreshedState.cleanupQueue.filter(
      (r) => !activeRunIds.has(r.runId),
    );

    const updatedRunIds = new Set<string>();
    for (const rec of pending) {
      if (!options.force && rec.retryAfter) {
        const retryAtMs = Date.parse(rec.retryAfter);
        if (Number.isFinite(retryAtMs) && retryAtMs > nowMs) {
          deferred += 1;
          continue;
        }
      }

      const ok = await this.archiveOwnedAgent(paseo, rec, protectedAgentIds);
      if (ok) {
        archived += 1;
        updatedRunIds.add(rec.runId);
      }
    }

    // 3. Update cleanup status on persisted runs whose records are now cleared
    const postState = await this.store.loadSafe();
    if (updatedRunIds.size > 0) {
      await this.store
        .mutate((draft) => {
          const nextCouncils = draft.councils.map((run) => {
            if (!updatedRunIds.has(run.id)) return run;
            const stillPending = draft.cleanupQueue.some(
              (r) => r.runId === run.id,
            );
            return {
              ...run,
              cleanup: stillPending
                ? ("retry-required" as const)
                : ("complete" as const),
            };
          });
          return {
            state: { ...draft, councils: nextCouncils },
            result: undefined,
          };
        })
        .catch(() => undefined);
    }

    return {
      archived,
      remaining: postState.cleanupQueue.length,
      deferred,
    };
  }
}
