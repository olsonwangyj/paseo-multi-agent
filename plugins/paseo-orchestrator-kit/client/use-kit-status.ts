import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import { kitEventsSubscription, kitStatusRpc } from "../shared/rpc";
import { applyKitEvent, kitStatusKey } from "./kit-events";

/** Live kit status for one workspace, shared through the query cache by every surface. */
export function useKitStatus(workspaceId: string | undefined) {
  const queryClient = useQueryClient();
  const getStatus = useRpc(kitStatusRpc);
  const snapshotScope = useRef<string | null>(null);

  useSubscription(kitEventsSubscription, { workspaceId }, (event) => {
    const scope = workspaceId ?? "global";
    const resubscribed =
      event.type === "snapshot" && snapshotScope.current === scope;
    if (event.type === "snapshot") snapshotScope.current = scope;
    void applyKitEvent(queryClient, workspaceId, event, resubscribed);
  });

  return useQuery({
    queryKey: kitStatusKey(workspaceId),
    queryFn: () => getStatus({ workspaceId }),
  });
}
