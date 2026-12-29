import type { PluginTheme } from "@getpaseo/plugin";
import { Pressable, Text } from "react-native";

export function ActionButton({
  label,
  onPress,
  theme,
  tone = "secondary",
  disabled = false,
  selected = false,
}: {
  label: string;
  onPress: () => void;
  theme: PluginTheme;
  tone?: "primary" | "secondary" | "danger";
  disabled?: boolean;
  selected?: boolean;
}) {
  const filled = tone !== "secondary" || selected;
  const fill = tone === "danger" ? theme.colors.statusDanger : theme.colors.accent;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled, selected }}
      disabled={disabled}
      onPress={onPress}
      style={{
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: filled ? fill : theme.colors.border,
        backgroundColor: filled ? fill : theme.colors.surface2,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <Text
        style={{
          color: filled ? theme.colors.accentForeground : theme.colors.foreground,
          fontSize: theme.fontSize?.sm ?? 12,
          fontWeight: filled ? "600" : "400",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}
