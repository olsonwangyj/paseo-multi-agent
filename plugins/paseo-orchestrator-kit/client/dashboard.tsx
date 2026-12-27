import {
  type PluginScreenProps,
  useRpc,
  useSubscription,
} from "@getpaseo/plugin/client";
import { Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { kitEventsSubscription, kitStatusRpc } from "../shared/rpc";
import { AuditView } from "./audit-view";
import { CouncilView } from "./council-view";
import { QuotaView } from "./quota-view";
import {
  ActionChip,
  formatHeadroom,
  PillBadge,
  tierColor,
} from "./settings-controls";

type DashboardTab = "overview" | "routing" | "council" | "audit";

function parseTab(raw: string | undefined): DashboardTab {
  if (raw === "routing" || raw === "council" || raw === "audit") return raw;
  return "overview";
}

export function OrchestratorDashboardScreen({
  theme,
  layout,
  params,
}: PluginScreenProps) {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<DashboardTab>(() => parseTab(params.tab));

  useEffect(() => {
    if (params.tab) {
      setTab(parseTab(params.tab));
    }
  }, [params.tab]);

  const getStatus = useRpc(kitStatusRpc);

  useSubscription(kitEventsSubscription, { workspaceId: params.workspaceId }, () => {
    void queryClient.invalidateQueries({ queryKey: ["paseo-orchestrator-kit"] });
  });

  const statusQuery = useQuery({
    queryKey: ["paseo-orchestrator-kit", "status", params.workspaceId ?? "global"],
    queryFn: () => getStatus({ workspaceId: params.workspaceId }),
  });

  const pad = layout.compact ? 12 : 24;
  const sm = theme.fontSize?.sm ?? 12;
  const base = theme.fontSize?.base ?? 14;
  const xl = theme.fontSize?.xl ?? 22;

  const status = statusQuery.data;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: pad, gap: 16 }}
    >
      {/* Header */}
      <View style={{ gap: 4 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: xl, fontWeight: "700" }}>
          Orchestrator Kit
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
          Provider-agnostic model routing, deterministic 3-round expert council, workflow instructions, and guardrails.
        </Text>
      </View>

      {/* State recovery warning if present */}
      {status?.stateWarning ? (
        <View
          style={{
            padding: 10,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: theme.colors.statusDanger,
            backgroundColor: theme.colors.surface1,
          }}
        >
          <Text style={{ color: theme.colors.statusDanger, fontSize: sm }}>
            Local state warning: {status.stateWarning}
          </Text>
        </View>
      ) : null}

      {/* Tab switcher */}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {(
          [
            { id: "overview", label: "Overview" },
            { id: "routing", label: "Routing & Quota" },
            { id: "council", label: "Expert Council" },
            { id: "audit", label: "Guardrails Audit" },
          ] as const
        ).map((item) => (
          <ActionChip
            key={item.id}
            label={item.label}
            theme={theme}
            active={tab === item.id}
            onPress={() => setTab(item.id)}
          />
        ))}
      </View>

      {/* Active tab content */}
      {tab === "overview" ? (
        statusQuery.isLoading ? (
          <Loading />
        ) : status ? (
          <View style={{ gap: 12 }}>
            {/* Quota summary card */}
            <View
              style={{
                padding: 14,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                gap: 6,
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  alignItems: "center",
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: base, fontWeight: "700" }}>
                  Quota & Routing
                </Text>
                <PillBadge
                  label={`${status.quotaSummary.tier} (${formatHeadroom(status.quotaSummary.headroomPct)})`}
                  color={tierColor(status.quotaSummary.tier, theme)}
                  theme={theme}
                />
              </View>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                Primary reference:{" "}
                {status.quotaSummary.modelOrPool ?? "None available"} · confidence:{" "}
                {status.quotaSummary.confidence} · active cooldowns:{" "}
                {status.activeCooldowns.length}
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                Routing tool: {status.modules.routerEnabled ? "Enabled" : "Disabled"}
              </Text>
            </View>

            {/* Council card */}
            <View
              style={{
                padding: 14,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                gap: 6,
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  alignItems: "center",
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: base, fontWeight: "700" }}>
                  Expert Council
                </Text>
                <PillBadge
                  label={
                    status.activeCouncil
                      ? `Running (${status.activeCouncil.roundsCompleted}/3)`
                      : status.modules.councilEnabled
                        ? "Ready (manual)"
                        : "Disabled"
                  }
                  color={
                    status.activeCouncil
                      ? theme.colors.accent
                      : status.modules.councilEnabled
                        ? theme.colors.statusSuccess
                        : theme.colors.foregroundMuted
                  }
                  theme={theme}
                />
              </View>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                Pending participant cleanups: {status.pendingCleanupCount}
              </Text>
            </View>

            {/* Workflow & Guardrails card */}
            <View
              style={{
                padding: 14,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                gap: 6,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: base, fontWeight: "700" }}>
                Workflow & Guardrails
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                Workflow prompt preset: {status.modules.promptPreset}
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                Guardrails: {status.guardSummary.enabled ? "Enabled" : "Disabled"} ·{" "}
                {status.guardSummary.denyRuleCount} deny rule(s) ·{" "}
                {status.guardSummary.auditOnlyRuleCount} audit-only rule(s) ·{" "}
                {status.guardSummary.recentAlertCount} recent alert(s)
              </Text>
            </View>
          </View>
        ) : (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
            Unable to load Orchestrator Kit status.
          </Text>
        )
      ) : null}

      {tab === "routing" ? (
        <QuotaView theme={theme} workspaceId={params.workspaceId} />
      ) : null}

      {tab === "council" ? (
        <CouncilView
          theme={theme}
          initialRunId={params.runId}
          initialWorkspaceId={params.workspaceId}
          initialDraftId={params.draftId}
        />
      ) : null}

      {tab === "audit" ? <AuditView theme={theme} /> : null}
    </ScrollView>
  );
}
