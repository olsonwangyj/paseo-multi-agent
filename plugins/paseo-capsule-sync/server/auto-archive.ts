import type { PaseoApi } from "@getpaseo/client";
import type { PluginNotifications } from "@getpaseo/plugin/server";
import type { CapsuleManifest, CodeSnapshotMeta, Digest, UUID } from "../shared/schemas";
import { captureCodeSnapshot } from "./git/snapshot";
import { resolveRepoIdentity } from "./git/inspect";
import { PARENT_AGENT_LABEL, readAgentLineage } from "./lineage";

export const ARCHIVE_QUIESCENCE_MS = 30_000;
const MAX_RETIRING_AGENTS = 500;
const PAGE_LIMIT = 200;
const MAX_PAGES = 50;

type AgentSnapshot = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];

export type ArchiveSkipReason =
  | "session_changed"
  | "not_strict_descendant"
  | "not_idle"
  | "pending_work"
  | "has_children"
  | "not_quiescent"
  | "unsent_checkpoints"
  | "unsynced_code"
  | "unverifiable";

export type ArchiveOutcome =
  | { agentId: string; archived: true; newMessageDuringArchive: boolean }
  | { agentId: string; archived: false; reason: ArchiveSkipReason };

/** The last revision known to hold everything the old agent did. */
export interface SyncedReference {
  rev: Digest;
  /** When that revision's conversation was read; later messages are not part of it. */
  capturedAt: string;
  /** Decrypted code metadata of that revision; null when it carried no code. */
  code: CodeSnapshotMeta | null;
  /** The old agent never took a turn, so its worktree is a restored copy on its own branch. */
  restoredCopy: boolean;
}

export interface AutoArchiveDeps {
  notifications?: PluginNotifications;
  signal: AbortSignal;
  hasUnsentEntries: (sessionId: UUID) => boolean;
  /** False once the old agent took a new turn, which moves it to a session of its own. */
  isSuperseded: (agentId: string, sessionId: UUID) => boolean;
  /** Turn activity observed in this process; null `lastTurnEndedAtMs` means none was seen. */
  getActivity: (agentId: string) => { turnActive: boolean; lastTurnEndedAtMs: number | null };
  loadSyncedReference: (sessionId: UUID, agent: AgentSnapshot) => Promise<SyncedReference | null>;
  isStrictDescendant: (ancestorRev: Digest, descendant: CapsuleManifest) => Promise<boolean>;
  captureSettings: () => { captureUntracked: boolean; maxBlobBytes: number };
  withWorktreeLock: <T>(cwd: string, fn: () => Promise<T>) => Promise<T>;
  startedAtMs: number;
  now?: () => number;
  quiescenceMs?: number;
}

function sameCode(reference: SyncedReference, current: CodeSnapshotMeta): boolean {
  const saved = reference.code;
  if (!saved) return false;
  if (!reference.restoredCopy) return saved.fingerprint === current.fingerprint;
  // A restored worktree lives on its own branch, which the fingerprint includes.
  return (
    saved.headSha === current.headSha &&
    saved.indexTree === current.indexTree &&
    saved.workTree === current.workTree &&
    current.coverage === "exact"
  );
}

/** Whether the uploaded revision is known to hold the agent's latest user message. */
function hasLatestMessage(reference: SyncedReference, agent: AgentSnapshot): boolean {
  if (!agent.lastUserMessageAt) return true;
  // An unused restored copy has no messages. If it has one, its turn went unobserved.
  if (reference.restoredCopy) return false;
  // An unparseable time is NaN, which fails the comparison and keeps the agent.
  return Date.parse(agent.lastUserMessageAt) <= Date.parse(reference.capturedAt);
}

/**
 * Soft-archives local agents that a new local successor fully replaces. Every guard must hold;
 * any doubt leaves the agent in place, because it could be the only copy of someone's work.
 */
export class SupersededAgentArchiver {
  private readonly retiring = new Set<string>();
  private readonly notifiedUnsynced = new Set<string>();
  private readonly now: () => number;
  private readonly quiescenceMs: number;

