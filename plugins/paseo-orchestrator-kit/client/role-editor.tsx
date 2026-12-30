import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import {
  canonicalModelKey,
  type CatalogSnapshot,
  type ModelPick,
  type ModelRef,
} from "../shared/models";
import {
  ROUTING_UI_ROLES,
  type MinTier,
  type RoleConfig,
} from "../shared/settings";
import {
  InlineThinkingPicker,
  ModelPicker,
  thinkingLabel,
} from "./model-picker";
import { ActionChip, QuotaBadge } from "./settings-controls";
import { getRole, upsertRole } from "./settings-draft";

interface RoleSectionProps {
  roles: readonly RoleConfig[];
  roleId: string;
  catalog: CatalogSnapshot | undefined;
  theme: PluginHostProps["theme"];
  onChangeRoles: (roles: RoleConfig[]) => void;
}

const MIN_TIERS: readonly { label: string; value: MinTier | undefined }[] = [
  { label: "Any", value: undefined },
  { label: "Tight", value: "tight" },
  { label: "Normal", value: "normal" },
  { label: "Abundant", value: "abundant" },
];

function refKey(ref: ModelRef): string {
  return canonicalModelKey(ref.provider, ref.model);
}

/** Removable list of excluded models with an inline picker. */
export function ExclusionEditor({
  label,
  excluded,
  catalog,
  theme,
  onChange,
}: {
  label: string;
  excluded: readonly ModelRef[];
  catalog: CatalogSnapshot | undefined;
  theme: PluginHostProps["theme"];
  onChange: (excluded: ModelRef[]) => void;
}) {
  const [picking, setPicking] = useState(false);
  return (
    <View style={{ gap: 6 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }}>
        {label}
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {excluded.map((ref) => (
          <ActionChip
            key={refKey(ref)}
            label={`${refKey(ref)} ×`}
            theme={theme}
            onPress={() => onChange(excluded.filter((e) => refKey(e) !== refKey(ref)))}
          />
        ))}
        <ActionChip
          label={picking ? "Close" : "Exclude model"}
          theme={theme}
          active={picking}
          onPress={() => setPicking((v) => !v)}
        />
      </View>
      {picking ? (
        <ModelPicker
          catalog={catalog}
          theme={theme}
          allowThinkingOption={false}
          selectedKeys={excluded.map(refKey)}
          onSelect={({ provider, model }) => {
            onChange([...excluded, { provider, model }]);
            setPicking(false);
          }}
        />
      ) : null}
    </View>
  );
}

