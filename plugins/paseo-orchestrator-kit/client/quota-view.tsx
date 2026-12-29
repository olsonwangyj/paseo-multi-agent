import { type PluginHostProps, useRpc } from "@getpaseo/plugin/client";
import { Loading, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import type { Cooldown } from "../shared/models";
import {
  catalogListRpc,
  catalogRefreshRpc,
  cooldownClearRpc,
  routingPreviewRpc,
} from "../shared/rpc";
import { ROUTING_UI_ROLES } from "../shared/settings";
import { ActionChip, QuotaBadge } from "./settings-controls";
import { formatMinutesUntil } from "./utils";

export function QuotaView({
  theme,
  workspaceId,
  cooldowns,
}: {
  theme: PluginHostProps["theme"];
  workspaceId?: string;
  cooldowns: readonly Cooldown[];
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [role, setRole] = useState("feature");

  const listCatalog = useRpc(catalogListRpc);
  const refreshCatalog = useRpc(catalogRefreshRpc);
  const previewRouting = useRpc(routingPreviewRpc);
  const clearCooldown = useRpc(cooldownClearRpc);

  const catalogQuery = useQuery({
    queryKey: ["paseo-orchestrator-kit", "catalog", workspaceId ?? "global"],
    queryFn: () => listCatalog({ workspaceId }),
  });
  const previewQuery = useQuery({
    queryKey: ["paseo-orchestrator-kit", "routing-preview", role, workspaceId ?? "global"],
    queryFn: () => previewRouting({ role, workspaceId, excluded: [] }),
  });

  const invalidate = () =>
    void queryClient.invalidateQueries({ queryKey: ["paseo-orchestrator-kit"] });

  const refreshMutation = useMutation({
    mutationFn: () => refreshCatalog({ workspaceId }),
    onSuccess: invalidate,
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to refresh.");
    },
  });
  const clearMutation = useMutation({
    mutationFn: (cd: Cooldown) => clearCooldown({ scope: cd.scope, key: cd.key }),
    onSuccess: invalidate,
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to clear cooldown.");
    },
  });

  if (catalogQuery.isLoading) return <Loading />;

  const catalog = catalogQuery.data;
  const models = catalog?.models ?? [];
  const preview = previewQuery.data;

  const muted = { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 };
  const warning = { ...muted, color: theme.colors.statusWarning };
  const modelText = {
    color: theme.colors.foreground,
    fontSize: theme.fontSize?.base ?? 14,
    flexShrink: 1,
  };
  const row = {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  } as const;

  return (
    <View style={{ gap: 16 }}>
      <View style={{ alignSelf: "flex-end" }}>
        <ActionChip
          label={refreshMutation.isPending ? "Refreshing..." : "Refresh"}
          theme={theme}
          disabled={refreshMutation.isPending}
          onPress={() => refreshMutation.mutate()}
        />
      </View>

      {cooldowns.length > 0 ? (
        <View style={{ gap: 6 }}>
          <Text style={warning}>Cooldowns</Text>
          {cooldowns.map((cd) => (
            <View key={`${cd.scope}:${cd.key}`} style={row}>
              <Text style={modelText}>
                {cd.key} · {formatMinutesUntil(cd.expiresAt)}
              </Text>
              <ActionChip
                label="Clear"
                theme={theme}
                disabled={clearMutation.isPending}
                onPress={() => clearMutation.mutate(cd)}
              />
            </View>
          ))}
        </View>
      ) : null}

      <View style={{ gap: 8 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {ROUTING_UI_ROLES.map(({ id }) => (
            <ActionChip
              key={id}
              label={id}
              theme={theme}
              active={role === id}
              onPress={() => setRole(id)}
            />
          ))}
        </View>
        {preview?.pick ? (
          <View style={row}>
            <Text style={{ ...modelText, fontWeight: "600" }}>
              {preview.pick.provider}/{preview.pick.model}
            </Text>
            <QuotaBadge
              tier={preview.pick.tier}
              headroomPct={preview.pick.headroomPct}
              theme={theme}
            />
          </View>
        ) : preview ? (
          <Text style={warning}>No eligible model.</Text>
        ) : previewQuery.isError ? (
          <Text style={warning}>Routing is unavailable.</Text>
        ) : null}
        {preview?.fallback ? (
          <Text style={muted}>
            Fallback: {preview.fallback.provider}/{preview.fallback.model}
          </Text>
        ) : null}
      </View>

      <View style={{ gap: 8 }}>
        {(catalog?.warnings ?? []).map((text) => (
          <Text key={text} style={warning}>
            {text}
          </Text>
        ))}
        {models.length === 0 ? (
          <Text style={muted}>
            {catalogQuery.isError
              ? "Models could not be loaded."
              : "No models. Enable a provider in Paseo."}
          </Text>
        ) : (
          models.map((m) => (
            <View key={`${m.provider}/${m.model}`} style={row}>
              <Text style={modelText}>
                {m.provider} / {m.model}
                {m.coolingDownUntil ? ` · ${formatMinutesUntil(m.coolingDownUntil)}` : ""}
              </Text>
              <QuotaBadge tier={m.tier} headroomPct={m.headroomPct} theme={theme} />
            </View>
          ))
        )}
      </View>
    </View>
  );
}
