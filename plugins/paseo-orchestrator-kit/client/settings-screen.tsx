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
  SettingsInput,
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
  const [showGlobalExcludePicker, setShowGlobalExcludePicker] = useState(false);
  const [showManualCouncilPicker, setShowManualCouncilPicker] = useState(false);
  const [branchesText, setBranchesText] = useState("main, master");

  useEffect(() => {
    if (settings.status === "ready") {
      setDraft(settings.values);
      setBranchesText(settings.values.guards.protectedBranches.join(", "));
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

  const handleSave = async () => {
    const protectedBranches = branchesText
      .split(",")
      .map((b) => b.trim())
      .filter(Boolean);

    const candidate: OrchestratorSettings = {
      ...draft,
      guards: {
        ...draft.guards,
        protectedBranches:
          protectedBranches.length > 0 ? protectedBranches : ["main", "master"],
      },
    };

    const parsed = settingsSchema.safeParse(candidate);
    if (!parsed.success) {
      toast.error(parsed.error.issues[0]?.message ?? "Invalid settings configuration.");
      return;
    }

    const ok = await settings.save(parsed.data, settings.revision);
    if (ok) {
      toast.show("Settings saved.", { variant: "success" });
      void queryClient.invalidateQueries({ queryKey: ["paseo-orchestrator-kit"] });
    } else {
      toast.error(
        settings.saveError ??
          "Failed to save settings (possible revision conflict; reload and retry).",
      );
    }
  };

  const catalog = catalogQuery.data;

  const toggleId = (list: readonly string[], id: string): string[] =>
    list.includes(id) ? list.filter((x) => x !== id) : [...list, id];

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding, gap: 20 }}
    >
      {/* 1. General & Quota Thresholds */}
      <SettingsSection title="General & Quota Thresholds">
        <SettingsCard>
          <SettingsSwitch
            label="Show composer pill"
            hint="Displays compact quota, cooldown, council, or guardrail status above agent composers."
            value={draft.showPill}
            onValueChange={(showPill) => setDraft({ ...draft, showPill })}
          />
          <SettingsInput
            label="Exhausted threshold (%)"
            hint="Below this percentage, models are treated as exhausted (default: 10)."
            initialValue={String(draft.thresholds.exhausted)}
            onChangeText={(v) => {
              const n = Number(v);
              if (Number.isFinite(n)) {
                setDraft({
                  ...draft,
                  thresholds: { ...draft.thresholds, exhausted: n },
                });
              }
            }}
          />
          <SettingsInput
            label="Conserve / tight threshold (%)"
            hint="Below this percentage, quota is classified as tight (default: 25)."
            initialValue={String(draft.thresholds.conserve)}
            onChangeText={(v) => {
              const n = Number(v);
              if (Number.isFinite(n)) {
                setDraft({
                  ...draft,
                  thresholds: { ...draft.thresholds, conserve: n },
                });
              }
            }}
          />
          <SettingsInput
            label="Abundant threshold (%)"
            hint="At or above this percentage, quota is classified as abundant (default: 60)."
            initialValue={String(draft.thresholds.abundant)}
            onChangeText={(v) => {
              const n = Number(v);
              if (Number.isFinite(n)) {
                setDraft({
                  ...draft,
                  thresholds: { ...draft.thresholds, abundant: n },
                });
              }
            }}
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

      {/* 3. Expert Council */}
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
          <SettingsInput
            label="Round timeout (seconds)"
            hint="Absolute deadline per debate round (15-300 seconds)."
            initialValue={String(draft.council.roundSeconds)}
            onChangeText={(v) => {
              const n = Number.parseInt(v, 10);
              if (Number.isFinite(n)) {
                setDraft({
                  ...draft,
                  council: { ...draft.council, roundSeconds: n },
                });
              }
            }}
          />
          <SettingsInput
            label="Recent run retention"
            hint="Number of completed council runs kept in ~/.paseo/orchestrator-kit-state.json (0-50)."
            initialValue={String(draft.council.keepRuns)}
            onChangeText={(v) => {
              const n = Number.parseInt(v, 10);
              if (Number.isFinite(n)) {
                setDraft({
                  ...draft,
                  council: { ...draft.council, keepRuns: n },
                });
              }
            }}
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

      {/* 4. Workflow Instructions */}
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

      {/* 5. Guardrails */}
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
          <SettingsInput
            label="Protected branches (comma-separated)"
            hint="Exact branch names or prefix wildcards such as release/*."
            initialValue={branchesText}
            onChangeText={setBranchesText}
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
