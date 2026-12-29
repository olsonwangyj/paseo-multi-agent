import {
  type PluginHostProps,
  type WorkspaceRef,
  useRpc,
  useWorkspace,
  useWorkspaces,
} from "@getpaseo/plugin/client";
import { Loading, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { CouncilRun, CouncilStatus } from "../shared/council";
import { canonicalModelKey } from "../shared/models";
import {
  councilAbortRpc,
  councilClearRpc,
  councilDraftGetRpc,
  councilGetRpc,
  councilListRpc,
  councilPreviewRpc,
  councilStartRpc,
} from "../shared/rpc";
import { ActionChip, ConfirmChip, PillBadge, tierColor } from "./settings-controls";
import { generateClientUuidV4 } from "./utils";

function isFinished(status: CouncilStatus): boolean {
  return status === "completed" || status === "failed" || status === "aborted";
}

function statusColor(status: CouncilStatus, theme: PluginHostProps["theme"]): string {
  if (status === "completed") return theme.colors.statusSuccess;
  if (status === "failed") return theme.colors.statusDanger;
  return theme.colors.statusWarning;
}

function WorkspaceOptionChip({
  workspaceRef,
  active,
  onSelect,
  theme,
}: {
  workspaceRef: WorkspaceRef;
  active: boolean;
  onSelect: (id: string) => void;
  theme: PluginHostProps["theme"];
}) {
  const name = useWorkspace(workspaceRef, (w) => w.name);
  const label = name ?? workspaceRef.id.slice(0, 12);
  return (
    <ActionChip
      label={label}
      theme={theme}
      active={active}
      onPress={() => onSelect(workspaceRef.id)}
    />
  );
}

export function CouncilView({
  theme,
  initialRunId,
  initialWorkspaceId,
  initialDraftId,
}: {
  theme: PluginHostProps["theme"];
  initialRunId?: string;
  initialWorkspaceId?: string;
  initialDraftId?: string;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const workspaces = useWorkspaces();

  const [workspaceId, setWorkspaceId] = useState<string>(
    initialWorkspaceId ?? workspaces[0]?.id ?? "",
  );
  const [question, setQuestion] = useState("");
  const [triggerAgentId, setTriggerAgentId] = useState<string | undefined>(
    undefined,
  );
  const [activeDraftId, setActiveDraftId] = useState<string | undefined>(
    initialDraftId,
  );
  // The workspace and panel the user approved, so an approval never carries over to another
  const [approvedPanel, setApprovedPanel] = useState<string | null>(null);
  const [requestId, setRequestId] = useState(() => generateClientUuidV4());
  const [selectedRunId, setSelectedRunId] = useState<string | null>(
    initialRunId ?? null,
  );
  const [expandedRunIds, setExpandedRunIds] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    if (!workspaceId && workspaces.length > 0) {
      setWorkspaceId(workspaces[0].id);
    }
  }, [workspaceId, workspaces]);

  useEffect(() => {
    if (initialRunId) {
      setSelectedRunId(initialRunId);
    }
  }, [initialRunId]);

  useEffect(() => {
    if (initialDraftId) {
      setActiveDraftId(initialDraftId);
    }
  }, [initialDraftId]);

  const previewCouncil = useRpc(councilPreviewRpc);
  const getDraft = useRpc(councilDraftGetRpc);
  const startCouncil = useRpc(councilStartRpc);
  const abortCouncil = useRpc(councilAbortRpc);
  const listCouncils = useRpc(councilListRpc);
  const getCouncil = useRpc(councilGetRpc);
  const clearCouncils = useRpc(councilClearRpc);

  const draftQuery = useQuery({
    queryKey: ["paseo-orchestrator-kit", "council-draft", activeDraftId],
    enabled: Boolean(activeDraftId),
    queryFn: () => getDraft({ draftId: activeDraftId! }),
  });

  useEffect(() => {
    const loaded = draftQuery.data?.draft;
    if (!loaded) return;
    setQuestion(loaded.question);
    setWorkspaceId(loaded.workspaceId);
    setTriggerAgentId(loaded.agentId);
  }, [draftQuery.data?.draft?.draftId]);

  const previewQuery = useQuery({
    queryKey: ["paseo-orchestrator-kit", "council-preview", workspaceId],
    enabled: Boolean(workspaceId),
    queryFn: () => previewCouncil({ workspaceId }),
  });

  const listQuery = useQuery({
    queryKey: ["paseo-orchestrator-kit", "council-list"],
    queryFn: () => listCouncils({ cursor: 0, limit: 20 }),
  });

  const detailQuery = useQuery({
    queryKey: ["paseo-orchestrator-kit", "council-detail", selectedRunId],
    enabled: Boolean(selectedRunId),
    queryFn: () => getCouncil({ runId: selectedRunId! }),
  });

  const preview = previewQuery.data;
  const panelKeys = (preview?.panel ?? []).map((m) =>
    canonicalModelKey(m.provider, m.model),
  );
  const panelIdentity = JSON.stringify([workspaceId, ...panelKeys]);
  const billingApproved = approvedPanel === panelIdentity;
  useEffect(() => {
    setApprovedPanel(null);
  }, [panelIdentity]);

  const startMutation = useMutation({
    mutationFn: () =>
      startCouncil({
        requestId,
        workspaceId,
        ...(triggerAgentId ? { agentId: triggerAgentId } : {}),
        ...(activeDraftId ? { draftId: activeDraftId } : {}),
        question: question.trim(),
        billingApproved,
        expectedPanelKeys: panelKeys,
      }),
    onSuccess: (res) => {
      setSelectedRunId(res.runId);
      setQuestion("");
      setTriggerAgentId(undefined);
      setActiveDraftId(undefined);
      setRequestId(generateClientUuidV4());
      setApprovedPanel(null);
      void queryClient.invalidateQueries({ queryKey: ["paseo-orchestrator-kit"] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to start council.");
      // The panel may have changed since it was shown
      void queryClient.invalidateQueries({
        queryKey: ["paseo-orchestrator-kit", "council-preview"],
      });
    },
  });

  const abortMutation = useMutation({
    mutationFn: (runId: string) => abortCouncil({ runId }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["paseo-orchestrator-kit"] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to abort council.");
    },
  });

  const clearMutation = useMutation({
    mutationFn: () => clearCouncils({}),
    onSuccess: () => {
      setSelectedRunId(null);
      void queryClient.invalidateQueries({ queryKey: ["paseo-orchestrator-kit"] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to clear runs.");
    },
  });

  const runDetail = selectedRunId ? detailQuery.data?.run : null;
  const runs = listQuery.data?.items ?? [];
  const canStart =
    Boolean(workspaceId) &&
    Boolean(question.trim()) &&
    Boolean(preview?.enabled && preview.ready) &&
    (!preview?.requiresBillingApproval || billingApproved) &&
    !startMutation.isPending;

  const sm = theme.fontSize?.sm ?? 12;
  const base = theme.fontSize?.base ?? 14;
  const muted = { color: theme.colors.foregroundMuted, fontSize: sm };
  const warning = { color: theme.colors.statusWarning, fontSize: sm };

  const toggleRounds = (runId: string) =>
    setExpandedRunIds((prev) => {
      const next = new Set(prev);
      if (!next.delete(runId)) next.add(runId);
      return next;
    });

  return (
    <View style={{ gap: 16 }}>
      {workspaces.length > 1 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {workspaces.slice(0, 8).map((ws) => (
            <WorkspaceOptionChip
              key={ws.key}
              workspaceRef={ws}
              active={workspaceId === ws.id}
              onSelect={setWorkspaceId}
              theme={theme}
            />
          ))}
        </View>
      ) : null}

      {!workspaceId ? (
        <Text style={muted}>Open a workspace to start a council.</Text>
      ) : previewQuery.isLoading ? (
        <Loading />
      ) : !preview ? (
        <Text style={warning}>The council panel could not be loaded.</Text>
      ) : !preview.enabled ? (
        <Text style={muted}>Expert Council is off. Turn it on in Settings.</Text>
      ) : (
        <View style={{ gap: 10 }}>
          {panelKeys.length > 0 ? (
            <Text style={muted}>{panelKeys.join(" · ")}</Text>
          ) : null}
          {!preview.ready
            ? preview.warnings.map((text) => (
                <Text key={text} style={warning}>
                  {text}
                </Text>
              ))
            : null}

          <TextInput
            value={question}
            onChangeText={setQuestion}
            multiline
            placeholder="Question for the council"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={{
              minHeight: 72,
              padding: 10,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
              color: theme.colors.foreground,
              fontSize: sm,
            }}
          />

          {preview.requiresBillingApproval ? (
            <Pressable
              accessibilityRole="checkbox"
              accessibilityState={{ checked: billingApproved }}
              onPress={() => setApprovedPanel(billingApproved ? null : panelIdentity)}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: sm }}>
                [{billingApproved ? "x" : " "}] Send to these models. Usage may be billed.
              </Text>
            </Pressable>
          ) : null}

          <View style={{ alignSelf: "flex-start" }}>
            <ActionChip
              label={startMutation.isPending ? "Starting..." : "Start council"}
              theme={theme}
              active
              disabled={!canStart}
              onPress={() => startMutation.mutate()}
            />
          </View>
        </View>
      )}

      {runs.length > 0 ? (
        <View style={{ gap: 8 }}>
          <View
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: base, fontWeight: "600" }}>
              Recent runs
            </Text>
            <ConfirmChip
              label="Clear"
              confirmLabel="Clear all runs"
              theme={theme}
              disabled={clearMutation.isPending}
              onConfirm={() => clearMutation.mutate()}
            />
          </View>
          {runs.map((item) => (
            <View
              key={item.id}
              style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: selectedRunId === item.id }}
                onPress={() =>
                  setSelectedRunId(selectedRunId === item.id ? null : item.id)
                }
                style={{
                  flex: 1,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  padding: 10,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor:
                    selectedRunId === item.id ? theme.colors.accent : theme.colors.border,
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{ color: theme.colors.foreground, fontSize: sm, flex: 1 }}
                >
                  {item.questionPreview}
                </Text>
                <PillBadge
                  label={item.status}
                  color={statusColor(item.status, theme)}
                  theme={theme}
                />
              </Pressable>
              {!isFinished(item.status) ? (
                <ActionChip
                  label="Abort"
                  theme={theme}
                  danger
                  disabled={abortMutation.isPending}
                  onPress={() => abortMutation.mutate(item.id)}
                />
              ) : null}
            </View>
          ))}
        </View>
      ) : null}

      {runDetail ? (
        <RunDetail
          run={runDetail}
          theme={theme}
          expanded={expandedRunIds.has(runDetail.id)}
          onToggleRounds={() => toggleRounds(runDetail.id)}
        />
      ) : null}
    </View>
  );
}