  constructor(private readonly deps: AutoArchiveDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.quiescenceMs = deps.quiescenceMs ?? ARCHIVE_QUIESCENCE_MS;
  }

  isRetiring(agentId: string): boolean {
    return this.retiring.has(agentId);
  }

  /**
   * Ends capture suppression. The daemon emits `agent.archive.after` before it closes the
   * runtime, so this must wait for `agent.close.after` (or for the user to send a new turn).
   */
  release(agentId: string): void {
    this.retiring.delete(agentId);
  }

  /** Lists this host's unarchived top-level agents of a session. */
  async findSessionAgents(paseo: PaseoApi, sessionId: UUID): Promise<AgentSnapshot[]> {
    const agents = await this.listAgents(paseo);
    return agents.filter(
      (agent) =>
        !agent.labels[PARENT_AGENT_LABEL] &&
        readAgentLineage(agent.metadata).sessionId === sessionId,
    );
  }

  private async listAgents(paseo: PaseoApi, includeBackground = false): Promise<AgentSnapshot[]> {
    const agents: AgentSnapshot[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const res = await paseo.agents.list({
        includeBackground,
        page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
      });
      agents.push(...res.entries.map((e) => e.agent).filter((agent) => !agent.archivedAt));
      cursor = res.pageInfo.nextCursor ?? undefined;
      if (!cursor) return agents;
    }
    throw new Error("Agent list did not end");
  }

  /** Runs all guards for one superseded agent and archives it only if every one holds. */
  async retire(
    paseo: PaseoApi,
    sessionId: UUID,
    old: AgentSnapshot,
    successor: CapsuleManifest,
  ): Promise<ArchiveOutcome> {
    const skip = (reason: ArchiveSkipReason): ArchiveOutcome => ({
      agentId: old.id,
      archived: false,
      reason,
    });

    let outcome: ArchiveOutcome;
    try {
      await this.waitForQuiescence(old);
      const reference = this.deps.signal.aborted
        ? null
        : await this.deps.loadSyncedReference(sessionId, old);
      const reason = reference
        ? await this.checkSlowGuards(sessionId, old, successor, reference)
        : "unverifiable";
      outcome =
        reference && !reason
          ? await this.archive(paseo, sessionId, old.id, reference)
          : skip(reason ?? "unverifiable");
    } catch {
      outcome = skip("unverifiable");
    }

    if (
      !outcome.archived &&
      outcome.reason === "unsynced_code" &&
      !this.notifiedUnsynced.has(old.id)
    ) {
      this.notifiedUnsynced.add(old.id);
      await this.notify(
        old,
        "Previous agent kept",
        "Its working tree has changes that were never synced, so it was not archived.",
        `capsule-archive-skipped:${old.id}`,
      );
    }
    return outcome;
  }

  private async checkSlowGuards(
    sessionId: UUID,
    old: AgentSnapshot,
    successor: CapsuleManifest,
    reference: SyncedReference,
  ): Promise<ArchiveSkipReason | null> {
    if (!(await this.deps.isStrictDescendant(reference.rev, successor))) {
      return "not_strict_descendant";
    }
    if (this.deps.hasUnsentEntries(sessionId)) return "unsent_checkpoints";
    return (await this.isCodeSynced(old.cwd, reference)) ? null : "unsynced_code";
  }

  private async isCodeSynced(cwd: string, reference: SyncedReference): Promise<boolean> {
    if (!(await resolveRepoIdentity(cwd, { signal: this.deps.signal }))) {
      return reference.code === null;
    }
    const current = await this.deps.withWorktreeLock(cwd, () =>
      captureCodeSnapshot(cwd, { ...this.deps.captureSettings(), signal: this.deps.signal }),
    );
    return current.status === "captured" && sameCode(reference, current.meta);
  }

