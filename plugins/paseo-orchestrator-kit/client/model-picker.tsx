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
import {
  ActionChip,
  formatHeadroom,
  formatMinutesUntil,
  PillBadge,
  tierColor,
} from "./settings-controls";

export interface ModelPickerProps {
  catalog: CatalogSnapshot | undefined;
  theme: PluginHostProps["theme"];
  selectedKeys?: readonly string[];
  placeholder?: string;
  allowThinkingOption?: boolean;
  onSelect: (pick: ModelPick) => void;
}

export function ModelPicker({
  catalog,
  theme,
  selectedKeys = [],
  placeholder = "Search provider or model...",
  allowThinkingOption = true,
  onSelect,
}: ModelPickerProps) {
  const [query, setQuery] = useState("");
  const [pendingModel, setPendingModel] = useState<DiscoveredModel | null>(null);
  const [selectedThinking, setSelectedThinking] = useState<string | undefined>(
    undefined,
  );

  const selectedSet = useMemo(() => new Set(selectedKeys), [selectedKeys]);
  const sm = theme.fontSize?.sm ?? 12;
  const base = theme.fontSize?.base ?? 14;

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
          Provider discovery issues:{" "}
          {erroredProviders.map((p) => `${p.provider} (${p.errorCode ?? "error"})`).join(", ")}
        </Text>
      ) : null}

      {pendingModel && allowThinkingOption ? (
        <View
          style={{
            padding: 10,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: theme.colors.accent,
            backgroundColor: theme.colors.surface1,
            gap: 8,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: sm, fontWeight: "600" }}>
            Select thinking option for {pendingModel.provider}/{pendingModel.model}
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <ActionChip
              label="Provider default"
              theme={theme}
              active={selectedThinking === undefined}
              onPress={() => setSelectedThinking(undefined)}
            />
            {pendingModel.thinkingOptions.map((opt) => (
              <ActionChip
                key={opt.id}
                label={opt.label}
                theme={theme}
                active={selectedThinking === opt.id}
                onPress={() => setSelectedThinking(opt.id)}
              />
            ))}
          </View>
          <View style={{ flexDirection: "row", gap: 8 }}>
            <ActionChip
              label="Add model"
              theme={theme}
              active
              onPress={() => {
                onSelect({
                  provider: pendingModel.provider,
                  model: pendingModel.model,
                  ...(selectedThinking ? { thinkingOptionId: selectedThinking } : {}),
                });
                setPendingModel(null);
                setSelectedThinking(undefined);
              }}
            />
            <ActionChip
              label="Cancel"
              theme={theme}
              onPress={() => {
                setPendingModel(null);
                setSelectedThinking(undefined);
              }}
            />
          </View>
        </View>
      ) : null}

      {totalMatching > filteredModels.length ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
          Showing {filteredModels.length} of {totalMatching} matching models - refine search to narrow results.
        </Text>
      ) : null}

      {filteredModels.length === 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
          {catalog
            ? "No matching selectable models discovered on this host."
            : "Loading discovered models..."}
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
                  if (allowThinkingOption && m.thinkingOptions.length > 0) {
                    setPendingModel(m);
                    setSelectedThinking(m.defaultThinkingOptionId);
                  } else {
                    onSelect({ provider: m.provider, model: m.model });
                  }
                }}
                style={{
                  padding: 8,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  opacity: alreadySelected ? 0.5 : 1,
                  gap: 4,
                }}
              >
                <View
                  style={{
                    flexDirection: "row",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 8,
                  }}
                >
                  <Text
                    style={{
                      color: theme.colors.foreground,
                      fontSize: base,
                      fontWeight: "600",
                    }}
                  >
                    {m.provider}/{m.model}
                  </Text>
                  <PillBadge
                    label={`${m.tier} (${formatHeadroom(m.headroomPct)})`}
                    color={tierColor(m.tier, theme)}
                    theme={theme}
                  />
                </View>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                  {m.label} · confidence: {m.quotaConfidence}
                  {m.coolingDownUntil
                    ? ` · cooldown ${formatMinutesUntil(m.coolingDownUntil)}`
                    : ""}
                  {alreadySelected ? " · selected" : ""}
                </Text>
              </Pressable>
            );
          })}
        </View>
      )}
    </View>
  );
}
