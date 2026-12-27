import type { PluginClientContext } from "@getpaseo/plugin/client";
import { hostIdSchema } from "../shared/schemas";

export function registerSlashCommands(client: PluginClientContext): () => void {
  const openResume = (args: string, openScreen: (input: { screenId: string; params?: Record<string, string> }) => void) => {
    const parsedHost = hostIdSchema.safeParse(args);
    const params: Record<string, string> = parsedHost.success ? { host: parsedHost.data } : {};
    openScreen({ screenId: "resume", params });
  };

  return client.addSlashCommand({
    name: "resume",
    description: "Open Capsule Sync to continue a conversation in a fresh worktree",
    argumentHint: "[host-id]",
    context: "workspace",
    onSubmit({ args, openScreen }) {
      openResume(args, openScreen);
    },
  });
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
