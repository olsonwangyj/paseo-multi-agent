import type { PaseoApi } from "@getpaseo/client";
import type { QuotaConfidence, QuotaTier } from "../../shared/models";
import type { QuotaPool, QuotaThresholds } from "../../shared/settings";
import {
  evaluateUsageWindows,
  type HeadroomEvaluation,
  type RawUsageWindow,
} from "./headroom";

export interface SanitizedProviderUsageEntry {
  providerId: string;
  status: "available" | "unavailable" | "error";
  windows: RawUsageWindow[];
}

export interface UsageCollection {
  available: boolean;
  entriesBySourceId: Map<string, SanitizedProviderUsageEntry[]>;
}

export async function fetchSanitizedUsage(paseo: PaseoApi): Promise<UsageCollection> {
  try {
    const result = await paseo.providers.listUsage();
    const entriesBySourceId = new Map<string, SanitizedProviderUsageEntry[]>();

    for (const provider of result.providers ?? []) {
      // Never retain displayName, planLabel, or raw provider error strings.
      const entry: SanitizedProviderUsageEntry = {
        providerId: provider.providerId,
        status: provider.status,
        windows: (provider.windows ?? []).map((w) => ({
          id: w.id,
          label: w.label,
          usedPct: w.usedPct ?? null,
          remainingPct: w.remainingPct ?? null,
          resetsAt: w.resetsAt ?? null,
          durationSeconds: w.durationSeconds,
        })),
      };
      const existing = entriesBySourceId.get(provider.providerId) ?? [];
      existing.push(entry);
      entriesBySourceId.set(provider.providerId, existing);
    }

    return {
      available: true,
      entriesBySourceId,
    };
  } catch {
    return {
      available: false,
      entriesBySourceId: new Map(),
    };
  }
}

export interface ResolvedQuotaMeasurement {
  poolId: string | null;
  headroomPct: number | null;
  tier: QuotaTier;
  quotaConfidence: QuotaConfidence;
  paceAdjustment: number;
  nearResetBonus: number;
  usageStatus: "available" | "unavailable" | "error" | "ambiguous" | "disabled";
  windowCount: number;
}

function unknownMeasurement(
  poolId: string | null,
  quotaConfidence: QuotaConfidence,
  usageStatus: ResolvedQuotaMeasurement["usageStatus"],
): ResolvedQuotaMeasurement {
  return {
    poolId,
    headroomPct: null,
    tier: "unknown",
    quotaConfidence,
    paceAdjustment: 0,
    nearResetBonus: 0,
    usageStatus,
    windowCount: 0,
  };
}

export function resolveModelUsage(
  providerId: string,
  explicitPool: QuotaPool | undefined,
  usage: UsageCollection,
  thresholds: QuotaThresholds,
  nowMs: number,
): ResolvedQuotaMeasurement {
  const poolId = explicitPool ? explicitPool.id : null;
  const sourceId = explicitPool ? explicitPool.sourceId : providerId;

  if (!usage.available) {
    return unknownMeasurement(poolId, "unknown", "disabled");
  }

  const entries = usage.entriesBySourceId.get(sourceId) ?? [];
  if (entries.length === 0) {
    return unknownMeasurement(poolId, "unknown", "unavailable");
  }

  // Multiple accounts/sources sharing one providerId cannot be mapped unambiguously.
  if (entries.length > 1) {
    return unknownMeasurement(poolId, "ambiguous", "ambiguous");
  }

  const [entry] = entries;
  if (entry.status === "error") {
    return unknownMeasurement(poolId, "unknown", "error");
  }
  if (entry.status === "unavailable") {
    return unknownMeasurement(poolId, "unknown", "unavailable");
  }

  const windows =
    explicitPool && explicitPool.windows.length > 0
      ? entry.windows.filter((w) => explicitPool.windows.includes(w.id))
      : entry.windows;

  const evaluation: HeadroomEvaluation = evaluateUsageWindows(
    windows,
    thresholds,
    nowMs,
  );

  return {
    poolId: poolId ?? sourceId,
    headroomPct: evaluation.headroomPct,
    tier: evaluation.tier,
    quotaConfidence: evaluation.confidence,
    paceAdjustment: evaluation.paceAdjustment,
    nearResetBonus: evaluation.nearResetBonus,
    usageStatus: "available",
    windowCount: windows.length,
  };
}
