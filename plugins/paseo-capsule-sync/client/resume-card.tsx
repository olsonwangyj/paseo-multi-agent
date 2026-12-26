import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import type { CapsuleResumeCardData } from "../shared/schemas";
import { formatRelativeAge } from "./format";

export function CapsuleResumeCard({
  item,
  theme,
}: PluginTimelineItemProps<CapsuleResumeCardData>) {
  const data = item.data;
  const age = formatRelativeAge(data.capturedAt);
  const baseFont = theme.fontSize?.base ?? 14;
  const smallFont = theme.fontSize?.sm ?? 12;

  let codeLine = "Conversation-only handoff (no code changes restored).";
  if (data.codeStatus === "exact") {
    codeLine =
      data.unpushedCommitCount > 0
        ? `Restored ${data.unpushedCommitCount} unpushed commit(s) and exact staged/working state into a fresh worktree.`
        : "Restored exact staged and working tree state into a fresh worktree.";
  } else if (data.codeStatus === "filtered") {
    codeLine = `Restored filtered working state (${data.excludedCount} path(s) excluded by security policy).`;
  } else if (data.codeStatus === "blocked") {
    codeLine = "Code capture was blocked by policy; resumed conversation context only.";
  }

  return (
    <View
      style={{
        marginVertical: 6,
        padding: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 4,
      }}
    >
      <Text style={{ color: theme.colors.foreground, fontSize: baseFont, fontWeight: "600" }}>
        {data.autoRestored ? "Auto-restored" : "Resumed"} from {data.sourceHost} · {age}
        {data.sourceBranch ? ` · ${data.sourceBranch}` : ""}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: smallFont }}>{codeLine}</Text>
      {data.summary ? (
        <Text style={{ color: theme.colors.foreground, fontSize: smallFont }}>{data.summary}</Text>
      ) : null}
      {data.interrupted ? (
        <Text style={{ color: theme.colors.statusWarning, fontSize: smallFont }}>
          Previous turn was interrupted. Prior commands and tool calls were not replayed.
        </Text>
      ) : null}
    </View>
  );
}
