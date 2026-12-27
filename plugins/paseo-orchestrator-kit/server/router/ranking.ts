import {
  canonicalModelKey,
  type CatalogSnapshot,
  type Cooldown,
  type DiscoveredModel,
  type ModelRef,
  type QuotaTier,
} from "../../shared/models";
import {
  routeResultSchema,
  type RankedModel,
  type RouteResult,
  type SkippedModel,
} from "../../shared/routing";
import {
  resolveRoleImportance,
  type MinTier,
  type OrchestratorSettings,
  type RoleConfig,
} from "../../shared/settings";
import { getActiveCooldownForModel } from "./cooldowns";

const TIER_RANK: Record<QuotaTier, number> = {
  abundant: 4,
  normal: 3,
  tight: 2,
  unknown: 1,
  exhausted: 0,
};

const MIN_TIER_RANK: Record<MinTier, number> = {
  tight: 2,
  normal: 3,
  abundant: 4,
};

function meetsMinTier(tier: QuotaTier, minTier: MinTier | undefined): boolean {
  if (!minTier) return true;
  // Unknown never satisfies an explicit minimum measured tier
  if (tier === "unknown" || tier === "exhausted") return false;
  return TIER_RANK[tier] >= MIN_TIER_RANK[minTier];
}

function compareAutomaticCandidates(a: DiscoveredModel, b: DiscoveredModel): number {
  // 1. Reliable eligible quota tier
  const tierDiff = TIER_RANK[b.tier] - TIER_RANK[a.tier];
  if (tierDiff !== 0) return tierDiff;

  // 2. Greater usable headroom (with bounded pace adjustment inside same tier)
  const scoreA = (a.headroomPct ?? -1) + a.paceAdjustment;
  const scoreB = (b.headroomPct ?? -1) + b.paceAdjustment;
  if (scoreB !== scoreA) return scoreB - scoreA;

  // 3. Healthy near-reset preference
  if (b.nearResetBonus !== a.nearResetBonus) {
    return b.nearResetBonus - a.nearResetBonus;
  }

  // 4. Current provider/model default preference
  if (a.isDefault !== b.isDefault) {
    return a.isDefault ? -1 : 1;
  }

  // 5. Non-legacy preference
  if (a.legacy !== b.legacy) {
    return a.legacy ? 1 : -1;
  }

  // 6. Stable provider ID and model ID ordering
  const providerCmp = a.provider.localeCompare(b.provider);
  if (providerCmp !== 0) return providerCmp;
  return a.model.localeCompare(b.model);
}

function toRankedModel(
  model: DiscoveredModel,
  source: "pinned" | "automatic",
  thinkingOptionId?: string,
): RankedModel {
  return {
    provider: model.provider,
    model: model.model,
    ...(thinkingOptionId !== undefined ? { thinkingOptionId } : {}),
    family: model.family,
    tier: model.tier,
    headroomPct: model.headroomPct,
    quotaConfidence: model.quotaConfidence,
    source,
    requiresBillingReview: model.requiresBillingReview,
  };
}

function selectDiverseCouncilSuggestions(
  eligible: readonly RankedModel[],
  modelsByKey: ReadonlyMap<string, DiscoveredModel>,
): RankedModel[] {
  const chosen: RankedModel[] = [];
  const usedFamilies = new Set<string>();
  const usedProviders = new Set<string>();
  const usedPools = new Set<string>();

  const pickBestRemaining = (
    requireNewFamily: boolean,
    requireNewProvider: boolean,
    requireNewPool: boolean,
  ): RankedModel | null => {
    for (const candidate of eligible) {
      const key = canonicalModelKey(candidate.provider, candidate.model);
      if (chosen.some((c) => canonicalModelKey(c.provider, c.model) === key)) {
        continue;
      }
      if (requireNewFamily && usedFamilies.has(candidate.family)) continue;
      if (requireNewProvider && usedProviders.has(candidate.provider)) continue;
      const discovered = modelsByKey.get(key);
      const poolId = discovered?.poolId ?? null;
      if (requireNewPool && poolId !== null && usedPools.has(poolId)) continue;
      return candidate;
    }
    return null;
  };

  while (chosen.length < 3) {
    const next =
      pickBestRemaining(true, true, true) ??
      pickBestRemaining(true, true, false) ??
      pickBestRemaining(true, false, false);
    if (!next) break;
    chosen.push(next);
    usedFamilies.add(next.family);
    usedProviders.add(next.provider);
    const poolId =
      modelsByKey.get(canonicalModelKey(next.provider, next.model))?.poolId ?? null;
    if (poolId) usedPools.add(poolId);
  }

  return chosen;
}

export interface RouteOptions {
  role: string;
  excluded?: readonly ModelRef[];
  enforceRouterEnabled?: boolean;
}

