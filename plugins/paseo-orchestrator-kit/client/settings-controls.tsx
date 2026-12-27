import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Pressable, Text, View } from "react-native";
import type { QuotaTier } from "../shared/models";

export function generateClientUuidV4(): string {
  const bytes = new Uint8Array(16);
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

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

export function formatHeadroom(headroomPct: number | null): string {
  if (headroomPct === null || !Number.isFinite(headroomPct)) {
    return "unknown";
  }
  return `${Math.round(headroomPct)}%`;
}

export function formatMinutesUntil(iso: string): string {
  const diffMs = Date.parse(iso) - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return "expired";
  const mins = Math.max(1, Math.ceil(diffMs / 60_000));
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
  }
  return `${mins}m`;
}

export function PillBadge({
  label,
  color,
  theme,
}: {
  label: string;
  color: string;
  theme: PluginHostProps["theme"];
}) {
  return (
    <View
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
