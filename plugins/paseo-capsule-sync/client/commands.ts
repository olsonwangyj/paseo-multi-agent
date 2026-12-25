import type { PluginClientContext } from "@getpaseo/plugin/client";

export function registerSlashCommands(client: PluginClientContext): () => void {
  const openResume = (args: string, openScreen: (input: { screenId: string; params?: Record<string, string> }) => void) => {
    const host = args.trim().toLowerCase();
    const params: Record<string, string> = host === "mac" || host === "rog" ? { host } : {};
    openScreen({ screenId: "resume", params });
  };

  const stopAgent = client.addSlashCommand({
    name: "resume",
    description: "Open Capsule Sync to continue a conversation in a fresh worktree",
    argumentHint: "[mac|rog]",
    context: "agent",
    onSubmit({ args, openScreen }) {
      openResume(args, openScreen);
    },
  });

  const stopWorkspace = client.addSlashCommand({
    name: "resume",
    description: "Open Capsule Sync to continue a conversation in a fresh worktree",
    argumentHint: "[mac|rog]",
    context: "workspace",
    onSubmit({ args, openScreen }) {
      openResume(args, openScreen);
    },
  });

  return () => {
    stopAgent();
    stopWorkspace();
  };
}
