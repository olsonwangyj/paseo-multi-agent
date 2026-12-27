import type {
  QuotaConfidence,
  QuotaTier,
  SanitizedUsageWindow,
} from "../../shared/models";
import type { QuotaThresholds } from "../../shared/settings";

export interface RawUsageWindow {
  id: string;
  label: string;
  usedPct?: number | null;
  remainingPct?: number | null;
  resetsAt?: string | null;
  durationSeconds?: number;
}

export interface HeadroomEvaluation {
  headroomPct: number | null;
  tier: QuotaTier;
  confidence: QuotaConfidence;
  paceAdjustment: number;
  nearResetBonus: number;
  windows: SanitizedUsageWindow[];
}

function isValidPct(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

function parseIsoMs(value: unknown): number | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function extractWindowRemainingPct(window: RawUsageWindow): number | null {
  if (isValidPct(window.remainingPct)) {
    return Number(window.remainingPct.toFixed(2));
  }
  if (isValidPct(window.usedPct)) {
    const remaining = Math.max(0, Math.min(100, 100 - window.usedPct));
    return Number(remaining.toFixed(2));
  }
  return null;
}

export function classifyHeadroomTier(
  headroomPct: number | null,
  thresholds: QuotaThresholds,
): QuotaTier {
  if (headroomPct === null || !Number.isFinite(headroomPct)) {
    return "unknown";
  }
  if (headroomPct < thresholds.exhausted) {
    return "exhausted";
  }
  if (headroomPct < thresholds.conserve) {
    return "tight";
  }
  if (headroomPct < thresholds.abundant) {
    return "normal";
  }
  return "abundant";
}

const SHORT_WINDOW_MAX_SECONDS = 8 * 3600;
const LONG_WINDOW_MIN_SECONDS = 24 * 3600;
const NEAR_RESET_HORIZON_MS = 2 * 3600 * 1000;

export function evaluateUsageWindows(
  rawWindows: readonly RawUsageWindow[],
  thresholds: QuotaThresholds,
  nowMs: number,
): HeadroomEvaluation {
  if (rawWindows.length === 0) {
    return {
      headroomPct: null,
      tier: "unknown",
      confidence: "unknown",
      paceAdjustment: 0,
      nearResetBonus: 0,
      windows: [],
    };
  }

  const sanitized: SanitizedUsageWindow[] = [];
  const validRemainings: number[] = [];

  for (const w of rawWindows) {
    const remainingPct = extractWindowRemainingPct(w);
    const resetMs = parseIsoMs(w.resetsAt);
    const durationSeconds =
      typeof w.durationSeconds === "number" &&
      Number.isFinite(w.durationSeconds) &&
      w.durationSeconds > 0
        ? w.durationSeconds
        : null;

    sanitized.push({
      id: w.id,
      label: w.label,
      remainingPct,
      resetsAt: resetMs !== null ? new Date(resetMs).toISOString() : null,
      durationSeconds,
    });

    if (remainingPct !== null) {
      validRemainings.push(remainingPct);
    }
  }

  if (validRemainings.length === 0) {
    return {
      headroomPct: null,
      tier: "unknown",
      confidence: "unknown",
      paceAdjustment: 0,
      nearResetBonus: 0,
      windows: sanitized,
    };
  }

  const headroomPct = Math.min(...validRemainings);
  const tier = classifyHeadroomTier(headroomPct, thresholds);
  const confidence: QuotaConfidence =
    validRemainings.length === rawWindows.length ? "measured" : "partial";

  // Long-window pace check: bounded adjustment in [-5, +5]
  let paceAdjustment = 0;
  let longWindowHealthy = true;
  let hasLongWindow = false;

  for (const w of sanitized) {
    if (
      w.durationSeconds !== null &&
      w.durationSeconds >= LONG_WINDOW_MIN_SECONDS &&
      w.remainingPct !== null
    ) {
      hasLongWindow = true;
      if (w.remainingPct < thresholds.conserve) {
        longWindowHealthy = false;
      }
      if (w.resetsAt !== null) {
        const resetMs = Date.parse(w.resetsAt);
        const durationMs = w.durationSeconds * 1000;
        const remainingTimeMs = resetMs - nowMs;
        if (remainingTimeMs > 0 && remainingTimeMs <= durationMs) {
          const elapsedPct = ((durationMs - remainingTimeMs) / durationMs) * 100;
          const usedPct = 100 - w.remainingPct;
          // Positive if spending slower than wall-clock elapsed time, negative if burning faster
          const delta = elapsedPct - usedPct;
          const clamped = Math.max(-5, Math.min(5, delta / 10));
          paceAdjustment = Math.min(paceAdjustment, Number(clamped.toFixed(2)));
        }
      }
    }
  }

  // Near-reset preference: short healthy window resetting within 2h while long window is healthy
  let nearResetBonus = 0;
  if (tier !== "exhausted" && (!hasLongWindow || longWindowHealthy)) {
    for (const w of sanitized) {
      if (
        w.durationSeconds !== null &&
        w.durationSeconds <= SHORT_WINDOW_MAX_SECONDS &&
        w.remainingPct !== null &&
        w.remainingPct >= thresholds.conserve &&
        w.resetsAt !== null
      ) {
        const msUntilReset = Date.parse(w.resetsAt) - nowMs;
        if (msUntilReset > 0 && msUntilReset <= NEAR_RESET_HORIZON_MS) {
          const proximity = 1 - msUntilReset / NEAR_RESET_HORIZON_MS;
          nearResetBonus = Math.max(
            nearResetBonus,
            Number((1 + proximity * 4).toFixed(2)),
          );
        }
      }
    }
  }

  return {
    headroomPct,
    tier,
    confidence,
    paceAdjustment,
    nearResetBonus,
    windows: sanitized,
  };
}
