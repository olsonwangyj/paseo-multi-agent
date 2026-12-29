import type { PaseoApi } from "@getpaseo/client";
import type {
  AgentToolDefinition,
  PluginCommandRunRequest,
  PluginHookAgent,
  PluginNotifications,
  PluginSessionOpenRequest,
  PluginSubscriptionContext,
  PluginTerminalCreateRequest,
} from "@getpaseo/plugin/server";
import type {
  AgentPermissionRequest,
  AgentPermissionResponse,
} from "@getpaseo/protocol/agent-types";
import type { CleanupRecord } from "../shared/council";
import type { AuditEntry, GuardRuleName } from "../shared/guardrails";
import {
  canonicalModelKey,
  type CatalogSnapshot,
  type CooldownScope,
  type ModelRef,
} from "../shared/models";
import type { RouteResult } from "../shared/routing";
import {
  kitStatusSchema,
  type KitEvent,
  type KitStatus,
} from "../shared/rpc";
import {
  DEFAULT_SETTINGS,
  type OrchestratorSettings,
} from "../shared/settings";
import { CatalogService } from "./catalog/discovery";
import { CouncilCleanupManager } from "./council/cleanup";
import {
  CouncilCoordinator,
  type StartCouncilInput,
} from "./council/coordinator";
import { KitEventBus } from "./events";
import { GuardrailsEngine } from "./guards/engine";
import type { BranchResolver } from "./guards/git";
import { applyAgentOpenContributions } from "./prompt/injection";
import {
  clearManualCooldown,
  pruneExpiredCooldowns,
} from "./router/cooldowns";
import { routeForRole } from "./router/ranking";
import {
  createRecordCooldownTool,
  createRouteModelTool,
} from "./router/tools";
import { StateStore } from "./state-store";

export interface OrchestratorRuntimeOptions {
  notifications: PluginNotifications;
  stateFilePath?: string;
  now?: () => number;
  resolveBranch?: BranchResolver;
  usageRefreshIntervalMs?: number;
}

/**
 * True only when quota is the sole reason nothing can be routed. A model held back by a
 * cooldown or a minimum tier still has quota, so it rules exhaustion out.
 */
function isQuotaExhausted(routed: RouteResult, catalog: CatalogSnapshot): boolean {
  if (routed.pick) return false;
  const tiers = new Map(
    catalog.models.map((m) => [canonicalModelKey(m.provider, m.model), m.tier]),
  );
  const hasUsableAlternative = routed.skipped.some(
    (s) =>
      (s.reasonCode === "cooldown_active" || s.reasonCode === "below_min_tier") &&
      tiers.get(canonicalModelKey(s.provider, s.model)) !== "exhausted",
  );
  return (
    !hasUsableAlternative &&
    routed.skipped.some((s) => s.reasonCode === "quota_exhausted")
  );
}

