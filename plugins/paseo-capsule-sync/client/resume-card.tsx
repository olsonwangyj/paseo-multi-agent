import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import type { CapsuleResumeCardData } from "../shared/schemas";
import { formatRelativeAge } from "./format";

function codeSummary(data: CapsuleResumeCardData): string {
  if (data.codeStatus === "blocked") return "Chat only (code capture was blocked)";
  if (data.codeStatus === "none") return "Chat only";
  const parts = ["Code restored"];
  if (data.unpushedCommitCount > 0) parts.push(`${data.unpushedCommitCount} unpushed`);
  if (data.excludedCount > 0) parts.push(`${data.excludedCount} excluded`);
  return parts.join(" · ");
}

export function CapsuleResumeCard({ item, theme }: PluginTimelineItemProps<CapsuleResumeCardData>) {
  const data = item.data;
  const smallFont = theme.fontSize?.sm ?? 12;
  const heading = [
    `${data.autoRestored ? "Auto-restored" : "Resumed"} from ${data.sourceHost}`,
    formatRelativeAge(data.capturedAt),
    ...(data.sourceBranch ? [data.sourceBranch] : []),
  ].join(" · ");

  return (
    <View
      style={{
        marginVertical: 6,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 2,
      }}
    >
      <Text
        numberOfLines={1}
        style={{
          color: theme.colors.foreground,
          fontSize: theme.fontSize?.base ?? 14,
          fontWeight: "600",
        }}
      >
        {heading}
      </Text>
      <Text
        numberOfLines={1}
        style={{
          color: data.interrupted ? theme.colors.statusWarning : theme.colors.foregroundMuted,
          fontSize: smallFont,
        }}
      >
        {codeSummary(data)}
        {data.interrupted ? " · last turn was interrupted" : ""}
      </Text>
      {data.summary ? (
        <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: smallFont }}>
          {data.summary}
        </Text>
      ) : null}
    </View>
  );
}
