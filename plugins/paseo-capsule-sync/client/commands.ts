import type { PluginClientContext } from "@getpaseo/plugin/client";
import { captureNowRpc } from "../shared/rpc";
import { hostIdSchema } from "../shared/schemas";

export function registerSlashCommands(client: PluginClientContext): () => void {
  const stopResume = client.addSlashCommand({
    name: "resume",
    description: "Open Capsule Sync to continue a conversation in a fresh worktree",
    argumentHint: "[host-id]",
    context: "workspace",
    onSubmit({ args, openScreen }) {
      const host = hostIdSchema.safeParse(args);
      openScreen({ screenId: "resume", params: host.success ? { host: host.data } : {} });
    },
  });

  // Capture is automatic; this covers file systems whose watcher misses changes. It has no UI, so
  // a refusal is thrown for Paseo to report.
  const stopCapture = client.addSlashCommand({
    name: "capture",
    description: "Capture this conversation for Capsule Sync now",
    argumentHint: "",
    context: "agent",
    async onSubmit({ agent, rpc }) {
      if (agent.background || agent.parentAgentId) {
        throw new Error("Only top-level agents can be captured.");
      }
      const result = await rpc(captureNowRpc, { agentId: agent.id });
      if (!result.scheduled) throw new Error(result.message);
    },
  });

  return () => {
    stopCapture();
    stopResume();
  };
}

export function registerCommandCenterItems(client: PluginClientContext): () => void {
  return client.addCommandCenterItem({
    id: "open-capsule-sync",
    title: "Open Capsule Sync",
    icon: "RefreshCw",
    keywords: ["capsule", "sync", "resume", "continue", "handoff"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "resume" });
    },
  });
}
