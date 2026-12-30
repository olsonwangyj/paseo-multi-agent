import {
  type PluginSurfaceProps,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import {
  Icon,
  Loading,
  ScrollView,
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { canonicalModelKey, type CatalogSnapshot } from "../shared/models";
import { catalogListRpc } from "../shared/rpc";
import {
  ROUTING_UI_ROLES,
  settingsDef,
  type GuardRuleMode,
  type OrchestratorSettings,
} from "../shared/settings";
import {
  defaultThinkingForModel,
  InlineThinkingPicker,
  ModelPicker,
  thinkingLabel,
} from "./model-picker";
import { ExclusionEditor, RoleEditor, RoleLimitsEditor } from "./role-editor";
import { ActionChip } from "./settings-controls";
import {
  hasLegacyOverrides,
  resolveSettingsDraft,
  toSettingsText,
  type SettingsErrors,
  type SettingsText,
} from "./settings-draft";

type Theme = PluginSurfaceProps["theme"];
type Council = OrchestratorSettings["council"];
type Guards = OrchestratorSettings["guards"];

const GUARD_MODES: readonly { label: string; value: GuardRuleMode }[] = [
  { label: "Off", value: "off" },
  { label: "Audit", value: "audit-only" },
  { label: "Deny", value: "deny" },
];

const GUARD_RULES = [
  { key: "forcePush", label: "Force push" },
  { key: "forceWithLease", label: "Force with lease" },
  { key: "hardReset", label: "Hard reset" },
  { key: "secretRead", label: "Secret read" },
  { key: "secretExport", label: "Secret export" },
] as const satisfies readonly { key: keyof Guards; label: string }[];

function Field({
  label,
  value,
  onChangeText,
  error,
  theme,
}: {
  label: string;
  value: string;
  onChangeText: (text: string) => void;
  error?: string;
  theme: Theme;
}) {
  const sm = theme.fontSize?.sm ?? 12;
  return (
    <View style={{ paddingHorizontal: 12, paddingVertical: 8, gap: 4 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: sm }}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        value={value}
        onChangeText={onChangeText}
        style={{
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: error ? theme.colors.statusDanger : theme.colors.border,
          backgroundColor: theme.colors.surface2,
          color: theme.colors.foreground,
          fontSize: sm,
        }}
      />
      {error ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: sm }}>{error}</Text>
      ) : null}
    </View>
  );
}

