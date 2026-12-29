import { randomUUID } from "node:crypto";
import type { PaseoApi } from "@getpaseo/client";
import type {
  PluginHookAgent,
  PluginNotifications,
  PluginSessionOpenRequest,
  PluginTurnOutcome,
} from "@getpaseo/plugin/server";
import { CapsuleSyncError, type CapsuleErrorPayload, toErrorPayload } from "../shared/errors";
import type {
  CapsuleHostHead,
  CapsuleSummaryItem,
  ResumeMode,
  SecretName,
  SecretsReadiness,
} from "../shared/rpc";
import {
  parseManifestStorageKey,
  type CapsuleManifest,
  type CapsuleState,
  type ConversationCapsule,
  type Digest,
  type HostId,
  type UUID,
} from "../shared/schemas";
import {
  DEFAULT_HOST_SETTINGS,
  validateActiveHostSettings,
  type HostSettings,
} from "../shared/settings";
import { SupersededAgentArchiver, type SyncedReference } from "./auto-archive";
import {
  AutoResumeCoordinator,
  type AutoResumePollResult,
  type TakeoverRequest,
} from "./auto-resume";
import { executeCapturePipeline } from "./capture";
import { runGit } from "./git/exec";
import {
  isForegroundAgent,
  META_AWAITING_FIRST_TURN,
  META_PARENT_GENERATION,
  META_PARENT_REV,
  META_SESSION_ID,
  META_SUPERSEDED_BY,
  PARENT_AGENT_LABEL,
  readAgentLineage,
  selectParentHead,
  type ContextRef,
  type ParentHead,
} from "./lineage";
import { PeerPresenceMonitor } from "./peer-presence";
import { RepositoryResolver } from "./repositories";
import {
  buildResumeContext,
  executeResumeTransaction,
  loadAndDecryptRevision,
  RESUME_LABEL_KEY,
  ResumeIntentStore,
  type ResumeOperationResult,
  type ResumeTransactionParams,
} from "./resume";
import { CaptureScheduler } from "./scheduler";
import { AgeCipher } from "./security/age";
import { createNativeSecretStore, type SecretStore } from "./security/secrets";
import { derivePublicKeyBase64Url, publicKeyFingerprint } from "./security/signatures";
import { BillingCircuitBreaker } from "./storage/circuit-breaker";
import { LocalDirSnapshotStore } from "./storage/local-dir";
import { PersistentUploadQueue, type DrainResult } from "./storage/queue";
import { RevisionAncestryTracker } from "./storage/revisions";
import { S3SnapshotStore } from "./storage/s3";
import type { SnapshotStore } from "./storage/store";

export interface CapsuleSyncRuntimeOptions {
  initialSettings?: HostSettings;
  secretStore?: SecretStore;
  ageCipher?: AgeCipher;
  storeOverride?: SnapshotStore;
  notifications?: PluginNotifications;
  paseo?: PaseoApi;
  journalPath?: string;
  blobsDir?: string;
  autoResumeStatePath?: string;
  startupPollDelayMs?: number;
  maxAutoRestoresPerPoll?: number;
  enableFsWatch?: boolean;
  allowLoopbackHttp?: boolean;
  /** Test seams for the peer-offline grace period, archive quiet period, and fetch budget. */
  peerOfflineGraceMs?: number;
  archiveQuiescenceMs?: number;
  fetchBudgetMs?: number;
  now?: () => number;
}

const MAX_TRACKED_AGENTS = 500;
const PEER_GONE_DEBOUNCE_MS = 1_000;
const CONTEXT_LOAD_TIMEOUT_MS = 10_000;
const CONTEXT_RETRY_MS = 60_000;
const SIGNING_KEY_CACHE_MS = 60_000;

type AgentMetadataPatch = Parameters<
  ReturnType<PaseoApi["agents"]["ref"]>["setMetadata"]
>[0];
type AgentSnapshot = NonNullable<
  Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["refresh"]>>
>["agent"];

interface TrackedAgentState {
  sessionId: UUID;
  agentId: string;
  cwd: string;
  title: string | null;
  activeTurnId: string | null;
  lastTurnEndedAtMs: number | null;
  /** Revision this agent's captures descend from unless this host already has a newer one. */
  parentHead: ParentHead | null;
  /** Revision the agent was restored from, and its capsule once loaded. */
  contextRef: ContextRef | null;
  inherited: ConversationCapsule | null;
  inheritedRetryAtMs: number;
  /** A restored agent holds nothing new until the user speaks, so it is never captured before. */
  awaitingFirstTurn: boolean;
  /** Set once another local agent continues this session; this agent's state is then stale. */
  supersededBy: string | null;
  /** Grows with every open and turn, so a finishing close can tell that the agent is back. */
  openEpoch: number;
  closed: boolean;
  archived: boolean;
  unsavedMetadata: AgentMetadataPatch;
  savingMetadata: boolean;
  cachedCapsule: ConversationCapsule | null;
  lastManifest: CapsuleManifest | null;
  unchangedActiveTicks: number;
  paseo: PaseoApi;
}

interface CaptureOptions {
  state: CapsuleState;
  interrupted: boolean;
  /** Not caused by a user turn: must never compete with work done elsewhere. */
  passive?: boolean;
  force?: boolean;
  activeInterval?: boolean;
}

function toHookAgent(snapshot: AgentSnapshot): PluginHookAgent {
  return {
    id: snapshot.id,
    workspaceId: snapshot.workspaceId ?? null,
    parentAgentId: snapshot.labels?.[PARENT_AGENT_LABEL] ?? null,
    provider: snapshot.provider,
    cwd: snapshot.cwd,
    title: snapshot.title ?? null,
    background: Boolean(snapshot.background),
    metadata: (snapshot.metadata ?? {}) as PluginHookAgent["metadata"],
  };
}

export class CapsuleSyncRuntime {
  private settings: HostSettings;
  private secretStore: SecretStore;
  private readonly customSecretStore: boolean;
  private readonly ageCipher: AgeCipher;
  private readonly storeOverride?: SnapshotStore;
  private readonly allowLoopbackHttp: boolean;
  private readonly breaker: BillingCircuitBreaker;
  private readonly queue: PersistentUploadQueue;
  private readonly ancestry: RevisionAncestryTracker;
  private readonly repoResolver: RepositoryResolver;
  private readonly intentStore: ResumeIntentStore;
  private readonly scheduler: CaptureScheduler;
  private readonly autoResume: AutoResumeCoordinator;
  private readonly presence: PeerPresenceMonitor;
  private readonly archiver: SupersededAgentArchiver;
  private readonly fetchBudgetMs?: number;
  private readonly now: () => number;
  private readonly startupPollDelayMs: number;
  private readonly agents = new Map<string, TrackedAgentState>();
  private readonly abortController = new AbortController();
  private paseo?: PaseoApi;
  private backgroundStarted = false;
  private drainTimer: ReturnType<typeof setInterval> | null = null;
  private startupPollTimer: ReturnType<typeof setTimeout> | null = null;
  private peerPollTimer: ReturnType<typeof setInterval> | null = null;
  private peerGoneTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRuntimeError: CapsuleErrorPayload | null = null;
  private signingKey: { publicKey: string; expiresAtMs: number } | null = null;

