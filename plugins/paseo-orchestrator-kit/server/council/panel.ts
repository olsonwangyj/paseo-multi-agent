import crypto from "node:crypto";
import {
  COUNCIL_LIMITS,
  councilPreviewOutputSchema,
  type CouncilPreviewOutput,
  type PanelMember,
  type ProposalLabel,
} from "../../shared/council";
import {
  canonicalModelKey,
  type CatalogSnapshot,
  type Cooldown,
  type DiscoveredModel,
  type DiscoveredProvider,
  type QuotaTier,
} from "../../shared/models";
import type {
  ModelMapping,
  OrchestratorSettings,
} from "../../shared/settings";
import { getActiveCooldownForModel } from "../router/cooldowns";

const LABELS: readonly ProposalLabel[] = ["A", "B", "C"];

const TIER_RANK: Record<QuotaTier, number> = {
  abundant: 4,
  normal: 3,
  tight: 2,
  unknown: 1,
  exhausted: 0,
};

function compareAutoPanelCandidates(a: DiscoveredModel, b: DiscoveredModel): number {
  const tierDiff = TIER_RANK[b.tier] - TIER_RANK[a.tier];
  if (tierDiff !== 0) return tierDiff;
  const scoreA = (a.headroomPct ?? -1) + a.paceAdjustment;
  const scoreB = (b.headroomPct ?? -1) + b.paceAdjustment;
  if (scoreB !== scoreA) return scoreB - scoreA;
  if (b.nearResetBonus !== a.nearResetBonus) return b.nearResetBonus - a.nearResetBonus;
  if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
  if (a.legacy !== b.legacy) return a.legacy ? 1 : -1;
  const p = a.provider.localeCompare(b.provider);
  return p !== 0 ? p : a.model.localeCompare(b.model);
}

function resolveReadOnlyModeId(
  provider: DiscoveredProvider | undefined,
  mapping: ModelMapping | undefined,
): string | undefined {
  if (mapping?.councilModeId) {
    if (!provider || provider.modes.length === 0) {
      return mapping.councilModeId;
    }
    if (provider.modes.some((m) => m.id === mapping.councilModeId)) {
      return mapping.councilModeId;
    }
  }
  const modes = provider?.modes ?? [];
  const readonlyMode = modes.find((m) =>
    /(read[-_ ]?only|plan|ask|review|inspect)/i.test(`${m.id} ${m.label}`),
  );
  return readonlyMode?.id;
}

export function assignDeterministicLabels(
  runId: string,
  members: readonly Omit<PanelMember, "label">[],
): PanelMember[] {
  const indexed = members.map((member, originalIdx) => {
    const hash = crypto
      .createHash("sha256")
      .update(`${runId}:${canonicalModelKey(member.provider, member.model)}:${originalIdx}`)
      .digest("hex");
    return { member, originalIdx, hash };
  });

  const permuted = [...indexed].sort((a, b) => a.hash.localeCompare(b.hash));
  const labelByOriginalIdx = new Map<number, ProposalLabel>();
  permuted.forEach((entry, rank) => {
    labelByOriginalIdx.set(entry.originalIdx, LABELS[rank]);
  });

  return members.map((member, idx) => ({
    ...member,
    slot: idx,
    label: labelByOriginalIdx.get(idx) ?? LABELS[idx],
  }));
}

