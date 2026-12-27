import {
  type PluginComposerPillItemProps,
  useRpc,
  useSubscription,
} from "@getpaseo/plugin/client";
import { ComposerPill } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { kitEventsSubscription, kitStatusRpc, type KitStatus } from "../shared/rpc";
import { formatMinutesUntil } from "./settings-controls";

function buildPillPresentation(status: KitStatus): {
  label: string;
  title: string;
} {
  const modelContext = status.quotaSummary.modelOrPool
    ? ` for ${status.quotaSummary.modelOrPool}`
    : "";

  if (status.activeCouncil) {
    const label = `Council ${status.activeCouncil.roundsCompleted}/3`;
    return {
      label,
      title: `Active Expert Council (${status.activeCouncil.status}). Open Orchestrator Kit dashboard.`,
    };
  }

  if (status.activeCooldowns.length > 0) {
    const sorted = [...status.activeCooldowns].sort(
      (a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt),
    );
    const soonest = sorted[0];
    const label = `Cooldown ${formatMinutesUntil(soonest.expiresAt)}`;
    return {
      label,
      title: `Active cooldown on ${soonest.key} (${soonest.reason}). Open Orchestrator Kit dashboard.`,
    };
  }

  if (status.guardSummary.enabled && status.guardSummary.recentAlertCount > 0) {
    const modeLabel =
      status.guardSummary.denyRuleCount > 0 ? "Guard deny" : "Guard audit";
    const alerts = status.guardSummary.recentAlertCount;
    return {
      label: `${modeLabel} · ${alerts} alert${alerts === 1 ? "" : "s"}`,
      title: `Guardrails active with ${alerts} recent alert(s). Quota ${status.quotaSummary.label}${modelContext}.`,
    };
  }

  const quotaPart = status.quotaSummary.label;
  if (status.guardSummary.enabled) {
    const guardPart =
      status.guardSummary.denyRuleCount > 0 ? "Guard deny" : "Guard audit";
    return {
      label: `${quotaPart} · ${guardPart}`,
      title: `${quotaPart}${modelContext} (confidence: ${status.quotaSummary.confidence}). Guardrails active.`,
    };
  }

  return {
    label: quotaPart,
    title: `${quotaPart}${modelContext} (confidence: ${status.quotaSummary.confidence}). Open Orchestrator Kit dashboard.`,
  };
}

export function OrchestratorComposerPill({
  workspaceId,
  agentId,
  openScreen,
}: PluginComposerPillItemProps) {
  const queryClient = useQueryClient();
  const getStatus = useRpc(kitStatusRpc);

  useSubscription(kitEventsSubscription, { workspaceId, agentId }, () => {
    void queryClient.invalidateQueries({
      queryKey: ["paseo-orchestrator-kit", "pill", workspaceId, agentId],
    });
  });

  const statusQuery = useQuery({
    queryKey: ["paseo-orchestrator-kit", "pill", workspaceId, agentId],
    queryFn: () => getStatus({ workspaceId, agentId }),
  });

  const status = statusQuery.data;
  if (!status || !status.showPill) {
    return null;
  }

  const { label, title } = buildPillPresentation(status);

  return (
    <ComposerPill
      icon="Gauge"
      label={label}
      title={title}
      onPress={() =>
        openScreen({
          screenId: "dashboard",
          params: { workspaceId },
        })
      }
    />
  );
}
