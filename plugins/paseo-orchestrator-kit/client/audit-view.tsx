import { type PluginHostProps, useRpc } from "@getpaseo/plugin/client";
import { Loading, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import {
  guardRuleNameSchema,
  type GuardOutcome,
  type GuardRuleName,
} from "../shared/guardrails";
import { auditClearRpc, auditListRpc } from "../shared/rpc";
import { ActionChip, ConfirmChip, PillBadge } from "./settings-controls";
import { formatTimeAgo } from "./utils";

const RULE_FILTERS: readonly ("all" | GuardRuleName)[] = [
  "all",
  ...guardRuleNameSchema.options,
];

const OUTCOME_LABELS: Record<GuardOutcome, string> = {
  observed: "observed",
  "denial-sent": "denying",
  "denial-confirmed": "denied",
  "allowed-before-denial": "allowed",
  "launch-rejected": "blocked",
  "response-failed": "deny failed",
  unconfirmed: "unconfirmed",
};

export function AuditView({ theme }: { theme: PluginHostProps["theme"] }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [ruleFilter, setRuleFilter] = useState<"all" | GuardRuleName>("all");

  const listAudit = useRpc(auditListRpc);
  const clearAudit = useRpc(auditClearRpc);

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
    onSuccess: () => {
      setRuleFilter("all");
      void queryClient.invalidateQueries({ queryKey: ["paseo-orchestrator-kit"] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to clear events.");
    },
  });

  const outcomeColor = (outcome: GuardOutcome): string => {
    switch (outcome) {
      case "denial-confirmed":
      case "launch-rejected":
        return theme.colors.statusSuccess;
      case "allowed-before-denial":
      case "response-failed":
        return theme.colors.statusDanger;
      default:
        return theme.colors.statusWarning;
    }
  };

  const muted = { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 };
  const items = auditQuery.data?.items ?? [];
  // A filter with no matches keeps its chips so it can be changed
  const showControls = ruleFilter !== "all" || items.length > 0;

  return (
    <View style={{ gap: 12 }}>
      {showControls ? (
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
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
          <ConfirmChip
            label="Clear"
            confirmLabel="Clear all events"
            theme={theme}
            disabled={clearMutation.isPending}
            onConfirm={() => clearMutation.mutate()}
          />
        </View>
      ) : null}

      {auditQuery.isLoading ? (
        <Loading />
      ) : items.length === 0 ? (
        <Text style={muted}>
          {auditQuery.isError ? "Events could not be loaded." : "No guardrail events."}
        </Text>
      ) : (
        items.map((entry) => (
          <View key={entry.id} style={{ gap: 2 }}>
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
                  fontSize: theme.fontSize?.base ?? 14,
                }}
              >
                {entry.rule}
              </Text>
              <PillBadge
                label={OUTCOME_LABELS[entry.outcome]}
                color={outcomeColor(entry.outcome)}
                theme={theme}
              />
            </View>
            <Text style={muted}>{formatTimeAgo(entry.at)}</Text>
          </View>
        ))
      )}
    </View>
  );
}
