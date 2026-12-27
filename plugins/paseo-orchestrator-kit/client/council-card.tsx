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
    const sm = theme.fontSize?.sm ?? 12;
    const base = theme.fontSize?.base ?? 14;

    const statusTone =
      data.status === "completed"
        ? theme.colors.statusSuccess
        : data.status === "aborted"
          ? theme.colors.statusWarning
          : theme.colors.statusDanger;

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
        <View
          style={{
            flexDirection: "row",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 6,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: base, fontWeight: "700" }}>
            Expert Council ({data.participantCount} panelists · {data.roundsCompleted}/3 rounds)
          </Text>
          <View style={{ flexDirection: "row", gap: 6 }}>
            <PillBadge label={data.status} color={statusTone} theme={theme} />
            <PillBadge
              label={data.consensus}
              color={theme.colors.accent}
              theme={theme}
            />
          </View>
        </View>

        <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
          {data.questionPreview}
        </Text>

        <Text style={{ color: theme.colors.foreground, fontSize: sm }}>
          {data.recommendation}
        </Text>

        {data.persuasionShifts.length > 0 ? (
          <View style={{ gap: 2 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: sm, fontWeight: "600" }}>
              Persuasion shifts
            </Text>
            {data.persuasionShifts.map((shift, idx) => (
              <Text key={idx} style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                - {shift}
              </Text>
            ))}
          </View>
        ) : null}

        {data.tradeOffs.length > 0 ? (
          <View style={{ gap: 2 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: sm, fontWeight: "600" }}>
              Remaining trade-offs
            </Text>
            {data.tradeOffs.map((tradeOff, idx) => (
              <Text key={idx} style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                - {tradeOff}
              </Text>
            ))}
          </View>
        ) : null}

        <View style={{ alignSelf: "flex-start" }}>
          <ActionChip
            label="Open full discussion"
            theme={theme}
            active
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