/** Pending cleanup is routine; only records with a failed attempt are worth a warning. */
function buildStateWarning(
  storeWarning: string | null,
  cleanupQueue: readonly CleanupRecord[],
): string | null {
  const failed = cleanupQueue.filter((r) => r.attempts > 0).length;
  const parts = [
    storeWarning,
    failed > 0
      ? `${failed} council agent${failed === 1 ? "" : "s"} could not be archived.`
      : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(" ") : null;
}

export class OrchestratorRuntime {
  readonly store: StateStore;
  readonly catalog: CatalogService;
  readonly cleanup: CouncilCleanupManager;
  readonly council: CouncilCoordinator;
  readonly guards: GuardrailsEngine;
  readonly events: KitEventBus;

  private readonly now: () => number;
  private readonly usageRefreshIntervalMs: number;
  private readonly routeModelTool: AgentToolDefinition;
  private readonly recordCooldownTool: AgentToolDefinition;

  private settings: OrchestratorSettings = DEFAULT_SETTINGS;
  private latestPaseo: PaseoApi | null = null;
  private usageTimer: ReturnType<typeof setInterval> | null = null;
  private reconcileInFlight: Promise<void> | null = null;
  private disposed = false;

  constructor(options: OrchestratorRuntimeOptions) {
    this.now = options.now ?? (() => Date.now());
    this.usageRefreshIntervalMs = options.usageRefreshIntervalMs ?? 60_000;
    this.events = new KitEventBus();
    this.store = new StateStore({
      filePath: options.stateFilePath,
      now: this.now,
    });
    this.catalog = new CatalogService({ now: this.now });
    this.cleanup = new CouncilCleanupManager({
      store: this.store,
      now: this.now,
      onCleanupChanged: () => this.events.emitCleanupChanged(),
    });
    this.council = new CouncilCoordinator({
      getSettings: () => this.settings,
      catalog: this.catalog,
      store: this.store,
      cleanup: this.cleanup,
      now: this.now,
      onCouncilChanged: (runId) => this.events.emitCouncilChanged(runId),
    });
    this.guards = new GuardrailsEngine({
      getSettings: () => this.settings,
      store: this.store,
      notifications: options.notifications,
      now: this.now,
      resolveBranch: options.resolveBranch,
      onAuditChanged: () => this.events.emitAuditChanged(),
    });

    const toolDeps = {
      getSettings: () => this.settings,
      catalog: this.catalog,
      store: this.store,
      now: this.now,
      onCooldownRecorded: () => this.events.emitCooldownChanged(),
    };
    this.routeModelTool = createRouteModelTool(toolDeps);
    this.recordCooldownTool = createRecordCooldownTool(toolDeps);
  }

  getSettings(): OrchestratorSettings {
    return this.settings;
  }

  updateSettings(next: OrchestratorSettings): void {
    this.settings = next;
    this.catalog.invalidateAll();
    this.events.emitQuotaChanged();
  }

  attachPaseo(paseo: PaseoApi): void {
    if (this.disposed) return;
    const isNew = this.latestPaseo !== paseo;
    this.latestPaseo = paseo;
    this.catalog.ensureSubscribed(paseo, () => {
      this.events.emitQuotaChanged();
    });
    if (isNew) {
      this.scheduleReconcile(paseo);
    }
  }

  private scheduleReconcile(paseo: PaseoApi): void {
    if (this.disposed || this.reconcileInFlight) return;
    this.reconcileInFlight = this.cleanup
      .reconcile(paseo, this.council.getActiveRunIds())
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        this.reconcileInFlight = null;
      });
  }

  // --- Lifecycle hooks ---

  handleAgentOpen(
    request: PluginSessionOpenRequest,
  ): PluginSessionOpenRequest | void {
    return applyAgentOpenContributions(request, this.settings, {
      routeModel: this.routeModelTool,
      recordCooldown: this.recordCooldownTool,
    });
  }

  async handlePermissionBefore(
    agent: PluginHookAgent,
    request: AgentPermissionRequest,
    paseo: PaseoApi,
    signal?: AbortSignal,
  ): Promise<void> {
    this.attachPaseo(paseo);
    await this.guards.onPermissionBefore(agent, request, paseo, signal);
  }

  async handlePermissionAfter(
    agent: PluginHookAgent,
    requestId: string,
    resolution: AgentPermissionResponse,
  ): Promise<void> {
    await this.guards.onPermissionAfter(agent, requestId, resolution);
  }

  async handleTerminalCreateBefore(
    request: PluginTerminalCreateRequest,
    paseo: PaseoApi,
    signal?: AbortSignal,
  ): Promise<void> {
    this.attachPaseo(paseo);
    await this.guards.onTerminalCreateBefore(request, paseo, signal);
  }

  async handleCommandRunBefore(
    request: PluginCommandRunRequest,
    paseo: PaseoApi,
    signal?: AbortSignal,
  ): Promise<void> {
    this.attachPaseo(paseo);
    await this.guards.onCommandRunBefore(request, paseo, signal);
  }

  async handleAgentArchiveAfter(agent: PluginHookAgent): Promise<void> {
    await this.cleanup.markAgentArchivedExternally(agent.id).catch(() => undefined);
  }

  // --- RPC handlers ---

  async listCatalog(
    paseo: PaseoApi,
    workspaceId?: string,
    forceRefresh = false,
  ): Promise<CatalogSnapshot> {
    this.attachPaseo(paseo);
    const state = await this.store.loadSafe();
    const activeCooldowns = pruneExpiredCooldowns(state.cooldowns, this.now());
    const snapshot = await this.catalog.discover(
      paseo,
      this.settings,
      activeCooldowns,
      { workspaceId, forceRefresh },
    );
    if (forceRefresh) {
      this.events.emitQuotaChanged();
    }
    return snapshot;
  }

  async getStatus(
    paseo: PaseoApi,
    input: { workspaceId?: string } = {},
  ): Promise<KitStatus> {
    this.attachPaseo(paseo);
    // Captured before any read so a change that lands mid-computation leaves this
    // status with an older revision than the event bus, which clients detect.
    const revision = this.events.getRevision();
    const nowMs = this.now();
    const state = await this.store.loadSafe();
    const activeCooldowns = pruneExpiredCooldowns(state.cooldowns, nowMs);
    const catalog = await this.catalog.discover(
      paseo,
      this.settings,
      activeCooldowns,
      { workspaceId: input.workspaceId },
    );

    const routed = routeForRole(
      catalog,
      this.settings,
      activeCooldowns,
      { role: "feature" },
      nowMs,
    );

    const pick = routed.pick;
    const quotaSummary: KitStatus["quotaSummary"] = pick
      ? {
          headroomPct: pick.headroomPct,
          tier: pick.tier,
          modelOrPool: `${pick.provider}/${pick.model}`,
        }
      : isQuotaExhausted(routed, catalog)
        ? { headroomPct: 0, tier: "exhausted", modelOrPool: null }
        : { headroomPct: null, tier: "unknown", modelOrPool: null };

    // Recent alerts in last 24h
    const dayAgoMs = nowMs - 24 * 3600 * 1000;
    const recentAlertCount = state.audit.filter(
      (e) => Date.parse(e.at) >= dayAgoMs,
    ).length;
    // Entries are appended in order, so the later one wins a timestamp tie
    let latestAlert: AuditEntry | null = null;
    for (const entry of state.audit) {
      if (!latestAlert || Date.parse(entry.at) >= Date.parse(latestAlert.at)) {
        latestAlert = entry;
      }
    }

    // Active council run from persisted state
    const activeIds = this.council.getActiveRunIds();
    let activeCouncil: KitStatus["activeCouncil"] = null;
    if (activeIds.size > 0) {
      const activeId = Array.from(activeIds)[0];
      const persisted = state.councils.find((c) => c.id === activeId);
      activeCouncil = {
        runId: activeId,
        status: persisted?.status ?? "preparing",
        roundsCompleted: persisted?.rounds.length ?? 0,
      };
    }

    return kitStatusSchema.parse({
      revision,
      observedAt: catalog.observedAt,
      modules: {
        routerEnabled: this.settings.router.enabled,
        councilEnabled: this.settings.council.enabled,
      },
      quotaSummary,
      activeCooldowns,
      activeCouncil,
      guardSummary: {
        enabled: this.settings.guards.enabled,
        recentAlertCount,
        auditTotal: state.audit.length,
        latestAlertId: latestAlert?.id ?? null,
        latestAlertOutcome: latestAlert?.outcome ?? null,
      },
      stateWarning: buildStateWarning(this.store.getWarning(), state.cleanupQueue),
    });
  }

  async previewRouting(
    paseo: PaseoApi,
    input: { role: string; workspaceId?: string; excluded?: readonly ModelRef[] },
  ) {
    this.attachPaseo(paseo);
    const nowMs = this.now();
    const state = await this.store.loadSafe();
    const activeCooldowns = pruneExpiredCooldowns(state.cooldowns, nowMs);
    const catalog = await this.catalog.discover(
      paseo,
      this.settings,
      activeCooldowns,
      { workspaceId: input.workspaceId },
    );
    return routeForRole(
      catalog,
      this.settings,
      activeCooldowns,
      { role: input.role, excluded: input.excluded },
      nowMs,
    );
  }

  async clearCooldown(scope: CooldownScope, key: string) {
    const res = await clearManualCooldown(this.store, scope, key, this.now());
    this.catalog.invalidateAll();
    this.events.emitCooldownChanged();
    return res;
  }

  async previewCouncil(paseo: PaseoApi, workspaceId: string) {
    this.attachPaseo(paseo);
    return this.council.preview(paseo, workspaceId);
  }

  stageCouncilDraft(input: {
    workspaceId: string;
    agentId?: string;
    question: string;
  }) {
    return this.council.stageDraft(input);
  }

  getCouncilDraft(draftId: string) {
    return { draft: this.council.getDraft(draftId) };
  }

  async startCouncil(paseo: PaseoApi, input: StartCouncilInput) {
    this.attachPaseo(paseo);
    return this.council.start(paseo, input);
  }

  async abortCouncil(runId: string) {
    return this.council.abort(runId);
  }

  async listCouncils(cursor = 0, limit = 20) {
    return this.council.list(cursor, limit);
  }

  async getCouncil(runId: string) {
    const run = await this.council.get(runId);
    return { run };
  }

  async clearCouncils(runId?: string) {
    const removed = await this.council.clear(runId);
    return { removed };
  }

  async listAudit(input: {
    cursor?: number;
    limit?: number;
    rule?: GuardRuleName;
  }) {
    const cursor = input.cursor ?? 0;
    const limit = input.limit ?? 50;
    const state = await this.store.loadSafe();
    const filtered = (
      input.rule
        ? state.audit.filter((e) => e.rule === input.rule)
        : state.audit
    )
      .slice()
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

    const items = filtered.slice(cursor, cursor + limit);
    const nextCursor = cursor + limit < filtered.length ? cursor + limit : null;
    return { items, nextCursor, total: filtered.length };
  }

  async clearAudit() {
    const { result } = await this.store.mutate((draft) => {
      const removed = draft.audit.length;
      return {
        state: { ...draft, audit: [] },
        result: removed,
      };
    });
    if (result > 0) {
      this.events.emitAuditChanged();
    }
    return { removed: result };
  }

  // --- Subscription handler ---

  async subscribeEvents(
    input: { workspaceId?: string },
    context: PluginSubscriptionContext<KitEvent>,
  ): Promise<() => void> {
    this.attachPaseo(context.paseo);
    const initialStatus = await this.getStatus(context.paseo, input);

    const removeSub = this.events.addSubscriber(
      {
        push: (ev) => context.push(ev),
        signal: context.signal,
      },
      initialStatus,
    );

    this.ensureUsageRefreshTimer();

    return () => {
      removeSub();
      if (this.events.getSubscriberCount() === 0) {
        this.stopUsageRefreshTimer();
      }
    };
  }

  private ensureUsageRefreshTimer(): void {
    if (this.disposed || this.usageTimer || this.usageRefreshIntervalMs <= 0) {
      return;
    }
    this.usageTimer = setInterval(() => {
      if (this.disposed || this.events.getSubscriberCount() === 0) {
        this.stopUsageRefreshTimer();
        return;
      }
      this.catalog.invalidateAll();
      this.events.emitQuotaChanged();
    }, this.usageRefreshIntervalMs);
    this.usageTimer.unref?.();
  }

  private stopUsageRefreshTimer(): void {
    if (this.usageTimer) {
      clearInterval(this.usageTimer);
      this.usageTimer = null;
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.stopUsageRefreshTimer();
    await this.council.abortAll();
    if (this.reconcileInFlight) {
      await this.reconcileInFlight.catch(() => undefined);
    }
    this.catalog.dispose();
    this.events.dispose();
    this.latestPaseo = null;
  }
}
