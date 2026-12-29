import type { PluginClientContext } from "@getpaseo/plugin/client";
import { canonicalModelKey } from "../shared/models";
import {
  councilDraftCreateRpc,
  councilPreviewRpc,
  councilStartRpc,
} from "../shared/rpc";
import { generateClientUuidV4 } from "./utils";

export function registerSlashCommands(client: PluginClientContext): () => void {
  return client.addSlashCommand({
    name: "council",
    description: "Start an expert council",
    argumentHint: "<question>",
    context: "agent",
    async onSubmit({ args, agent, workspace, rpc, openScreen }) {
      // Screen params travel in the URL, so the question must never be one of them
      const openCouncil = (params: Record<string, string> = {}) =>
        openScreen({
          screenId: "dashboard",
          params: { tab: "council", workspaceId: workspace.id, ...params },
        });

      const question = args.trim();
      if (!question) {
        openCouncil();
        return;
      }

      let runId: string | null = null;
      try {
        const preview = await rpc(councilPreviewRpc, { workspaceId: workspace.id });
        if (preview.enabled && preview.ready && !preview.requiresBillingApproval) {
          // The user approved nothing here, so the server must still find pre-approval
          // in effect and the same panel; otherwise fall back to a draft for review.
          const started = await rpc(councilStartRpc, {
            requestId: generateClientUuidV4(),
            workspaceId: workspace.id,
            agentId: agent.id,
            question,
            billingApproved: false,
            expectedPanelKeys: preview.panel.map((m) =>
              canonicalModelKey(m.provider, m.model),
            ),
          });
          runId = started.runId;
        }
      } catch {
        // Stage a draft below
      }
      if (runId) {
        openCouncil({ runId });
        return;
      }

      let draftId: string | null = null;
      try {
        const draft = await rpc(councilDraftCreateRpc, {
          workspaceId: workspace.id,
          agentId: agent.id,
          question,
        });
        draftId = draft.draftId;
      } catch {
        // Open an empty form
      }
      openCouncil(draftId ? { draftId } : {});
    },
  });
}

export function registerCommandCenterItems(
  client: PluginClientContext,
): () => void {
  return client.addCommandCenterItem({
    id: "open-orchestrator-kit",
    title: "Open Orchestrator Kit",
    icon: "Gauge",
    keywords: ["orchestrator", "quota", "routing", "council", "guardrails"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "dashboard" });
    },
  });
}
