import type {
  PluginOpenScreenInput,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import type { ComponentType } from "react";
import { Text, View } from "react-native";
import type { CouncilCardData } from "../shared/timeline";
import { ActionChip, PillBadge } from "./settings-controls";

export function createCouncilTimelineCard(
  openScreen: (input: PluginOpenScreenInput) => void,
): ComponentType<PluginTimelineItemProps<CouncilCardData>> {
  return function CouncilTimelineCard({ item, theme }) {
    const data = item.data;
    const completed = data.status === "completed";

    return (
      <View
        style={{
          marginVertical: 6,
          padding: 12,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: theme.fontSize?.base ?? 14,
              fontWeight: "700",
            }}
          >
            Expert Council
          </Text>
          <PillBadge
            label={completed ? data.consensus : data.status}
            color={
              completed
                ? theme.colors.statusSuccess
                : data.status === "aborted"
                  ? theme.colors.statusWarning
                  : theme.colors.statusDanger
            }
            theme={theme}
          />
        </View>
        {data.recommendation ? (
          <Text
            numberOfLines={3}
            style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }}
          >
            {data.recommendation}
          </Text>
        ) : null}
        <View style={{ alignSelf: "flex-start" }}>
          <ActionChip
            label="Details"
            theme={theme}
            onPress={() =>
              openScreen({
                screenId: "dashboard",
                params: { tab: "council", runId: data.runId },
              })
            }
          />
        </View>
      </View>
    );
  };
}
