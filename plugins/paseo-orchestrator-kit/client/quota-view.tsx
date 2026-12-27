import { type PluginHostProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import { Loading, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Text, View } from "react-native";
import {
  catalogListRpc,
  catalogRefreshRpc,
  cooldownClearRpc,
  kitStatusRpc,
  routingPreviewRpc,
} from "../shared/rpc";
import { BUILTIN_ROLES, settingsDef } from "../shared/settings";
import {
  ActionChip,
  formatHeadroom,
  formatMinutesUntil,
  PillBadge,
  tierColor,
} from "./settings-controls";

export function QuotaView({
  theme,
  workspaceId,
}: {
  theme: PluginHostProps["theme"];
  workspaceId?: string;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const settings = useSettings(settingsDef);
  const [selectedRole, setSelectedRole] = useState<string>("feature");

  const availableRoleIds = useMemo(() => {
    const ids = new Set<string>(BUILTIN_ROLES.map((r) => r.id));
    if (settings.status === "ready") {
      for (const r of settings.values.roles) {
        ids.add(r.id);
      }
    }
    return Array.from(ids);
  }, [settings]);

  const listCatalog = useRpc(catalogListRpc);
  const refreshCatalog = useRpc(catalogRefreshRpc);
  const previewRouting = useRpc(routingPreviewRpc);
  const clearCooldown = useRpc(cooldownClearRpc);
  const getStatus = useRpc(kitStatusRpc);

  const sm = theme.fontSize?.sm ?? 12;
  const base = theme.fontSize?.base ?? 14;
  const lg = theme.fontSize?.lg ?? 18;

  const catalogQuery = useQuery({
    queryKey: ["paseo-orchestrator-kit", "catalog", workspaceId ?? "global"],
    queryFn: () => listCatalog({ workspaceId }),
  });

  const statusQuery = useQuery({
    queryKey: ["paseo-orchestrator-kit", "status", workspaceId ?? "global"],
    queryFn: () => getStatus({ workspaceId }),
  });

  const previewQuery = useQuery({
    queryKey: ["paseo-orchestrator-kit", "routing-preview", selectedRole, workspaceId ?? "global"],
    queryFn: () =>
      previewRouting({
        role: selectedRole,
        workspaceId,
        excluded: [],
      }),
  });

  const refreshMutation = useMutation({
    mutationFn: () => refreshCatalog({ workspaceId }),
    onSuccess: () => {
      toast.show("Refreshed provider catalog.", { variant: "success" });
      void queryClient.invalidateQueries({ queryKey: ["paseo-orchestrator-kit"] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to refresh catalog.");
    },
  });

  const clearCooldownMutation = useMutation({
    mutationFn: (input: { scope: "provider" | "pool" | "model"; key: string }) =>
      clearCooldown(input),
    onSuccess: () => {
      toast.show("Cooldown cleared.", { variant: "success" });
      void queryClient.invalidateQueries({ queryKey: ["paseo-orchestrator-kit"] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to clear cooldown.");
    },
  });

  if (catalogQuery.isLoading) {
    return <Loading />;
  }

  const catalog = catalogQuery.data;
  const cooldowns = statusQuery.data?.activeCooldowns ?? [];
  const preview = previewQuery.data;

  return (
    <View style={{ gap: 16 }}>
      {/* Header & Refresh */}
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
          Discovered models and routing
        </Text>
        <ActionChip
          label={refreshMutation.isPending ? "Refreshing..." : "Refresh providers"}
          theme={theme}
          disabled={refreshMutation.isPending}
          onPress={() => refreshMutation.mutate()}
        />
      </View>

      {/* Active Cooldowns */}
      {cooldowns.length > 0 ? (
        <View
          style={{
            padding: 12,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.statusWarning,
            backgroundColor: theme.colors.surface1,
            gap: 8,
          }}
        >
          <Text style={{ color: theme.colors.statusWarning, fontSize: base, fontWeight: "600" }}>
            Active cooldowns ({cooldowns.length})
          </Text>
          {cooldowns.map((cd) => (
            <View
              key={`${cd.scope}:${cd.key}`}
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 8,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: sm }}>
                [{cd.scope}] {cd.key} · {cd.reason} · remaining {formatMinutesUntil(cd.expiresAt)}
              </Text>
              <ActionChip
                label="Clear"
                theme={theme}
                disabled={clearCooldownMutation.isPending}
                onPress={() =>
                  clearCooldownMutation.mutate({ scope: cd.scope, key: cd.key })
                }
              />
            </View>
          ))}
        </View>
      ) : null}

      {/* Role Routing Preview */}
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
          Routing preview by role
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {availableRoleIds.map((roleId) => (
            <ActionChip
              key={roleId}
              label={roleId}
              theme={theme}
              active={selectedRole === roleId}
              onPress={() => setSelectedRole(roleId)}
            />
          ))}
        </View>

        {preview ? (
          <View style={{ gap: 6 }}>
            {preview.pick ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <Text style={{ color: theme.colors.foreground, fontSize: base, fontWeight: "600" }}>
                  Primary: {preview.pick.provider}/{preview.pick.model}
                  {preview.pick.thinkingOptionId ? ` (${preview.pick.thinkingOptionId})` : ""}
                </Text>
                <PillBadge
                  label={`${preview.pick.tier} ${formatHeadroom(preview.pick.headroomPct)}`}
                  color={tierColor(preview.pick.tier, theme)}
                  theme={theme}
                />
                <PillBadge
                  label={preview.pick.source}
                  color={theme.colors.accent}
                  theme={theme}
                />
              </View>
            ) : (
              <Text style={{ color: theme.colors.statusWarning, fontSize: sm }}>
                No eligible model ({preview.status}).
              </Text>
            )}
            {preview.fallback ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                Fallback: {preview.fallback.provider}/{preview.fallback.model} ({preview.fallback.tier})
              </Text>
            ) : null}
            {preview.panel && preview.panel.length > 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                Suggested council panel:{" "}
                {preview.panel.map((p) => `${p.provider}/${p.model}`).join(", ")}
              </Text>
            ) : null}
            {preview.skipped.length > 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                Skipped ({preview.skipped.length}):{" "}
                {preview.skipped
                  .slice(0, 5)
                  .map((s) => `${s.provider}/${s.model} (${s.reasonCode})`)
                  .join(", ")}
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>

      {/* Discovered Models List */}
      <View style={{ gap: 8 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: base, fontWeight: "600" }}>
          Discovered selectable models ({catalog?.models.length ?? 0})
        </Text>
        {(catalog?.warnings ?? []).map((w, idx) => (
          <Text key={idx} style={{ color: theme.colors.statusWarning, fontSize: sm }}>
            {w}
          </Text>
        ))}
        {(catalog?.models ?? []).length === 0 ? (
          <View
            style={{
              padding: 14,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
              No selectable models discovered. Enable a provider in Paseo and refresh.
            </Text>
          </View>
        ) : (
          (catalog?.models ?? []).map((m) => (
            <View
              key={`${m.provider}/${m.model}`}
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
                  {m.provider}/{m.model}
                </Text>
                <PillBadge
                  label={`${m.tier} (${formatHeadroom(m.headroomPct)})`}
                  color={tierColor(m.tier, theme)}
                  theme={theme}
                />
              </View>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                {m.label} · family: {m.family} ({m.familySource}) · confidence: {m.quotaConfidence}
                {m.coolingDownUntil
                  ? ` · cooldown ${formatMinutesUntil(m.coolingDownUntil)}`
                  : ""}
              </Text>
            </View>
          ))
        )}
      </View>
    </View>
  );
}
