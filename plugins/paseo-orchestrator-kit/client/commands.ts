import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  councilDraftCreateRpc,
  councilPreviewRpc,
  councilStartRpc,
} from "../shared/rpc";

function generateSlashRequestId(): string {
  const bytes = new Uint8Array(16);
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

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

        // Direct start when council is enabled, ready, and billing is pre-approved
        if (preview.enabled && preview.ready && !preview.requiresBillingApproval) {
          const started = await rpc(councilStartRpc, {
            requestId: generateSlashRequestId(),
            workspaceId: workspace.id,
            agentId: agent.id,
            question,
            billingApproved: true,
          });
          openScreen({
            screenId: "dashboard",
            params: {
              tab: "council",
              workspaceId: workspace.id,
              runId: started.runId,
            },
          });
          return;
        }

        // Otherwise stage an in-memory draft on the server so question + triggering agentId are preserved
        const { draftId } = await rpc(councilDraftCreateRpc, {
          workspaceId: workspace.id,
          agentId: agent.id,
          question,
        });
        openScreen({
          screenId: "dashboard",
          params: {
            tab: "council",
            workspaceId: workspace.id,
            draftId,
          },
        });
      } catch {
        // Best-effort draft staging even if preview failed
        try {
          const { draftId } = await rpc(councilDraftCreateRpc, {
            workspaceId: workspace.id,
            agentId: agent.id,
            question,
          });
          openScreen({
            screenId: "dashboard",
            params: {
              tab: "council",
              workspaceId: workspace.id,
              draftId,
            },
          });
        } catch {
          openScreen({
            screenId: "dashboard",
            params: { tab: "council", workspaceId: workspace.id },
          });
        }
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
