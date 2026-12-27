import type { PluginClientContext } from "@getpaseo/plugin/client";
import { capsuleResumeCardSchema } from "./shared/schemas";
import { registerCommandCenterItems, registerSlashCommands } from "./client/commands";
import { CapsuleResumeCard } from "./client/resume-card";
import { ResumeScreen } from "./client/resume-screen";
import { CapsuleSettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  const stopScreen = client.addScreen({
    id: "resume",
    title: "Capsule Sync",
    Component: ResumeScreen,
  });

  const stopCommandCenter = registerCommandCenterItems(client);

  const stopSettings = client.addSettingsScreen({
    id: "capsule-sync-settings",
    title: "Capsule Sync",
    icon: "RefreshCw",
    Component: CapsuleSettingsScreen,
  });

  const stopCommands = registerSlashCommands(client);

  const stopTimeline = client.addTimelineRenderer({
    kind: "capsule-resume",
    version: 1,
    schema: capsuleResumeCardSchema,
    Component: CapsuleResumeCard,
  });

  return () => {
    stopTimeline();
    stopCommands();
    stopSettings();
    stopCommandCenter();
    stopScreen();
  };
}