  constructor(options: CapsuleSyncRuntimeOptions = {}) {
    this.settings = options.initialSettings ?? DEFAULT_HOST_SETTINGS;
    this.customSecretStore = Boolean(options.secretStore);
    this.secretStore = options.secretStore ?? createNativeSecretStore(this.settings.hostId);
    this.ageCipher = options.ageCipher ?? new AgeCipher();
    this.storeOverride = options.storeOverride;
    this.allowLoopbackHttp = options.allowLoopbackHttp ?? false;
    this.paseo = options.paseo;
    this.startupPollDelayMs = options.startupPollDelayMs ?? 2_000;
    this.fetchBudgetMs = options.fetchBudgetMs;
    this.now = options.now ?? (() => Date.now());

    this.breaker = new BillingCircuitBreaker({
      maxDailyPuts: this.settings.maxDailyPuts,
    });
    this.queue = new PersistentUploadQueue({
      journalPath: options.journalPath,
      blobsDir: options.blobsDir,
      maxQueueBytes: this.settings.maxQueueBytes,
      maxBlobBytes: this.settings.maxBlobBytes,
      breaker: this.breaker,
    });
    this.ancestry = new RevisionAncestryTracker();
    this.repoResolver = new RepositoryResolver();
    this.intentStore = new ResumeIntentStore();
    this.scheduler = new CaptureScheduler({
      activeIntervalMs: this.settings.activeIntervalSec * 1000,
      debounceMs: this.settings.debounceSec * 1000,
      enableFsWatch: options.enableFsWatch ?? true,
      onTrigger: async (agentId, reason) => {
        await this.captureTrackedAgent(agentId, {
          state: "active",
          interrupted: false,
          passive: !this.agents.get(agentId)?.activeTurnId,
          activeInterval: reason === "active-interval",
        });
      },
    });
    this.presence = new PeerPresenceMonitor({
      graceMs: options.peerOfflineGraceMs,
      onPeerGone: () => this.schedulePeerGonePoll(),
    });
    this.archiver = new SupersededAgentArchiver({
      notifications: options.notifications,
      signal: this.abortController.signal,
      hasUnsentEntries: (sessionId) => this.queue.hasUnsentEntries(sessionId),
      isSuperseded: (agentId, sessionId) => {
        const tracked = this.agents.get(agentId);
        return Boolean(tracked?.supersededBy) && tracked?.sessionId === sessionId;
      },
      getActivity: (agentId) => {
        const tracked = this.agents.get(agentId);
        return {
          turnActive: Boolean(tracked?.activeTurnId),
          lastTurnEndedAtMs: tracked?.lastTurnEndedAtMs ?? null,
        };
      },
      loadSyncedReference: (sessionId, agent) =>
        this.loadSyncedReference(sessionId, agent.id, agent.metadata),
      isStrictDescendant: (ancestorRev, descendant) =>
        this.isStrictDescendant(ancestorRev, descendant),
      captureSettings: () => ({
        captureUntracked: this.settings.captureUntracked,
        maxBlobBytes: this.settings.maxBlobBytes,
      }),
      withWorktreeLock: (cwd, fn) => this.scheduler.withWorktreeLock(cwd, fn),
      startedAtMs: this.now(),
      now: this.now,
      quiescenceMs: options.archiveQuiescenceMs,
    });
    this.autoResume = new AutoResumeCoordinator({
      getSettings: () => this.settings,
      allowLoopbackHttp: this.allowLoopbackHttp,
      getSecretStore: () => this.secretStore,
      ageCipher: this.ageCipher,
      repoResolver: this.repoResolver,
      takeOver: (request) => this.takeOver(request),
      refreshPeers: (paseo) => this.presence.refresh(paseo),
      evaluatePeer: (head) => this.presence.evaluate(head, this.now()),
      isSessionBusy: (sessionId) => this.isSessionBusy(sessionId),
      createStore: () => this.createStore(),
      listCapsules: (input) => this.listWithServerIds(input),
      notifications: options.notifications,
      getPaseo: () => this.paseo,
      signal: this.abortController.signal,
      statePath: options.autoResumeStatePath,
      maxRestoresPerPoll: options.maxAutoRestoresPerPoll,
      fetchBudgetMs: options.fetchBudgetMs,
      now: this.now,
    });
  }

  hasActiveDrainTimer(): boolean {
    return this.drainTimer !== null;
  }

  hasActivePeerPollTimer(): boolean {
    return this.peerPollTimer !== null || this.startupPollTimer !== null;
  }

  attachPaseo(paseo?: PaseoApi): void {
    if (!paseo) return;
    const wasUnset = !this.paseo;
    this.paseo = paseo;
    if (this.settings.enabled) this.presence.attach(paseo);
    if (
      wasUnset &&
      this.backgroundStarted &&
      !this.abortController.signal.aborted &&
      this.settings.enabled
    ) {
      void this.pollPeerCapsules().catch(() => {});
    }
  }

  async pollPeerCapsules(paseoOverride?: PaseoApi): Promise<AutoResumePollResult> {
    return this.autoResume.poll(paseoOverride);
  }

  /** Several peers can disappear together, for example when this host changes networks. */
  private schedulePeerGonePoll(): void {
    if (this.peerGoneTimer || this.abortController.signal.aborted) return;
    this.peerGoneTimer = setTimeout(() => {
      this.peerGoneTimer = null;
      if (this.settings.enabled) void this.autoResume.pollFresh().catch(() => {});
    }, PEER_GONE_DEBOUNCE_MS);
  }

  private schedulePeerPolling(): void {
    if (this.peerPollTimer) {
      clearInterval(this.peerPollTimer);
      this.peerPollTimer = null;
    }
    if (this.abortController.signal.aborted) return;

    const intervalMs = Math.max(30, this.settings.peerPollIntervalSec) * 1000;
    this.peerPollTimer = setInterval(() => {
      if (this.abortController.signal.aborted) return;
      if (this.settings.enabled) {
        void this.pollPeerCapsules().catch(() => {});
      }
    }, intervalMs);
  }

