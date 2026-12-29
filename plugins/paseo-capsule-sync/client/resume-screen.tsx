import { type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import { copyText, Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  inspectCapsuleRpc,
  listCapsulesRpc,
  resumeCapsuleRpc,
  retryCapsuleRpc,
  statusCapsuleRpc,
  type CapsuleSummaryItem,
  type ResumeMode,
} from "../shared/rpc";
import { hostIdSchema, type HostId } from "../shared/schemas";
import { ActionButton } from "./controls";
import { badgeColor, badgeLabel, formatRelativeAge, generateClientUuidV4 } from "./format";
import {
  blockedReason,
  createOperationTracker,
  nextHostFilter,
  resumeChoices,
  statusAlert,
} from "./resume-logic";

type HostFilter = "all" | HostId;

interface Selection {
  sessionId: string;
  rev: string;
  sourceHost: HostId;
  relation: CapsuleSummaryItem["relation"];
}

const CODE_LABEL: Record<CapsuleSummaryItem["codeStatus"], string> = {
  none: "chat only",
  exact: "with code",
  filtered: "with code, some files excluded",
  blocked: "code blocked",
};

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

export function ResumeScreen({ theme, layout, params, host, navigation }: PluginScreenProps) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const smallFont = theme.fontSize?.sm ?? 12;

  const linkedHost = hostIdSchema.safeParse(params.host);
  const linkedFilter: HostFilter = linkedHost.success ? linkedHost.data : "all";
  const [hostFilter, setHostFilter] = useState<HostFilter>(linkedFilter);
  useEffect(() => {
    if (linkedFilter !== "all") setHostFilter(linkedFilter);
  }, [linkedFilter]);
  const [selected, setSelected] = useState<Selection | null>(null);

  const listCapsules = useRpc(listCapsulesRpc);
  const fetchStatus = useRpc(statusCapsuleRpc);
  const retryQueue = useRpc(retryCapsuleRpc);

  const listQuery = useQuery({
    queryKey: ["paseo-capsule-sync", "list", host.id, hostFilter],
    queryFn: () =>
      listCapsules({ hostFilter: hostFilter === "all" ? undefined : hostFilter, limit: 50 }),
  });
  const statusQuery = useQuery({
    queryKey: ["paseo-capsule-sync", "status", host.id],
    queryFn: () => fetchStatus({}),
  });

  const knownHosts = listQuery.data?.knownHosts ?? [];
  const validFilter = nextHostFilter(hostFilter, { isSuccess: listQuery.isSuccess, knownHosts });
  useEffect(() => {
    if (validFilter !== hostFilter) setHostFilter(validFilter);
  }, [validFilter, hostFilter]);

  const retryMutation = useMutation({
    mutationFn: () => retryQueue({}),
    onSuccess: (res) => {
      toast.show(`Published ${res.published}, remaining ${res.remaining}.`, {
        variant: res.remaining === 0 ? "success" : "info",
      });
      void queryClient.invalidateQueries({ queryKey: ["paseo-capsule-sync"] });
    },
    onError: (err) => toast.error(errorMessage(err, "Retry failed.")),
  });

  const queueDepth = statusQuery.data?.queueDepth ?? 0;
  const alert = statusAlert(
    statusQuery.data,
    listQuery.data?.warnings ?? [],
    listQuery.error ? errorMessage(listQuery.error, "Storage error") : null,
  );
  const alertColor =
    alert?.tone === "danger" ? theme.colors.statusDanger : theme.colors.statusWarning;

  const isSelected = (rev: string, sourceHost: HostId, sessionId: string) =>
    selected?.rev === rev && selected.sourceHost === sourceHost && selected.sessionId === sessionId;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: layout.compact ? 12 : 24, gap: 12 }}
    >
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 8,
        }}
      >
        <Text
          accessibilityRole="header"
          style={{
            color: theme.colors.foreground,
            fontSize: theme.fontSize?.xl ?? 22,
            fontWeight: "700",
          }}
        >
          Capsule Sync
        </Text>
        <View style={{ flexDirection: "row", gap: 8 }}>
          {queueDepth > 0 ? (
            <ActionButton
              label={retryMutation.isPending ? "Retrying..." : `Retry (${queueDepth})`}
              disabled={retryMutation.isPending}
              onPress={() => retryMutation.mutate()}
              theme={theme}
              tone="primary"
            />
          ) : null}
          <ActionButton
            label="Refresh"
            onPress={() => void Promise.all([listQuery.refetch(), statusQuery.refetch()])}
            theme={theme}
          />
        </View>
      </View>

      {alert ? (
        <Text accessibilityRole="alert" style={{ color: alertColor, fontSize: smallFont }}>
          {alert.message}
        </Text>
      ) : null}

      {knownHosts.length > 1 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {(["all", ...knownHosts] as HostFilter[]).map((option) => (
            <ActionButton
              key={option}
              label={option === "all" ? "All hosts" : option}
              selected={hostFilter === option}
              onPress={() => setHostFilter(option)}
              theme={theme}
            />
          ))}
        </View>
      ) : null}

      {listQuery.isLoading ? <Loading /> : null}
      {listQuery.data?.items.length === 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smallFont }}>
          No capsules yet.
        </Text>
      ) : null}

      {(listQuery.data?.items ?? []).map((item) => {
        const diverged = item.relation === "diverged";
        const tone = badgeColor(item.badgeStatus, theme);
        const active = selected?.sessionId === item.sessionId;
        const select = (rev: string, sourceHost: HostId) =>
          setSelected(
            isSelected(rev, sourceHost, item.sessionId)
              ? null
              : { sessionId: item.sessionId, rev, sourceHost, relation: item.relation },
          );
        const summary = (
          <>
            <View
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 8,
              }}
            >
              <Text
                numberOfLines={1}
                style={{
                  flexShrink: 1,
                  color: theme.colors.foreground,
                  fontSize: theme.fontSize?.base ?? 14,
                  fontWeight: "600",
                }}
              >
                {item.sourceHost} · {formatRelativeAge(item.capturedAt)}
              </Text>
              <Text style={{ color: tone, fontSize: smallFont, fontWeight: "600" }}>
                {badgeLabel(item.badgeStatus)}
              </Text>
            </View>
            <Text
              numberOfLines={1}
              style={{ color: theme.colors.foregroundMuted, fontSize: smallFont }}
            >
              {diverged
                ? "Continued separately on several hosts"
                : `${item.state} · ${CODE_LABEL[item.codeStatus]}`}
            </Text>
          </>
        );

        return (
          <View
            key={item.sessionId}
            style={{
              padding: 12,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: active ? theme.colors.accent : theme.colors.border,
              backgroundColor: theme.colors.surface1,
              gap: 10,
            }}
          >
            {diverged ? (
              <View style={{ gap: 4 }}>{summary}</View>
            ) : (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: active }}
                onPress={() => select(item.rev, item.sourceHost)}
                style={{ gap: 4 }}
              >
                {summary}
              </Pressable>
            )}

            {diverged ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                {Object.values(item.headsByHost)
                  .sort((a, b) => Date.parse(b.capturedAt) - Date.parse(a.capturedAt))
                  .map((head) => (
                    <ActionButton
                      key={head.hostId}
                      label={`Inspect ${head.hostId}`}
                      selected={isSelected(head.rev, head.hostId, item.sessionId)}
                      onPress={() => select(head.rev, head.hostId)}
                      theme={theme}
                    />
                  ))}
              </View>
            ) : null}

            {active && selected ? (
              <CapsuleDetail
                // A different revision or source is a different decision; nothing carries over.
                key={`${selected.sessionId}:${selected.rev}:${selected.sourceHost}`}
                selected={selected}
                theme={theme}
                host={host}
                navigation={navigation}
              />
            ) : null}
          </View>
        );
      })}
    </ScrollView>
  );
}