/** Role chips and the selected role's ordered pins. */
export function RoleEditor({
  roles,
  roleId,
  catalog,
  theme,
  onChangeRoles,
  onSelectRole,
}: RoleSectionProps & { onSelectRole: (roleId: string) => void }) {
  const [picking, setPicking] = useState(false);
  const [editingThinkingKey, setEditingThinkingKey] = useState<string | null>(null);
  useEffect(() => {
    setPicking(false);
    setEditingThinkingKey(null);
  }, [roleId]);

  const role = getRole(roles, roleId);
  const setPins = (pins: RoleConfig["pins"]) =>
    onChangeRoles(upsertRole(roles, { ...role, pins }));

  const setPinThinking = (index: number, thinkingOptionId: string | undefined) => {
    setPins(
      role.pins.map((pin, i) => {
        if (i !== index) return pin;
        const { thinkingOptionId: _prev, ...rest } = pin;
        return thinkingOptionId ? { ...rest, thinkingOptionId } : rest;
      }),
    );
    setEditingThinkingKey(null);
  };

  const movePin = (index: number, delta: -1 | 1) => {
    const pins = [...role.pins];
    const [pin] = pins.splice(index, 1);
    pins.splice(index + delta, 0, pin);
    setPins(pins);
  };

  const addPin = (pick: ModelPick) => {
    // A role cannot both pin and exclude a model
    onChangeRoles(
      upsertRole(roles, {
        ...role,
        pins: [...role.pins, pick],
        excluded: role.excluded.filter((e) => refKey(e) !== refKey(pick)),
      }),
    );
    setPicking(false);
  };

  const sm = theme.fontSize?.sm ?? 12;

  return (
    <View style={{ gap: 10 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {ROUTING_UI_ROLES.map(({ id }) => (
          <ActionChip
            key={id}
            label={id}
            theme={theme}
            active={roleId === id}
            onPress={() => onSelectRole(id)}
          />
        ))}
      </View>

      {role.pins.map((pin, idx) => {
        const key = refKey(pin);
        const model = catalog?.models.find((m) => refKey(m) === key);
        const hasThinking = Boolean(model && model.thinkingOptions.length > 0);
        const details = [
          !hasThinking ? pin.thinkingOptionId : undefined,
          pin.minTier ? `min ${pin.minTier}` : undefined,
          catalog && !model ? "unavailable" : undefined,
        ].filter(Boolean);
        return (
          <View key={key} style={{ gap: 6 }}>
            <View
              style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}
            >
              <Text
                style={{
                  color:
                    catalog && !model
                      ? theme.colors.statusWarning
                      : theme.colors.foreground,
                  fontSize: sm,
                  flexGrow: 1,
                  flexShrink: 1,
                }}
              >
                {[`${idx + 1}. ${key}`, ...details].join(" · ")}
              </Text>
              {model ? (
                <QuotaBadge tier={model.tier} headroomPct={model.headroomPct} theme={theme} />
              ) : null}
              {hasThinking ? (
                <ActionChip
                  label={thinkingLabel(model, pin.thinkingOptionId)}
                  theme={theme}
                  active={editingThinkingKey === key}
                  onPress={() =>
                    setEditingThinkingKey((cur) => (cur === key ? null : key))
                  }
                />
              ) : null}
              <ActionChip
                label="Up"
                theme={theme}
                disabled={idx === 0}
                onPress={() => movePin(idx, -1)}
              />
              <ActionChip
                label="Down"
                theme={theme}
                disabled={idx === role.pins.length - 1}
                onPress={() => movePin(idx, 1)}
              />
              <ActionChip
                label="Remove"
                theme={theme}
                onPress={() => {
                  if (editingThinkingKey === key) setEditingThinkingKey(null);
                  setPins(role.pins.filter((_, i) => i !== idx));
                }}
              />
            </View>
            {hasThinking && model && editingThinkingKey === key ? (
              <InlineThinkingPicker
                model={model}
                value={pin.thinkingOptionId}
                theme={theme}
                onSelect={(thinkingOptionId) => setPinThinking(idx, thinkingOptionId)}
              />
            ) : null}
          </View>
        );
      })}

      <View style={{ flexDirection: "row", gap: 6 }}>
        <ActionChip
          label="Auto"
          theme={theme}
          active={role.pins.length === 0}
          onPress={() => setPins([])}
        />
        <ActionChip
          label={picking ? "Close" : "Pin model"}
          theme={theme}
          onPress={() => setPicking((v) => !v)}
        />
      </View>

      {picking ? (
        <ModelPicker
          catalog={catalog}
          theme={theme}
          selectedKeys={role.pins.map(refKey)}
          onSelect={addPin}
        />
      ) : null}
    </View>
  );
}

/** Rarely needed limits for the role selected in RoleEditor. */
export function RoleLimitsEditor({
  roles,
  roleId,
  catalog,
  theme,
  onChangeRoles,
}: RoleSectionProps) {
  const role = getRole(roles, roleId);
  return (
    <View style={{ gap: 10 }}>
      <View style={{ gap: 6 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }}>
          Minimum tier for {roleId}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {MIN_TIERS.map((opt) => (
            <ActionChip
              key={opt.label}
              label={opt.label}
              theme={theme}
              active={role.minTier === opt.value}
              onPress={() =>
                onChangeRoles(upsertRole(roles, { ...role, minTier: opt.value }))
              }
            />
          ))}
        </View>
      </View>
      <ExclusionEditor
        key={roleId}
        label={`Excluded for ${roleId}`}
        excluded={role.excluded}
        catalog={catalog}
        theme={theme}
        onChange={(excluded) => {
          // A role cannot both pin and exclude a model
          const keys = new Set(excluded.map(refKey));
          onChangeRoles(
            upsertRole(roles, {
              ...role,
              excluded,
              pins: role.pins.filter((p) => !keys.has(refKey(p))),
            }),
          );
        }}
      />
    </View>
  );
}
