import {
  type AgentRef,
  type PluginSurfaceProps,
  type WorkspaceRef,
  useAgent,
  useAgents,
  useRpc,
  useSettings,
  useWorkspace,
  useWorkspaces,
} from "@getpaseo/plugin/client";
import {
  Loading,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { canonicalModelKey } from "../shared/models";
import { catalogListRpc, councilClearRpc } from "../shared/rpc";
import {
  settingsDef,
  settingsSchema,
  type GuardRuleMode,
  type OrchestratorSettings,
} from "../shared/settings";
import { ModelPicker } from "./model-picker";
import { RoleEditor } from "./role-editor";
import { ActionChip } from "./settings-controls";

const EDITABLE_THREE_TRACK_COPY = `Apply this adaptive three-track workflow when orchestrating tasks:
1. Emit a 4-line Task Triage (Scope, Track, Routing, Plan) before editing files.
2. Track 0 (Direct): 1-3 files, single layer, low risk.
3. Track 1 (Focused Worker): 4-8 files or single-subsystem debugging in an isolated branch/worktree.
4. Track 2 (Full Pipeline): new subsystems, cross-layer changes, or 9+ files with read-only architecture, parallel implementation, and independent acceptance.
5. Keep commits atomic and in English; keep Expert Council manual-only; never rewrite shared history, expose credentials, or switch billing silently.`;

const GUARD_MODE_OPTIONS: readonly { label: string; value: GuardRuleMode }[] = [
  { label: "Off", value: "off" },
  { label: "Audit only", value: "audit-only" },
  { label: "Deny", value: "deny" },
];

function WorkspaceToggleChip({
  workspaceRef,
  selected,
  onToggle,
  theme,
}: {
  workspaceRef: WorkspaceRef;
  selected: boolean;
  onToggle: (id: string) => void;
  theme: PluginSurfaceProps["theme"];
}) {
  const name = useWorkspace(workspaceRef, (w) => w.name);
  return (
    <ActionChip
      label={name ?? workspaceRef.id.slice(0, 12)}
      theme={theme}
      active={selected}
      onPress={() => onToggle(workspaceRef.id)}
    />
  );
}

function AgentToggleChip({
  agentRef,
  selected,
  onToggle,
  theme,
}: {
  agentRef: AgentRef;
  selected: boolean;
  onToggle: (id: string) => void;
  theme: PluginSurfaceProps["theme"];
}) {
  const title = useAgent(agentRef, (a) => a.title);
  const background = useAgent(agentRef, (a) => a.background);
  if (background) return null;
  return (
    <ActionChip
      label={title ? title.slice(0, 24) : agentRef.id.slice(0, 10)}
      theme={theme}
      active={selected}
      onPress={() => onToggle(agentRef.id)}
    />
  );
}

function ControlledField({
  label,
  hint,
  value,
  onChangeText,
  placeholder,
  error,
  theme,
}: {
  label: string;
  hint?: string;
  value: string;
  onChangeText: (text: string) => void;
  placeholder?: string;
  error?: string | null;
  theme: PluginSurfaceProps["theme"];
}) {
  const sm = theme.fontSize?.sm ?? 12;
  return (
    <View style={{ paddingHorizontal: 12, paddingVertical: 8, gap: 4 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: sm, fontWeight: "600" }}>
        {label}
      </Text>
      {hint ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
          {hint}
        </Text>
      ) : null}
      <TextInput
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={theme.colors.foregroundMuted}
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
        <Text style={{ color: theme.colors.statusDanger, fontSize: sm }}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}

export function OrchestratorSettingsScreen({
  theme,
  layout,
}: PluginSurfaceProps) {
  const settings = useSettings(settingsDef);
  const toast = useToast();
  const queryClient = useQueryClient();
  const workspaces = useWorkspaces();
  const agents = useAgents();

  const listCatalog = useRpc(catalogListRpc);
  const clearCouncils = useRpc(councilClearRpc);

  const catalogQuery = useQuery({
    queryKey: ["paseo-orchestrator-kit", "catalog", "settings"],
    queryFn: () => listCatalog({}),
  });

  const [draft, setDraft] = useState<OrchestratorSettings | null>(null);
  const [exhaustedText, setExhaustedText] = useState("10");
  const [conserveText, setConserveText] = useState("25");
  const [abundantText, setAbundantText] = useState("60");
  const [roundSecondsText, setRoundSecondsText] = useState("90");
  const [keepRunsText, setKeepRunsText] = useState("10");
  const [branchesText, setBranchesText] = useState("main, master");
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  const [showGlobalExcludePicker, setShowGlobalExcludePicker] = useState(false);
  const [showManualCouncilPicker, setShowManualCouncilPicker] = useState(false);
  const [showMappingPicker, setShowMappingPicker] = useState(false);

  // Pool editor inputs
  const [poolIdInput, setPoolIdInput] = useState("");
  const [poolSourceInput, setPoolSourceInput] = useState("");
  const [poolWindowsInput, setPoolWindowsInput] = useState("");
  const [poolError, setPoolError] = useState<string | null>(null);

  // Mapping editor inputs
  const [mappingFamilyInput, setMappingFamilyInput] = useState("");
  const [mappingPoolInput, setMappingPoolInput] = useState("");
  const [mappingModeInput, setMappingModeInput] = useState("");

  useEffect(() => {
    if (settings.status === "ready") {
      setDraft(settings.values);
      setExhaustedText(String(settings.values.thresholds.exhausted));
      setConserveText(String(settings.values.thresholds.conserve));
      setAbundantText(String(settings.values.thresholds.abundant));
      setRoundSecondsText(String(settings.values.council.roundSeconds));
      setKeepRunsText(String(settings.values.council.keepRuns));
      setBranchesText(settings.values.guards.protectedBranches.join(", "));
      setFieldErrors({});
    }
  }, [settings.status, settings.status === "ready" ? settings.revision : null]);

  const clearHistoryMutation = useMutation({
    mutationFn: () => clearCouncils({}),
    onSuccess: (res) => {
      toast.show(`Cleared ${res.removed} council run(s).`, { variant: "info" });
      void queryClient.invalidateQueries({ queryKey: ["paseo-orchestrator-kit"] });
    },
  });

  const padding = layout.compact ? 12 : 24;
  const sm = theme.fontSize?.sm ?? 12;
  const base = theme.fontSize?.base ?? 14;

  // Check error / invalid BEFORE !draft so broken settings never hang on Loading
  if (settings.status === "error" || settings.status === "invalid") {
    return (
      <View
        style={{
          flex: 1,
          padding,
          backgroundColor: theme.colors.surface0,
          gap: 12,
        }}
      >
        <Text
          style={{
            color: theme.colors.statusDanger,
            fontSize: base,
            fontWeight: "600",
          }}
        >
          Settings {settings.status}: {settings.error}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <ActionChip
            label="Reload settings"
            theme={theme}
            onPress={() => void settings.reload()}
          />
          <ActionChip
            label="Reset to defaults"
            theme={theme}
            danger
            onPress={() => {
              void settings.reset().then((ok) => {
                if (ok) {
                  toast.show("Settings reset to defaults.", { variant: "success" });
                } else {
                  toast.error("Failed to reset settings.");
                }
              });
            }}
          />
        </View>
      </View>
    );
  }

  if (settings.status === "loading" || !draft) {
    return <Loading />;
  }

  const parseNumberField = (
    raw: string,
    key: string,
    label: string,
    integer: boolean,
    errors: Record<string, string>,
  ): number | null => {
    const trimmed = raw.trim();
    if (!trimmed) {
      errors[key] = `${label} is required.`;
      return null;
    }
    const parsed = integer ? Number(trimmed) : Number(trimmed);
    if (!Number.isFinite(parsed) || (integer && !Number.isInteger(parsed))) {
      errors[key] = `${label} must be a valid ${integer ? "whole " : ""}number.`;
      return null;
    }
    return parsed;
  };

  const handleSave = async () => {
    const errors: Record<string, string> = {};
    const exhausted = parseNumberField(
      exhaustedText,
      "exhausted",
      "Exhausted threshold",
      false,
      errors,
    );
    const conserve = parseNumberField(
      conserveText,
      "conserve",
      "Conserve threshold",
      false,
      errors,
    );
    const abundant = parseNumberField(
      abundantText,
      "abundant",
      "Abundant threshold",
      false,
      errors,
    );
    const roundSeconds = parseNumberField(
      roundSecondsText,
      "roundSeconds",
      "Round timeout",
      true,
      errors,
    );
    const keepRuns = parseNumberField(
      keepRunsText,
      "keepRuns",
      "Recent run retention",
      true,
      errors,
    );

    const protectedBranches = branchesText
      .split(",")
      .map((b) => b.trim())
      .filter(Boolean);
    if (protectedBranches.length === 0) {
      errors.protectedBranches = "Specify at least one protected branch.";
    }

    if (
      Object.keys(errors).length > 0 ||
      exhausted === null ||
      conserve === null ||
      abundant === null ||
      roundSeconds === null ||
      keepRuns === null
    ) {
      setFieldErrors(errors);
      toast.error("Fix the highlighted numeric or branch fields before saving.");
      return;
    }

    setFieldErrors({});

    const candidate: OrchestratorSettings = {
      ...draft,
      thresholds: { exhausted, conserve, abundant },
      council: {
        ...draft.council,
        roundSeconds,
        keepRuns,
      },
      guards: {
        ...draft.guards,
        protectedBranches,
      },
    };

    const parsed = settingsSchema.safeParse(candidate);
    if (!parsed.success) {
      toast.error(
        parsed.error.issues[0]?.message ?? "Invalid settings configuration.",
      );
      return;
    }

    const ok = await settings.save(parsed.data, settings.revision);
    if (ok) {
      toast.show("Settings saved.", { variant: "success" });
      void queryClient.invalidateQueries({ queryKey: ["paseo-orchestrator-kit"] });
    } else {
      toast.error(
        "Failed to save settings. See the banner above to reload if a revision conflict occurred.",
      );
    }
  };

  const handleAddPool = () => {
    const id = poolIdInput.trim();
    const sourceId = poolSourceInput.trim();
    const windows = poolWindowsInput
      .split(",")
      .map((w) => w.trim())
      .filter(Boolean);

    if (!id || !sourceId) {
      setPoolError("Pool ID and usage source ID are required.");
      return;
    }
    if (draft.pools.some((p) => p.id === id)) {
      setPoolError(`Pool '${id}' already exists.`);
      return;
    }
    setPoolError(null);
    setDraft({
      ...draft,
      pools: [...draft.pools, { id, sourceId, windows }],
    });
    setPoolIdInput("");
    setPoolSourceInput("");
    setPoolWindowsInput("");
  };

  const catalog = catalogQuery.data;

  const toggleId = (list: readonly string[], id: string): string[] =>
    list.includes(id) ? list.filter((x) => x !== id) : [...list, id];

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding, gap: 20 }}
    >
      {/* Reactive saveError banner (avoids stale closure reads after await settings.save) */}
      {settings.saveError ? (
        <View
          style={{
            padding: 12,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.statusDanger,
            backgroundColor: theme.colors.surface1,
            gap: 8,
          }}
        >
          <Text
            style={{
              color: theme.colors.statusDanger,
              fontSize: sm,
              fontWeight: "600",
            }}
          >
            Save error: {settings.saveError}
          </Text>
          <View style={{ alignSelf: "flex-start" }}>
            <ActionChip
              label="Reload settings"
              theme={theme}
              onPress={() => void settings.reload()}
            />
          </View>
        </View>
      ) : null}

      {/* 1. General & Quota Thresholds */}
      <SettingsSection title="General & Quota Thresholds">
        <SettingsCard>
          <SettingsSwitch
            label="Show composer pill"
            hint="Displays compact quota, cooldown, council, or guardrail status above agent composers."
            value={draft.showPill}
            onValueChange={(showPill) => setDraft({ ...draft, showPill })}
          />
          <ControlledField
            label="Exhausted threshold (%)"
            hint="Below this percentage, models are treated as exhausted (default: 10)."
            value={exhaustedText}
            onChangeText={setExhaustedText}
            error={fieldErrors.exhausted}
            theme={theme}
          />
          <ControlledField
            label="Conserve / tight threshold (%)"
            hint="Below this percentage, quota is classified as tight (default: 25)."
            value={conserveText}
            onChangeText={setConserveText}
            error={fieldErrors.conserve}
            theme={theme}
          />
          <ControlledField
            label="Abundant threshold (%)"
            hint="At or above this percentage, quota is classified as abundant (default: 60)."
            value={abundantText}
            onChangeText={setAbundantText}
            error={fieldErrors.abundant}
            theme={theme}
          />
        </SettingsCard>
      </SettingsSection>

      {/* 2. Model Routing */}
      <SettingsSection title="Model Routing">
        <SettingsCard>
          <SettingsSwitch
            label="Enable native route_model agent tool"
            hint="Attaches route_model to interactive sessions when the provider supports tools."
            value={draft.router.enabled}
            onValueChange={(enabled) =>
              setDraft({ ...draft, router: { ...draft.router, enabled } })
            }
          />
          <SettingsSwitch
            label="Enable record_cooldown agent tool"
            hint="Allows agents to record temporary rate-limit cooldowns for discovered models."
            value={draft.router.recordCooldown}
            onValueChange={(recordCooldown) =>
              setDraft({ ...draft, router: { ...draft.router, recordCooldown } })
            }
          />

          <View style={{ padding: 12, gap: 10 }}>
            <View
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: sm, fontWeight: "600" }}>
                Global model exclusions (override role pins)
              </Text>
              <ActionChip
                label={showGlobalExcludePicker ? "Close picker" : "Exclude model"}
                theme={theme}
                active={showGlobalExcludePicker}
                onPress={() => setShowGlobalExcludePicker((v) => !v)}
              />
            </View>

            {draft.excluded.length > 0 ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {draft.excluded.map((ex) => {
                  const key = canonicalModelKey(ex.provider, ex.model);
                  return (
                    <ActionChip
                      key={key}
                      label={`${key} x`}
                      theme={theme}
                      onPress={() =>
                        setDraft({
                          ...draft,
                          excluded: draft.excluded.filter(
                            (e) => canonicalModelKey(e.provider, e.model) !== key,
                          ),
                        })
                      }
                    />
                  );
                })}
              </View>
            ) : (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                No globally excluded models.
              </Text>
            )}

            {showGlobalExcludePicker ? (
              <ModelPicker
                catalog={catalog}
                theme={theme}
                allowThinkingOption={false}
                selectedKeys={draft.excluded.map((e) =>
                  canonicalModelKey(e.provider, e.model),
                )}
                onSelect={(pick) => {
                  setDraft({
                    ...draft,
                    excluded: [
                      ...draft.excluded,
                      { provider: pick.provider, model: pick.model },
                    ],
                  });
                  setShowGlobalExcludePicker(false);
                }}
              />
            ) : null}

            <RoleEditor
              draft={draft}
              catalog={catalog}
              theme={theme}
              onChangeRoles={(roles) => setDraft({ ...draft, roles })}
            />
          </View>
        </SettingsCard>
      </SettingsSection>

      {/* 3. Custom Quota Pools & Model Mappings */}
      <SettingsSection title="Quota Pools & Model Mappings">
        <SettingsCard>
          <View style={{ padding: 12, gap: 10 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: sm, fontWeight: "600" }}>
              Custom quota pools ({draft.pools.length})
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
              Map a Paseo usage source ID and optional window IDs to a reusable quota pool.
            </Text>

            {draft.pools.map((pool) => (
              <View
                key={pool.id}
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  alignItems: "center",
                  padding: 8,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface2,
                  gap: 8,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: sm, flex: 1 }}>
                  {pool.id}: source={pool.sourceId}
                  {pool.windows.length > 0 ? ` · windows=[${pool.windows.join(", ")}]` : ""}
                </Text>
                <ActionChip
                  label="Remove"
                  theme={theme}
                  danger
                  onPress={() => {
                    const nextPools = draft.pools.filter((p) => p.id !== pool.id);
                    const nextMappings = draft.mappings.map((m) =>
                      m.pool === pool.id ? { ...m, pool: undefined } : m,
                    );
                    setDraft({ ...draft, pools: nextPools, mappings: nextMappings });
                  }}
                />
              </View>
            ))}

            <View style={{ gap: 6 }}>
              <TextInput
                value={poolIdInput}
                onChangeText={setPoolIdInput}
                placeholder="Pool ID (e.g. primary-pool)"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={{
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
              <TextInput
                value={poolSourceInput}
                onChangeText={setPoolSourceInput}
                placeholder="Usage source ID (providerId from Paseo usage)"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={{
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
              <TextInput
                value={poolWindowsInput}
                onChangeText={setPoolWindowsInput}
                placeholder="Optional window IDs (comma-separated)"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={{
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
              {poolError ? (
                <Text style={{ color: theme.colors.statusDanger, fontSize: sm }}>
                  {poolError}
                </Text>
              ) : null}
              <View style={{ alignSelf: "flex-start" }}>
                <ActionChip label="Add pool" theme={theme} onPress={handleAddPool} />
              </View>
            </View>
          </View>

          <View
            style={{
              padding: 12,
              gap: 10,
              borderTopWidth: 1,
              borderTopColor: theme.colors.border,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: sm, fontWeight: "600" }}>
                Model mappings ({draft.mappings.length})
              </Text>
              <ActionChip
                label={showMappingPicker ? "Close picker" : "Add model mapping"}
                theme={theme}
                active={showMappingPicker}
                onPress={() => setShowMappingPicker((v) => !v)}
              />
            </View>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
              Override inferred model family, assign a custom quota pool, or specify a read-only council session mode per model.
            </Text>

            {draft.mappings.map((map) => {
              const key = canonicalModelKey(map.provider, map.model);
              return (
                <View
                  key={key}
                  style={{
                    flexDirection: "row",
                    justifyContent: "space-between",
                    alignItems: "center",
                    padding: 8,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface2,
                    gap: 8,
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: sm, flex: 1 }}>
                    {key}
                    {map.family ? ` · family=${map.family}` : ""}
                    {map.pool ? ` · pool=${map.pool}` : ""}
                    {map.councilModeId ? ` · mode=${map.councilModeId}` : ""}
                  </Text>
                  <ActionChip
                    label="Remove"
                    theme={theme}
                    danger
                    onPress={() =>
                      setDraft({
                        ...draft,
                        mappings: draft.mappings.filter(
                          (m) => canonicalModelKey(m.provider, m.model) !== key,
                        ),
                      })
                    }
                  />
                </View>
              );
            })}

            {showMappingPicker ? (
              <View style={{ gap: 8 }}>
                <TextInput
                  value={mappingFamilyInput}
                  onChangeText={setMappingFamilyInput}
                  placeholder="Optional family override (e.g. family-a)"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={{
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
                <TextInput
                  value={mappingPoolInput}
                  onChangeText={setMappingPoolInput}
                  placeholder="Optional pool ID (must match a configured pool above)"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={{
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
                <TextInput
                  value={mappingModeInput}
                  onChangeText={setMappingModeInput}
                  placeholder="Optional councilModeId (e.g. plan)"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={{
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
                <ModelPicker
                  catalog={catalog}
                  theme={theme}
                  allowThinkingOption={false}
                  selectedKeys={draft.mappings.map((m) =>
                    canonicalModelKey(m.provider, m.model),
                  )}
                  onSelect={(pick) => {
                    const family = mappingFamilyInput.trim() || undefined;
                    const pool = mappingPoolInput.trim() || undefined;
                    const councilModeId = mappingModeInput.trim() || undefined;
                    if (pool && !draft.pools.some((p) => p.id === pool)) {
                      toast.error(`Unknown quota pool '${pool}'. Add the pool first.`);
                      return;
                    }
                    setDraft({
                      ...draft,
                      mappings: [
                        ...draft.mappings,
                        {
                          provider: pick.provider,
                          model: pick.model,
                          ...(family ? { family } : {}),
                          ...(pool ? { pool } : {}),
                          ...(councilModeId ? { councilModeId } : {}),
                        },
                      ],
                    });
                    setMappingFamilyInput("");
                    setMappingPoolInput("");
                    setMappingModeInput("");
                    setShowMappingPicker(false);
                  }}
                />
              </View>
            ) : null}
          </View>
        </SettingsCard>
      </SettingsSection>

      {/* 4. Expert Council */}
      <SettingsSection title="Expert Council (Manual Trigger Only)">
        <SettingsCard>
          <SettingsSwitch
            label="Enable Expert Council"
            hint="Runs a deterministic 3-round blind debate only when triggered manually via /council, Command Center, or Dashboard."
            value={draft.council.enabled}
            onValueChange={(enabled) =>
              setDraft({ ...draft, council: { ...draft.council, enabled } })
            }
          />
          <SettingsSwitch
            label="Pre-approve billing for direct /council dispatch"
            hint="When enabled, /council <question> starts immediately without pausing on the Dashboard approval screen. Keep disabled to review selected providers and potential billing before every dispatch."
            value={draft.council.preapprovedBilling}
            onValueChange={(preapprovedBilling) =>
              setDraft({
                ...draft,
                council: { ...draft.council, preapprovedBilling },
              })
            }
          />
          <SettingsSelect
            label="Panel selection mode"
            hint="Automatic selects up to 3 diverse families; Manual lets you pick any 2 or 3 distinct selectable models."
            value={draft.council.panel.mode}
            options={[
              { label: "Automatic diversity", value: "auto" },
              { label: "Manual panel (2-3 models)", value: "manual" },
            ]}
            onValueChange={(mode) => {
              if (mode === "auto") {
                setDraft({
                  ...draft,
                  council: { ...draft.council, panel: { mode: "auto" } },
                });
              } else {
                const defaultMembers = (catalog?.models ?? [])
                  .slice(0, 2)
                  .map((m) => ({ provider: m.provider, model: m.model }));
                setDraft({
                  ...draft,
                  council: {
                    ...draft.council,
                    panel: { mode: "manual", members: defaultMembers },
                  },
                });
              }
            }}
          />

          {draft.council.panel.mode === "manual" ? (
            <View style={{ padding: 12, gap: 8 }}>
              <View
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  alignItems: "center",
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: sm, fontWeight: "600" }}>
                  Manual panelists ({draft.council.panel.members.length}/3, min 2)
                </Text>
                {draft.council.panel.members.length < 3 ? (
                  <ActionChip
                    label={showManualCouncilPicker ? "Close picker" : "Add panelist"}
                    theme={theme}
                    active={showManualCouncilPicker}
                    onPress={() => setShowManualCouncilPicker((v) => !v)}
                  />
                ) : null}
              </View>

              {draft.council.panel.members.map((m, idx) => {
                const key = canonicalModelKey(m.provider, m.model);
                const available = Boolean(
                  catalog?.models.some(
                    (c) => canonicalModelKey(c.provider, c.model) === key,
                  ),
                );
                return (
                  <View
                    key={`${key}-${idx}`}
                    style={{
                      flexDirection: "row",
                      justifyContent: "space-between",
                      alignItems: "center",
                      padding: 8,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: available
                        ? theme.colors.border
                        : theme.colors.statusWarning,
                      backgroundColor: theme.colors.surface2,
                    }}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: sm }}>
                      {idx + 1}. {key}
                      {m.thinkingOptionId ? ` (${m.thinkingOptionId})` : ""}
                      {available ? "" : " [unavailable]"}
                    </Text>
                    <ActionChip
                      label="Remove"
                      theme={theme}
                      danger
                      onPress={() => {
                        if (draft.council.panel.mode !== "manual") return;
                        setDraft({
                          ...draft,
                          council: {
                            ...draft.council,
                            panel: {
                              mode: "manual",
                              members: draft.council.panel.members.filter(
                                (_, i) => i !== idx,
                              ),
                            },
                          },
                        });
                      }}
                    />
                  </View>
                );
              })}

              {showManualCouncilPicker ? (
                <ModelPicker
                  catalog={catalog}
                  theme={theme}
                  allowThinkingOption
                  selectedKeys={draft.council.panel.members.map((m) =>
                    canonicalModelKey(m.provider, m.model),
                  )}
                  onSelect={(pick) => {
                    if (draft.council.panel.mode !== "manual") return;
                    if (draft.council.panel.members.length >= 3) return;
                    setDraft({
                      ...draft,
                      council: {
                        ...draft.council,
                        panel: {
                          mode: "manual",
                          members: [...draft.council.panel.members, pick],
                        },
                      },
                    });
                    setShowManualCouncilPicker(false);
                  }}
                />
              ) : null}
            </View>
          ) : null}

          <SettingsSwitch
            label="Strict read-only mode"
            hint="Requires every council panelist provider to expose a configured or detected read-only session mode."
            value={draft.council.strictReadOnly}
            onValueChange={(strictReadOnly) =>
              setDraft({
                ...draft,
                council: { ...draft.council, strictReadOnly },
              })
            }
          />
          <ControlledField
            label="Round timeout (seconds)"
            hint="Absolute deadline per debate round (15-300 seconds)."
            value={roundSecondsText}
            onChangeText={setRoundSecondsText}
            error={fieldErrors.roundSeconds}
            theme={theme}
          />
          <ControlledField
            label="Recent run retention"
            hint="Number of completed council runs kept in ~/.paseo/orchestrator-kit-state.json (0-50)."
            value={keepRunsText}
            onChangeText={setKeepRunsText}
            error={fieldErrors.keepRuns}
            theme={theme}
          />
          <SettingsAction
            label="Clear council history"
            hint="Deletes saved council transcripts from local plugin state. Archived Paseo agent histories are managed separately by Paseo."
            actionLabel={clearHistoryMutation.isPending ? "Clearing..." : "Clear history"}
            disabled={clearHistoryMutation.isPending}
            onPress={() => clearHistoryMutation.mutate()}
          />
        </SettingsCard>
      </SettingsSection>

      {/* 5. Workflow Instructions */}
      <SettingsSection title="Workflow Instructions">
        <SettingsCard>
          <SettingsSelect
            label="Workflow preset"
            hint="Applies only to future session openings of explicitly selected orchestrator agents."
            value={draft.prompt.preset}
            options={[
              { label: "Off", value: "none" },
              { label: "Three-track workflow", value: "three-track" },
              { label: "Custom instructions", value: "custom" },
            ]}
            onValueChange={(preset) =>
              setDraft({ ...draft, prompt: { ...draft.prompt, preset } })
            }
          />

          {draft.prompt.preset === "custom" ? (
            <View style={{ padding: 12, gap: 8 }}>
              <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                <Text style={{ color: theme.colors.foreground, fontSize: sm, fontWeight: "600" }}>
                  Custom instruction text
                </Text>
                <ActionChip
                  label="Load three-track template"
                  theme={theme}
                  onPress={() =>
                    setDraft({
                      ...draft,
                      prompt: {
                        ...draft.prompt,
                        custom: EDITABLE_THREE_TRACK_COPY,
                      },
                    })
                  }
                />
              </View>
              <TextInput
                value={draft.prompt.custom}
                onChangeText={(custom) =>
                  setDraft({ ...draft, prompt: { ...draft.prompt, custom } })
                }
                multiline
                placeholder="Enter workflow instructions to append to selected orchestrator sessions..."
                placeholderTextColor={theme.colors.foregroundMuted}
                style={{
                  minHeight: 100,
                  padding: 10,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface2,
                  color: theme.colors.foreground,
                  fontSize: sm,
                }}
              />
            </View>
          ) : null}

          {draft.prompt.preset !== "none" ? (
            <View style={{ padding: 12, gap: 10 }}>
              <View style={{ gap: 6 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: sm, fontWeight: "600" }}>
                  Workspace filter (empty means all workspaces)
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  {workspaces.slice(0, 12).map((ws) => (
                    <WorkspaceToggleChip
                      key={ws.key}
                      workspaceRef={ws}
                      selected={draft.prompt.workspaceIds.includes(ws.id)}
                      onToggle={(id) =>
                        setDraft({
                          ...draft,
                          prompt: {
                            ...draft.prompt,
                            workspaceIds: toggleId(draft.prompt.workspaceIds, id),
                          },
                        })
                      }
                      theme={theme}
                    />
                  ))}
                </View>
              </View>

              <View style={{ gap: 6 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: sm, fontWeight: "600" }}>
                  Explicit orchestrator agents
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                  Select which foreground agents receive workflow instructions (or tag agents with metadata orchestratorKit.role = &quot;orchestrator&quot;).
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  {agents.slice(0, 12).map((ag) => (
                    <AgentToggleChip
                      key={ag.key}
                      agentRef={ag}
                      selected={draft.prompt.agentIds.includes(ag.id)}
                      onToggle={(id) =>
                        setDraft({
                          ...draft,
                          prompt: {
                            ...draft.prompt,
                            agentIds: toggleId(draft.prompt.agentIds, id),
                          },
                        })
                      }
                      theme={theme}
                    />
                  ))}
                </View>
              </View>
            </View>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      {/* 6. Guardrails */}
      <SettingsSection title="Code-Level Guardrails">
        <SettingsCard>
          <SettingsSwitch
            label="Enable guardrails"
            hint="Inspects pending tool permission requests, terminal launches, and setup/teardown/port commands."
            value={draft.guards.enabled}
            onValueChange={(enabled) =>
              setDraft({ ...draft, guards: { ...draft.guards, enabled } })
            }
          />
          <SettingsRow
            label="Paseo 0.22.4 enforcement boundaries"
            hint="Terminal creation and setup/teardown/port command hooks wait for rejection before launch. Tool permission hooks are asynchronous: a rapid manual approval can race ahead of plugin denial, and provider-internal executions that bypass Paseo permission prompts are not intercepted."
          />
          <SettingsSelect
            label="Git force-push"
            value={draft.guards.forcePush}
            options={GUARD_MODE_OPTIONS}
            onValueChange={(forcePush) =>
              setDraft({ ...draft, guards: { ...draft.guards, forcePush } })
            }
          />
          <SettingsSelect
            label="Git force-with-lease"
            value={draft.guards.forceWithLease}
            options={GUARD_MODE_OPTIONS}
            onValueChange={(forceWithLease) =>
              setDraft({ ...draft, guards: { ...draft.guards, forceWithLease } })
            }
          />
          <SettingsSelect
            label="Git hard reset on protected branch"
            value={draft.guards.hardReset}
            options={GUARD_MODE_OPTIONS}
            onValueChange={(hardReset) =>
              setDraft({ ...draft, guards: { ...draft.guards, hardReset } })
            }
          />
          <SettingsSelect
            label="Sensitive credential file read"
            value={draft.guards.secretRead}
            options={GUARD_MODE_OPTIONS}
            onValueChange={(secretRead) =>
              setDraft({ ...draft, guards: { ...draft.guards, secretRead } })
            }
          />
          <SettingsSelect
            label="Credential material export or transfer"
            value={draft.guards.secretExport}
            options={GUARD_MODE_OPTIONS}
            onValueChange={(secretExport) =>
              setDraft({ ...draft, guards: { ...draft.guards, secretExport } })
            }
          />
          <ControlledField
            label="Protected branches (comma-separated)"
            hint="Exact branch names or prefix wildcards such as release/*."
            value={branchesText}
            onChangeText={setBranchesText}
            error={fieldErrors.protectedBranches}
            theme={theme}
          />
          <SettingsSelect
            label="Unknown branch policy (hard reset)"
            value={draft.guards.unknownBranch}
            options={[
              { label: "Protect (apply hard-reset rule)", value: "protect" },
              { label: "Audit only when branch is unknown", value: "audit-only" },
            ]}
            onValueChange={(unknownBranch) =>
              setDraft({ ...draft, guards: { ...draft.guards, unknownBranch } })
            }
          />
          <SettingsSwitch
            label="Notify on confirmed denial"
            hint="Sends a sanitized Paseo notification after a confirmed denial or launch rejection."
            value={draft.guards.notify}
            onValueChange={(notify) =>
              setDraft({ ...draft, guards: { ...draft.guards, notify } })
            }
          />
        </SettingsCard>
      </SettingsSection>

      {/* Save bar */}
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
          {settings.saving ? "Saving..." : "Save host configuration"}
        </Text>
      </Pressable>
    </ScrollView>
  );
}
