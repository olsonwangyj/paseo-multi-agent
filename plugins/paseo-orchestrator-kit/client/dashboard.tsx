import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { AuditView } from "./audit-view";
import { CouncilView } from "./council-view";
import { QuotaView } from "./quota-view";
import { ActionChip } from "./settings-controls";
import { useKitStatus } from "./use-kit-status";

type DashboardTab = "routing" | "council" | "audit";

const TABS: readonly { id: DashboardTab; label: string }[] = [
  { id: "routing", label: "Routing" },
  { id: "council", label: "Council" },
  { id: "audit", label: "Audit" },
];

/** Unknown values, including the retired "overview" tab, open Routing. */
function parseTab(raw: string | undefined): DashboardTab {
  return raw === "council" || raw === "audit" ? raw : "routing";
}

export function OrchestratorDashboardScreen({
  theme,
  layout,
  params,
}: PluginScreenProps) {
  const [tab, setTab] = useState<DashboardTab>(() => parseTab(params.tab));
  useEffect(() => {
    if (params.tab) setTab(parseTab(params.tab));
  }, [params.tab]);

  const { data: status, isSuccess } = useKitStatus(params.workspaceId);
  const showAudit = Boolean(
    status && (status.guardSummary.enabled || status.guardSummary.auditTotal > 0),
  );

  // Until status loads, an audit deep link must stay put
  useEffect(() => {
    if (tab === "audit" && isSuccess && !showAudit) setTab("routing");
  }, [tab, isSuccess, showAudit]);

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: layout.compact ? 12 : 24, gap: 16 }}
    >
      <Text
        style={{
          color: theme.colors.foreground,
          fontSize: theme.fontSize?.xl ?? 22,
          fontWeight: "700",
        }}
      >
        Orchestrator Kit
      </Text>

      {status?.stateWarning ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.sm ?? 12 }}>
          {status.stateWarning}
        </Text>
      ) : null}

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {TABS.filter((item) => item.id !== "audit" || showAudit).map((item) => (
          <ActionChip
            key={item.id}
            label={item.label}
            theme={theme}
            active={tab === item.id}
            onPress={() => setTab(item.id)}
          />
        ))}
      </View>

      {tab === "routing" ? (
        <QuotaView
          theme={theme}
          workspaceId={params.workspaceId}
          cooldowns={status?.activeCooldowns ?? []}
        />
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
