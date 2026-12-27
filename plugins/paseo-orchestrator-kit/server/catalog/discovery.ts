import type { PaseoApi } from "@getpaseo/client";
import type { AgentModelDefinition } from "@getpaseo/protocol/agent-types";
import {
  canonicalModelKey,
  catalogSnapshotSchema,
  type CatalogSnapshot,
  type Cooldown,
  type DiscoveredModel,
  type DiscoveredProvider,
  type ProviderMode,
} from "../../shared/models";
import type {
  ModelMapping,
  OrchestratorSettings,
  QuotaPool,
} from "../../shared/settings";
import { getActiveCooldownForModel } from "../router/cooldowns";
import {
  classifySanitizedErrorCode,
  resolveWorkspaceInfo,
} from "../sdk-adapter";
import { fetchSanitizedUsage, resolveModelUsage } from "./usage";

export interface CatalogServiceOptions {
  cacheTtlMs?: number;
  waitForReadyTimeoutMs?: number;
  now?: () => number;
}

interface CacheEntry {
  expiresAtMs: number;
  snapshot: CatalogSnapshot;
}

export function inferModelFamily(provider: string, model: string): string {
  const normalizedModel = model
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-");
  // Strip trailing date/version suffixes like -20260101 or -v2 or -latest to group close variants
  const stem = normalizedModel
    .replace(/[-_](20\d{6}|\d{4}-\d{2}-\d{2}|latest|preview)$/i, "")
    .replace(/[-_]v?\d+(\.\d+)*$/i, "");
  const cleanStem = stem.length > 0 ? stem : normalizedModel;
  return `${provider.toLowerCase()}:${cleanStem}`;
}

export class CatalogService {
  private readonly cacheTtlMs: number;
  private readonly waitForReadyTimeoutMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<CatalogSnapshot>>();
  private cacheGeneration = 0;
  private unsubscribeProvider: (() => void) | null = null;
  private subscribedApi: PaseoApi | null = null;

  constructor(options: CatalogServiceOptions = {}) {
    this.cacheTtlMs = options.cacheTtlMs ?? 15000;
    this.waitForReadyTimeoutMs = options.waitForReadyTimeoutMs ?? 3000;
    this.now = options.now ?? (() => Date.now());
  }

  ensureSubscribed(paseo: PaseoApi, onInvalidated?: () => void): void {
    if (this.subscribedApi === paseo && this.unsubscribeProvider) {
      return;
    }
    this.dispose();
    this.subscribedApi = paseo;
    try {
      this.unsubscribeProvider = paseo.providers.subscribe(() => {
        this.invalidateAll();
        onInvalidated?.();
      });
    } catch {
      this.unsubscribeProvider = null;
    }
  }

  invalidateAll(): void {
    this.cacheGeneration += 1;
    this.cache.clear();
    this.inflight.clear();
  }

  dispose(): void {
    if (this.unsubscribeProvider) {
      try {
        this.unsubscribeProvider();
      } catch {
        // Ignore cleanup errors
      }
      this.unsubscribeProvider = null;
    }
    this.subscribedApi = null;
    this.cache.clear();
  }

  async discover(
    paseo: PaseoApi,
    settings: OrchestratorSettings,
    cooldowns: readonly Cooldown[],
    options: { workspaceId?: string; forceRefresh?: boolean } = {},
  ): Promise<CatalogSnapshot> {
    const cacheKey = options.workspaceId ?? "__global__";
    const nowMs = this.now();

    if (!options.forceRefresh) {
      const cached = this.cache.get(cacheKey);
      if (cached && cached.expiresAtMs > nowMs) {
        return this.reapplyCooldowns(cached.snapshot, cooldowns, nowMs);
      }
      const existingInflight = this.inflight.get(cacheKey);
      if (existingInflight) {
        const snap = await existingInflight;
        return this.reapplyCooldowns(snap, cooldowns, this.now());
      }
    }

    const startGen = this.cacheGeneration;
    const run = this.discoverFresh(paseo, settings, cooldowns, options);
    this.inflight.set(cacheKey, run);
    try {
      const snapshot = await run;
      if (this.cacheGeneration === startGen) {
        this.cache.set(cacheKey, {
          expiresAtMs: this.now() + this.cacheTtlMs,
          snapshot,
        });
      }
      return snapshot;
    } finally {
      if (this.inflight.get(cacheKey) === run) {
        this.inflight.delete(cacheKey);
      }
    }
  }