export function routeForRole(
  catalog: CatalogSnapshot,
  settings: OrchestratorSettings,
  cooldowns: readonly Cooldown[],
  options: RouteOptions,
  nowMs: number,
): RouteResult {
  const observedAt = catalog.observedAt;
  const importance = resolveRoleImportance(options.role, settings.roles);

  if (options.enforceRouterEnabled && !settings.router.enabled) {
    return routeResultSchema.parse({
      status: "disabled",
      role: options.role,
      importance: importance ?? "custom",
      pick: null,
      fallback: null,
      skipped: [],
      observedAt,
    });
  }

  if (!importance) {
    return routeResultSchema.parse({
      status: "unknown-role",
      role: options.role,
      importance: "custom",
      pick: null,
      fallback: null,
      skipped: [],
      observedAt,
    });
  }

  const roleConfig: RoleConfig | undefined = settings.roles.find(
    (r) => r.id === options.role,
  );

  const globalExcluded = new Set(
    settings.excluded.map((e) => canonicalModelKey(e.provider, e.model)),
  );
  const roleExcluded = new Set(
    (roleConfig?.excluded ?? []).map((e) => canonicalModelKey(e.provider, e.model)),
  );
  const callExcluded = new Set(
    (options.excluded ?? []).map((e) => canonicalModelKey(e.provider, e.model)),
  );

  const pinsByKey = new Map(
    (roleConfig?.pins ?? []).map((pin) => [
      canonicalModelKey(pin.provider, pin.model),
      pin,
    ] as const),
  );

  const modelsByKey = new Map<string, DiscoveredModel>();
  for (const m of catalog.models) {
    modelsByKey.set(canonicalModelKey(m.provider, m.model), m);
  }

  const skipped: SkippedModel[] = [];
  const eligibleMap = new Map<string, DiscoveredModel>();

  for (const model of modelsByKey.values()) {
    const key = canonicalModelKey(model.provider, model.model);
    if (globalExcluded.has(key)) {
      skipped.push({
        provider: model.provider,
        model: model.model,
        reasonCode: "excluded_global",
      });
      continue;
    }
    if (roleExcluded.has(key)) {
      skipped.push({
        provider: model.provider,
        model: model.model,
        reasonCode: "excluded_role",
      });
      continue;
    }
    if (callExcluded.has(key)) {
      skipped.push({
        provider: model.provider,
        model: model.model,
        reasonCode: "excluded_request",
      });
      continue;
    }

    const coolingUntil = getActiveCooldownForModel(model, cooldowns, nowMs);
    if (coolingUntil !== null) {
      skipped.push({
        provider: model.provider,
        model: model.model,
        reasonCode: "cooldown_active",
      });
      continue;
    }

    if (model.tier === "exhausted") {
      skipped.push({
        provider: model.provider,
        model: model.model,
        reasonCode: "quota_exhausted",
      });
      continue;
    }

    const effectiveMinTier =
      pinsByKey.get(key)?.minTier ?? roleConfig?.minTier;

    if (!meetsMinTier(model.tier, effectiveMinTier)) {
      skipped.push({
        provider: model.provider,
        model: model.model,
        reasonCode: "below_min_tier",
      });
      continue;
    }

    eligibleMap.set(key, model);
  }

  const ranked: RankedModel[] = [];
  const chosenKeys = new Set<string>();

  // 1. Evaluate pinned candidates in configured order
  for (const pin of roleConfig?.pins ?? []) {
    const key = canonicalModelKey(pin.provider, pin.model);
    const discovered = modelsByKey.get(key);

    if (!discovered) {
      skipped.push({
        provider: pin.provider,
        model: pin.model,
        reasonCode: "pinned_unavailable",
      });
      continue;
    }

    if (!eligibleMap.has(key)) {
      // Already skipped above (global exclusion, cooldown, exhausted, or minTier)
      continue;
    }

    if (pin.thinkingOptionId !== undefined) {
      const supported = discovered.thinkingOptions.some(
        (opt) => opt.id === pin.thinkingOptionId,
      );
      if (!supported) {
        skipped.push({
          provider: pin.provider,
          model: pin.model,
          reasonCode: "invalid_thinking_option",
        });
        continue;
      }
    }

    const effectiveThinking =
      pin.thinkingOptionId ?? discovered.defaultThinkingOptionId;
    ranked.push(toRankedModel(discovered, "pinned", effectiveThinking));
    chosenKeys.add(key);
  }

  // 2. Append remaining eligible candidates in deterministic automatic order
  const automaticCandidates = Array.from(eligibleMap.values())
    .filter(
      (m) =>
        !chosenKeys.has(canonicalModelKey(m.provider, m.model)) &&
        meetsMinTier(m.tier, roleConfig?.minTier),
    )
    .sort(compareAutomaticCandidates);

  for (const candidate of automaticCandidates) {
    ranked.push(
      toRankedModel(candidate, "automatic", candidate.defaultThinkingOptionId),
    );
  }

  if (options.role === "council") {
    const panel = selectDiverseCouncilSuggestions(ranked, modelsByKey);
    if (panel.length === 0) {
      return routeResultSchema.parse({
        status: "no-eligible-model",
        role: options.role,
        importance,
        pick: null,
        fallback: null,
        panel: [],
        skipped,
        observedAt,
      });
    }
    return routeResultSchema.parse({
      status: "selected",
      role: options.role,
      importance,
      pick: panel[0] ?? null,
      fallback: panel[1] ?? null,
      panel,
      skipped,
      observedAt,
    });
  }

  if (ranked.length === 0) {
    return routeResultSchema.parse({
      status: "no-eligible-model",
      role: options.role,
      importance,
      pick: null,
      fallback: null,
      skipped,
      observedAt,
    });
  }

  const pick = ranked[0];
  const pickKey = canonicalModelKey(pick.provider, pick.model);
  const fallback =
    ranked.find((c) => canonicalModelKey(c.provider, c.model) !== pickKey) ?? null;

  return routeResultSchema.parse({
    status: "selected",
    role: options.role,
    importance,
    pick,
    fallback,
    skipped,
    observedAt,
  });
}