function PanelEditor({
  panel,
  catalog,
  error,
  theme,
  onChange,
}: {
  panel: Council["panel"];
  catalog: CatalogSnapshot | undefined;
  error?: string;
  theme: Theme;
  onChange: (panel: Council["panel"]) => void;
}) {
  const [picking, setPicking] = useState(false);
  const [editingThinkingKey, setEditingThinkingKey] = useState<string | null>(null);
  const sm = theme.fontSize?.sm ?? 12;
  const models = catalog?.models ?? [];
  const members = panel.mode === "manual" ? panel.members : [];
  const setMembers = (next: typeof members) =>
    onChange({ mode: "manual", members: next });

  const setMemberThinking = (index: number, thinkingOptionId: string | undefined) => {
    setMembers(
      members.map((member, i) => {
        if (i !== index) return member;
        const { thinkingOptionId: _prev, ...rest } = member;
        return thinkingOptionId ? { ...rest, thinkingOptionId } : rest;
      }),
    );
    setEditingThinkingKey(null);
  };

  return (
    <>
      <SettingsSelect
        label="Panel"
        value={panel.mode}
        options={[
          { label: "Auto", value: "auto" },
          { label: "Manual (2-3)", value: "manual" },
        ]}
        onValueChange={(mode) =>
          mode === "auto"
            ? onChange({ mode: "auto" })
            : setMembers(
                models.slice(0, 2).map((m) => {
                  const thinkingOptionId = defaultThinkingForModel(m);
                  return {
                    provider: m.provider,
                    model: m.model,
                    ...(thinkingOptionId ? { thinkingOptionId } : {}),
                  };
                }),
              )
        }
      />
      {panel.mode === "manual" ? (
        <View style={{ padding: 12, gap: 6 }}>
          {members.map((m, idx) => {
            const key = canonicalModelKey(m.provider, m.model);
            const discovered = models.find(
              (c) => canonicalModelKey(c.provider, c.model) === key,
            );
            const missing = catalog !== undefined && !discovered;
            const hasThinking = Boolean(
              discovered && discovered.thinkingOptions.length > 0,
            );
            return (
              <View key={key} style={{ gap: 6 }}>
                <View
                  style={{
                    flexDirection: "row",
                    flexWrap: "wrap",
                    alignItems: "center",
                    gap: 6,
                  }}
                >
                  <Text
                    style={{
                      color: missing ? theme.colors.statusWarning : theme.colors.foreground,
                      fontSize: sm,
                      flexGrow: 1,
                      flexShrink: 1,
                    }}
                  >
                    {[
                      key,
                      !hasThinking ? m.thinkingOptionId : undefined,
                      missing ? "unavailable" : undefined,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </Text>
                  {hasThinking ? (
                    <ActionChip
                      label={thinkingLabel(discovered, m.thinkingOptionId)}
                      theme={theme}
                      active={editingThinkingKey === key}
                      onPress={() =>
                        setEditingThinkingKey((cur) => (cur === key ? null : key))
                      }
                    />
                  ) : null}
                  <ActionChip
                    label="Remove"
                    theme={theme}
                    onPress={() => {
                      if (editingThinkingKey === key) setEditingThinkingKey(null);
                      setMembers(members.filter((other) => other !== m));
                    }}
                  />
                </View>
                {hasThinking && discovered && editingThinkingKey === key ? (
                  <InlineThinkingPicker
                    model={discovered}
                    value={m.thinkingOptionId}
                    theme={theme}
                    onSelect={(thinkingOptionId) =>
                      setMemberThinking(idx, thinkingOptionId)
                    }
                  />
                ) : null}
              </View>
            );
          })}
          {members.length < 3 ? (
            <View style={{ alignSelf: "flex-start" }}>
              <ActionChip
                label={picking ? "Close" : "Add model"}
                theme={theme}
                onPress={() => setPicking((v) => !v)}
              />
            </View>
          ) : null}
          {error ? (
            <Text style={{ color: theme.colors.statusDanger, fontSize: sm }}>{error}</Text>
          ) : null}
          {picking && members.length < 3 ? (
            <ModelPicker
              catalog={catalog}
              theme={theme}
              selectedKeys={members.map((m) => canonicalModelKey(m.provider, m.model))}
              onSelect={(pick) => {
                setMembers([...members, pick]);
                setPicking(false);
              }}
            />
          ) : null}
        </View>
      ) : null}
    </>
  );
}

export function OrchestratorSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(settingsDef);
  const toast = useToast();
  const queryClient = useQueryClient();
  const listCatalog = useRpc(catalogListRpc);

  const { data: catalog } = useQuery({
    queryKey: ["paseo-orchestrator-kit", "catalog", "settings"],
    queryFn: () => listCatalog({}),
  });

  const [draft, setDraft] = useState<OrchestratorSettings | null>(null);
  const [text, setText] = useState<SettingsText | null>(null);
  const [errors, setErrors] = useState<SettingsErrors>({});
  const [roleId, setRoleId] = useState<string>(ROUTING_UI_ROLES[0].id);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  useEffect(() => {
    if (settings.status === "ready") {
      setDraft(settings.values);
      setText(toSettingsText(settings.values));
      setErrors({});
    }
  }, [settings.status, settings.status === "ready" ? settings.revision : null]);

  const padding = layout.compact ? 12 : 24;
  const sm = theme.fontSize?.sm ?? 12;
  const base = theme.fontSize?.base ?? 14;

  // Before the draft check, so broken settings never hang on Loading
  if (settings.status === "error" || settings.status === "invalid") {
    return (
      <View
        style={{ flex: 1, padding, gap: 12, backgroundColor: theme.colors.surface0 }}
      >
        <Text style={{ color: theme.colors.statusDanger, fontSize: base }}>
          {settings.error}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <ActionChip label="Reload" theme={theme} onPress={() => void settings.reload()} />
          <ActionChip
            label="Reset to defaults"
            theme={theme}
            danger
            onPress={() => {
              void settings.reset().then((ok) => {
                if (!ok) toast.error("Failed to reset settings.");
              });
            }}
          />
        </View>
      </View>
    );
  }

  if (settings.status === "loading" || !draft || !text) {
    return <Loading />;
  }

  const { values: persisted, revision } = settings;
  const { router, council, guards } = draft;
  const legacy = hasLegacyOverrides(draft);
  const showAdvanced = router.enabled || council.enabled || guards.enabled || legacy;

  const patchCouncil = (patch: Partial<Council>) =>
    setDraft({ ...draft, council: { ...council, ...patch } });
  const patchGuards = (patch: Partial<Guards>) =>
    setDraft({ ...draft, guards: { ...guards, ...patch } });
  const field = (key: keyof SettingsText) => ({
    value: text[key],
    onChangeText: (value: string) => setText({ ...text, [key]: value }),
    error: errors[key],
    theme,
  });

  const handleSave = async () => {
    const result = resolveSettingsDraft(draft, text, persisted);
    if (!result.ok) {
      setErrors(result.errors);
      // Every highlighted field except the panel lives under Advanced
      if (Object.keys(result.errors).some((key) => key !== "panel")) {
        setAdvancedOpen(true);
      }
      toast.error(result.message);
      return;
    }
    setErrors({});
    if (await settings.save(result.values, revision)) {
      toast.show("Settings saved.", { variant: "success" });
      void queryClient.invalidateQueries({ queryKey: ["paseo-orchestrator-kit"] });
    } else {
      toast.error("Settings were not saved.");
    }
  };

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding, gap: 20 }}
    >
      {settings.saveError ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <Text style={{ color: theme.colors.statusDanger, fontSize: sm, flexShrink: 1 }}>
            {settings.saveError}
          </Text>
          <ActionChip label="Reload" theme={theme} onPress={() => void settings.reload()} />
        </View>
      ) : null}

      <SettingsSection title="Routing">
        <SettingsCard>
          <SettingsSwitch
            label="Enable model routing"
            value={router.enabled}
            onValueChange={(enabled) =>
              setDraft({ ...draft, router: { ...router, enabled } })
            }
          />
          {router.enabled ? (
            <View style={{ padding: 12 }}>
              <RoleEditor
                roles={draft.roles}
                roleId={roleId}
                catalog={catalog}
                theme={theme}
                onSelectRole={setRoleId}
                onChangeRoles={(roles) => setDraft({ ...draft, roles })}
              />
            </View>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Council">
        <SettingsCard>
          <SettingsSwitch
            label="Enable Expert Council"
            value={council.enabled}
            onValueChange={(enabled) => patchCouncil({ enabled })}
          />
          {council.enabled ? (
            <PanelEditor
              panel={council.panel}
              catalog={catalog}
              error={errors.panel}
              theme={theme}
              onChange={(panel) => patchCouncil({ panel })}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Guardrails">
        <SettingsCard>
          <SettingsSwitch
            label="Enable guardrails"
            value={guards.enabled}
            onValueChange={(enabled) => patchGuards({ enabled })}
          />
          {guards.enabled
            ? GUARD_RULES.map(({ key, label }) => (
                <SettingsSelect
                  key={key}
                  label={label}
                  value={guards[key]}
                  options={GUARD_MODES}
                  onValueChange={(mode) => patchGuards({ [key]: mode })}
                />
              ))
            : null}
        </SettingsCard>
      </SettingsSection>

      {showAdvanced ? (
        <View style={{ gap: 12 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: advancedOpen }}
            onPress={() => setAdvancedOpen((v) => !v)}
            style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
          >
            <Icon
              name={advancedOpen ? "ChevronDown" : "ChevronRight"}
              size={14}
              color={theme.colors.foregroundMuted}
            />
            <Text style={{ color: theme.colors.foreground, fontSize: base }}>Advanced</Text>
          </Pressable>

          {advancedOpen ? (
            <SettingsCard>
              {router.enabled || council.enabled ? (
                <>
                  <Field label="Exhausted below (%)" {...field("exhausted")} />
                  <Field label="Tight below (%)" {...field("conserve")} />
                  <Field label="Abundant from (%)" {...field("abundant")} />
                  <View style={{ padding: 12 }}>
                    <ExclusionEditor
                      label="Excluded models"
                      excluded={draft.excluded}
                      catalog={catalog}
                      theme={theme}
                      onChange={(excluded) => setDraft({ ...draft, excluded })}
                    />
                  </View>
                </>
              ) : null}

              {router.enabled ? (
                <>
                  <View style={{ padding: 12 }}>
                    <RoleLimitsEditor
                      roles={draft.roles}
                      roleId={roleId}
                      catalog={catalog}
                      theme={theme}
                      onChangeRoles={(roles) => setDraft({ ...draft, roles })}
                    />
                  </View>
                  <SettingsSwitch
                    label="Allow record_cooldown tool"
                    value={router.recordCooldown}
                    onValueChange={(recordCooldown) =>
                      setDraft({ ...draft, router: { ...router, recordCooldown } })
                    }
                  />
                </>
              ) : null}

              {council.enabled ? (
                <>
                  <SettingsSwitch
                    label="Skip /council billing confirmation"
                    value={council.preapprovedBilling}
                    onValueChange={(preapprovedBilling) =>
                      patchCouncil({ preapprovedBilling })
                    }
                  />
                  <SettingsSwitch
                    label="Strict read-only panelists"
                    value={council.strictReadOnly}
                    onValueChange={(strictReadOnly) => patchCouncil({ strictReadOnly })}
                  />
                  <Field label="Round timeout (s)" {...field("roundSeconds")} />
                  <Field label="Keep runs" {...field("keepRuns")} />
                </>
              ) : null}

              {guards.enabled && guards.hardReset !== "off" ? (
                <>
                  <Field label="Protected branches" {...field("protectedBranches")} />
                  <SettingsSelect
                    label="Unknown branch"
                    value={guards.unknownBranch}
                    options={[
                      { label: "Protect", value: "protect" },
                      { label: "Audit", value: "audit-only" },
                    ]}
                    onValueChange={(unknownBranch) => patchGuards({ unknownBranch })}
                  />
                </>
              ) : null}
              {guards.enabled ? (
                <SettingsSwitch
                  label="Notify on denial"
                  value={guards.notify}
                  onValueChange={(notify) => patchGuards({ notify })}
                />
              ) : null}

              {legacy ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm, padding: 12 }}>
                  Legacy overrides active
                </Text>
              ) : null}
            </SettingsCard>
          ) : null}
        </View>
      ) : null}

      <Pressable
        accessibilityRole="button"
        disabled={settings.saving}
        onPress={() => void handleSave()}
        style={{
          paddingHorizontal: 16,
          paddingVertical: 12,
          borderRadius: 8,
          backgroundColor: theme.colors.accent,
          alignItems: "center",
          opacity: settings.saving ? 0.5 : 1,
        }}
      >
        <Text
          style={{
            color: theme.colors.accentForeground,
            fontSize: base,
            fontWeight: "700",
          }}
        >
          {settings.saving ? "Saving..." : "Save"}
        </Text>
      </Pressable>
    </ScrollView>
  );
}