  private reapplyCooldowns(
    snapshot: CatalogSnapshot,
    cooldowns: readonly Cooldown[],
    nowMs: number,
  ): CatalogSnapshot {
    return {
      ...snapshot,
      models: snapshot.models.map((m) => ({
        ...m,
        coolingDownUntil: getActiveCooldownForModel(m, cooldowns, nowMs),
      })),
    };
  }

  private async discoverFresh(
    paseo: PaseoApi,
    settings: OrchestratorSettings,
    cooldowns: readonly Cooldown[],
    options: { workspaceId?: string; forceRefresh?: boolean },
  ): Promise<CatalogSnapshot> {
    const nowMs = this.now();
    const observedAt = new Date(nowMs).toISOString();
    const warnings: string[] = [];

    const ws = await resolveWorkspaceInfo(paseo, options.workspaceId);

    if (options.forceRefresh) {
      try {
        await paseo.providers.refresh({ cwd: ws.cwd });
      } catch {
        warnings.push("Provider refresh failed; falling back to latest snapshot.");
      }
    } else {
      try {
        await paseo.providers.waitForReady({
          cwd: ws.cwd,
          timeoutMs: this.waitForReadyTimeoutMs,
        });
      } catch {
        // Proceed with best-effort snapshot
      }
    }

    const [snapshotRes, availableRes, usageCollection] = await Promise.all([
      paseo.providers.snapshot({ cwd: ws.cwd }).catch(() => ({ entries: [] })),
      paseo.providers.listAvailable().catch(() => ({ providers: [] })),
      fetchSanitizedUsage(paseo),
    ]);

    if (!usageCollection.available) {
      warnings.push("Usage reporting is unavailable on this host.");
    }

    const mappingsByKey = new Map<string, ModelMapping>();
    for (const mapping of settings.mappings) {
      mappingsByKey.set(canonicalModelKey(mapping.provider, mapping.model), mapping);
    }

    const poolsById = new Map<string, QuotaPool>();
    for (const pool of settings.pools) {
      poolsById.set(pool.id, pool);
    }

    const snapshotEntries = snapshotRes.entries ?? [];
    const availableProviders = availableRes.providers ?? [];

    // Collect every provider mentioned in snapshot OR available list
    const providerIds = new Set<string>();
    const snapshotByProvider = new Map<string, (typeof snapshotEntries)[number]>();
    const availabilityByProvider = new Map<string, boolean>();
    for (const entry of snapshotEntries) {
      providerIds.add(entry.provider);
      snapshotByProvider.set(entry.provider, entry);
    }
    for (const item of availableProviders) {
      providerIds.add(item.provider);
      availabilityByProvider.set(item.provider, item.available);
    }

    const sortedProviderIds = Array.from(providerIds).sort((a, b) =>
      a.localeCompare(b),
    );

    const discoveredProviders: DiscoveredProvider[] = [];
    const discoveredModels: DiscoveredModel[] = [];

    await Promise.all(
      sortedProviderIds.map(async (providerId) => {
        const snap = snapshotByProvider.get(providerId);
        const enabled = snap ? snap.enabled : true;
        const availableFlag = availabilityByProvider.get(providerId);
        const status = snap
          ? snap.status
          : availableFlag === false
            ? "unavailable"
            : "ready";

        let rawModels: AgentModelDefinition[] = [];
        let hasError = status === "error";
        let errorCode: string | null = hasError ? "provider_error" : null;

        const modes: ProviderMode[] = (snap?.modes ?? []).map((m) => ({
          id: m.id,
          label: m.label,
        }));

        if (enabled && status === "ready") {
          if (snap?.models && snap.models.length > 0) {
            rawModels = [...snap.models];
          } else {
            try {
              const listed = await paseo.providers.listModels(providerId, {
                cwd: ws.cwd,
              });
              if (listed.error) {
                hasError = true;
                errorCode = "model_list_error";
              }
              rawModels = [...(listed.models ?? [])];
            } catch (err) {
              hasError = true;
              errorCode = classifySanitizedErrorCode(err, "model_list_failed");
            }
          }
        }

        // Compute provider-level usage summary
        const providerUsage = resolveModelUsage(
          providerId,
          undefined,
          usageCollection,
          settings.thresholds,
          nowMs,
        );

        discoveredProviders.push({
          provider: providerId,
          enabled,
          status,
          modes,
          hasError,
          errorCode,
          usageStatus: providerUsage.usageStatus,
          usageWindowCount: providerUsage.windowCount,
        });

        if (!enabled || status !== "ready") {
          return;
        }

        const seenModelIds = new Set<string>();
        for (const raw of rawModels) {
          if (raw.isSelectable === false) continue;
          const modelId = raw.id.trim();
          if (!modelId || seenModelIds.has(modelId)) continue;
          seenModelIds.add(modelId);

          const key = canonicalModelKey(providerId, modelId);
          const mapping = mappingsByKey.get(key);
          const explicitPool = mapping?.pool ? poolsById.get(mapping.pool) : undefined;
          const measurement = resolveModelUsage(
            providerId,
            explicitPool,
            usageCollection,
            settings.thresholds,
            nowMs,
          );

          const thinkingOptions = (raw.thinkingOptions ?? []).map((opt) => ({
            id: opt.id,
            label: opt.label,
            ...(opt.isDefault !== undefined ? { isDefault: opt.isDefault } : {}),
          }));

          const defaultThinkingOptionId =
            raw.defaultThinkingOptionId ??
            thinkingOptions.find((o) => o.isDefault)?.id;

          const family = mapping?.family ?? inferModelFamily(providerId, modelId);
          const familySource = mapping?.family ? "configured" : "inferred";

          const baseModel: DiscoveredModel = {
            provider: providerId,
            model: modelId,
            label: raw.label?.trim() || modelId,
            aliases: Array.from(
              new Set((raw.aliases ?? []).map((a) => a.trim()).filter(Boolean)),
            ),
            isDefault: Boolean(raw.isDefault),
            legacy: Boolean(raw.legacy),
            thinkingOptions,
            ...(defaultThinkingOptionId ? { defaultThinkingOptionId } : {}),
            family,
            familySource,
            poolId: measurement.poolId,
            headroomPct: measurement.headroomPct,
            tier: measurement.tier,
            quotaConfidence: measurement.quotaConfidence,
            paceAdjustment: measurement.paceAdjustment,
            nearResetBonus: measurement.nearResetBonus,
            coolingDownUntil: null,
            requiresBillingReview: true,
          };

          baseModel.coolingDownUntil = getActiveCooldownForModel(
            baseModel,
            cooldowns,
            nowMs,
          );
          discoveredModels.push(baseModel);
        }
      }),
    );

    discoveredProviders.sort((a, b) => a.provider.localeCompare(b.provider));
    discoveredModels.sort((a, b) => {
      const p = a.provider.localeCompare(b.provider);
      return p !== 0 ? p : a.model.localeCompare(b.model);
    });

    return catalogSnapshotSchema.parse({
      observedAt,
      workspaceId: ws.workspaceId,
      providers: discoveredProviders,
      models: discoveredModels,
      usageAvailable: usageCollection.available,
      warnings,
    });
  }
}
