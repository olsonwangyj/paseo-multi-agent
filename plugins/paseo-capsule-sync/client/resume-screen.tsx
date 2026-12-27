import {
  type AgentRef,
  type PluginScreenProps,
  useAgent,
  useAgents,
  useRpc,
} from "@getpaseo/plugin/client";
import { copyText, Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  captureNowRpc,
  inspectCapsuleRpc,
  listCapsulesRpc,
  resumeCapsuleRpc,
  retryCapsuleRpc,
  statusCapsuleRpc,
  type CapsuleSummaryItem,
  type ResumeMode,
} from "../shared/rpc";
import { hostIdSchema, type HostId } from "../shared/schemas";
import {
  badgeColor,
  badgeLabel,
  formatRelativeAge,
  generateClientUuidV4,
} from "./format";

function CaptureAgentChip({
  agentRef,
  onCapture,
  busy,
  theme,
}: {
  agentRef: AgentRef;
  onCapture: (agentId: string) => void;
  busy: boolean;
  theme: PluginScreenProps["theme"];
}) {
  const title = useAgent(agentRef, (a) => a.title);
  const status = useAgent(agentRef, (a) => a.status);
  const background = useAgent(agentRef, (a) => a.background);
  if (background || status === "closed") return null;

  const label = title ? title.slice(0, 32) : `Agent ${agentRef.id.slice(0, 8)}`;
  return (
    <Pressable
      accessibilityRole="button"
      disabled={busy}
      onPress={() => onCapture(agentRef.id)}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        opacity: busy ? 0.6 : 1,
      }}
    >
      <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }}>
        Capture: {label}
      </Text>
    </Pressable>
  );
}

