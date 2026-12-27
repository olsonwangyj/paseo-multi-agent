import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  COUNCIL_CARD_KIND,
  COUNCIL_CARD_VERSION,
  councilCardSchema,
} from "./shared/timeline";
import {
  registerCommandCenterItems,
  registerSlashCommands,
} from "./client/commands";
import { OrchestratorComposerPill } from "./client/composer-pill";
import { createCouncilTimelineCard } from "./client/council-card";
import { OrchestratorDashboardScreen } from "./client/dashboard";
import { OrchestratorSettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  const stopScreen = client.addScreen({
    id: "dashboard",
    title: "Orchestrator Kit",
    Component: OrchestratorDashboardScreen,
  });

  const stopSettings = client.addSettingsScreen({
    id: "orchestrator-kit-settings",
    title: "Orchestrator Kit",
    icon: "Gauge",
    Component: OrchestratorSettingsScreen,
  });

  const stopPill = client.addComposerPillItem({
    id: "orchestrator-kit-pill",
    title: "Orchestrator Kit",
    Component: OrchestratorComposerPill,
  });

  const stopCommandCenter = registerCommandCenterItems(client);
  const stopSlashCommands = registerSlashCommands(client);

  const CouncilCard = createCouncilTimelineCard(client.openScreen);
  const stopTimeline = client.addTimelineRenderer({
    kind: COUNCIL_CARD_KIND,
    version: COUNCIL_CARD_VERSION,
    schema: councilCardSchema,
    Component: CouncilCard,
  });

  return () => {
    stopTimeline();
    stopSlashCommands();
    stopCommandCenter();
    stopPill();
    stopSettings();
    stopScreen();
  };
}