  startBackgroundDrain(): void {
    if (this.abortController.signal.aborted) return;
    this.backgroundStarted = true;

    void this.queue
      .load()
      .then(() => {
        if (this.abortController.signal.aborted) return;
        this.ancestry.loadAcceptedHeads(this.queue.getAcceptedHeads());
        if (this.settings.enabled) {
          void this.tryDrainQueue().catch((err) => {
            this.lastRuntimeError = toErrorPayload(err);
          });
        }
      })
      .catch((err) => {
        this.lastRuntimeError = toErrorPayload(err);
      });

    if (!this.drainTimer && !this.abortController.signal.aborted) {
      this.drainTimer = setInterval(() => {
        if (this.abortController.signal.aborted) return;
        if (this.settings.enabled && this.queue.getEntries().length > 0) {
          void this.tryDrainQueue().catch((err) => {
            this.lastRuntimeError = toErrorPayload(err);
          });
        }
      }, 30_000);
    }

    if (!this.startupPollTimer && !this.abortController.signal.aborted) {
      this.startupPollTimer = setTimeout(() => {
        this.startupPollTimer = null;
        if (this.abortController.signal.aborted || !this.settings.enabled) return;
        void this.pollPeerCapsules().catch(() => {});
      }, this.startupPollDelayMs);
    }

    if (!this.peerPollTimer && !this.abortController.signal.aborted) {
      this.schedulePeerPolling();
    }
  }

  updateSettings(next: HostSettings): void {
    const prevEnabled = this.settings.enabled;
    const prevPollSec = this.settings.peerPollIntervalSec;
    const hostChanged = next.hostId !== this.settings.hostId;
    this.settings = next;
    if (hostChanged) {
      if (!this.customSecretStore) {
        this.secretStore = createNativeSecretStore(next.hostId);
      }
      this.autoResume.onHostChanged(next.hostId);
    }
    this.signingKey = null;
    if (next.enabled && this.paseo) this.presence.attach(this.paseo);
    this.breaker.setMaxDailyPuts(next.maxDailyPuts);
    this.queue.updateLimits(next.maxQueueBytes, next.maxBlobBytes);
    this.scheduler.updateIntervals(next.activeIntervalSec * 1000, next.debounceSec * 1000);

    if (this.backgroundStarted && !this.abortController.signal.aborted) {
      if (next.peerPollIntervalSec !== prevPollSec || !this.peerPollTimer) {
        this.schedulePeerPolling();
      }
      if (next.enabled && (!prevEnabled || hostChanged)) {
        void this.pollPeerCapsules().catch(() => {});
      }
    }
  }

  getSettings(): HostSettings {
    return this.settings;
  }

  private createStore(): SnapshotStore {
    if (this.storeOverride) return this.storeOverride;
    if (this.settings.backend === "local-dir") {
      if (!this.settings.localDirPath.trim()) {
        throw new CapsuleSyncError("NOT_CONFIGURED", "Local directory path is not configured.");
      }
      return new LocalDirSnapshotStore({
        directory: this.settings.localDirPath.trim(),
        prefix: this.settings.r2Prefix,
      });
    }
    return new S3SnapshotStore({
      endpoint: this.settings.r2Endpoint,
      bucket: this.settings.r2Bucket,
      region: this.settings.r2Region,
      prefix: this.settings.r2Prefix,
      allowLoopbackHttp: this.allowLoopbackHttp,
      getCredentials: async () => {
        const [idBuf, secBuf] = await Promise.all([
          this.secretStore.read("accessKeyId"),
          this.secretStore.read("secretAccessKey"),
        ]);
        try {
          return {
            accessKeyId: idBuf.toString("utf8").trim(),
            secretAccessKey: secBuf.toString("utf8").trim(),
          };
        } finally {
          idBuf.fill(0);
          secBuf.fill(0);
        }
      },
    });
  }

  private getOrTrackAgent(agent: PluginHookAgent, paseo: PaseoApi): TrackedAgentState {
    let tracked = this.agents.get(agent.id);
    if (!tracked) {
      const lineage = readAgentLineage(agent.metadata);
      const sessionId = lineage.sessionId ?? (randomUUID() as UUID);
      tracked = {
        sessionId,
        agentId: agent.id,
        cwd: agent.cwd,
        title: agent.title,
        activeTurnId: null,
        lastTurnEndedAtMs: null,
        parentHead: selectParentHead(
          this.queue.getStableParentHead(this.settings.hostId, sessionId),
          lineage.parentHead,
        ),
        contextRef: lineage.contextRef,
        inherited: null,
        inheritedRetryAtMs: 0,
        awaitingFirstTurn: lineage.awaitingFirstTurn,
        supersededBy: lineage.supersededBy,
        openEpoch: 0,
        closed: false,
        archived: false,
        unsavedMetadata: lineage.sessionId ? {} : { [META_SESSION_ID]: sessionId },
        savingMetadata: false,
        cachedCapsule: null,
        lastManifest: this.queue.getLatestQueuedManifest(this.settings.hostId, sessionId),
        unchangedActiveTicks: 0,
        paseo,
      };
      this.agents.set(agent.id, tracked);
      this.evictClosedAgents();
    } else {
      tracked.cwd = agent.cwd;
      tracked.title = agent.title;
      tracked.paseo = paseo;
    }
    this.saveMetadata(tracked);
    return tracked;
  }

  /** Closed agents stay mapped so a reopen keeps its session; only the oldest are let go. */
  private evictClosedAgents(): void {
    if (this.agents.size <= MAX_TRACKED_AGENTS) return;
    for (const [agentId, tracked] of this.agents) {
      if (!tracked.closed) continue;
      this.agents.delete(agentId);
      if (this.agents.size <= MAX_TRACKED_AGENTS) return;
    }
  }

  /** Writes pending metadata in the background; what fails is retried at the agent's next hook. */
  private saveMetadata(tracked: TrackedAgentState, patch: AgentMetadataPatch = {}): void {
    Object.assign(tracked.unsavedMetadata, patch);
    if (tracked.savingMetadata) return;
    tracked.savingMetadata = true;
    void (async () => {
      try {
        while (Object.keys(tracked.unsavedMetadata).length > 0) {
          const sent = { ...tracked.unsavedMetadata };
          await tracked.paseo.agents.ref(tracked.agentId).setMetadata(sent);
          for (const [key, value] of Object.entries(sent)) {
            if (tracked.unsavedMetadata[key] === value) delete tracked.unsavedMetadata[key];
          }
        }
      } catch {
        // Still in unsavedMetadata.
      } finally {
        // Cleared in the same tick as the last emptiness check, so no later patch is missed.
        tracked.savingMetadata = false;
      }
    })();
  }

  private isSessionBusy(sessionId: UUID): boolean {
    return [...this.agents.values()].some(
      (tracked) => tracked.sessionId === sessionId && tracked.activeTurnId !== null,
    );
  }