function RunDetail({
  run,
  theme,
  expanded,
  onToggleRounds,
}: {
  run: CouncilRun;
  theme: PluginHostProps["theme"];
  expanded: boolean;
  onToggleRounds: () => void;
}) {
  const sm = theme.fontSize?.sm ?? 12;
  const text = { color: theme.colors.foreground, fontSize: sm };
  const muted = { color: theme.colors.foregroundMuted, fontSize: sm };
  const strong = { ...text, fontWeight: "600" } as const;

  return (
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
      {run.resolution ? (
        <View style={{ gap: 6 }}>
          <Text style={strong}>Resolution ({run.resolution.consensus})</Text>
          <Text style={text}>{run.resolution.recommendation}</Text>
          {run.resolution.persuasionShifts.length > 0 ? (
            <Text style={muted}>Shifts: {run.resolution.persuasionShifts.join(" | ")}</Text>
          ) : null}
          {run.resolution.tradeOffs.length > 0 ? (
            <Text style={muted}>Trade-offs: {run.resolution.tradeOffs.join(" | ")}</Text>
          ) : null}
        </View>
      ) : null}
      {run.errorCode ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: sm }}>
          {run.errorCode}
        </Text>
      ) : null}

      <Text style={muted}>{run.question}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {run.panel.map((m) => (
          <PillBadge
            key={m.slot}
            label={`${m.label}: ${m.provider}/${m.model}`}
            color={tierColor(m.tier, theme)}
            theme={theme}
          />
        ))}
      </View>

      {run.rounds.length > 0 ? (
        <View style={{ alignSelf: "flex-start" }}>
          <ActionChip
            label={expanded ? "Hide rounds" : `Show rounds (${run.rounds.length})`}
            theme={theme}
            onPress={onToggleRounds}
          />
        </View>
      ) : null}
      {expanded
        ? run.rounds.map((round) => (
            <View key={round.round} style={{ gap: 6 }}>
              <Text style={strong}>Round {round.round}</Text>
              {round.entries.map((entry) => (
                <View key={entry.slot} style={{ gap: 2 }}>
                  <Text style={text}>
                    {entry.label}
                    {entry.status === "ok" ? "" : ` (${entry.status})`}
                  </Text>
                  {entry.sanitizedText ? (
                    <Text style={muted}>{entry.sanitizedText}</Text>
                  ) : null}
                </View>
              ))}
            </View>
          ))
        : null}
    </View>
  );
}
