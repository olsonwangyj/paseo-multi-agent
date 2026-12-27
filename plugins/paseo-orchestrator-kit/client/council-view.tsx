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
import {
  councilAbortRpc,
  councilClearRpc,
  councilDraftGetRpc,
  councilGetRpc,
  councilListRpc,
  councilPreviewRpc,
  councilStartRpc,
} from "../shared/rpc";
import {
  ActionChip,
  formatHeadroom,
  generateClientUuidV4,
  PillBadge,
  tierColor,
} from "./settings-controls";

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
  const [billingApproved, setBillingApproved] = useState(false);
  const [requestId, setRequestId] = useState(() => generateClientUuidV4());
  const [selectedRunId, setSelectedRunId] = useState<string | null>(
    initialRunId ?? null,
  );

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

  const sm = theme.fontSize?.sm ?? 12;
  const base = theme.fontSize?.base ?? 14;
  const lg = theme.fontSize?.lg ?? 18;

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

  const startMutation = useMutation({
    mutationFn: () =>
      startCouncil({
        requestId,
        workspaceId,
        ...(triggerAgentId ? { agentId: triggerAgentId } : {}),
        ...(activeDraftId ? { draftId: activeDraftId } : {}),
        question: question.trim(),
        billingApproved,
      }),
    onSuccess: (res) => {
      setSelectedRunId(res.runId);
      setQuestion("");
      setTriggerAgentId(undefined);
      setActiveDraftId(undefined);
      setRequestId(generateClientUuidV4());
      toast.show("Expert council started.", { variant: "success" });
      void queryClient.invalidateQueries({ queryKey: ["paseo-orchestrator-kit"] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to start council.");
    },
  });

  const abortMutation = useMutation({
    mutationFn: (runId: string) => abortCouncil({ runId }),
    onSuccess: () => {
      toast.show("Abort requested for active council.", { variant: "warning" });
      void queryClient.invalidateQueries({ queryKey: ["paseo-orchestrator-kit"] });
    },
  });

  const clearMutation = useMutation({
    mutationFn: () => clearCouncils({}),
    onSuccess: (res) => {
      setSelectedRunId(null);
      toast.show(`Cleared ${res.removed} council run(s).`, { variant: "info" });
      void queryClient.invalidateQueries({ queryKey: ["paseo-orchestrator-kit"] });
    },
  });

  const preview = previewQuery.data;
  const runDetail = detailQuery.data?.run;
  const canStart =
    Boolean(workspaceId) &&
    Boolean(question.trim()) &&
    Boolean(preview?.enabled && preview?.ready) &&
    (!preview?.requiresBillingApproval || billingApproved) &&
    !startMutation.isPending;

  return (
    <View style={{ gap: 16 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: lg, fontWeight: "700" }}>
        Expert Council (3-Round Blind Debate)
      </Text>

      {/* Start new council form */}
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
        <Text style={{ color: theme.colors.foreground, fontSize: base, fontWeight: "600" }}>
          Start a manual council
        </Text>

        {workspaces.length > 0 ? (
          <View style={{ gap: 4 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
              Workspace
            </Text>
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
          </View>
        ) : (
          <Text style={{ color: theme.colors.statusWarning, fontSize: sm }}>
            Open a workspace in Paseo before starting an expert council.
          </Text>
        )}

        {preview ? (
          <View style={{ gap: 4 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
              Panel ({preview.mode}, diversity: {preview.diversityBasis}):{" "}
              {preview.panel.length > 0
                ? preview.panel
                    .map(
                      (m) =>
                        `${m.provider}/${m.model} (${m.tier} ${formatHeadroom(m.headroomPct)})`,
                    )
                    .join(" · ")
                : "Unavailable"}
            </Text>
            {!preview.enabled ? (
              <Text style={{ color: theme.colors.statusWarning, fontSize: sm }}>
                Expert council is currently disabled in Settings.
              </Text>
            ) : null}
            {preview.warnings.map((w, idx) => (
              <Text key={idx} style={{ color: theme.colors.statusWarning, fontSize: sm }}>
                {w}
              </Text>
            ))}
          </View>
        ) : null}

        <TextInput
          value={question}
          onChangeText={setQuestion}
          multiline
          placeholder="Describe the architecture, debugging, or trade-off question to debate..."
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

        {preview?.requiresBillingApproval ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => setBillingApproved((v) => !v)}
            style={{
              padding: 8,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: billingApproved
                ? theme.colors.statusSuccess
                : theme.colors.statusWarning,
              backgroundColor: theme.colors.surface2,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: sm }}>
              [{billingApproved ? "x" : " "}] I approve dispatching this prompt and anonymized peer responses to the selected providers above.
            </Text>
          </Pressable>
        ) : null}

        {triggerAgentId ? (
          <Text style={{ color: theme.colors.accent, fontSize: sm }}>
            Staged from /council on agent {triggerAgentId.slice(0, 12)}: result timeline card will be posted back to that agent.
          </Text>
        ) : null}

        <View style={{ flexDirection: "row", gap: 8 }}>
          <ActionChip
            label={
              startMutation.isPending
                ? "Starting..."
                : preview?.requiresBillingApproval
                  ? "Approve & Start Council"
                  : "Start council"
            }
            theme={theme}
            active
            disabled={!canStart}
            onPress={() => startMutation.mutate()}
          />
        </View>
      </View>

      {/* Recent Runs */}
      <View style={{ gap: 8 }}>
        <View
          style={{
            flexDirection: "row",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: base, fontWeight: "600" }}>
            Recent runs ({listQuery.data?.total ?? 0})
          </Text>
          {(listQuery.data?.total ?? 0) > 0 ? (
            <ActionChip
              label="Clear history"
              theme={theme}
              danger
              disabled={clearMutation.isPending}
              onPress={() => clearMutation.mutate()}
            />
          ) : null}
        </View>

        {listQuery.isLoading ? (
          <Loading />
        ) : (listQuery.data?.items ?? []).length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
            No council runs recorded yet.
          </Text>
        ) : (
          (listQuery.data?.items ?? []).map((item) => {
            const active = selectedRunId === item.id;
            const inProgress =
              item.status !== "completed" &&
              item.status !== "failed" &&
              item.status !== "aborted";
            return (
              <Pressable
                key={item.id}
                accessibilityRole="button"
                onPress={() => setSelectedRunId(item.id)}
                style={{
                  padding: 12,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: active ? theme.colors.accent : theme.colors.border,
                  backgroundColor: theme.colors.surface1,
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
                      flex: 1,
                    }}
                  >
                    {item.questionPreview}
                  </Text>
                  <PillBadge
                    label={item.status}
                    color={
                      item.status === "completed"
                        ? theme.colors.statusSuccess
                        : item.status === "failed"
                          ? theme.colors.statusDanger
                          : theme.colors.statusWarning
                    }
                    theme={theme}
                  />
                </View>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                  Rounds: {item.roundsCompleted}/3 · Participants: {item.participantCount} · Cleanup: {item.cleanup}
                  {item.consensus ? ` · Consensus: ${item.consensus}` : ""}
                </Text>
                {inProgress ? (
                  <View style={{ marginTop: 4, alignSelf: "flex-start" }}>
                    <ActionChip
                      label="Abort run"
                      theme={theme}
                      danger
                      onPress={() => abortMutation.mutate(item.id)}
                    />
                  </View>
                ) : null}
              </Pressable>
            );
          })
        )}
      </View>

      {/* Selected Run Details */}
      {runDetail ? (
        <View
          style={{
            padding: 14,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.accent,
            backgroundColor: theme.colors.surface1,
            gap: 10,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: base, fontWeight: "700" }}>
            Run {runDetail.id.slice(0, 8)} ({runDetail.status})
          </Text>
          <Text style={{ color: theme.colors.foreground, fontSize: sm }}>
            Question: {runDetail.question}
          </Text>

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {runDetail.panel.map((m) => (
              <PillBadge
                key={`${m.slot}-${m.label}`}
                label={`${m.label}: ${m.provider}/${m.model}`}
                color={tierColor(m.tier, theme)}
                theme={theme}
              />
            ))}
          </View>

          {runDetail.resolution ? (
            <View
              style={{
                padding: 10,
                borderRadius: 6,
                backgroundColor: theme.colors.surface2,
                gap: 6,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: base, fontWeight: "600" }}>
                Resolution ({runDetail.resolution.consensus})
              </Text>
              <Text style={{ color: theme.colors.foreground, fontSize: sm }}>
                {runDetail.resolution.recommendation}
              </Text>
              {runDetail.resolution.persuasionShifts.length > 0 ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                  Persuasion shifts: {runDetail.resolution.persuasionShifts.join(" | ")}
                </Text>
              ) : null}
              {runDetail.resolution.tradeOffs.length > 0 ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                  Trade-offs: {runDetail.resolution.tradeOffs.join(" | ")}
                </Text>
              ) : null}
            </View>
          ) : null}

          {runDetail.rounds.map((rd) => (
            <View
              key={rd.round}
              style={{
                padding: 10,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
                gap: 6,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: sm, fontWeight: "700" }}>
                Round {rd.round}
              </Text>
              {rd.entries.map((entry) => (
                <View key={`${rd.round}-${entry.slot}`} style={{ gap: 2 }}>
                  <Text style={{ color: theme.colors.foreground, fontSize: sm, fontWeight: "600" }}>
                    Proposal {entry.label} ({entry.status})
                  </Text>
                  {entry.sanitizedText ? (
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                      {entry.sanitizedText}
                    </Text>
                  ) : null}
                </View>
              ))}
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}