  /**
   * Gives a superseded agent its own session before it records new work. Its history no longer
   * matches the session's head, so parenting onto that head would pass stale content off as newer.
   */
  private forkSuperseded(tracked: TrackedAgentState): void {
    tracked.sessionId = randomUUID() as UUID;
    tracked.parentHead = null;
    tracked.supersededBy = null;
    tracked.cachedCapsule = null;
    tracked.lastManifest = null;
    this.archiver.release(tracked.agentId);
    this.saveMetadata(tracked, {
      [META_SESSION_ID]: tracked.sessionId,
      [META_PARENT_REV]: null,
      [META_PARENT_GENERATION]: null,
      [META_SUPERSEDED_BY]: null,
    });
  }

  private acceptUserTurn(tracked: TrackedAgentState): void {
    if (tracked.supersededBy) this.forkSuperseded(tracked);
    if (tracked.awaitingFirstTurn) {
      tracked.awaitingFirstTurn = false;
      this.saveMetadata(tracked, { [META_AWAITING_FIRST_TURN]: null });
    }
    tracked.closed = false;
    tracked.archived = false;
  }

  private captureInBackground(agentId: string, options: CaptureOptions): Promise<void> {
    return this.captureTrackedAgent(agentId, options).then(
      () => {},
      (err) => {
        this.lastRuntimeError = toErrorPayload(err);
      },
    );
  }

  onTurnBefore(agent: PluginHookAgent, turnId: string | null, paseo: PaseoApi): void {
    if (!this.isLive() || !isForegroundAgent(agent)) return;
    const tracked = this.getOrTrackAgent(agent, paseo);
    this.acceptUserTurn(tracked);
    tracked.openEpoch += 1;
    tracked.activeTurnId = turnId ?? `turn-${this.now()}`;
    tracked.unchangedActiveTicks = 0;
    this.scheduler.startActiveTurn(agent.id, agent.cwd);
    void this.captureInBackground(agent.id, { state: "active", interrupted: false });
  }

  onTurnAfter(
    agent: PluginHookAgent,
    _turnId: string | null,
    outcome: PluginTurnOutcome,
    paseo: PaseoApi,
  ): void {
    if (!this.isLive() || !isForegroundAgent(agent)) return;
    const tracked = this.getOrTrackAgent(agent, paseo);
    // Also covers a turn that was superseded midway, or began before the plugin loaded.
    this.acceptUserTurn(tracked);
    tracked.activeTurnId = null;
    tracked.lastTurnEndedAtMs = this.now();
    this.scheduler.stopActiveTurn(agent.id);
    const interrupted = outcome.kind !== "completed";
    void this.captureInBackground(agent.id, {
      state: interrupted ? "interrupted" : "completed",
      interrupted,
    });
  }

  onAgentClose(agent: PluginHookAgent, paseo: PaseoApi): void {
    if (!isForegroundAgent(agent)) return;
    this.scheduler.closeSession(agent.id);
    const retiring = this.archiver.isRetiring(agent.id);
    this.archiver.release(agent.id);

    const known = this.agents.get(agent.id);
    if (!this.isLive() || retiring) {
      if (known) this.finishClose(known, known.openEpoch);
      return;
    }
    const tracked = known ?? this.getOrTrackAgent(agent, paseo);
    const epoch = tracked.openEpoch;
    const wasActive = tracked.activeTurnId !== null;
    tracked.activeTurnId = null;
    if (wasActive) tracked.lastTurnEndedAtMs = this.now();
    void this.captureInBackground(agent.id, {
      state: wasActive ? "interrupted" : "closed",
      interrupted: wasActive,
      passive: !wasActive,
    }).finally(() => this.finishClose(tracked, epoch));
  }

  private finishClose(tracked: TrackedAgentState, epoch: number): void {
    // The user may have reopened the agent while its closing capture ran, and even a whole turn
    // may have come and gone since.
    if (tracked.openEpoch !== epoch) return;
    tracked.activeTurnId = null;
    tracked.closed = true;
    tracked.cachedCapsule = null;
    tracked.inherited = null;
    if (tracked.archived) this.agents.delete(tracked.agentId);
  }

  /** The daemon emits this before it closes a live runtime, so the mapping may still be needed. */
  onAgentArchive(agent: PluginHookAgent): void {
    const tracked = this.agents.get(agent.id);
    if (!tracked) return;
    tracked.archived = true;
    if (tracked.closed) this.agents.delete(agent.id);
  }

  private isLive(): boolean {
    return !this.abortController.signal.aborted && this.settings.enabled;
  }

  /** Never throws: a failing `agent.open.before` hook would keep the agent from opening. */
  async prepareAgentOpen(
    request: PluginSessionOpenRequest,
  ): Promise<PluginSessionOpenRequest | undefined> {
    const known = this.agents.get(request.agentId);
    if (known && request.purpose === "interactive") known.openEpoch += 1;
    try {
      return (
        this.intentStore.prepareAgentOpen(request) ?? (await this.rebuildStandbyContext(request))
      );
    } catch {
      return undefined;
    }
  }

