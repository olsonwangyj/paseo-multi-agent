import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { QuotaTier } from "../shared/models";
import { formatHeadroom } from "./utils";

export function tierColor(
  tier: QuotaTier,
  theme: PluginHostProps["theme"],
): string {
  switch (tier) {
    case "abundant":
      return theme.colors.statusSuccess;
    case "normal":
      return theme.colors.accent;
    case "tight":
      return theme.colors.statusWarning;
    case "exhausted":
      return theme.colors.statusDanger;
    case "unknown":
      return theme.colors.foregroundMuted;
  }
}

export function PillBadge({
  label,
  color,
  theme,
  accessibilityLabel,
}: {
  label: string;
  color: string;
  theme: PluginHostProps["theme"];
  accessibilityLabel?: string;
}) {
  return (
    <View
      accessibilityLabel={accessibilityLabel}
      style={{
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: color,
      }}
    >
      <Text
        style={{
          color,
          fontSize: theme.fontSize?.sm ?? 12,
          fontWeight: "600",
        }}
      >
        {label}
      </Text>
    </View>
  );
}

/** Quota percentage; the color carries the tier, which is spoken for screen readers. */
export function QuotaBadge({
  tier,
  headroomPct,
  theme,
}: {
  tier: QuotaTier;
  headroomPct: number | null;
  theme: PluginHostProps["theme"];
}) {
  const label = formatHeadroom(headroomPct);
  return (
    <PillBadge
      label={label}
      color={tierColor(tier, theme)}
      theme={theme}
      accessibilityLabel={
        headroomPct === null ? `Quota ${tier}` : `Quota ${label}, ${tier}`
      }
    />
  );
}

export function ActionChip({
  label,
  onPress,
  theme,
  active = false,
  danger = false,
  disabled = false,
}: {
  label: string;
  onPress: () => void;
  theme: PluginHostProps["theme"];
  active?: boolean;
  danger?: boolean;
  disabled?: boolean;
}) {
  const bg = danger
    ? theme.colors.statusDanger
    : active
      ? theme.colors.accent
      : theme.colors.surface2;
  const fg =
    danger || active
      ? theme.colors.accentForeground
      : theme.colors.foreground;
  const borderColor = danger
    ? theme.colors.statusDanger
    : active
      ? theme.colors.accent
      : theme.colors.border;

  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 6,
        borderWidth: 1,
        borderColor,
        backgroundColor: bg,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <Text
        style={{
          color: fg,
          fontSize: theme.fontSize?.sm ?? 12,
          fontWeight: active || danger ? "600" : "400",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

/** A destructive action that needs a second press. */
export function ConfirmChip({
  label,
  confirmLabel,
  onConfirm,
  theme,
  disabled = false,
}: {
  label: string;
  confirmLabel: string;
  onConfirm: () => void;
  theme: PluginHostProps["theme"];
  disabled?: boolean;
}) {
  const [confirming, setConfirming] = useState(false);
  if (!confirming) {
    return (
      <ActionChip
        label={label}
        theme={theme}
        disabled={disabled}
        onPress={() => setConfirming(true)}
      />
    );
  }
  return (
    <View style={{ flexDirection: "row", gap: 6 }}>
      <ActionChip label="Cancel" theme={theme} onPress={() => setConfirming(false)} />
      <ActionChip
        label={confirmLabel}
        theme={theme}
        danger
        disabled={disabled}
        onPress={() => {
          setConfirming(false);
          onConfirm();
        }}
      />
    </View>
  );
}