function CapsuleDetail({
  selected,
  theme,
  host,
  navigation,
}: { selected: Selection } & Pick<PluginScreenProps, "theme" | "host" | "navigation">) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const inspectCapsule = useRpc(inspectCapsuleRpc);
  const resumeCapsule = useRpc(resumeCapsuleRpc);

  const [operations] = useState(() => createOperationTracker(generateClientUuidV4));
  const [chatOnly, setChatOnly] = useState(false);
  const [pickedRepoId, setPickedRepoId] = useState<string | undefined>(undefined);
  const [ackWarnings, setAckWarnings] = useState(false);
  /** A finished resume. `prompt` is set when the provider needs the context pasted by hand. */
  const [resumed, setResumed] = useState<{
    agentId: string | null;
    prompt: string | null;
  } | null>(null);

  const smallFont = theme.fontSize?.sm ?? 12;
  const blocked = blockedReason(selected.relation);
  const diverged = selected.relation === "diverged";

  const inspectQuery = useQuery({
    queryKey: [
      "paseo-capsule-sync",
      "inspect",
      host.id,
      selected.sessionId,
      selected.rev,
      selected.sourceHost,
    ],
    enabled: blocked === null,
    queryFn: () =>
      inspectCapsule({
        sessionId: selected.sessionId,
        rev: selected.rev,
        sourceHost: selected.sourceHost,
      }),
  });

  const resumeMutation = useMutation({
    mutationFn: (request: { mode: ResumeMode; repoId: string | undefined }) =>
      resumeCapsule({
        sessionId: selected.sessionId,
        rev: selected.rev,
        sourceHost: selected.sourceHost,
        operationId: operations.idFor(JSON.stringify([request.mode, request.repoId ?? null])),
        mode: request.mode,
        selectedRepoCandidateId: request.repoId,
        acknowledgeWarnings: ackWarnings,
      }),
    onSuccess: (res) => {
      if (!res.ok) {
        toast.error(res.error?.message ?? "Resume failed.");
        return;
      }
      operations.clear();
      void queryClient.invalidateQueries({ queryKey: ["paseo-capsule-sync"] });
      setResumed({ agentId: res.agentId, prompt: res.initialPrompt });
      if (res.delivery === "initial-prompt") return;
      toast.show("Resumed.", { variant: "success" });
      if (res.agentId) navigation?.openAgent({ agentId: res.agentId });
    },
    onError: (err) => toast.error(errorMessage(err, "Resume failed.")),
  });

  if (blocked || inspectQuery.error) {
    return (
      <Text style={{ color: theme.colors.statusDanger, fontSize: smallFont }}>
        {blocked ??
          `Unable to open capsule: ${errorMessage(inspectQuery.error, "decryption failed")}`}
      </Text>
    );
  }
  const inspected = inspectQuery.data;
  if (!inspected) return <Loading />;

  const choices = resumeChoices(inspected, { diverged, chatOnly, pickedRepoId });
  const requiresAck = inspected.warnings.length > 0 || diverged;
  const locked = resumeMutation.isPending || resumed !== null || (requiresAck && !ackWarnings);
  const prompt = resumed?.prompt ?? null;
  const agentId = resumed?.agentId ?? null;
  const choose = (apply: () => void) => {
    apply();
    setAckWarnings(false);
    setResumed(null);
  };

  const { code } = inspected;
  const codeLine = code
    ? [
        code.sourceBranch ?? code.headState,
        ...(code.unpushedCommitCount > 0 ? [`${code.unpushedCommitCount} unpushed`] : []),
        ...(code.untrackedCount > 0 ? [`${code.untrackedCount} untracked`] : []),
      ].join(" · ")
    : null;

  return (
    <View
      style={{ gap: 8, borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 10 }}
    >
      <Text
        style={{
          color: theme.colors.foreground,
          fontSize: theme.fontSize?.base ?? 14,
          fontWeight: "600",
        }}
      >
        {inspected.title}
      </Text>
      <Text numberOfLines={6} style={{ color: theme.colors.foreground, fontSize: smallFont }}>
        {inspected.summary || inspected.objective}
      </Text>
      {codeLine ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smallFont }}>{codeLine}</Text>
      ) : null}
      {inspected.warnings.map((warning) => (
        <Text key={warning} style={{ color: theme.colors.statusWarning, fontSize: smallFont }}>
          {warning}
        </Text>
      ))}
      {choices.codeUnavailable ? (
        <Text style={{ color: theme.colors.statusWarning, fontSize: smallFont }}>
          No local clone of this repository was found, so only the chat can be resumed.
        </Text>
      ) : null}

      {choices.repos.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {choices.repos.map((repo) => (
            <ActionButton
              key={repo.id}
              label={repo.hasBase ? repo.label : `${repo.label} (needs fetch)`}
              selected={choices.selectedRepoId === repo.id}
              onPress={() =>
                choose(() => {
                  setChatOnly(false);
                  setPickedRepoId(repo.id);
                })
              }
              theme={theme}
            />
          ))}
          {choices.offerChatOnly ? (
            <ActionButton
              label="Chat only"
              selected={choices.mode === "conversation-only"}
              onPress={() => choose(() => setChatOnly(!chatOnly))}
              theme={theme}
            />
          ) : null}
        </View>
      ) : null}

      {requiresAck && !resumed ? (
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: ackWarnings }}
          onPress={() => setAckWarnings((v) => !v)}
          style={{ paddingVertical: 4 }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: smallFont }}>
            {ackWarnings ? "\u2611" : "\u2610"}{" "}
            {diverged ? `Continue from ${selected.sourceHost}` : "Continue with these warnings"}
          </Text>
        </Pressable>
      ) : null}

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <ActionButton
          label={resumeMutation.isPending ? "Resuming..." : "Resume"}
          disabled={locked || !choices.canResume}
          onPress={() =>
            resumeMutation.mutate({ mode: choices.mode, repoId: choices.selectedRepoId })
          }
          theme={theme}
          tone="primary"
        />
        {diverged ? (
          <ActionButton
            label="Fork"
            disabled={locked || !choices.canFork}
            onPress={() => resumeMutation.mutate({ mode: "fork", repoId: choices.selectedRepoId })}
            theme={theme}
          />
        ) : null}
        {prompt ? (
          <ActionButton
            label="Copy context"
            onPress={() =>
              void copyText(prompt).then(
                () => toast.show("Copied. Paste it as the first message.", { variant: "success" }),
                () => toast.error("Unable to copy the context."),
              )
            }
            theme={theme}
          />
        ) : null}
        {agentId && navigation ? (
          <ActionButton
            label="Open agent"
            onPress={() => navigation.openAgent({ agentId })}
            theme={theme}
          />
        ) : null}
      </View>
    </View>
  );
}