  /**
   * An appended system prompt lasts for one open only. A restored agent that was closed before
   * its first turn therefore needs its handoff context again when it reopens.
   */
  private async rebuildStandbyContext(
    request: PluginSessionOpenRequest,
  ): Promise<PluginSessionOpenRequest | undefined> {
    if (
      request.background ||
      request.purpose !== "interactive" ||
      !request.capabilities.appendSystemPrompt ||
      request.labels?.[PARENT_AGENT_LABEL]
    ) {
      return undefined;
    }
    // An intent that is still pending was refused above, for example for a different directory.
    const intentId = request.labels?.[RESUME_LABEL_KEY];
    if (intentId && this.intentStore.get(intentId)) return undefined;

    const lineage = readAgentLineage(request.metadata);
    const awaiting =
      this.agents.get(request.agentId)?.awaitingFirstTurn ?? lineage.awaitingFirstTurn;
    const ref = lineage.contextRef;
    if (!awaiting || !ref) return undefined;

    let context = this.intentStore.getRememberedContext(ref, request.cwd);
    if (!context) {
      if (!this.isLive()) return undefined;
      context = buildResumeContext({
        capsule: await this.loadContextCapsule(ref),
        settings: this.settings,
        cwd: request.cwd,
        mode: ref.mode,
      });
      this.intentStore.rememberContext(ref, request.cwd, context);
    }
    return {
      ...request,
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), context],
    };
  }

  private async loadContextCapsule(ref: ContextRef): Promise<ConversationCapsule> {
    const cached = this.intentStore.getRememberedCapsule(ref.rev);
    if (cached) return cached;

    const controller = new AbortController();
    const abort = () => controller.abort();
    const { signal } = this.abortController;
    signal.addEventListener("abort", abort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { capsule } = await Promise.race([
        loadAndDecryptRevision({
          store: this.createStore(),
          secretStore: this.secretStore,
          ageCipher: this.ageCipher,
          settings: this.settings,
          sessionId: ref.sessionId,
          rev: ref.rev,
          sourceHost: ref.sourceHost,
          signal: controller.signal,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            abort();
            reject(
              new CapsuleSyncError("STORAGE_UNAVAILABLE", "Loading the restored capsule timed out."),
            );
          }, CONTEXT_LOAD_TIMEOUT_MS);
        }),
      ]);
      this.intentStore.rememberCapsule(ref.rev, capsule);
      return capsule;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  }

  /** Loads the restored-from capsule once so `A -> B -> C` handoffs keep A's context. */
  private async loadInheritedCapsule(tracked: TrackedAgentState): Promise<void> {
    if (!tracked.contextRef || tracked.inherited || this.now() < tracked.inheritedRetryAtMs) return;
    try {
      tracked.inherited = await this.loadContextCapsule(tracked.contextRef);
    } catch {
      tracked.inheritedRetryAtMs = this.now() + CONTEXT_RETRY_MS;
    }
  }

  private canCapture(tracked: TrackedAgentState): boolean {
    return (
      !tracked.awaitingFirstTurn &&
      !tracked.supersededBy &&
      !this.archiver.isRetiring(tracked.agentId)
    );
  }

  private async captureTrackedAgent(
    agentId: string,
    options: CaptureOptions,
  ): Promise<{
    sessionId: UUID;
    rev: Digest;
    codeStatus: CapsuleManifest["codeStatus"];
    queued: boolean;
  } | null> {
    const tracked = this.agents.get(agentId);
    if (!tracked || !this.isLive() || !this.canCapture(tracked)) return null;
    if (
      validateActiveHostSettings(this.settings, { allowLoopbackHttp: this.allowLoopbackHttp })
        .length > 0
    ) {
      return null;
    }

    const { sessionId } = tracked;
    try {
      await this.queue.load();
      // Everything slow runs under the lock, which is first come, first served: otherwise a turn's
      // final capture could overtake its first one and be replaced by the stale "active" state.
      return await this.queue.withSessionLock(sessionId, async () => {
        await this.loadInheritedCapsule(tracked);
        const sourceServerId = await this.presence.getSelfServerId(tracked.paseo);
        return this.scheduler.withWorktreeLock(tracked.cwd, async () => {
          // A takeover or fork may have changed what this agent is while the locks were busy.
          if (!this.isLive() || tracked.sessionId !== sessionId || !this.canCapture(tracked)) {
            return null;
          }
          const parentHead = selectParentHead(
            this.queue.getStableParentHead(this.settings.hostId, sessionId),
            tracked.parentHead,
          );
          const ownGeneration = Math.max(
            parentHead?.generation ?? 0,
            this.queue.getLatestLocalHead(this.settings.hostId, sessionId)?.generation ?? 0,
          );
          if (
            options.passive &&
            this.ancestry.getNewestPeerGeneration(this.settings.hostId, sessionId) > ownGeneration
          ) {
            // A peer already continued this session; an idle close here would fork it.
            return null;
          }

          const outcome = await executeCapturePipeline(
            {
              settings: this.settings,
              secretStore: this.secretStore,
              ageCipher: this.ageCipher,
              breaker: this.breaker,
              queue: this.queue,
            },
            {
              sessionId,
              agentId: tracked.agentId,
              cwd: tracked.cwd,
              agentTitle: tracked.title,
              state: options.state,
              activeTurnId: tracked.activeTurnId,
              interrupted: options.interrupted,
              parentRev: parentHead?.rev ?? null,
              generation: (parentHead?.generation ?? 0) + 1,
              paseo: tracked.paseo,
              cachedCapsule: tracked.cachedCapsule,
              inheritedCapsule: tracked.inherited,
              sourceServerId,
              previousManifest:
                tracked.lastManifest ??
                this.queue.getLatestQueuedManifest(this.settings.hostId, sessionId),
              force: Boolean(options.force),
              coalescePending: true,
              signal: this.abortController.signal,
            },
          );

          tracked.cachedCapsule = outcome.capsule;
          this.lastRuntimeError = null;

          if (outcome.skippedUnchanged) {
            if (options.activeInterval) {
              tracked.unchangedActiveTicks += 1;
              if (tracked.unchangedActiveTicks >= 8) {
                // Stop stale active-turn timer when an agent has had no content change for ~2 minutes.
                this.scheduler.stopActiveTurn(agentId);
              }
            }
          } else {
            tracked.unchangedActiveTicks = 0;
            tracked.lastManifest = outcome.manifest;
            tracked.parentHead = parentHead;
            void this.tryDrainQueue().catch((err) => {
              this.lastRuntimeError = toErrorPayload(err);
            });
          }
          return {
            sessionId,
            rev: outcome.manifest.rev,
            codeStatus: outcome.codeStatus,
            queued: outcome.queued,
          };
        });
      });
    } catch (err) {
      this.lastRuntimeError = toErrorPayload(err);
      return null;
    }
  }

  async captureNow(agentId: string, paseo: PaseoApi) {
    const refuse = (message: string, sessionId: UUID | null = null) => ({
      scheduled: false,
      sessionId,
      rev: null,
      codeStatus: null,
      queued: false,
      message,
    });
    if (!this.settings.enabled) return refuse("Capsule Sync is disabled in host settings.");

    let tracked = this.agents.get(agentId);
    if (!tracked) {
      const snapshot = (await paseo.agents.ref(agentId).refresh())?.agent;
      if (!snapshot) return refuse("Agent not found on this host.");
      const agent = toHookAgent(snapshot);
      if (!isForegroundAgent(agent)) {
        return refuse("Only top-level agents can be captured, not background or child agents.");
      }
      await this.queue.load();
      tracked = this.getOrTrackAgent(agent, paseo);
    }
    if (tracked.awaitingFirstTurn) {
      return refuse(
        "This restored agent has nothing new to capture until you send a message.",
        tracked.sessionId,
      );
    }
    if (tracked.supersededBy) {
      return refuse(
        "A newer local agent continues this session. Send a message here to start a separate one.",
        tracked.sessionId,
      );
    }

    const res = await this.captureTrackedAgent(agentId, {
      state: tracked.activeTurnId ? "active" : "completed",
      interrupted: false,
      force: true,
    });
    if (!res) {
      return refuse(
        this.lastRuntimeError?.message.slice(0, 256) ??
          "Capture skipped (check Capsule Sync settings and secrets).",
        tracked.sessionId,
      );
    }
    return {
      scheduled: true,
      sessionId: res.sessionId,
      rev: res.rev,
      codeStatus: res.codeStatus,
      queued: res.queued,
      message: "Checkpoint captured and queued for upload.",
    };
  }

  async tryDrainQueue(options?: { sessionId?: UUID; force?: boolean }): Promise<DrainResult> {
    try {
      await this.queue.load();
      this.ancestry.loadAcceptedHeads(this.queue.getAcceptedHeads());
      const store = this.createStore();
      const res = await this.queue.drain(store, {
        sessionId: options?.sessionId,
        force: options?.force,
        signal: this.abortController.signal,
        ancestry: this.ancestry,
        trustedKeys: this.settings.trustedSigningKeys,
      });
      this.ancestry.loadAcceptedHeads(this.queue.getAcceptedHeads());
      if (res.lastError) {
        this.lastRuntimeError = res.lastError;
      } else if (res.published > 0) {
        this.lastRuntimeError = null;
      }
      return res;
    } catch (err) {
      const payload = toErrorPayload(err);
      this.lastRuntimeError = payload;
      return {
        attempted: 0,
        published: 0,
        remaining: this.queue.getEntries().length,
        lastError: payload,
      };
    }
  }

  async listCapsules(input: { hostFilter?: HostId; limit?: number }) {
    const { serverIds: _internal, ...listed } = await this.listWithServerIds(input);
    return listed;
  }

  private async listWithServerIds(input: { hostFilter?: HostId; limit?: number }) {
    const serverIds = new Map<Digest, string>();
    await this.queue.load();
    this.ancestry.loadAcceptedHeads(this.queue.getAcceptedHeads());
    const warnings: string[] = [];
    const configIssues = validateActiveHostSettings(this.settings, {
      allowLoopbackHttp: this.allowLoopbackHttp,
    });
    if (configIssues.length > 0) {
      return {
        hostId: this.settings.hostId,
        knownHosts: [],
        items: [],
        warnings: configIssues,
        serverIds,
      };
    }

    const store = this.createStore();
    const keys = await store.listManifests(undefined, this.abortController.signal);
    const bySession = new Map<UUID, Map<HostId, CapsuleManifest>>();
    const discoveredHosts = new Set<HostId>();

    for (const key of keys) {
      const parsedKey = parseManifestStorageKey(key);
      if (!parsedKey) continue;
      const { hostId: host, sessionId } = parsedKey;
      try {
        const fetched = await store.getManifest(host, sessionId, this.abortController.signal);
        if (!fetched) continue;
        discoveredHosts.add(host);
        let hostsMap = bySession.get(sessionId);
        if (!hostsMap) {
          hostsMap = new Map<HostId, CapsuleManifest>();
          bySession.set(sessionId, hostsMap);
        }
        hostsMap.set(host, fetched.manifest);
      } catch {
        warnings.push(`Skipped unreadable manifest for ${host}/${sessionId.slice(0, 8)}.`);
      }
    }

    const pendingSessions = new Set<UUID>();
    for (const entry of this.queue.getEntries()) {
      pendingSessions.add(entry.sessionId);
      discoveredHosts.add(entry.sourceHost);
      let hostsMap = bySession.get(entry.sessionId);
      if (!hostsMap) {
        hostsMap = new Map<HostId, CapsuleManifest>();
        bySession.set(entry.sessionId, hostsMap);
      }
      hostsMap.set(entry.sourceHost, entry.manifest);
    }

    const localHost = this.settings.hostId;
    const items: CapsuleSummaryItem[] = [];

    for (const [sessionId, hostsMap] of bySession) {
      const pendingLocal = pendingSessions.has(sessionId);

      const classification = await this.ancestry.classifySession(
        store,
        this.settings.trustedSigningKeys,
        localHost,
        hostsMap,
        { pendingLocal, signal: this.abortController.signal },
      );

      // Record verified non-rollback remote heads so future rollback attempts are detected.
      if (
        classification.relation !== "untrusted" &&
        classification.relation !== "rollback_blocked"
      ) {
        for (const [hostId, manifest] of hostsMap) {
          if (hostId === localHost && pendingLocal) continue;
          this.ancestry.recordAcceptedHead(manifest);
        }
      }

      const primary = classification.primary;
      if (!primary) continue;

      if (input.hostFilter && !hostsMap.has(input.hostFilter)) {
        continue;
      }

      const headsByHost: Record<HostId, CapsuleHostHead> = {};
      for (const [hostId, manifest] of hostsMap) {
        const hostClass = classification.hostResults.get(hostId);
        if (manifest.sourceServerId) serverIds.set(manifest.rev, manifest.sourceServerId);
        headsByHost[hostId] = {
          hostId,
          rev: manifest.rev,
          parentRev: manifest.parentRev,
          generation: manifest.generation,
          capturedAt: manifest.capturedAt,
          state: manifest.state,
          codeStatus: manifest.codeStatus,
          hasBundle: manifest.bundle !== null,
          relation: hostClass?.relation ?? classification.relation,
          pendingLocal: hostId === localHost && pendingLocal,
        };
      }

      const secondary =
        primary.sourceHost === localHost
          ? classification.topPeer
          : hostsMap.get(localHost) ??
            [...hostsMap.values()].find((m) => m.sourceHost !== primary.sourceHost) ??
            null;

      items.push({
        sessionId,
        rev: primary.rev,
        parentRev: primary.parentRev,
        generation: primary.generation,
        sourceHost: primary.sourceHost,
        capturedAt: primary.capturedAt,
        state: primary.state,
        codeStatus: primary.codeStatus,
        badgeStatus: classification.badgeStatus,
        relation: classification.relation,
        hasBundle: primary.bundle !== null,
        peerRev: secondary?.rev ?? null,
        peerCapturedAt: secondary?.capturedAt ?? null,
        peerSourceHost: secondary?.sourceHost ?? null,
        headsByHost,
        pendingLocal,
      });
    }

    await this.queue.persistAcceptedHeads(this.ancestry.exportAcceptedHeads()).catch(() => {});

    items.sort((a, b) => Date.parse(b.capturedAt) - Date.parse(a.capturedAt));
    const limit = input.limit ?? 50;
    return {
      hostId: this.settings.hostId,
      knownHosts: [...discoveredHosts].sort(),
      items: items.slice(0, limit),
      warnings,
      serverIds,
    };
  }

  async inspectCapsule(
    input: { sessionId: UUID; rev: Digest; sourceHost: HostId },
    paseo?: PaseoApi,
  ) {
    await this.queue.load();
    this.ancestry.loadAcceptedHeads(this.queue.getAcceptedHeads());
    const store = this.createStore();
    const { manifest, capsule } = await loadAndDecryptRevision({
      store,
      secretStore: this.secretStore,
      ageCipher: this.ageCipher,
      settings: this.settings,
      sessionId: input.sessionId,
      rev: input.rev,
      sourceHost: input.sourceHost,
      signal: this.abortController.signal,
    });

    this.ancestry.recordAcceptedHead(manifest);
    await this.queue.persistAcceptedHeads(this.ancestry.exportAcceptedHeads()).catch(() => {});

    const warnings: string[] = [];
    const interrupted =
      capsule.lastTurn?.state === "interrupted" || capsule.lastTurn?.state === "active";
    if (interrupted) {
      warnings.push("Previous turn was interrupted. Prior commands will not be replayed.");
    }
    if (capsule.code?.coverage === "filtered") {
      warnings.push("Some sensitive or denied files were excluded from this code snapshot.");
    }
    if (capsule.codeBlockReason) {
      warnings.push(
        `Code capture blocked (${capsule.codeBlockReason}). Conversation-only resume available.`,
      );
    }

    const repoCandidates = capsule.code
      ? (
          await this.repoResolver.findMatchingRepos(
            capsule.code.repoId,
            capsule.code.baseSha,
            this.settings,
            paseo,
          )
        ).map(({ id, label, repoId, hasBase }) => ({ id, label, repoId, hasBase }))
      : [];

    return {
      sessionId: manifest.sessionId,
      rev: manifest.rev,
      sourceHost: manifest.sourceHost,
      sourceOS: capsule.sourceOS,
      sourceShell: capsule.sourceShell,
      capturedAt: manifest.capturedAt,
      state: manifest.state,
      codeStatus: manifest.codeStatus,
      title: capsule.title,
      objective: capsule.objective,
      summary: capsule.summary,
      pendingItems: capsule.pendingItems,
      interrupted,
      redactionCount: capsule.redactionCount,
      codeBlockReason: capsule.codeBlockReason,
      code: capsule.code
        ? {
            repoId: capsule.code.repoId,
            sourceBranch: capsule.code.sourceBranch,
            headState: capsule.code.headState,
            coverage: capsule.code.coverage,
            unpushedCommitCount: capsule.code.unpushedCommitCount,
            untrackedCount: capsule.code.untrackedCount,
            excluded: capsule.code.excluded,
          }
        : null,
      repoCandidates,
      warnings,
    };
  }

  async resumeCapsule(
    input: {
      sessionId: UUID;
      rev: Digest;
      sourceHost: HostId;
      operationId: UUID;
      mode: ResumeMode;
      selectedRepoCandidateId?: string;
      provider?: string;
      acknowledgeWarnings: boolean;
    },
    paseo?: PaseoApi,
  ): Promise<ResumeOperationResult> {
    return this.runResume({
      store: this.createStore(),
      paseo,
      sessionId: input.sessionId,
      rev: input.rev,
      sourceHost: input.sourceHost,
      operationId: input.operationId,
      mode: input.mode,
      selectedRepoCandidateId: input.selectedRepoCandidateId,
      provider: input.provider,
      acknowledgeWarnings: input.acknowledgeWarnings,
    });
  }

  private takeOver(request: TakeoverRequest): Promise<ResumeOperationResult> {
    const { expectedLocalGeneration, ...resume } = request;
    return this.runResume({ ...resume, acknowledgeWarnings: true, autoRestored: true }, () => {
      const head = this.queue.getLatestLocalHead(this.settings.hostId, request.sessionId);
      return (
        (head?.generation ?? 0) <= expectedLocalGeneration && !this.isSessionBusy(request.sessionId)
      );
    });
  }

  /**
   * Runs a resume under the session lock so no capture or upload claim interleaves with it, then
   * supersedes this host's older agents of the session before the lock is released.
   */
  private async runResume(
    request: Omit<
      ResumeTransactionParams,
      | "secretStore"
      | "ageCipher"
      | "settings"
      | "repoResolver"
      | "intentStore"
      | "ancestry"
      | "signal"
      | "fetchBudgetMs"
    >,
    stillWanted: () => boolean = () => true,
  ): Promise<ResumeOperationResult> {
    await this.queue.load();
    this.ancestry.loadAcceptedHeads(this.queue.getAcceptedHeads());
    const { paseo, sessionId } = request;

    const { result, superseded } = await this.queue.withSessionLock(sessionId, async () => {
      const done = this.intentStore.getCompletedOperation(request.operationId);
      if (done) return { result: done, superseded: [] };
      if (!stillWanted()) {
        const cancelled: ResumeOperationResult = {
          ok: false,
          operationId: request.operationId,
          agentId: null,
          workspaceId: null,
          worktreePath: null,
          delivery: "none",
          initialPrompt: null,
          warnings: [],
          error: toErrorPayload(
            new CapsuleSyncError("CONFLICT", "This session continued locally meanwhile.", true),
          ),
        };
        return { result: cancelled, superseded: [] };
      }
      const outcome = await executeResumeTransaction({
        ...request,
        secretStore: this.secretStore,
        ageCipher: this.ageCipher,
        settings: this.settings,
        repoResolver: this.repoResolver,
        intentStore: this.intentStore,
        ancestry: this.ancestry,
        signal: this.abortController.signal,
        fetchBudgetMs: this.fetchBudgetMs,
      });
      return {
        result: outcome,
        superseded:
          outcome.ok && outcome.agentId && paseo && request.mode !== "fork"
            ? await this.supersedeLocalAgents(paseo, sessionId, outcome.agentId)
            : [],
      };
    });

    if (paseo && result.delivery === "system-prompt" && superseded.length > 0) {
      void this.retireAgents(paseo, request, superseded).catch(() => {});
    }
    return result;
  }

  /** Marks every older local agent of the session stale and returns those that can be archived. */
  private async supersedeLocalAgents(
    paseo: PaseoApi,
    sessionId: UUID,
    successorId: string,
  ): Promise<AgentSnapshot[]> {
    const supersede = (tracked: TrackedAgentState) => {
      tracked.supersededBy = successorId;
      if (tracked.activeTurnId === null) this.scheduler.closeSession(tracked.agentId);
      this.saveMetadata(tracked, { [META_SUPERSEDED_BY]: successorId });
    };
    for (const tracked of this.agents.values()) {
      if (tracked.sessionId === sessionId && tracked.agentId !== successorId) supersede(tracked);
    }
    try {
      const listed = await this.archiver.findSessionAgents(paseo, sessionId);
      const older = listed.filter(
        (agent) =>
          agent.id !== successorId &&
          // Metadata can lag behind an agent that has just moved to its own session.
          (this.agents.get(agent.id)?.sessionId ?? sessionId) === sessionId,
      );
      for (const agent of older) {
        if (!this.agents.has(agent.id)) supersede(this.getOrTrackAgent(toHookAgent(agent), paseo));
      }
      return older;
    } catch {
      // Without a full agent list nothing is archived; the agents marked above stay contained.
      return [];
    }
  }

  private async retireAgents(
    paseo: PaseoApi,
    request: { store: SnapshotStore; sessionId: UUID; rev: Digest },
    agents: AgentSnapshot[],
  ): Promise<void> {
    const successor = await request.store.getRevision(
      request.sessionId,
      request.rev,
      this.abortController.signal,
    );
    if (!successor) return;
    for (const agent of agents) {
      if (this.abortController.signal.aborted) return;
      await this.archiver.retire(paseo, request.sessionId, agent, successor);
    }
  }

  private async loadSyncedReference(
    sessionId: UUID,
    agentId: string,
    metadata: AgentSnapshot["metadata"],
  ): Promise<SyncedReference | null> {
    const lineage = readAgentLineage(metadata);
    const restoredCopy = this.agents.get(agentId)?.awaitingFirstTurn ?? lineage.awaitingFirstTurn;
    let ref: ContextRef;
    if (restoredCopy) {
      if (lineage.contextRef?.sessionId !== sessionId) return null;
      ref = lineage.contextRef;
    } else {
      const head = this.queue.getAcknowledgedHead(this.settings.hostId, sessionId);
      // A head no newer than the revision this agent was restored from predates the agent, so
      // the turns it has taken since were never uploaded.
      if (!head || head.generation <= (lineage.parentHead?.generation ?? 0)) return null;
      ref = { sessionId, rev: head.rev, sourceHost: this.settings.hostId, mode: "full" };
    }
    const capsule = await this.loadContextCapsule(ref);
    if (!Number.isFinite(Date.parse(capsule.capturedAt))) return null;
    return {
      rev: ref.rev,
      capturedAt: capsule.capturedAt,
      code: ref.mode === "conversation-only" ? null : capsule.code,
      restoredCopy,
    };
  }

  private async isStrictDescendant(
    ancestorRev: Digest,
    descendant: CapsuleManifest,
  ): Promise<boolean> {
    const { signal } = this.abortController;
    const store = this.createStore();
    const ancestor = await store.getRevision(descendant.sessionId, ancestorRev, signal);
    return (
      ancestor !== null &&
      this.ancestry.isStrictAncestor(
        store,
        this.settings.trustedSigningKeys,
        ancestor,
        descendant,
        signal,
      )
    );
  }

  /** Answers from local state only; it must stay cheap enough to poll. */
  async getStatus() {
    await this.queue.load();
    const queueStatus = this.queue.getStatus();
    return {
      enabled: this.settings.enabled,
      hostId: this.settings.hostId,
      backend: this.settings.backend,
      queueDepth: queueStatus.depth,
      putsToday: this.breaker.getBudgetSnapshot().putsReserved,
      maxDailyPuts: this.settings.maxDailyPuts,
      circuitState: this.breaker.getCircuitState(),
      lastError: queueStatus.lastError ?? this.lastRuntimeError,
      configIssues: validateActiveHostSettings(this.settings, {
        allowLoopbackHttp: this.allowLoopbackHttp,
      }),
      secrets: await this.getSecretsReadiness(),
    };
  }

  async validateEnvironment() {
    const checks: { name: string; ok: boolean; detail: string }[] = [];

    const gitRes = await runGit(["--version"]);
    checks.push({
      name: "git",
      ok: gitRes.exitCode === 0,
      detail:
        gitRes.exitCode === 0
          ? gitRes.stdout.toString("utf8").trim()
          : "git executable not found on PATH.",
    });

    const ageStatus = await this.ageCipher.checkInstalled(this.abortController.signal);
    checks.push({
      name: "age",
      ok: ageStatus.installed,
      detail: ageStatus.diagnostic,
    });

    this.signingKey = null;
    const secrets = await this.getSecretsReadiness();
    checks.push({
      name: "secret-store",
      ok: secrets.ready,
      detail: secrets.ready
        ? `All secrets are in ${secrets.storeKind}.`
        : `Missing from ${secrets.storeKind}: ${secrets.missingSecrets.join(", ")}.`,
    });

    const configIssues = validateActiveHostSettings(this.settings, {
      allowLoopbackHttp: this.allowLoopbackHttp,
    });
    checks.push({
      name: "settings",
      ok: configIssues.length === 0,
      detail: configIssues.length === 0 ? "Host settings valid." : configIssues.join(" "),
    });

    if (configIssues.length === 0) {
      try {
        const store = this.createStore();
        await store.list("manifests/", undefined, this.abortController.signal);
        checks.push({
          name: "storage",
          ok: true,
          detail: `Connected to ${this.settings.backend} backend.`,
        });
      } catch (err) {
        checks.push({ name: "storage", ok: false, detail: toErrorPayload(err).message });
      }
    }

    return {
      ok: checks.every((c) => c.ok),
      checks,
    };
  }

  private async getSecretsReadiness(): Promise<SecretsReadiness> {
    const required: SecretName[] = ["ageIdentity", "manifestSigningKey"];
    if (this.settings.backend === "r2") required.unshift("accessKeyId", "secretAccessKey");
    const present = await Promise.all(
      required.map((name) => this.secretStore.has(name).catch(() => false)),
    );
    const missingSecrets = required.filter((_, i) => !present[i]);

    let signingPublicKey: string | null = null;
    if (!missingSecrets.includes("manifestSigningKey")) {
      signingPublicKey = await this.readSigningPublicKey();
      // Stored but unusable is as good as missing: nothing could be signed.
      if (!signingPublicKey) missingSecrets.push("manifestSigningKey");
    }
    return {
      ready: missingSecrets.length === 0,
      storeKind: this.secretStore.kind,
      missingSecrets,
      signingPublicKey,
      signingKeyFingerprint: signingPublicKey ? publicKeyFingerprint(signingPublicKey) : null,
    };
  }

  /** Reading a native secret starts a helper process, so the derived public key is cached. */
  private async readSigningPublicKey(): Promise<string | null> {
    if (this.signingKey && this.now() < this.signingKey.expiresAtMs) {
      return this.signingKey.publicKey;
    }
    try {
      const buf = await this.secretStore.read("manifestSigningKey");
      try {
        const publicKey = derivePublicKeyBase64Url(buf.toString("utf8"));
        this.signingKey = { publicKey, expiresAtMs: this.now() + SIGNING_KEY_CACHE_MS };
        return publicKey;
      } finally {
        buf.fill(0);
      }
    } catch {
      return null;
    }
  }

  async dispose(): Promise<void> {
    this.abortController.abort();
    this.backgroundStarted = false;
    if (this.drainTimer) {
      clearInterval(this.drainTimer);
      this.drainTimer = null;
    }
    if (this.startupPollTimer) {
      clearTimeout(this.startupPollTimer);
      this.startupPollTimer = null;
    }
    if (this.peerPollTimer) {
      clearInterval(this.peerPollTimer);
      this.peerPollTimer = null;
    }
    if (this.peerGoneTimer) {
      clearTimeout(this.peerGoneTimer);
      this.peerGoneTimer = null;
    }
    this.presence.dispose();
    this.scheduler.dispose();
    this.intentStore.clear();
    this.agents.clear();
  }
}
