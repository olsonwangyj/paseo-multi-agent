import { type PluginHostProps, useRpc } from "@getpaseo/plugin/client";
import { Loading, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import type { GuardRuleName } from "../shared/guardrails";
import { auditClearRpc, auditListRpc } from "../shared/rpc";
import { ActionChip, PillBadge } from "./settings-controls";

const RULE_FILTERS: readonly ("all" | GuardRuleName)[] = [
  "all",
  "force-push",
  "force-with-lease",
  "hard-reset",
  "secret-read",
  "secret-export",
];

export function AuditView({ theme }: { theme: PluginHostProps["theme"] }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [ruleFilter, setRuleFilter] = useState<"all" | GuardRuleName>("all");

  const listAudit = useRpc(auditListRpc);
  const clearAudit = useRpc(auditClearRpc);

  const sm = theme.fontSize?.sm ?? 12;
  const base = theme.fontSize?.base ?? 14;
  const lg = theme.fontSize?.lg ?? 18;

  const auditQuery = useQuery({
    queryKey: ["paseo-orchestrator-kit", "audit", ruleFilter],
    queryFn: () =>
      listAudit({
        cursor: 0,
        limit: 50,
        rule: ruleFilter === "all" ? undefined : ruleFilter,
      }),
  });

  const clearMutation = useMutation({
    mutationFn: () => clearAudit({}),
    onSuccess: (res) => {
      toast.show(`Cleared ${res.removed} audit event(s).`, { variant: "info" });
      void queryClient.invalidateQueries({ queryKey: ["paseo-orchestrator-kit"] });
    },
  });

  const outcomeTone = (outcome: string): string => {
    if (outcome === "denial-confirmed" || outcome === "launch-rejected") {
      return theme.colors.statusSuccess;
    }
    if (outcome === "allowed-before-denial" || outcome === "response-failed") {
      return theme.colors.statusDanger;
    }
    return theme.colors.statusWarning;
  };

  return (
    <View style={{ gap: 14 }}>
      <View
        style={{
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: lg, fontWeight: "700" }}>
          Sanitized Guardrails Audit
        </Text>
        {(auditQuery.data?.total ?? 0) > 0 ? (
          <ActionChip
            label="Clear audit log"
            theme={theme}
            danger
            disabled={clearMutation.isPending}
            onPress={() => clearMutation.mutate()}
          />
        ) : null}
      </View>

      <View
        style={{
          padding: 10,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        }}
      >
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
          On Paseo 0.22.4, terminal creation and setup/teardown/port command hooks wait for guardrail rejection, while pending tool permission requests use asynchronous denial and reconcile the final outcome. Audit records store allowlisted reason codes only and never store raw commands, filenames, or credentials.
        </Text>
      </View>

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {RULE_FILTERS.map((rule) => (
          <ActionChip
            key={rule}
            label={rule}
            theme={theme}
            active={ruleFilter === rule}
            onPress={() => setRuleFilter(rule)}
          />
        ))}
      </View>

      {auditQuery.isLoading ? (
        <Loading />
      ) : (auditQuery.data?.items ?? []).length === 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
          No sanitized guardrail events recorded.
        </Text>
      ) : (
        <View style={{ gap: 8 }}>
          {(auditQuery.data?.items ?? []).map((entry) => (
            <View
              key={entry.id}
              style={{
                padding: 12,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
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
                <Text style={{ color: theme.colors.foreground, fontSize: base, fontWeight: "600" }}>
                  {entry.rule} ({entry.reasonCode})
                </Text>
                <PillBadge
                  label={entry.outcome}
                  color={outcomeTone(entry.outcome)}
                  theme={theme}
                />
              </View>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                {entry.at} · source: {entry.source} · mode: {entry.mode}
                {entry.agentRef ? ` · agentRef: ${entry.agentRef}` : ""}
              </Text>
            </View>
          ))}
        </View>
      )}
    </View>
  );
}
