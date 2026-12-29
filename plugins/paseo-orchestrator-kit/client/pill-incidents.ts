import type { GuardOutcome } from "../shared/guardrails";
import type { KitStatus } from "../shared/rpc";
import { formatMinutesUntil } from "./utils";

export interface PillIncident {
  /** Identity used for dismissal; a new key alerts again. */
  key: string;
  icon: "Users" | "ShieldAlert" | "Clock" | "Gauge";
  label: string;
  title: string;
  params: Record<string, string>;
}

export function workspaceScope(workspaceId: string | undefined): string {
  return workspaceId ?? "global";
}

function isEscalated(outcome: GuardOutcome | null): boolean {
  return outcome === "allowed-before-denial" || outcome === "response-failed";
}

/** Every active incident, highest priority first. */
export function listPillIncidents(
  status: KitStatus,
  workspaceId: string | undefined,
  nowMs = Date.now(),
): PillIncident[] {
  const incidents: PillIncident[] = [];
  const base: Record<string, string> = workspaceId ? { workspaceId } : {};
  const { activeCouncil, guardSummary, quotaSummary } = status;

  if (activeCouncil) {
    incidents.push({
      key: `council:${activeCouncil.runId}`,
      icon: "Users",
      label: `Council ${activeCouncil.roundsCompleted}/3`,
      title: "Expert Council running",
      params: { ...base, tab: "council", runId: activeCouncil.runId },
    });
  }

  if (
    guardSummary.enabled &&
    guardSummary.recentAlertCount > 0 &&
    guardSummary.latestAlertId
  ) {
    const outcome = guardSummary.latestAlertOutcome;
    incidents.push({
      key: `guard:${guardSummary.latestAlertId}:${isEscalated(outcome) ? outcome : "base"}`,
      icon: "ShieldAlert",
      label: `Guard ${guardSummary.recentAlertCount}`,
      title: "Guardrail events in the last 24h",
      params: { ...base, tab: "audit" },
    });
  }

  const cooldowns = status.activeCooldowns
    .filter((cd) => Date.parse(cd.expiresAt) > nowMs)
    .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
  for (const cd of cooldowns) {
    incidents.push({
      key: `cooldown:${cd.scope}:${cd.key}:${cd.startedAt}`,
      icon: "Clock",
      label: `Cooldown ${formatMinutesUntil(cd.expiresAt, nowMs)}`,
      title: `${cd.key} is cooling down`,
      params: { ...base, tab: "routing" },
    });
  }

  const { tier, headroomPct, modelOrPool } = quotaSummary;
  if (status.modules.routerEnabled && (tier === "tight" || tier === "exhausted")) {
    incidents.push({
      key: `quota:${workspaceScope(workspaceId)}:${modelOrPool ?? "all"}:${tier}`,
      icon: "Gauge",
      label:
        tier === "exhausted"
          ? "Quota 0%"
          : headroomPct !== null
            ? `Quota ${Math.round(headroomPct)}%`
            : "Quota tight",
      title: modelOrPool ? `Low quota on ${modelOrPool}` : "All models are out of quota",
      params: { ...base, tab: "routing" },
    });
  }

  return incidents;
}
