import { type PluginHostProps, useRpc } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Text, View } from "react-native";
import {
  canonicalModelKey,
  type CatalogSnapshot,
  type ModelPick,
  type ModelRef,
} from "../shared/models";
import { routingPreviewRpc } from "../shared/rpc";
import {
  BUILTIN_ROLES,
  roleIdSchema,
  type MinTier,
  type OrchestratorSettings,
  type RoleConfig,
} from "../shared/settings";
import { ModelPicker } from "./model-picker";
import { ActionChip, formatHeadroom, PillBadge, tierColor } from "./settings-controls";

export interface RoleEditorProps {
  draft: OrchestratorSettings;
  catalog: CatalogSnapshot | undefined;
  theme: PluginHostProps["theme"];
  onChangeRoles: (roles: RoleConfig[]) => void;
}

export function RoleEditor({
  draft,
  catalog,
  theme,
  onChangeRoles,
}: RoleEditorProps) {
  const [activeRoleId, setActiveRoleId] = useState<string>(BUILTIN_ROLES[0].id);
  const [newRoleInput, setNewRoleInput] = useState("");
  const [newRoleError, setNewRoleError] = useState<string | null>(null);
  const [pickerMode, setPickerMode] = useState<"none" | "pin" | "exclude">("none");

  const previewRouting = useRpc(routingPreviewRpc);
  const sm = theme.fontSize?.sm ?? 12;
  const base = theme.fontSize?.base ?? 14;

  const allRoleIds = useMemo(() => {
    const ids = new Set<string>(BUILTIN_ROLES.map((r) => r.id));
    for (const r of draft.roles) ids.add(r.id);
    return Array.from(ids);
  }, [draft.roles]);

  const builtinMeta = BUILTIN_ROLES.find((r) => r.id === activeRoleId);
  const roleConfig: RoleConfig = draft.roles.find((r) => r.id === activeRoleId) ?? {
    id: activeRoleId,
    pins: [],
    excluded: [],
  };

  const catalogByKey = useMemo(() => {
    const map = new Map<string, CatalogSnapshot["models"][number]>();
    for (const m of catalog?.models ?? []) {
      map.set(canonicalModelKey(m.provider, m.model), m);
    }
    return map;
  }, [catalog?.models]);

  const previewQuery = useQuery({
    queryKey: ["paseo-orchestrator-kit", "routing-preview", activeRoleId],
    queryFn: () => previewRouting({ role: activeRoleId, excluded: [] }),
  });

  const upsertRole = (nextRole: RoleConfig) => {
    const isEmptyBuiltin =
      Boolean(builtinMeta) &&
      nextRole.pins.length === 0 &&
      nextRole.excluded.length === 0 &&
      nextRole.minTier === undefined;

    const exists = draft.roles.some((r) => r.id === nextRole.id);
    if (isEmptyBuiltin) {
      onChangeRoles(draft.roles.filter((r) => r.id !== nextRole.id));
      return;
    }
    if (exists) {
      onChangeRoles(
        draft.roles.map((r) => (r.id === nextRole.id ? nextRole : r)),
      );
    } else {
      onChangeRoles([...draft.roles, nextRole]);
    }
  };

  const handleAddCustomRole = () => {
    const candidate = newRoleInput.trim().toLowerCase();
    const parsed = roleIdSchema.safeParse(candidate);
    if (!parsed.success) {
      setNewRoleError(
        "Use lowercase letters, digits, and hyphens (for example, security-review).",
      );
      return;
    }
    if (allRoleIds.includes(parsed.data)) {
      setNewRoleError("Role identifier already exists.");
      return;
    }
    setNewRoleError(null);
    setNewRoleInput("");
    onChangeRoles([
      ...draft.roles,
      { id: parsed.data, pins: [], excluded: [] },
    ]);
    setActiveRoleId(parsed.data);
  };

  const movePin = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= roleConfig.pins.length) return;
    const nextPins = [...roleConfig.pins];
    const [item] = nextPins.splice(index, 1);
    nextPins.splice(target, 0, item);
    upsertRole({ ...roleConfig, pins: nextPins });
  };

  const removePin = (index: number) => {
    upsertRole({
      ...roleConfig,
      pins: roleConfig.pins.filter((_, i) => i !== index),
    });
  };

  const setPinMinTier = (index: number, minTier: MinTier | undefined) => {
    const nextPins = roleConfig.pins.map((pin, i) => {
      if (i !== index) return pin;
      const { minTier: _prev, ...rest } = pin;
      return minTier === undefined ? rest : { ...rest, minTier };
    });
    upsertRole({ ...roleConfig, pins: nextPins });
  };

  const addPin = (pick: ModelPick) => {
    const key = canonicalModelKey(pick.provider, pick.model);
    if (roleConfig.pins.some((p) => canonicalModelKey(p.provider, p.model) === key)) {
      return;
    }
    // Automatically clear role-level exclusion if pinning
    const nextExcluded = roleConfig.excluded.filter(
      (e) => canonicalModelKey(e.provider, e.model) !== key,
    );
    upsertRole({
      ...roleConfig,
      pins: [...roleConfig.pins, pick],
      excluded: nextExcluded,
    });
    setPickerMode("none");
  };

  const addExclusion = (ref: ModelRef) => {
    const key = canonicalModelKey(ref.provider, ref.model);
    if (roleConfig.excluded.some((e) => canonicalModelKey(e.provider, e.model) === key)) {
      return;
    }
    const nextPins = roleConfig.pins.filter(
      (p) => canonicalModelKey(p.provider, p.model) !== key,
    );
    upsertRole({
      ...roleConfig,
      pins: nextPins,
      excluded: [...roleConfig.excluded, { provider: ref.provider, model: ref.model }],
    });
    setPickerMode("none");
  };

  const preview = previewQuery.data;

  return (
    <View style={{ gap: 12 }}>
      {/* Role selector chips */}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {allRoleIds.map((id) => (
          <ActionChip
            key={id}
            label={id}
            theme={theme}
            active={activeRoleId === id}
            onPress={() => {
              setActiveRoleId(id);
              setPickerMode("none");
            }}
          />
        ))}
      </View>

      {/* Add custom role */}
      <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
        <TextInput
          value={newRoleInput}
          onChangeText={(val) => {
            setNewRoleError(null);
            setNewRoleInput(val);
          }}
          placeholder="Add custom role (e.g. security-review)"
          placeholderTextColor={theme.colors.foregroundMuted}
          style={{
            flex: 1,
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
            color: theme.colors.foreground,
            fontSize: sm,
          }}
        />
        <ActionChip label="Add role" theme={theme} onPress={handleAddCustomRole} />
      </View>
      {newRoleError ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: sm }}>
          {newRoleError}
        </Text>
      ) : null}

      {/* Selected role panel */}
      <View
        style={{
          padding: 12,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 10,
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
          <View style={{ flex: 1 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: base, fontWeight: "700" }}>
              {builtinMeta ? `${builtinMeta.label} (${builtinMeta.id})` : activeRoleId}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
              {builtinMeta
                ? `${builtinMeta.importance}: ${builtinMeta.guidance}`
                : "Custom role configured by user."}
            </Text>
          </View>
          <View style={{ flexDirection: "row", gap: 6 }}>
            <ActionChip
              label="Restore automatic"
              theme={theme}
              onPress={() =>
                upsertRole({
                  id: activeRoleId,
                  pins: [],
                  excluded: [],
                  minTier: undefined,
                })
              }
            />
            {!builtinMeta ? (
              <ActionChip
                label="Delete role"
                theme={theme}
                danger
                onPress={() => {
                  onChangeRoles(draft.roles.filter((r) => r.id !== activeRoleId));
                  setActiveRoleId(BUILTIN_ROLES[0].id);
                }}
              />
            ) : null}
          </View>
        </View>

        {/* Minimum quota tier */}
        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: sm, fontWeight: "600" }}>
            Minimum quota tier
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {(
              [
                { label: "Automatic (allow unknown)", value: undefined },
                { label: "Tight (>= 10%)", value: "tight" },
                { label: "Normal (>= 25%)", value: "normal" },
                { label: "Abundant (>= 60%)", value: "abundant" },
              ] as const
            ).map((opt) => (
              <ActionChip
                key={opt.label}
                label={opt.label}
                theme={theme}
                active={roleConfig.minTier === opt.value}
                onPress={() =>
                  upsertRole({
                    ...roleConfig,
                    minTier: opt.value as MinTier | undefined,
                  })
                }
              />
            ))}
          </View>
        </View>

        {/* Ordered pinned candidates */}
        <View style={{ gap: 6 }}>
          <View
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: sm, fontWeight: "600" }}>
              Pinned models (in priority order)
            </Text>
            <ActionChip
              label={pickerMode === "pin" ? "Close picker" : "Pin model"}
              theme={theme}
              active={pickerMode === "pin"}
              onPress={() =>
                setPickerMode(pickerMode === "pin" ? "none" : "pin")
              }
            />
          </View>

          {roleConfig.pins.length === 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
              Automatic selection active (all eligible discovered models ranked by quota and defaults).
            </Text>
          ) : (
            roleConfig.pins.map((pin, idx) => {
              const key = canonicalModelKey(pin.provider, pin.model);
              const discovered = catalogByKey.get(key);
              const unavailable = !discovered;
              return (
                <View
                  key={`${key}-${idx}`}
                  style={{
                    padding: 8,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: unavailable
                      ? theme.colors.statusWarning
                      : theme.colors.border,
                    backgroundColor: theme.colors.surface2,
                    gap: 6,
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
                    <View style={{ flex: 1 }}>
                      <Text style={{ color: theme.colors.foreground, fontSize: sm, fontWeight: "600" }}>
                        {idx + 1}. {key}
                        {pin.thinkingOptionId ? ` [thinking: ${pin.thinkingOptionId}]` : ""}
                      </Text>
                      <Text
                        style={{
                          color: unavailable
                            ? theme.colors.statusWarning
                            : theme.colors.foregroundMuted,
                          fontSize: sm,
                        }}
                      >
                        {unavailable
                          ? "Unavailable on this host (kept editable)"
                          : `${discovered.tier} (${formatHeadroom(discovered.headroomPct)})`}
                      </Text>
                    </View>
                    <View style={{ flexDirection: "row", gap: 4 }}>
                      <ActionChip
                        label="Up"
                        theme={theme}
                        disabled={idx === 0}
                        onPress={() => movePin(idx, -1)}
                      />
                      <ActionChip
                        label="Down"
                        theme={theme}
                        disabled={idx === roleConfig.pins.length - 1}
                        onPress={() => movePin(idx, 1)}
                      />
                      <ActionChip
                        label="Remove"
                        theme={theme}
                        danger
                        onPress={() => removePin(idx)}
                      />
                    </View>
                  </View>
                  <View
                    style={{
                      flexDirection: "row",
                      flexWrap: "wrap",
                      alignItems: "center",
                      gap: 4,
                    }}
                  >
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                      Min tier
                    </Text>
                    {(
                      [
                        { label: "Role default", value: undefined },
                        { label: "Tight", value: "tight" },
                        { label: "Normal", value: "normal" },
                        { label: "Abundant", value: "abundant" },
                      ] as const
                    ).map((opt) => (
                      <ActionChip
                        key={opt.label}
                        label={opt.label}
                        theme={theme}
                        active={pin.minTier === opt.value}
                        onPress={() =>
                          setPinMinTier(idx, opt.value as MinTier | undefined)
                        }
                      />
                    ))}
                  </View>
                </View>
              );
            })
          )}
        </View>

        {/* Role-specific exclusions */}
        <View style={{ gap: 6 }}>
          <View
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: sm, fontWeight: "600" }}>
              Excluded models for this role
            </Text>
            <ActionChip
              label={pickerMode === "exclude" ? "Close picker" : "Exclude model"}
              theme={theme}
              active={pickerMode === "exclude"}
              onPress={() =>
                setPickerMode(pickerMode === "exclude" ? "none" : "exclude")
              }
            />
          </View>
          {roleConfig.excluded.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {roleConfig.excluded.map((ex) => {
                const key = canonicalModelKey(ex.provider, ex.model);
                return (
                  <ActionChip
                    key={key}
                    label={`${key} x`}
                    theme={theme}
                    onPress={() =>
                      upsertRole({
                        ...roleConfig,
                        excluded: roleConfig.excluded.filter(
                          (item) =>
                            canonicalModelKey(item.provider, item.model) !== key,
                        ),
                      })
                    }
                  />
                );
              })}
            </View>
          ) : (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
              No role-specific exclusions.
            </Text>
          )}
        </View>

        {pickerMode !== "none" ? (
          <ModelPicker
            catalog={catalog}
            theme={theme}
            allowThinkingOption={pickerMode === "pin"}
            selectedKeys={
              pickerMode === "pin"
                ? roleConfig.pins.map((p) => canonicalModelKey(p.provider, p.model))
                : roleConfig.excluded.map((e) => canonicalModelKey(e.provider, e.model))
            }
            onSelect={(pick) => {
              if (pickerMode === "pin") {
                addPin(pick);
              } else {
                addExclusion(pick);
              }
            }}
          />
        ) : null}

        {/* Live routing preview */}
        {preview ? (
          <View
            style={{
              padding: 10,
              borderRadius: 6,
              backgroundColor: theme.colors.surface2,
              gap: 4,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: sm, fontWeight: "600" }}>
              Live saved routing preview ({preview.status})
            </Text>
            {preview.pick ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <Text style={{ color: theme.colors.foreground, fontSize: sm }}>
                  Pick: {preview.pick.provider}/{preview.pick.model} ({preview.pick.source})
                </Text>
                <PillBadge
                  label={`${preview.pick.tier} ${formatHeadroom(preview.pick.headroomPct)}`}
                  color={tierColor(preview.pick.tier, theme)}
                  theme={theme}
                />
              </View>
            ) : (
              <Text style={{ color: theme.colors.statusWarning, fontSize: sm }}>
                No eligible model currently available for this role.
              </Text>
            )}
            {preview.fallback ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                Fallback: {preview.fallback.provider}/{preview.fallback.model}
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}
