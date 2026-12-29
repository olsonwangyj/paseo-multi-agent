import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type {
  PluginNotifications,
  PluginNotificationSendInput,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import type { CapsuleSummaryItem, ResumeMode } from "../shared/rpc";
import {
  digestSchema,
  timestampSchema,
  uuidSchema,
  type Digest,
  type HostId,
  type Timestamp,
  type UUID,
} from "../shared/schemas";
import { validateActiveHostSettings, type HostSettings } from "../shared/settings";
import { fetchMissingBase } from "./git/fetch";
import type { PeerCapsuleHead, TakeoverVerdict } from "./peer-presence";
import type { RepositoryResolver, ResolvedRepoCandidate } from "./repositories";
import { loadAndDecryptRevision, type ResumeOperationResult } from "./resume";
import type { AgeCipher } from "./security/age";
import type { SecretStore } from "./security/secrets";
import type { SnapshotStore } from "./storage/store";

export const MAX_PROCESSED_SESSIONS = 500;
export const DEFAULT_MAX_AUTO_RESTORES_PER_POLL = 3;
const STANDBY_INTENT_TTL_MS = 24 * 60 * 60_000;
const MAX_FETCH_CANDIDATES = 3;

export const autoResumeOutcomeSchema = z.enum([
  "restored",
  "notified_diverged",
  "notified_available",
  "skipped_unmapped",
  "skipped_blocked",
]);
export type AutoResumeOutcome = z.infer<typeof autoResumeOutcomeSchema>;

const NON_RETRYABLE_RESTORE_ERRORS = new Set<string>([
  "MISSING_BASE",
  "CASE_COLLISION",
  "OBJECT_FORMAT_MISMATCH",
  "UNSAFE_PATH",
  "INTEGRITY",
]);

export const processedSessionEntrySchema = z.strictObject({
  rev: digestSchema,
  outcome: autoResumeOutcomeSchema,
  agentId: z.string().min(1).max(256).optional(),
  processedAt: timestampSchema,
});
export type ProcessedSessionEntry = z.infer<typeof processedSessionEntrySchema>;

export const autoResumeStateSchema = z.strictObject({
  processed: z.record(uuidSchema, processedSessionEntrySchema).default({}),
});
export type AutoResumeState = z.infer<typeof autoResumeStateSchema>;

export type NotificationDeliveryStatus =
  | "sent"
  | "suppressed"
  | "deduplicated"
  | "rate_limited"
  | "disabled"
  | "unavailable"
  | "failed";

export interface AutoResumeActionResult {
  sessionId: UUID;
  rev: Digest;
  sourceHost: HostId;
  outcome: AutoResumeOutcome;
  agentId?: string;
  worktreePath?: string | null;
  notificationStatus: NotificationDeliveryStatus;
}

export interface AutoResumePollResult {
  skipped: boolean;
  skipReason?: "disabled" | "aborted" | "not_configured" | "not_ready";
  checked: number;
  actions: AutoResumeActionResult[];
}

export function defaultAutoResumeStatePath(hostId: HostId): string {
  return join(homedir(), ".paseo", `capsule-sync-auto-resume-${hostId}.json`);
}

/**
 * Atomic, bounded persistent state tracking which peer `(sessionId, rev)` revisions have already
 * been processed by this host so daemon restarts and overlapping polls remain strictly idempotent.
 */
export class AutoResumeStateStore {
  private statePath: string;
  private readonly maxEntries: number;
  private state: AutoResumeState = { processed: {} };
  private loaded = false;
  private loadedPath: string | null = null;
  private writeLock: Promise<void> = Promise.resolve();

  constructor(options: { statePath: string; maxEntries?: number }) {
    this.statePath = options.statePath;
    this.maxEntries = options.maxEntries ?? MAX_PROCESSED_SESSIONS;
  }

  getStatePath(): string {
    return this.statePath;
  }

  setStatePath(nextPath: string): void {
    if (nextPath === this.statePath) return;
    this.statePath = nextPath;
    this.loaded = false;
    void this.withWriteLock(async () => {
      if (this.loadedPath === this.statePath) return;
      this.state = { processed: {} };
      this.loaded = false;
      this.loadedPath = null;
    }).catch(() => {});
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

  async load(): Promise<void> {
    if (this.loaded && this.loadedPath === this.statePath) return;
    await this.withWriteLock(async () => {
      const targetPath = this.statePath;
      if (this.loaded && this.loadedPath === targetPath) return;
      try {
        const raw = await readFile(targetPath, "utf8");
        const parsed = autoResumeStateSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          this.state = parsed.data;
        } else {
          this.state = { processed: {} };
        }
      } catch {
        this.state = { processed: {} };
      }
      this.loaded = true;
      this.loadedPath = targetPath;
    });
  }

  get(sessionId: UUID): ProcessedSessionEntry | null {
    return this.state.processed[sessionId] ?? null;
  }

  getSnapshot(): AutoResumeState {
    return { processed: { ...this.state.processed } };
  }

  async record(sessionId: UUID, entry: ProcessedSessionEntry): Promise<void> {
    await this.load();
    const validated = processedSessionEntrySchema.parse(entry);
    await this.withWriteLock(async () => {
      this.state.processed[sessionId] = validated;
      this.pruneBoundedLocked();
      await this.persistLocked();
    });
  }

  private pruneBoundedLocked(): void {
    const entries = Object.entries(this.state.processed);
    if (entries.length <= this.maxEntries) return;
    entries.reverse();
    entries.sort(([, a], [, b]) => Date.parse(b.processedAt) - Date.parse(a.processedAt));
    const kept: Record<string, ProcessedSessionEntry> = {};
    for (const [sessionId, entry] of entries.slice(0, this.maxEntries)) {
      kept[sessionId] = entry;
    }
    this.state.processed = kept;
  }

  private async persistLocked(): Promise<void> {
    await mkdir(dirname(this.statePath), { recursive: true });
    const tmp = `${this.statePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(this.state, null, 2) + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
      await rename(tmp, this.statePath);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }
}

export interface AutoResumeCoordinatorDeps {
  getSettings: () => HostSettings;
  allowLoopbackHttp: boolean;
  getSecretStore: () => SecretStore;
  ageCipher: AgeCipher;
  repoResolver: RepositoryResolver;
  /** Runs one takeover under the session lock and supersedes this host's older agent. */
  takeOver: (request: TakeoverRequest) => Promise<ResumeOperationResult>;
  /** Refreshes the host directory once per poll that could restore something. */
  refreshPeers: (paseo: PaseoApi) => Promise<void>;
  evaluatePeer: (head: PeerCapsuleHead) => TakeoverVerdict;
  /** True while a local agent of the session is mid-turn; taking over would fork the user's work. */
  isSessionBusy: (sessionId: UUID) => boolean;
  createStore: () => SnapshotStore;
  listCapsules: (input: { limit?: number }) => Promise<{
    hostId: HostId;
    items: CapsuleSummaryItem[];
    warnings: string[];
    /** `sourceServerId` by revision, for the revisions that carry one. */
    serverIds: ReadonlyMap<Digest, string>;
  }>;
  notifications?: PluginNotifications;
  getPaseo: () => PaseoApi | undefined;
  signal: AbortSignal;
  statePath?: string;
  maxRestoresPerPoll?: number;
  fetchBudgetMs?: number;
  now?: () => number;
}

export interface TakeoverRequest {
  paseo: PaseoApi;
  store: SnapshotStore;
  sessionId: UUID;
  rev: Digest;
  sourceHost: HostId;
  /** This host's newest generation when the takeover was decided; a newer one cancels it. */
  expectedLocalGeneration: number;
  operationId: UUID;
  mode: ResumeMode;
  selectedRepoCandidateId?: string;
  intentTtlMs: number;
}

/**
 * Coordinates single-flight background polling of remote peer capsules, pre-restoring unseen
 * `peer_ahead` checkpoints into fresh worktrees + standby idle agents (zero LLM inference)
 * and raising native Paseo notifications.
 */
export class AutoResumeCoordinator {
  private readonly deps: AutoResumeCoordinatorDeps;
  private readonly stateStore: AutoResumeStateStore;
  private readonly customStatePath: boolean;
  private readonly maxRestoresPerPoll: number;
  private readonly now: () => number;
  private inFlightPoll: Promise<AutoResumePollResult> | null = null;
  /** One operation ID per revision, so a retry after an unconfirmed create cannot duplicate it. */
  private readonly operationIds = new Map<string, UUID>();

  constructor(deps: AutoResumeCoordinatorDeps) {
    this.deps = deps;
    this.customStatePath = Boolean(deps.statePath);
    this.maxRestoresPerPoll = deps.maxRestoresPerPoll ?? DEFAULT_MAX_AUTO_RESTORES_PER_POLL;
    this.now = deps.now ?? (() => Date.now());
    this.stateStore = new AutoResumeStateStore({
      statePath: deps.statePath ?? defaultAutoResumeStatePath(deps.getSettings().hostId),
    });
  }

  onHostChanged(hostId: HostId): void {
    if (!this.customStatePath) {
      this.stateStore.setStatePath(defaultAutoResumeStatePath(hostId));
    }
  }

  getStateStore(): AutoResumeStateStore {
    return this.stateStore;
  }

  /**
   * Single-flight poll: concurrent callers share the active in-flight poll promise so overlapping
   * startup, interval, and manual polls never create duplicate worktrees or agents.
   */
  poll(paseoOverride?: PaseoApi): Promise<AutoResumePollResult> {
    if (this.inFlightPoll) {
      return this.inFlightPoll;
    }
    const run = this.pollInternal(paseoOverride)
      .catch(
        (): AutoResumePollResult => ({
          skipped: true,
          skipReason: "not_ready",
          checked: 0,
          actions: [],
        }),
      )
      .finally(() => {
        if (this.inFlightPoll === run) {
          this.inFlightPoll = null;
        }
      });
    this.inFlightPoll = run;
    return run;
  }

  /** Polls with state observed after this call, even when an older poll is still running. */
  async pollFresh(): Promise<AutoResumePollResult> {
    await this.inFlightPoll;
    return this.poll();
  }

  private operationIdFor(sessionId: UUID, rev: Digest): UUID {
    const key = `${sessionId}:${rev}`;
    let id = this.operationIds.get(key);
    if (!id) {
      id = randomUUID() as UUID;
      this.operationIds.set(key, id);
      if (this.operationIds.size > MAX_PROCESSED_SESSIONS) {
        this.operationIds.delete(this.operationIds.keys().next().value as string);
      }
    }
    return id;
  }

  /** Returns a candidate that has the base commit, fetching it in isolation when none does. */
  private async findRestorableRepo(
    candidates: readonly ResolvedRepoCandidate[],
    baseSha: string | null,
  ): Promise<ResolvedRepoCandidate | null> {
    const ready = candidates.find((c) => c.hasBase);
    if (ready || baseSha === null) return ready ?? null;
    for (const candidate of candidates.slice(0, MAX_FETCH_CANDIDATES)) {
      if (this.deps.signal.aborted) return null;
      const fetched = await fetchMissingBase({
        repoPath: candidate.localPath,
        repoId: candidate.repoId,
        baseSha,
        signal: this.deps.signal,
        budgetMs: this.deps.fetchBudgetMs,
      });
      if (fetched) return candidate;
    }
    return null;
  }

  private async sendNotification(
    settings: HostSettings,
    input: PluginNotificationSendInput,
  ): Promise<NotificationDeliveryStatus> {
    if (!settings.notifyOnPeerCapsule) return "disabled";
    if (!this.deps.notifications) return "unavailable";
    try {
      const result = await this.deps.notifications.send(input);
      switch (result.status) {
        case "sent":
          return "sent";
        case "suppressed":
          return "suppressed";
        case "deduplicated":
          return "deduplicated";
        case "rate_limited":
          return "rate_limited";
        default:
          return "failed";
      }
    } catch {
      return "failed";
    }
  }

  private async tryResolveTitle(
    store: SnapshotStore,
    settings: HostSettings,
    sessionId: UUID,
    rev: Digest,
    sourceHost: HostId,
  ): Promise<string> {
    const fallback = `Session ${sessionId.slice(0, 8)}`;
    try {
      const { capsule } = await loadAndDecryptRevision({
        store,
        secretStore: this.deps.getSecretStore(),
        ageCipher: this.deps.ageCipher,
        settings,
        sessionId,
        rev,
        sourceHost,
        signal: this.deps.signal,
      });
      return capsule.title.trim() || fallback;
    } catch {
      return fallback;
    }
  }

  private async isReady(settings: HostSettings): Promise<boolean> {
    const secretStore = this.deps.getSecretStore();
    if (settings.backend === "r2") {
      const [hasId, hasSecret] = await Promise.all([
        secretStore.has("accessKeyId").catch(() => false),
        secretStore.has("secretAccessKey").catch(() => false),
      ]);
      if (!hasId || !hasSecret) return false;
    }

    const hasAgeIdentity = await secretStore.has("ageIdentity").catch(() => false);
    if (!hasAgeIdentity) return false;

    const ageStatus = await this.deps.ageCipher
      .checkInstalled(this.deps.signal)
      .catch(() => ({ installed: false, diagnostic: "" }));
    if (!ageStatus.installed) return false;

    return true;
  }

  private async pollInternal(paseoOverride?: PaseoApi): Promise<AutoResumePollResult> {
    if (this.deps.signal.aborted) {
      return { skipped: true, skipReason: "aborted", checked: 0, actions: [] };
    }

    const settings = this.deps.getSettings();
    if (!settings.enabled) {
      return { skipped: true, skipReason: "disabled", checked: 0, actions: [] };
    }

    const configIssues = validateActiveHostSettings(settings, {
      allowLoopbackHttp: this.deps.allowLoopbackHttp,
    });
    if (configIssues.length > 0) {
      return { skipped: true, skipReason: "not_configured", checked: 0, actions: [] };
    }

    if (!(await this.isReady(settings))) {
      return { skipped: true, skipReason: "not_ready", checked: 0, actions: [] };
    }

    let store: SnapshotStore;
    try {
      store = this.deps.createStore();
    } catch {
      return { skipped: true, skipReason: "not_ready", checked: 0, actions: [] };
    }

    await this.stateStore.load();
    if (this.deps.signal.aborted) {
      return { skipped: true, skipReason: "aborted", checked: 0, actions: [] };
    }

    let listed: Awaited<ReturnType<AutoResumeCoordinatorDeps["listCapsules"]>>;
    try {
      listed = await this.deps.listCapsules({ limit: 100 });
    } catch {
      return { skipped: true, skipReason: "not_ready", checked: 0, actions: [] };
    }

    const localHost = settings.hostId;
    const sortedItems = [...listed.items].sort((a, b) => {
      const timeA = Date.parse(
        a.sourceHost !== localHost ? a.capturedAt : (a.peerCapturedAt ?? a.capturedAt),
      );
      const timeB = Date.parse(
        b.sourceHost !== localHost ? b.capturedAt : (b.peerCapturedAt ?? b.capturedAt),
      );
      return timeB - timeA;
    });

    const actions: AutoResumeActionResult[] = [];
    let restoredThisPoll = 0;
    let peersRefreshed = false;

    for (const item of sortedItems) {
      if (this.deps.signal.aborted) break;

      if (item.relation === "diverged") {
        const allHeads = Object.values(item.headsByHost ?? {});
        const divergedPeerHeads = allHeads
          .filter((h) => h.hostId !== localHost && h.relation === "diverged")
          .sort((a, b) => Date.parse(b.capturedAt) - Date.parse(a.capturedAt));
        const fallbackPeer =
          item.sourceHost !== localHost
            ? { hostId: item.sourceHost, rev: item.rev }
            : item.peerSourceHost && item.peerRev
              ? { hostId: item.peerSourceHost, rev: item.peerRev }
              : null;
        const chosenPeer = divergedPeerHeads[0] ?? fallbackPeer;
        if (!chosenPeer || chosenPeer.hostId === localHost) continue;

        const peerHost = chosenPeer.hostId;
        const peerRev = chosenPeer.rev;

        const existing = this.stateStore.get(item.sessionId);
        if (existing && existing.rev === peerRev) continue;

        const involvedHosts = [
          ...new Set(
            allHeads
              .filter((h) => h.relation === "diverged")
              .map((h) => h.hostId),
          ),
        ].sort();
        const hostsSummary =
          involvedHosts.length === 2
            ? `Both ${involvedHosts[0]} and ${involvedHosts[1]}`
            : involvedHosts.length > 2
              ? `Multiple hosts (${involvedHosts.join(", ")})`
              : `Both ${localHost} and ${peerHost}`;

        const title = await this.tryResolveTitle(store, settings, item.sessionId, peerRev, peerHost);
        const processedAt = new Date(this.now()).toISOString() as Timestamp;
        await this.stateStore.record(item.sessionId, {
          rev: peerRev,
          outcome: "notified_diverged",
          processedAt,
        });

        const notificationStatus = await this.sendNotification(settings, {
          title: `Capsule diverged: ${title}`,
          body: `${hostsSummary} updated this session. Pick which branch to continue.`,
          key: `capsule-diverged:${item.sessionId}:${peerRev}`,
          open: { type: "screen", screenId: "resume", params: { host: peerHost } },
        });

        actions.push({
          sessionId: item.sessionId,
          rev: peerRev,
          sourceHost: peerHost,
          outcome: "notified_diverged",
          notificationStatus,
        });
        continue;
      }

      if (item.relation !== "peer_ahead") {
        continue;
      }

      // Strictly never auto-restore capsules authored by this host.
      if (item.sourceHost === localHost) {
        continue;
      }

      const peerHost = item.sourceHost;
      const peerRev = item.rev;
      const existing = this.stateStore.get(item.sessionId);
      if (existing && existing.rev === peerRev) {
        continue;
      }

      if (!settings.autoRestoreOnWake) {
        const title = await this.tryResolveTitle(store, settings, item.sessionId, peerRev, peerHost);
        const processedAt = new Date(this.now()).toISOString() as Timestamp;
        await this.stateStore.record(item.sessionId, {
          rev: peerRev,
          outcome: "notified_available",
          processedAt,
        });

        const notificationStatus = await this.sendNotification(settings, {
          title: `New capsule from ${peerHost}: ${title}`,
          body: `Session updated on ${peerHost}. Open Capsule Sync to restore it on ${localHost}.`,
          key: `capsule-available:${item.sessionId}:${peerRev}`,
          open: { type: "screen", screenId: "resume", params: { host: peerHost } },
        });

        actions.push({
          sessionId: item.sessionId,
          rev: peerRev,
          sourceHost: peerHost,
          outcome: "notified_available",
          notificationStatus,
        });
        continue;
      }

      // Cap auto-restores per poll so waking a fresh host never spawns excessive worktrees at once.
      if (restoredThisPoll >= this.maxRestoresPerPoll) {
        continue;
      }

      const paseo = paseoOverride ?? this.deps.getPaseo();
      if (!paseo) {
        // Defer until Paseo API is attached from a client RPC or lifecycle hook.
        continue;
      }

      // A reachable peer still owns its session. Blocked items stay unrecorded and are
      // re-evaluated on the next poll.
      if (!peersRefreshed) {
        peersRefreshed = true;
        await this.deps.refreshPeers(paseo);
      }
      const verdict = this.deps.evaluatePeer({
        sourceHost: peerHost,
        sourceServerId: listed.serverIds.get(peerRev) ?? null,
        state: item.state,
        capturedAt: item.capturedAt,
      });
      if (!verdict.allowed || this.deps.isSessionBusy(item.sessionId)) continue;

      let decrypted;
      try {
        decrypted = await loadAndDecryptRevision({
          store,
          secretStore: this.deps.getSecretStore(),
          ageCipher: this.deps.ageCipher,
          settings,
          sessionId: item.sessionId,
          rev: peerRev,
          sourceHost: peerHost,
          signal: this.deps.signal,
        });
      } catch {
        continue;
      }

      const { manifest, capsule } = decrypted;
      const title = capsule.title.trim() || `Session ${item.sessionId.slice(0, 8)}`;

      let mode: ResumeMode = "conversation-only";
      let selectedRepoCandidateId: string | undefined;

      if (manifest.codeStatus !== "none" && capsule.code !== null) {
        const candidates = await this.deps.repoResolver.findMatchingRepos(
          capsule.code.repoId,
          capsule.code.baseSha,
          settings,
          paseo,
        );
        if (candidates.length === 0) {
          const processedAt = new Date(this.now()).toISOString() as Timestamp;
          await this.stateStore.record(item.sessionId, {
            rev: peerRev,
            outcome: "skipped_unmapped",
            processedAt,
          });

          const notificationStatus = await this.sendNotification(settings, {
            title: `Repo not mapped: ${title}`,
            body: `Capsule from ${peerHost} includes code, but no matching local repository was found. Map the repo in settings or resume manually in Capsule Sync.`,
            key: `capsule-unmapped:${item.sessionId}:${peerRev}`,
            open: { type: "screen", screenId: "resume", params: { host: peerHost } },
          });

          actions.push({
            sessionId: item.sessionId,
            rev: peerRev,
            sourceHost: peerHost,
            outcome: "skipped_unmapped",
            notificationStatus,
          });
          continue;
        }
        const chosen = await this.findRestorableRepo(candidates, capsule.code.baseSha);
        if (!chosen) {
          const processedAt = new Date(this.now()).toISOString() as Timestamp;
          await this.stateStore.record(item.sessionId, {
            rev: peerRev,
            outcome: "skipped_blocked",
            processedAt,
          });

          const notificationStatus = await this.sendNotification(settings, {
            title: `Fetch needed to resume: ${title}`,
            body: `Capsule from ${peerHost} requires base commit ${capsule.code.baseSha?.slice(0, 8) ?? "unknown"} that could not be fetched. Run git fetch, then resume in Capsule Sync.`,
            key: `capsule-blocked:${item.sessionId}:${peerRev}`,
            open: { type: "screen", screenId: "resume", params: { host: peerHost } },
          });

          actions.push({
            sessionId: item.sessionId,
            rev: peerRev,
            sourceHost: peerHost,
            outcome: "skipped_blocked",
            notificationStatus,
          });
          continue;
        }
        mode = "full";
        selectedRepoCandidateId = chosen.id;
      }

      const resumeRes = await this.deps.takeOver({
        paseo,
        store,
        sessionId: item.sessionId,
        rev: peerRev,
        sourceHost: peerHost,
        expectedLocalGeneration: item.headsByHost[localHost]?.generation ?? 0,
        operationId: this.operationIdFor(item.sessionId, peerRev),
        mode,
        selectedRepoCandidateId,
        intentTtlMs: STANDBY_INTENT_TTL_MS,
      });

      if (!resumeRes.ok) {
        if (resumeRes.error?.code === "REPOSITORY_UNAVAILABLE") {
          const processedAt = new Date(this.now()).toISOString() as Timestamp;
          await this.stateStore.record(item.sessionId, {
            rev: peerRev,
            outcome: "skipped_unmapped",
            processedAt,
          });

          const notificationStatus = await this.sendNotification(settings, {
            title: `Repo not mapped: ${title}`,
            body: `Capsule from ${peerHost} includes code, but no matching local repository was found. Map the repo in settings or resume manually in Capsule Sync.`,
            key: `capsule-unmapped:${item.sessionId}:${peerRev}`,
            open: { type: "screen", screenId: "resume", params: { host: peerHost } },
          });

          actions.push({
            sessionId: item.sessionId,
            rev: peerRev,
            sourceHost: peerHost,
            outcome: "skipped_unmapped",
            notificationStatus,
          });
        } else if (resumeRes.error && NON_RETRYABLE_RESTORE_ERRORS.has(resumeRes.error.code)) {
          const processedAt = new Date(this.now()).toISOString() as Timestamp;
          await this.stateStore.record(item.sessionId, {
            rev: peerRev,
            outcome: "skipped_blocked",
            processedAt,
          });

          const notificationStatus = await this.sendNotification(settings, {
            title: `Manual resume required: ${title}`,
            body: `Auto-restore from ${peerHost} stopped (${resumeRes.error.code}): ${resumeRes.error.message}`,
            key: `capsule-blocked:${item.sessionId}:${peerRev}`,
            open: { type: "screen", screenId: "resume", params: { host: peerHost } },
          });

          actions.push({
            sessionId: item.sessionId,
            rev: peerRev,
            sourceHost: peerHost,
            outcome: "skipped_blocked",
            notificationStatus,
          });
        }
        continue;
      }

      if (!resumeRes.agentId) {
        continue;
      }

      restoredThisPoll += 1;
      const processedAt = new Date(this.now()).toISOString() as Timestamp;
      await this.stateStore.record(item.sessionId, {
        rev: peerRev,
        outcome: "restored",
        agentId: resumeRes.agentId,
        processedAt,
      });

      const body = resumeRes.worktreePath
        ? `Restored into a fresh worktree from ${peerHost}. Standby agent is ready for your next prompt.`
        : `Restored conversation context from ${peerHost}. Standby agent is ready for your next prompt.`;

      const notificationStatus = await this.sendNotification(settings, {
        title: `Ready from ${peerHost}: ${title}`,
        body,
        key: `capsule-restored:${item.sessionId}:${peerRev}`,
        open: { type: "agent", agentId: resumeRes.agentId },
      });

      actions.push({
        sessionId: item.sessionId,
        rev: peerRev,
        sourceHost: peerHost,
        outcome: "restored",
        agentId: resumeRes.agentId,
        worktreePath: resumeRes.worktreePath,
        notificationStatus,
      });
    }

    return {
      skipped: false,
      checked: sortedItems.length,
      actions,
    };
  }
}
