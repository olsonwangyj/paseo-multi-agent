import { type PluginSidebarItemProps, useRpc } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { statusCapsuleRpc } from "../shared/rpc";
import { formatRelativeAge } from "./format";

export function CapsuleSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const fetchStatus = useRpc(statusCapsuleRpc);
  const statusQuery = useQuery({
    queryKey: ["paseo-capsule-sync", "status"],
    queryFn: () => fetchStatus({}),
    refetchInterval: 20_000,
  });

  const data = statusQuery.data;
  let label = "Continue";
  if (data) {
    if (data.divergedCount > 0) {
      label = `${data.divergedCount} divergent`;
    } else if (data.queueDepth > 0) {
      label = `${data.queueDepth} pending upload`;
    } else if (data.latestPeer) {
      const suffix =
        data.latestPeer.state === "interrupted"
          ? "Interrupted"
          : formatRelativeAge(data.latestPeer.capturedAt);
      label = `Continue from ${data.latestPeer.sourceHost} · ${suffix}`;
    } else if (!data.enabled) {
      label = "Continue (paused)";
    }
  }

  return (
    <SidebarRow
      icon="RefreshCw"
      label={label}
      active={currentScreen?.screenId === "resume"}
      onPress={() => openScreen({ screenId: "resume" })}
    />
  );
}