export function previewCouncilPanel(
  catalog: CatalogSnapshot,
  settings: OrchestratorSettings,
  cooldowns: readonly Cooldown[],
  nowMs: number,
  seedForLabels = "preview",
): CouncilPreviewOutput {
  const warnings: string[] = [];
  const enabled = settings.council.enabled;
  const panelConfig = settings.council.panel;

  const globalExcluded = new Set(
    settings.excluded.map((e) => canonicalModelKey(e.provider, e.model)),
  );
  const modelsByKey = new Map<string, DiscoveredModel>();
  for (const m of catalog.models) {
    modelsByKey.set(canonicalModelKey(m.provider, m.model), m);
  }
  const providersById = new Map<string, DiscoveredProvider>();
  for (const p of catalog.providers) {
    providersById.set(p.provider, p);
  }
  const mappingsByKey = new Map<string, ModelMapping>();
  for (const map of settings.mappings) {
    mappingsByKey.set(canonicalModelKey(map.provider, map.model), map);
  }

  const rawMembers: Array<Omit<PanelMember, "label">> = [];
  let diversityBasis: CouncilPreviewOutput["diversityBasis"] =
    panelConfig.mode === "manual" ? "manual" : "approximate";

  if (panelConfig.mode === "manual") {
    const seen = new Set<string>();
    for (const pick of panelConfig.members) {
      const key = canonicalModelKey(pick.provider, pick.model);
      if (seen.has(key)) {
        return councilPreviewOutputSchema.parse({
          enabled,
          ready: false,
          mode: "manual",
          diversityBasis: "manual",
          panel: [],
          requiresBillingApproval: false,
          warnings: ["Manual council panel contains duplicate models."],
          errorCode: "manual_panel_duplicate",
        });
      }
      seen.add(key);

      const discovered = modelsByKey.get(key);
      if (!discovered) {
        return councilPreviewOutputSchema.parse({
          enabled,
          ready: false,
          mode: "manual",
          diversityBasis: "manual",
          panel: [],
          requiresBillingApproval: false,
          warnings: [
            `Manual council member ${key} is currently unavailable. Update the manual panel or switch to automatic selection.`,
          ],
          errorCode: "manual_member_unavailable",
        });
      }
      if (globalExcluded.has(key)) {
        return councilPreviewOutputSchema.parse({
          enabled,
          ready: false,
          mode: "manual",
          diversityBasis: "manual",
          panel: [],
          requiresBillingApproval: false,
          warnings: [
            `Manual council member ${key} is globally excluded.`,
          ],
          errorCode: "manual_member_excluded",
        });
      }
      if (getActiveCooldownForModel(discovered, cooldowns, nowMs) !== null) {
        return councilPreviewOutputSchema.parse({
          enabled,
          ready: false,
          mode: "manual",
          diversityBasis: "manual",
          panel: [],
          requiresBillingApproval: false,
          warnings: [
            `Manual council member ${key} is currently cooling down.`,
          ],
          errorCode: "manual_member_cooling_down",
        });
      }
      if (discovered.tier === "exhausted") {
        return councilPreviewOutputSchema.parse({
          enabled,
          ready: false,
          mode: "manual",
          diversityBasis: "manual",
          panel: [],
          requiresBillingApproval: false,
          warnings: [
            `Manual council member ${key} has exhausted quota.`,
          ],
          errorCode: "manual_member_exhausted",
        });
      }
      if (
        pick.thinkingOptionId !== undefined &&
        !discovered.thinkingOptions.some((o) => o.id === pick.thinkingOptionId)
      ) {
        return councilPreviewOutputSchema.parse({
          enabled,
          ready: false,
          mode: "manual",
          diversityBasis: "manual",
          panel: [],
          requiresBillingApproval: false,
          warnings: [
            `Manual council member ${key} does not support thinking option '${pick.thinkingOptionId}'.`,
          ],
          errorCode: "manual_member_invalid_thinking",
        });
      }

      const modeId = resolveReadOnlyModeId(
        providersById.get(discovered.provider),
        mappingsByKey.get(key),
      );
      if (settings.council.strictReadOnly && !modeId) {
        return councilPreviewOutputSchema.parse({
          enabled,
          ready: false,
          mode: "manual",
          diversityBasis: "manual",
          panel: [],
          requiresBillingApproval: false,
          warnings: [
            `Strict read-only mode is enabled, but provider '${discovered.provider}' has no configured or detected read-only mode.`,
          ],
          errorCode: "strict_readonly_unsupported",
        });
      }

      rawMembers.push({
        slot: rawMembers.length,
        provider: discovered.provider,
        model: discovered.model,
        ...(pick.thinkingOptionId ?? discovered.defaultThinkingOptionId
          ? { thinkingOptionId: pick.thinkingOptionId ?? discovered.defaultThinkingOptionId }
          : {}),
        ...(modeId ? { modeId } : {}),
        family: discovered.family,
        familySource: discovered.familySource,
        tier: discovered.tier,
        headroomPct: discovered.headroomPct,
        quotaConfidence: discovered.quotaConfidence,
        requiresBillingReview: discovered.requiresBillingReview,
      });
    }
  } else {
    // Automatic mode: reuse discovery & quota independently of router toggle
    const eligible = catalog.models
      .filter((m) => {
        const key = canonicalModelKey(m.provider, m.model);
        if (globalExcluded.has(key)) return false;
        if (m.tier === "exhausted") return false;
        if (getActiveCooldownForModel(m, cooldowns, nowMs) !== null) return false;
        if (settings.council.strictReadOnly) {
          const modeId = resolveReadOnlyModeId(
            providersById.get(m.provider),
            mappingsByKey.get(key),
          );
          if (!modeId) return false;
        }
        return true;
      })
      .sort(compareAutoPanelCandidates);

    const chosen: DiscoveredModel[] = [];
    const usedFamilies = new Set<string>();
    const usedProviders = new Set<string>();
    const usedPools = new Set<string>();

    const pickNext = (
      distinctFamily: boolean,
      distinctProvider: boolean,
      distinctPool: boolean,
    ): DiscoveredModel | null => {
      for (const candidate of eligible) {
        const key = canonicalModelKey(candidate.provider, candidate.model);
        if (chosen.some((c) => canonicalModelKey(c.provider, c.model) === key)) {
          continue;
        }
        if (distinctFamily && usedFamilies.has(candidate.family)) continue;
        if (distinctProvider && usedProviders.has(candidate.provider)) continue;
        if (distinctPool && candidate.poolId && usedPools.has(candidate.poolId)) {
          continue;
        }
        return candidate;
      }
      return null;
    };

    while (chosen.length < COUNCIL_LIMITS.maxParticipants) {
      const next =
        pickNext(true, true, true) ??
        pickNext(true, true, false) ??
        pickNext(true, false, false);
      if (!next) break;
      chosen.push(next);
      usedFamilies.add(next.family);
      usedProviders.add(next.provider);
      if (next.poolId) usedPools.add(next.poolId);
    }

    if (chosen.length < COUNCIL_LIMITS.minParticipants) {
      return councilPreviewOutputSchema.parse({
        enabled,
        ready: false,
        mode: "auto",
        diversityBasis: "approximate",
        panel: [],
        requiresBillingApproval: false,
        warnings: [
          "At least two eligible models from distinct families are required for an automatic expert council.",
        ],
        errorCode: "insufficient_participants",
      });
    }

    const allConfigured = chosen.every((c) => c.familySource === "configured");
    diversityBasis = allConfigured ? "configured" : "approximate";
    if (!allConfigured) {
      warnings.push(
        "Model family diversity is inferred approximately from provider and model IDs.",
      );
    }
    if (chosen.length === 2) {
      warnings.push("Proceeding with two eligible council participants.");
    }

    for (const model of chosen) {
      const key = canonicalModelKey(model.provider, model.model);
      const modeId = resolveReadOnlyModeId(
        providersById.get(model.provider),
        mappingsByKey.get(key),
      );
      rawMembers.push({
        slot: rawMembers.length,
        provider: model.provider,
        model: model.model,
        ...(model.defaultThinkingOptionId
          ? { thinkingOptionId: model.defaultThinkingOptionId }
          : {}),
        ...(modeId ? { modeId } : {}),
        family: model.family,
        familySource: model.familySource,
        tier: model.tier,
        headroomPct: model.headroomPct,
        quotaConfidence: model.quotaConfidence,
        requiresBillingReview: model.requiresBillingReview,
      });
    }
  }

  const labeledPanel = assignDeterministicLabels(seedForLabels, rawMembers);
  const requiresBillingApproval =
    !settings.council.preapprovedBilling &&
    labeledPanel.some((m) => m.requiresBillingReview);
  if (requiresBillingApproval) {
    warnings.push(
      "Billing classification is not verified by Paseo; review selected models before dispatch.",
    );
  }

  return councilPreviewOutputSchema.parse({
    enabled,
    ready: true,
    mode: panelConfig.mode,
    diversityBasis,
    panel: labeledPanel,
    requiresBillingApproval,
    warnings,
    errorCode: null,
  });
}