  /** A restart hides when the last turn ended, so that case waits out one full quiet period. */
  private async waitForQuiescence(old: AgentSnapshot): Promise<void> {
    if (this.deps.getActivity(old.id).lastTurnEndedAtMs !== null) return;
    const remaining = this.deps.startedAtMs + this.quiescenceMs - this.now();
    if (remaining <= 0 || this.deps.signal.aborted) return;
    await new Promise<void>((done) => {
      const finish = () => {
        clearTimeout(timer);
        this.deps.signal.removeEventListener("abort", finish);
        done();
      };
      const timer = setTimeout(finish, remaining);
      this.deps.signal.addEventListener("abort", finish, { once: true });
    });
  }

  private async archive(
    paseo: PaseoApi,
    sessionId: UUID,
    agentId: string,
    reference: SyncedReference,
  ): Promise<ArchiveOutcome> {
    const ref = paseo.agents.ref(agentId);
    const all = await this.listAgents(paseo, true);
    if (all.some((agent) => agent.labels[PARENT_AGENT_LABEL] === agentId)) {
      return { agentId, archived: false, reason: "has_children" };
    }
    const queue = await ref.queue.list();
    const fresh = (await ref.refresh())?.agent;
    if (!fresh || fresh.archivedAt) return { agentId, archived: false, reason: "unverifiable" };

    // Everything from here to `archive()` is synchronous, so no hook can run in between.
    const reason =
      queue.items.length > 0
        ? "pending_work"
        : this.checkLiveGuards(fresh, this.deps.getActivity(agentId), sessionId, reference);
    if (reason) return { agentId, archived: false, reason };

    this.retiring.add(agentId);
    while (this.retiring.size > MAX_RETIRING_AGENTS) {
      this.retiring.delete(this.retiring.values().next().value as string);
    }
    try {
      await ref.archive();
    } catch {
      this.retiring.delete(agentId);
      return { agentId, archived: false, reason: "unverifiable" };
    }

    // The daemon has no compare-and-archive, so a message can still slip in; never resend it.
    const after = (await ref.refresh().catch(() => null))?.agent;
    const newMessageDuringArchive =
      Boolean(after?.lastUserMessageAt) && after?.lastUserMessageAt !== fresh.lastUserMessageAt;
    if (newMessageDuringArchive) {
      await this.notify(
        fresh,
        "Message sent to an archived agent",
        "A message arrived while this agent was being archived. Open it to review or resend.",
        `capsule-archive-race:${agentId}:${after?.lastUserMessageAt}`,
      );
    }
    return { agentId, archived: true, newMessageDuringArchive };
  }

  private checkLiveGuards(
    agent: AgentSnapshot,
    activity: { turnActive: boolean; lastTurnEndedAtMs: number | null },
    sessionId: UUID,
    reference: SyncedReference,
  ): ArchiveSkipReason | null {
    if (!this.deps.isSuperseded(agent.id, sessionId)) return "session_changed";
    if (activity.turnActive || agent.activeTurn || (agent.status !== "idle" && agent.status !== "closed")) {
      return "not_idle";
    }
    if (
      agent.pendingPermissions.length > 0 ||
      agent.nextTurnPending ||
      agent.requiresAttention ||
      (agent.waitingOn ?? agent.backgroundWork?.count ?? 0) > 0
    ) {
      return "pending_work";
    }
    const lastActivityMs = Math.max(
      agent.lastUserMessageAt ? Date.parse(agent.lastUserMessageAt) : 0,
      activity.lastTurnEndedAtMs ?? this.deps.startedAtMs,
    );
    if (!(this.now() - lastActivityMs >= this.quiescenceMs)) return "not_quiescent";
    // An empty queue is no proof of upload: a capture can fail before it is ever enqueued.
    return this.deps.hasUnsentEntries(sessionId) || !hasLatestMessage(reference, agent)
      ? "unsent_checkpoints"
      : null;
  }

  private async notify(
    agent: AgentSnapshot,
    title: string,
    body: string,
    key: string,
  ): Promise<void> {
    try {
      await this.deps.notifications?.send({
        title: agent.title ? `${title}: ${agent.title.slice(0, 80)}` : title,
        body,
        key,
        open: { type: "agent", agentId: agent.id },
      });
    } catch {
      // Notifications are advisory.
    }
  }
}
