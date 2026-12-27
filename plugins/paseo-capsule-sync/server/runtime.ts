import { randomUUID } from "node:crypto";
import type { PaseoApi } from "@getpaseo/client";
import type {
  PluginHookAgent,
  PluginNotifications,
  PluginSessionOpenRequest,
  PluginTurnOutcome,
} from "@getpaseo/plugin/server";
import { CapsuleSyncError, type CapsuleErrorPayload, toErrorPayload } from "../shared/errors";
import type { CapsuleHostHead, CapsuleSummaryItem, ResumeMode } from "../shared/rpc";
import {
  parseManifestStorageKey,
  uuidSchema,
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
import { AutoResumeCoordinator, type AutoResumePollResult } from "./auto-resume";
import { executeCapturePipeline } from "./capture";
import { runGit } from "./git/exec";
import { RepositoryResolver } from "./repositories";
import {
  executeResumeTransaction,
  loadAndDecryptRevision,
  ResumeIntentStore,
  type ResumeOperationResult,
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
}

interface TrackedAgentState {
  sessionId: UUID;
  agentId: string;
  cwd: string;
  title: string | null;
  activeTurnId: string | null;
  parentRev: Digest | null;
  generation: number;
  cachedCapsule: ConversationCapsule | null;
  lastManifest: CapsuleManifest | null;
  unchangedActiveTicks: number;
  paseo?: PaseoApi;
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
  private readonly startupPollDelayMs: number;
  private readonly agents = new Map<string, TrackedAgentState>();
  private readonly abortController = new AbortController();
  private paseo?: PaseoApi;
  private backgroundStarted = false;
  private drainTimer: ReturnType<typeof setInterval> | null = null;
  private startupPollTimer: ReturnType<typeof setTimeout> | null = null;
  private peerPollTimer: ReturnType<typeof setInterval> | null = null;
  private lastRuntimeError: CapsuleErrorPayload | null = null;

  constructor(options: CapsuleSyncRuntimeOptions = {}) {
    this.settings = options.initialSettings ?? DEFAULT_HOST_SETTINGS;
    this.customSecretStore = Boolean(options.secretStore);
    this.secretStore = options.secretStore ?? createNativeSecretStore(this.settings.hostId);
    this.ageCipher = options.ageCipher ?? new AgeCipher();
    this.storeOverride = options.storeOverride;
    this.allowLoopbackHttp = options.allowLoopbackHttp ?? false;
    this.paseo = options.paseo;
    this.startupPollDelayMs = options.startupPollDelayMs ?? 2_000;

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
        await this.captureTrackedAgent(agentId, "active", false, {
          triggerReason: reason,
        });
      },
    });
    this.autoResume = new AutoResumeCoordinator({
      getSettings: () => this.settings,
      allowLoopbackHttp: this.allowLoopbackHttp,
      getSecretStore: () => this.secretStore,
      ageCipher: this.ageCipher,
      repoResolver: this.repoResolver,
      intentStore: this.intentStore,
      createStore: () => this.createStore(),
      listCapsules: (input) => this.listCapsules(input),
      notifications: options.notifications,
      getPaseo: () => this.paseo,
      signal: this.abortController.signal,
      statePath: options.autoResumeStatePath,
      maxRestoresPerPoll: options.maxAutoRestoresPerPoll,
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
      const metaSession = agent.metadata?.["capsuleSync.sessionId"];
      const parsedSession = uuidSchema.safeParse(metaSession);
      const sessionId = parsedSession.success ? parsedSession.data : (randomUUID() as UUID);

      const metaParentRev =
        typeof agent.metadata?.["capsuleSync.parentRev"] === "string"
          ? agent.metadata["capsuleSync.parentRev"]
          : null;
      const metaParentGen =
        typeof agent.metadata?.["capsuleSync.parentGeneration"] === "number"
          ? agent.metadata["capsuleSync.parentGeneration"]
          : 0;

      const localHead = this.queue.getStableParentHead(this.settings.hostId, sessionId);
      const queuedManifest = this.queue.getLatestQueuedManifest(this.settings.hostId, sessionId);
      tracked = {
        sessionId,
        agentId: agent.id,
        cwd: agent.cwd,
        title: agent.title,
        activeTurnId: null,
        parentRev: localHead?.rev ?? metaParentRev,
        generation: localHead ? localHead.generation : metaParentGen,
        cachedCapsule: null,
        lastManifest: queuedManifest,
        unchangedActiveTicks: 0,
        paseo,
      };
      this.agents.set(agent.id, tracked);
    } else {
      tracked.cwd = agent.cwd;
      tracked.title = agent.title;
      tracked.paseo = paseo;
    }
    return tracked;
  }

  onTurnBefore(agent: PluginHookAgent, turnId: string | null, paseo: PaseoApi): void {
    if (this.abortController.signal.aborted || agent.background || !this.settings.enabled) return;
    const tracked = this.getOrTrackAgent(agent, paseo);
    tracked.activeTurnId = turnId ?? `turn-${Date.now()}`;
    tracked.unchangedActiveTicks = 0;
    this.scheduler.startActiveTurn(agent.id, agent.cwd);
    void this.captureTrackedAgent(agent.id, "active", false, { triggerReason: "turn-before" }).catch(
      (err) => {
        this.lastRuntimeError = toErrorPayload(err);
      },
    );
  }

  onTurnAfter(
    agent: PluginHookAgent,
    _turnId: string | null,
    outcome: PluginTurnOutcome,
    paseo: PaseoApi,
  ): void {
    if (this.abortController.signal.aborted || agent.background || !this.settings.enabled) return;
    const tracked = this.getOrTrackAgent(agent, paseo);
    tracked.activeTurnId = null;
    this.scheduler.stopActiveTurn(agent.id);
    const interrupted = outcome.kind !== "completed";
    const state: CapsuleState = interrupted ? "interrupted" : "completed";
    void this.captureTrackedAgent(agent.id, state, interrupted).catch((err) => {
      this.lastRuntimeError = toErrorPayload(err);
    });
  }

  onAgentClose(agent: PluginHookAgent, paseo: PaseoApi): void {
    if (agent.background) return;
    const tracked = this.agents.get(agent.id);
    this.scheduler.closeSession(agent.id);
    if (this.abortController.signal.aborted || !this.settings.enabled) {
      this.agents.delete(agent.id);
      return;
    }
    const target = tracked ?? this.getOrTrackAgent(agent, paseo);
    const wasActive = target.activeTurnId !== null;
    target.activeTurnId = null;
    void this.captureTrackedAgent(agent.id, wasActive ? "interrupted" : "closed", wasActive)
      .catch((err) => {
        this.lastRuntimeError = toErrorPayload(err);
      })
      .finally(() => {
        this.agents.delete(agent.id);
      });
  }

  prepareAgentOpen(request: PluginSessionOpenRequest): PluginSessionOpenRequest | undefined {
    return this.intentStore.prepareAgentOpen(request);
  }

  private async captureTrackedAgent(
    agentId: string,
    state: CapsuleState,
    interrupted: boolean,
    options?: { force?: boolean; triggerReason?: "active-interval" | "file-change" | "turn-before" | "manual" },
  ): Promise<{
    sessionId: UUID;
    rev: Digest;
    codeStatus: CapsuleManifest["codeStatus"];
    queued: boolean;
  } | null> {
    if (this.abortController.signal.aborted) return null;
    const tracked = this.agents.get(agentId);
    if (!tracked || !this.settings.enabled) return null;
    if (
      validateActiveHostSettings(this.settings, { allowLoopbackHttp: this.allowLoopbackHttp })
        .length > 0
    ) {
      return null;
    }

    try {
      return await this.scheduler.withWorktreeLock(tracked.cwd, async () => {
        await this.queue.load();
        const stableHead = this.queue.getStableParentHead(this.settings.hostId, tracked.sessionId);
        const parentRev = stableHead?.rev ?? tracked.parentRev;
        const generation = (stableHead?.generation ?? tracked.generation) + 1;
        const previousManifest =
          tracked.lastManifest ??
          this.queue.getLatestQueuedManifest(this.settings.hostId, tracked.sessionId);

        const outcome = await executeCapturePipeline(
          {
            settings: this.settings,
            secretStore: this.secretStore,
            ageCipher: this.ageCipher,
            breaker: this.breaker,
            queue: this.queue,
          },
          {
            sessionId: tracked.sessionId,
            agentId: tracked.agentId,
            cwd: tracked.cwd,
            agentTitle: tracked.title,
            state,
            activeTurnId: tracked.activeTurnId,
            interrupted,
            parentRev,
            generation,
            paseo: tracked.paseo,
            cachedCapsule: tracked.cachedCapsule,
            previousManifest,
            force: Boolean(options?.force),
            coalescePending: true,
            signal: this.abortController.signal,
          },
        );

        tracked.cachedCapsule = outcome.capsule;
        this.lastRuntimeError = null;

        if (outcome.skippedUnchanged) {
          if (options?.triggerReason === "active-interval") {
            tracked.unchangedActiveTicks += 1;
            if (tracked.unchangedActiveTicks >= 8) {
              // Stop stale active-turn timer when an agent has had no content change for ~2 minutes.
              this.scheduler.stopActiveTurn(agentId);
            }
          }
          return {
            sessionId: tracked.sessionId,
            rev: outcome.manifest.rev,
            codeStatus: outcome.codeStatus,
            queued: false,
          };
        }

        tracked.unchangedActiveTicks = 0;
        tracked.lastManifest = outcome.manifest;
        // Keep tracked.parentRev aligned with stableHead if coalescing replaced an unpublished entry,
        // or updated after queue drain acknowledges the manifest.
        if (stableHead) {
          tracked.parentRev = stableHead.rev;
          tracked.generation = stableHead.generation;
        }

        void this.tryDrainQueue().catch((err) => {
          this.lastRuntimeError = toErrorPayload(err);
        });
        return {
          sessionId: tracked.sessionId,
          rev: outcome.manifest.rev,
          codeStatus: outcome.codeStatus,
          queued: outcome.queued,
        };
      });
    } catch (err) {
      this.lastRuntimeError = toErrorPayload(err);
      return null;
    }
  }

  async captureNow(agentId: string, paseo: PaseoApi) {
    if (!this.settings.enabled) {
      return {
        scheduled: false,
        sessionId: null,
        rev: null,
        codeStatus: null,
        queued: false,
        message: "Capsule Sync is disabled in host settings.",
      };
    }

    let tracked = this.agents.get(agentId);
    if (!tracked) {
      const refreshed = await paseo.agents.ref(agentId).refresh();
      const snapshot = refreshed?.agent;
      if (!snapshot) {
        return {
          scheduled: false,
          sessionId: null,
          rev: null,
          codeStatus: null,
          queued: false,
          message: "Agent not found on this host.",
        };
      }
      tracked = this.getOrTrackAgent(
        {
          id: snapshot.id,
          workspaceId: snapshot.workspaceId ?? null,
          parentAgentId: null,
          provider: snapshot.provider,
          cwd: snapshot.cwd,
          title: snapshot.title ?? null,
          background: Boolean(snapshot.background),
          metadata: (snapshot.metadata ?? {}) as Record<string, never>,
        },
        paseo,
      );
    }

    const res = await this.captureTrackedAgent(
      agentId,
      tracked.activeTurnId ? "active" : "completed",
      false,
      { force: true, triggerReason: "manual" },
    );
    if (!res) {
      return {
        scheduled: false,
        sessionId: tracked.sessionId,
        rev: null,
        codeStatus: null,
        queued: false,
        message:
          this.lastRuntimeError?.message ??
          "Capture skipped (check Capsule Sync settings and secrets).",
      };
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
    await this.queue.load();
    this.ancestry.loadAcceptedHeads(this.queue.getAcceptedHeads());
    const warnings: string[] = [];
    const configIssues = validateActiveHostSettings(this.settings, {
      allowLoopbackHttp: this.allowLoopbackHttp,
    });
    if (configIssues.length > 0) {
      return { hostId: this.settings.hostId, knownHosts: [], items: [], warnings: configIssues };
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

    if (capsule.code && repoCandidates.length === 0) {
      warnings.push(
        "No matching local repository detected. Configure repoRootMap in settings or resume conversation-only.",
      );
    }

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
    const store = this.createStore();
    return executeResumeTransaction({
      store,
      secretStore: this.secretStore,
      ageCipher: this.ageCipher,
      settings: this.settings,
      repoResolver: this.repoResolver,
      intentStore: this.intentStore,
      paseo,
      sessionId: input.sessionId,
      rev: input.rev,
      sourceHost: input.sourceHost,
      operationId: input.operationId,
      mode: input.mode,
      selectedRepoCandidateId: input.selectedRepoCandidateId,
      provider: input.provider,
      acknowledgeWarnings: input.acknowledgeWarnings,
      signal: this.abortController.signal,
    });
  }

  async getStatus() {
    await this.queue.load();
    const configIssues = validateActiveHostSettings(this.settings, {
      allowLoopbackHttp: this.allowLoopbackHttp,
    });
    const secrets = await this.getSecretsStatus();
    const secretsReady =
      secrets.manifestSigningKey &&
      (this.settings.backend === "local-dir" ||
        (secrets.accessKeyId && secrets.secretAccessKey));

    const queueStatus = this.queue.getStatus();
    const queueBytes = await this.queue.getQueueDiskBytes();
    const budget = this.breaker.getBudgetSnapshot();

    let divergedCount = 0;
    let latestPeer: {
      sessionId: UUID;
      rev: Digest;
      sourceHost: HostId;
      capturedAt: CapsuleManifest["capturedAt"];
      state: CapsuleState;
      badgeStatus: CapsuleSummaryItem["badgeStatus"];
    } | null = null;

    if (this.settings.enabled && configIssues.length === 0 && secretsReady) {
      try {
        const listed = await this.listCapsules({ limit: 25 });
        for (const item of listed.items) {
          if (item.badgeStatus === "diverged") divergedCount += 1;
          if (!latestPeer && item.sourceHost !== this.settings.hostId) {
            latestPeer = {
              sessionId: item.sessionId,
              rev: item.rev,
              sourceHost: item.sourceHost,
              capturedAt: item.capturedAt,
              state: item.state,
              badgeStatus: item.badgeStatus,
            };
          }
        }
      } catch {
        // Offline or storage unreachable — status still reports local queue cleanly.
      }
    }

    return {
      enabled: this.settings.enabled,
      hostId: this.settings.hostId,
      backend: this.settings.backend,
      queueDepth: queueStatus.depth,
      queueBytes,
      putsToday: budget.putsReserved,
      maxDailyPuts: this.settings.maxDailyPuts,
      circuitState: this.breaker.getCircuitState(),
      lastSyncAt: queueStatus.lastSyncAt,
      lastError: queueStatus.lastError ?? this.lastRuntimeError,
      divergedCount,
      latestPeer,
      configIssues,
      secretsReady,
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

    const secrets = await this.getSecretsStatus();
    checks.push({
      name: "secret-store",
      ok: secrets.storeKind !== "unsupported",
      detail: `Store: ${secrets.storeKind} (ageIdentity=${secrets.ageIdentity}, signingKey=${secrets.manifestSigningKey}, r2Keys=${secrets.accessKeyId && secrets.secretAccessKey})`,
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

  async getSecretsStatus() {
    const [ageIdentity, accessKeyId, secretAccessKey, manifestSigningKey] = await Promise.all([
      this.secretStore.has("ageIdentity").catch(() => false),
      this.secretStore.has("accessKeyId").catch(() => false),
      this.secretStore.has("secretAccessKey").catch(() => false),
      this.secretStore.has("manifestSigningKey").catch(() => false),
    ]);

    let signingPublicKey: string | null = null;
    let signingKeyFingerprint: string | null = null;
    if (manifestSigningKey) {
      try {
        const buf = await this.secretStore.read("manifestSigningKey");
        try {
          signingPublicKey = derivePublicKeyBase64Url(buf.toString("utf8"));
          signingKeyFingerprint = publicKeyFingerprint(signingPublicKey);
        } finally {
          buf.fill(0);
        }
      } catch {
        // Ignore corrupted key read in status check.
      }
    }

    return {
      storeKind: this.secretStore.kind,
      ageIdentity,
      accessKeyId,
      secretAccessKey,
      manifestSigningKey,
      signingPublicKey,
      signingKeyFingerprint,
    };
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
    this.scheduler.dispose();
    this.intentStore.clear();
    this.agents.clear();
  }
}
