import type { PluginClientContext } from "@getpaseo/plugin/client";
import { capsuleResumeCardSchema } from "./shared/schemas";
import { registerSlashCommands } from "./client/commands";
import { CapsuleResumeCard } from "./client/resume-card";
import { ResumeScreen } from "./client/resume-screen";
import { CapsuleSettingsScreen } from "./client/settings-screen";
import { CapsuleSidebarItem } from "./client/sidebar";

export default function contribute(client: PluginClientContext) {
  const stopScreen = client.addScreen({
    id: "resume",
    title: "Continue",
    Component: ResumeScreen,
  });

  const stopSidebar = client.addSidebarHeaderItem({
    id: "capsule-continue",
    title: "Continue",
    Component: CapsuleSidebarItem,
  });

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
    stopSidebar();
    stopScreen();
  };
}
