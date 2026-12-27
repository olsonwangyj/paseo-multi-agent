import type { PluginClientContext } from "@getpaseo/plugin/client";
import { councilPreviewRpc, councilStartRpc } from "../shared/rpc";
import { generateClientUuidV4 } from "./settings-controls";

export function registerSlashCommands(client: PluginClientContext): () => void {
  return client.addSlashCommand({
    name: "council",
    description: "Start a deterministic 3-round expert council",
    argumentHint: "<question>",
    context: "agent",
    async onSubmit({ args, agent, workspace, rpc, openScreen }) {
      const question = args.trim();
      // Never put user questions in screen URL params
      if (!question) {
        openScreen({
          screenId: "dashboard",
          params: { tab: "council", workspaceId: workspace.id },
        });
        return;
      }

      try {
        const preview = await rpc(councilPreviewRpc, {
          workspaceId: workspace.id,
        });
        if (!preview.enabled || !preview.ready || preview.requiresBillingApproval) {
          openScreen({
            screenId: "dashboard",
            params: { tab: "council", workspaceId: workspace.id },
          });
          return;
        }

        const started = await rpc(councilStartRpc, {
          requestId: generateClientUuidV4(),
          workspaceId: workspace.id,
          agentId: agent.id,
          question,
          billingApproved: false,
        });
        openScreen({
          screenId: "dashboard",
          params: {
            tab: "council",
            workspaceId: workspace.id,
            runId: started.runId,
          },
        });
      } catch {
        openScreen({
          screenId: "dashboard",
          params: { tab: "council", workspaceId: workspace.id },
        });
      }
    },
  });
}

export function registerCommandCenterItems(
  client: PluginClientContext,
): () => void {
  const stopDashboard = client.addCommandCenterItem({
    id: "open-orchestrator-kit",
    title: "Open Orchestrator Kit",
    icon: "Gauge",
    keywords: ["orchestrator", "quota", "routing", "council", "guardrails"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "dashboard" });
    },
  });

  const stopCouncil = client.addCommandCenterItem({
    id: "start-expert-council",
    title: "Start Expert Council",
    icon: "Users",
    keywords: ["council", "debate", "multi-model", "architecture"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({
        screenId: "dashboard",
        params: { tab: "council" },
      });
    },
  });

  return () => {
    stopCouncil();
    stopDashboard();
  };
}