export function ResumeScreen({ theme, layout, params, navigation }: PluginScreenProps) {
  const toast = useToast();
  const queryClient = useQueryClient();

  const parsedInitialHost = hostIdSchema.safeParse(params.host);
  const initialFilter: "all" | HostId = parsedInitialHost.success ? parsedInitialHost.data : "all";
  const [hostFilter, setHostFilter] = useState<"all" | HostId>(initialFilter);

  useEffect(() => {
    const parsed = hostIdSchema.safeParse(params.host);
    if (parsed.success) {
      setHostFilter(parsed.data);
    }
  }, [params.host]);
  const [selected, setSelected] = useState<{
    sessionId: string;
    rev: string;
    sourceHost: HostId;
    divergedItem?: CapsuleSummaryItem;
  } | null>(null);
  const [resumeMode, setResumeMode] = useState<ResumeMode>("full");
  const [selectedRepoId, setSelectedRepoId] = useState<string | undefined>(undefined);
  const [ackWarnings, setAckWarnings] = useState(false);
  const [operationId, setOperationId] = useState<string>(() => generateClientUuidV4());
  const [fallbackPrompt, setFallbackPrompt] = useState<string | null>(null);

  const listCapsules = useRpc(listCapsulesRpc);
  const inspectCapsule = useRpc(inspectCapsuleRpc);
  const captureNow = useRpc(captureNowRpc);
  const resumeCapsule = useRpc(resumeCapsuleRpc);
  const fetchStatus = useRpc(statusCapsuleRpc);
  const retryQueue = useRpc(retryCapsuleRpc);

  const localAgentRefs = useAgents();

  const listQuery = useQuery({
    queryKey: ["paseo-capsule-sync", "list", hostFilter],
    queryFn: () =>
      listCapsules({
        hostFilter: hostFilter === "all" ? undefined : hostFilter,
        limit: 50,
      }),
  });

  const statusQuery = useQuery({
    queryKey: ["paseo-capsule-sync", "status"],
    queryFn: () => fetchStatus({}),
  });

  const inspectQuery = useQuery({
    queryKey: ["paseo-capsule-sync", "inspect", selected?.sessionId, selected?.rev],
    enabled: selected !== null,
    queryFn: () =>
      inspectCapsule({
        sessionId: selected!.sessionId,
        rev: selected!.rev,
        sourceHost: selected!.sourceHost,
      }),
  });

  const captureMutation = useMutation({
    mutationFn: (agentId: string) => captureNow({ agentId }),
    onSuccess: (res) => {
      toast.show(res.message, { variant: res.scheduled ? "success" : "warning" });
      void queryClient.invalidateQueries({ queryKey: ["paseo-capsule-sync"] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Capture failed.");
    },
  });

  const retryMutation = useMutation({
    mutationFn: () => retryQueue({}),
    onSuccess: (res) => {
      toast.show(`Published ${res.published}, remaining ${res.remaining}.`, {
        variant: res.remaining === 0 ? "success" : "info",
      });
      void queryClient.invalidateQueries({ queryKey: ["paseo-capsule-sync"] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Retry failed.");
    },
  });

  const resumeMutation = useMutation({
    mutationFn: async () => {
      if (!selected) throw new Error("Select a capsule first.");
      return resumeCapsule({
        sessionId: selected.sessionId,
        rev: selected.rev,
        sourceHost: selected.sourceHost,
        operationId,
        mode: resumeMode,
        selectedRepoCandidateId: selectedRepoId,
        acknowledgeWarnings: ackWarnings,
      });
    },
    onSuccess: (res) => {
      if (!res.ok) {
        toast.error(res.error?.message ?? "Resume failed.");
        return;
      }
      setOperationId(generateClientUuidV4());
      if (res.delivery === "initial-prompt" && res.initialPrompt) {
        setFallbackPrompt(res.initialPrompt);
      } else {
        setFallbackPrompt(null);
      }
      toast.show(
        res.worktreePath
          ? "Restored into fresh worktree and started local agent."
          : "Started local agent with conversation context.",
        { variant: "success" },
      );
      if (res.agentId && navigation) {
        navigation.openAgent({ agentId: res.agentId });
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Resume failed.");
    },
  });

  const styles = useMemo(() => {
    const pad = layout.compact ? 12 : 24;
    const base = theme.fontSize?.base ?? 14;
    const sm = theme.fontSize?.sm ?? 12;
    const lg = theme.fontSize?.lg ?? 18;
    const xl = theme.fontSize?.xl ?? 22;
    return {
      pad,
      base,
      sm,
      lg,
      xl,
    };
  }, [theme, layout.compact]);

  const selectCapsule = (
    item: CapsuleSummaryItem,
    override?: { rev: string; sourceHost: HostId },
  ) => {
    setSelected({
      sessionId: item.sessionId,
      rev: override?.rev ?? item.rev,
      sourceHost: override?.sourceHost ?? item.sourceHost,
      divergedItem: item.relation === "diverged" ? item : undefined,
    });
    setSelectedRepoId(undefined);
    setAckWarnings(false);
    setFallbackPrompt(null);
    setOperationId(generateClientUuidV4());
    setResumeMode(
      item.codeStatus === "exact" || item.codeStatus === "filtered"
        ? "full"
        : "conversation-only",
    );
  };

  const hostFilterOptions = useMemo(() => {
    const hosts = new Set<HostId>(listQuery.data?.knownHosts ?? []);
    for (const item of listQuery.data?.items ?? []) {
      hosts.add(item.sourceHost);
      for (const headHost of Object.keys(item.headsByHost)) {
        hosts.add(headHost);
      }
    }
    if (hostFilter !== "all") {
      hosts.add(hostFilter);
    }
    return ["all", ...Array.from(hosts).sort()] as const;
  }, [listQuery.data?.knownHosts, listQuery.data?.items, hostFilter]);

  const inspected = inspectQuery.data;
  const requiresAck =
    Boolean(inspected && inspected.warnings.length > 0) ||
    Boolean(selected?.divergedItem);

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: styles.pad, gap: 16 }}
    >
      {/* Header */}
      <View
        style={{
          flexDirection: layout.compact ? "column" : "row",
          justifyContent: "space-between",
          alignItems: layout.compact ? "flex-start" : "center",
          gap: 10,
        }}
      >
        <View style={{ gap: 2 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: styles.xl, fontWeight: "700" }}>
            Continue across machines
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: styles.sm }}>
            {statusQuery.data
              ? `Host: ${statusQuery.data.hostId} · Backend: ${statusQuery.data.backend} · Queue: ${statusQuery.data.queueDepth} · PUTs today: ${statusQuery.data.putsToday}/${statusQuery.data.maxDailyPuts}`
              : "Loading Capsule Sync status..."}
          </Text>
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <Pressable
            accessibilityRole="button"
            onPress={() => void listQuery.refetch()}
            style={{
              paddingHorizontal: 12,
              paddingVertical: 8,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: styles.sm }}>Refresh</Text>
          </Pressable>

          {statusQuery.data && statusQuery.data.queueDepth > 0 ? (
            <Pressable
              accessibilityRole="button"
              disabled={retryMutation.isPending}
              onPress={() => retryMutation.mutate()}
              style={{
                paddingHorizontal: 12,
                paddingVertical: 8,
                borderRadius: 6,
                backgroundColor: theme.colors.accent,
              }}
            >
              <Text style={{ color: theme.colors.accentForeground, fontSize: styles.sm, fontWeight: "600" }}>
                {retryMutation.isPending ? "Retrying..." : "Retry queue"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* Capture now bar for open local agents */}
      {localAgentRefs.length > 0 ? (
        <View
          style={{
            padding: 12,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            gap: 8,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: styles.sm, fontWeight: "600" }}>
            Capture now (local agents)
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {localAgentRefs.slice(0, 6).map((ref) => (
              <CaptureAgentChip
                key={ref.key}
                agentRef={ref}
                busy={captureMutation.isPending}
                onCapture={(agentId) => captureMutation.mutate(agentId)}
                theme={theme}
              />
            ))}
          </View>
        </View>
      ) : null}

      {/* Host filter pills */}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {hostFilterOptions.map((option) => {
          const active = hostFilter === option;
          return (
            <Pressable
              key={option}
              accessibilityRole="button"
              onPress={() => setHostFilter(option)}
              style={{
                paddingHorizontal: 12,
                paddingVertical: 6,
                borderRadius: 16,
                borderWidth: 1,
                borderColor: active ? theme.colors.accent : theme.colors.border,
                backgroundColor: active ? theme.colors.accent : theme.colors.surface1,
              }}
            >
              <Text
                style={{
                  color: active ? theme.colors.accentForeground : theme.colors.foreground,
                  fontSize: styles.sm,
                  fontWeight: active ? "600" : "400",
                }}
              >
                {option === "all" ? "All hosts" : option}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {/* Warnings from list */}
      {listQuery.data?.warnings.map((w, idx) => (
        <View
          key={idx}
          style={{
            padding: 10,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: theme.colors.statusWarning,
            backgroundColor: theme.colors.surface1,
          }}
        >
          <Text style={{ color: theme.colors.statusWarning, fontSize: styles.sm }}>{w}</Text>
        </View>
      ))}

      {/* List error state */}
      {listQuery.error ? (
        <View
          style={{
            padding: 12,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: theme.colors.statusDanger,
            backgroundColor: theme.colors.surface1,
          }}
        >
          <Text style={{ color: theme.colors.statusDanger, fontSize: styles.sm }}>
            Unable to load capsules:{" "}
            {listQuery.error instanceof Error ? listQuery.error.message : "Storage error"}
          </Text>
        </View>
      ) : null}

      {/* Capsule list */}
      {listQuery.isLoading ? (
        <Loading />
      ) : listQuery.data && listQuery.data.items.length === 0 ? (
        <View
          style={{
            padding: 20,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            gap: 6,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: styles.base, fontWeight: "600" }}>
            No capsules available yet
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: styles.sm }}>
            Configure Capsule Sync in Settings &gt; Plugins &gt; Capsule Sync (and run `npm run setup` locally for credentials), then capture a session.
          </Text>
        </View>
      ) : (
        <View style={{ gap: 10 }}>
          {(listQuery.data?.items ?? []).map((item) => {
            const isSelected = selected?.sessionId === item.sessionId;
            const tone = badgeColor(item.badgeStatus, theme);
            return (
              <View
                key={item.sessionId}
                style={{
                  padding: 14,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: isSelected ? theme.colors.accent : theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  gap: 6,
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  onPress={() => selectCapsule(item)}
                  style={{ gap: 6 }}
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
                        fontSize: styles.base,
                        fontWeight: "600",
                      }}
                    >
                      {item.sourceHost} · {formatRelativeAge(item.capturedAt)} · gen {item.generation}
                    </Text>
                    <View
                      style={{
                        paddingHorizontal: 8,
                        paddingVertical: 2,
                        borderRadius: 10,
                        borderWidth: 1,
                        borderColor: tone,
                      }}
                    >
                      <Text style={{ color: tone, fontSize: styles.sm, fontWeight: "600" }}>
                        {badgeLabel(item.badgeStatus)}
                      </Text>
                    </View>
                  </View>

                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: styles.sm }}>
                    Session {item.sessionId.slice(0, 8)} · State: {item.state} · Code: {item.codeStatus}
                    {item.relation === "diverged" ? " · Fork detected" : ""}
                  </Text>
                </Pressable>

                {item.relation === "diverged" ? (
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 }}>
                    {Object.values(item.headsByHost)
                      .sort((a, b) => Date.parse(b.capturedAt) - Date.parse(a.capturedAt))
                      .map((head) => (
                        <Pressable
                          key={`${head.hostId}-${head.rev}`}
                          accessibilityRole="button"
                          onPress={() =>
                            selectCapsule(item, { rev: head.rev, sourceHost: head.hostId })
                          }
                          style={{
                            paddingHorizontal: 8,
                            paddingVertical: 4,
                            borderRadius: 4,
                            borderWidth: 1,
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface2,
                          }}
                        >
                          <Text style={{ color: theme.colors.foreground, fontSize: styles.sm }}>
                            Inspect {head.hostId} ({head.rev.slice(0, 8)})
                          </Text>
                        </Pressable>
                      ))}
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      )}

      {/* Decrypted inspection & 1-click resume panel */}
      {selected ? (
        <View
          style={{
            padding: 16,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: theme.colors.accent,
            backgroundColor: theme.colors.surface1,
            gap: 12,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: styles.lg, fontWeight: "700" }}>
            Capsule Details ({selected.sourceHost} · {selected.rev.slice(0, 8)})
          </Text>

          {inspectQuery.isLoading ? (
            <Loading />
          ) : inspectQuery.error ? (
            <Text style={{ color: theme.colors.statusDanger, fontSize: styles.sm }}>
              Unable to decrypt capsule:{" "}
              {inspectQuery.error instanceof Error ? inspectQuery.error.message : "Decryption failed"}
            </Text>
          ) : inspected ? (
            <>
              <Text style={{ color: theme.colors.foreground, fontSize: styles.base, fontWeight: "600" }}>
                {inspected.title}
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: styles.sm }}>
                Source: {inspected.sourceHost} ({inspected.sourceOS} / {inspected.sourceShell}) ·
                Redactions: {inspected.redactionCount}
              </Text>

              <View
                style={{
                  padding: 10,
                  borderRadius: 6,
                  backgroundColor: theme.colors.surface2,
                  gap: 4,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: styles.sm, fontWeight: "600" }}>
                  Objective
                </Text>
                <Text style={{ color: theme.colors.foreground, fontSize: styles.sm }}>
                  {inspected.objective}
                </Text>
              </View>

              {inspected.code ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: styles.sm }}>
                  Git: {inspected.code.sourceBranch ?? inspected.code.headState} ·{" "}
                  {inspected.code.unpushedCommitCount} unpushed commit(s) ·{" "}
                  {inspected.code.untrackedCount} untracked · Coverage: {inspected.code.coverage}
                </Text>
              ) : null}

              {inspected.warnings.map((w, i) => (
                <Text key={i} style={{ color: theme.colors.statusWarning, fontSize: styles.sm }}>
                  Warning: {w}
                </Text>
              ))}

              {/* Repo candidate selector */}
              {inspected.repoCandidates.length > 0 ? (
                <View style={{ gap: 6 }}>
                  <Text style={{ color: theme.colors.foreground, fontSize: styles.sm, fontWeight: "600" }}>
                    Destination repository
                  </Text>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                    {inspected.repoCandidates.map((cand) => {
                      const active =
                        selectedRepoId === cand.id ||
                        (!selectedRepoId && inspected.repoCandidates.length === 1);
                      return (
                        <Pressable
                          key={cand.id}
                          accessibilityRole="button"
                          onPress={() => setSelectedRepoId(cand.id)}
                          style={{
                            paddingHorizontal: 10,
                            paddingVertical: 6,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: active ? theme.colors.accent : theme.colors.border,
                            backgroundColor: theme.colors.surface2,
                          }}
                        >
                          <Text style={{ color: theme.colors.foreground, fontSize: styles.sm }}>
                            {cand.label} {cand.hasBase ? "(base ready)" : "(missing base)"}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ) : null}

              {/* Resume mode selector */}
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                {(["full", "conversation-only", "fork"] as const).map((m) => {
                  const active = resumeMode === m;
                  return (
                    <Pressable
                      key={m}
                      accessibilityRole="button"
                      onPress={() => setResumeMode(m)}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: active ? theme.colors.accent : theme.colors.border,
                        backgroundColor: active ? theme.colors.accent : theme.colors.surface2,
                      }}
                    >
                      <Text
                        style={{
                          color: active ? theme.colors.accentForeground : theme.colors.foreground,
                          fontSize: styles.sm,
                        }}
                      >
                        {m === "full"
                          ? "Full fresh worktree"
                          : m === "conversation-only"
                            ? "Conversation only"
                            : "Fork new session"}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              {/* Acknowledge warnings toggle */}
              {requiresAck ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setAckWarnings((v) => !v)}
                  style={{
                    padding: 10,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: ackWarnings ? theme.colors.statusSuccess : theme.colors.statusWarning,
                    backgroundColor: theme.colors.surface2,
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: styles.sm }}>
                    [{ackWarnings ? "x" : " "}] I understand warnings (interrupted / filtered /
                    diverged) and want to continue
                  </Text>
                </Pressable>
              ) : null}

              {/* Primary 1-click resume button */}
              <Pressable
                accessibilityRole="button"
                disabled={resumeMutation.isPending || (requiresAck && !ackWarnings)}
                onPress={() => resumeMutation.mutate()}
                style={{
                  paddingHorizontal: 16,
                  paddingVertical: 12,
                  borderRadius: 8,
                  backgroundColor: theme.colors.accent,
                  alignItems: "center",
                  opacity: resumeMutation.isPending || (requiresAck && !ackWarnings) ? 0.5 : 1,
                }}
              >
                <Text
                  style={{
                    color: theme.colors.accentForeground,
                    fontSize: styles.base,
                    fontWeight: "700",
                  }}
                >
                  {resumeMutation.isPending
                    ? "Restoring worktree..."
                    : resumeMode === "conversation-only"
                      ? "Resume conversation"
                      : "Resume in fresh worktree"}
                </Text>
              </Pressable>

              {/* Fallback initial prompt card when provider lacks appendSystemPrompt */}
              {fallbackPrompt ? (
                <View
                  style={{
                    padding: 12,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface2,
                    gap: 8,
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: styles.sm, fontWeight: "600" }}>
                    Provider does not support system-prompt injection; copy resume context:
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      void copyText(fallbackPrompt).then(() =>
                        toast.show("Copied resume context to clipboard.", { variant: "success" }),
                      );
                    }}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderRadius: 6,
                      backgroundColor: theme.colors.accent,
                      alignSelf: "flex-start",
                    }}
                  >
                    <Text style={{ color: theme.colors.accentForeground, fontSize: styles.sm }}>
                      Copy resume context
                    </Text>
                  </Pressable>
                </View>
              ) : null}
            </>
          ) : null}
        </View>
      ) : null}
    </ScrollView>
  );
}
