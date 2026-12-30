import type { PluginHostProps } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  canonicalModelKey,
  type CatalogSnapshot,
  type DiscoveredModel,
  type ModelPick,
} from "../shared/models";
import { ActionChip, QuotaBadge } from "./settings-controls";
import { formatMinutesUntil } from "./utils";

export interface ModelPickerProps {
  catalog: CatalogSnapshot | undefined;
  theme: PluginHostProps["theme"];
  selectedKeys?: readonly string[];
  placeholder?: string;
  allowThinkingOption?: boolean;
  onSelect: (pick: ModelPick) => void;
}

export function defaultThinkingForModel(
  model: DiscoveredModel,
): string | undefined {
  if (model.thinkingOptions.some((opt) => opt.id === "medium")) {
    return "medium";
  }
  return model.defaultThinkingOptionId;
}

export function thinkingLabel(
  model: DiscoveredModel | undefined,
  thinkingOptionId: string | undefined,
): string {
  if (!thinkingOptionId) return "default";
  const match = model?.thinkingOptions.find((opt) => opt.id === thinkingOptionId);
  return match ? match.label.toLowerCase() : thinkingOptionId;
}

export function InlineThinkingPicker({
  model,
  value,
  theme,
  onSelect,
}: {
  model: DiscoveredModel;
  value: string | undefined;
  theme: PluginHostProps["theme"];
  onSelect: (thinkingOptionId: string | undefined) => void;
}) {
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, paddingLeft: 12 }}>
      <ActionChip
        label="Default"
        theme={theme}
        active={value === undefined}
        onPress={() => onSelect(undefined)}
      />
      {model.thinkingOptions.map((opt) => (
        <ActionChip
          key={opt.id}
          label={opt.label}
          theme={theme}
          active={value === opt.id}
          onPress={() => onSelect(opt.id)}
        />
      ))}
    </View>
  );
}

export function ModelPicker({
  catalog,
  theme,
  selectedKeys = [],
  placeholder = "Search models",
  allowThinkingOption = true,
  onSelect,
}: ModelPickerProps) {
  const [query, setQuery] = useState("");

  const selectedSet = useMemo(() => new Set(selectedKeys), [selectedKeys]);
  const sm = theme.fontSize?.sm ?? 12;

  const { filteredModels, totalMatching } = useMemo(() => {
    const models = catalog?.models ?? [];
    const q = query.trim().toLowerCase();
    const matched = !q
      ? models
      : models.filter((m) => {
          const hay = `${m.provider}/${m.model} ${m.label} ${m.aliases.join(" ")} ${m.family}`.toLowerCase();
          return hay.includes(q);
        });
    return {
      filteredModels: matched.slice(0, 20),
      totalMatching: matched.length,
    };
  }, [catalog?.models, query]);

  const erroredProviders = useMemo(
    () => (catalog?.providers ?? []).filter((p) => p.hasError),
    [catalog?.providers],
  );

  return (
    <View
      style={{
        gap: 8,
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
      }}
    >
      <TextInput
        value={query}
        onChangeText={setQuery}
        placeholder={placeholder}
        placeholderTextColor={theme.colors.foregroundMuted}
        style={{
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          color: theme.colors.foreground,
          fontSize: sm,
        }}
      />

      {erroredProviders.length > 0 ? (
        <Text style={{ color: theme.colors.statusWarning, fontSize: sm }}>
          Unavailable: {erroredProviders.map((p) => p.provider).join(", ")}
        </Text>
      ) : null}

      {totalMatching > filteredModels.length ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
          First {filteredModels.length} of {totalMatching}
        </Text>
      ) : null}

      {filteredModels.length === 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
          {catalog ? "No matching models." : "Loading models..."}
        </Text>
      ) : (
        <View style={{ gap: 6 }}>
          {filteredModels.map((m) => {
            const key = canonicalModelKey(m.provider, m.model);
            const alreadySelected = selectedSet.has(key);
            return (
              <Pressable
                key={key}
                accessibilityRole="button"
                disabled={alreadySelected}
                onPress={() => {
                  const thinkingOptionId = allowThinkingOption
                    ? defaultThinkingForModel(m)
                    : undefined;
                  onSelect({
                    provider: m.provider,
                    model: m.model,
                    ...(thinkingOptionId ? { thinkingOptionId } : {}),
                  });
                }}
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 8,
                  padding: 8,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  opacity: alreadySelected ? 0.5 : 1,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: sm, flexShrink: 1 }}>
                  {key}
                  {m.coolingDownUntil ? ` · ${formatMinutesUntil(m.coolingDownUntil)}` : ""}
                </Text>
                <QuotaBadge tier={m.tier} headroomPct={m.headroomPct} theme={theme} />
              </Pressable>
            );
          })}
        </View>
      )}
    </View>
  );
}
