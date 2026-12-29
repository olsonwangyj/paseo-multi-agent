import type { PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import { ComposerPill, Icon } from "@getpaseo/plugin/client/ui";
import { useEffect } from "react";
import { Pressable, View } from "react-native";
import {
  dismissIncident,
  pruneInactive,
  useDismissedIncidents,
} from "./pill-dismiss-store";
import { listPillIncidents, workspaceScope } from "./pill-incidents";
import { useKitStatus } from "./use-kit-status";

/** Renders only while something needs attention; the subscription stays mounted regardless. */
export function OrchestratorComposerPill({
  theme,
  host,
  layout,
  workspaceId,
  openScreen,
}: PluginComposerPillItemProps) {
  const { data: status, isSuccess, isFetching } = useKitStatus(workspaceId);
  const dismissed = useDismissedIncidents(host.id);

  // Cached data from an earlier mount is not evidence of recovery, so wait for the refetch
  const isFresh = isSuccess && !isFetching;
  useEffect(() => {
    if (!status || !isFresh) return;
    pruneInactive(
      host.id,
      listPillIncidents(status, workspaceId).map((incident) => incident.key),
      workspaceScope(workspaceId),
    );
  }, [host.id, isFresh, status, workspaceId]);

  const incident = status
    ? listPillIncidents(status, workspaceId).find((i) => !dismissed.has(i.key))
    : undefined;
  if (!incident) return null;

  const size = layout.compact ? 28 : 24;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <ComposerPill
        icon={incident.icon}
        label={incident.label}
        title={incident.title}
        onPress={() => openScreen({ screenId: "dashboard", params: incident.params })}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Dismiss alert"
        hitSlop={{ top: 8, bottom: 8, left: 2, right: 8 }}
        onPress={() => dismissIncident(host.id, incident.key)}
        style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}
      >
        <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
      </Pressable>
    </View>
  );
}
