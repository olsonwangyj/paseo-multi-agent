import type { QueryClient } from "@tanstack/react-query";
import type { KitEvent } from "../shared/rpc";

const ROOT = "paseo-orchestrator-kit";

const AFFECTED_QUERIES: Record<
  Exclude<KitEvent["type"], "snapshot">,
  readonly string[]
> = {
  "quota-changed": ["catalog", "routing-preview", "council-preview"],
  "cooldown-changed": ["catalog", "routing-preview", "council-preview"],
  "council-changed": ["council-list", "council-detail"],
  "audit-changed": ["audit"],
  "cleanup-changed": ["council-list", "council-detail"],
};

export function kitStatusKey(workspaceId: string | undefined) {
  return [ROOT, "status", workspaceId ?? "global"] as const;
}

/**
 * Applies one `kit.events` event to the query cache. `resubscribed` marks a snapshot that
 * follows a reconnect, when events for the other queries may have been missed.
 */
export async function applyKitEvent(
  queryClient: QueryClient,
  workspaceId: string | undefined,
  event: KitEvent,
  resubscribed = false,
): Promise<void> {
  const statusKey = kitStatusKey(workspaceId);

  if (event.type === "snapshot") {
    // An older in-flight fetch must not overwrite the snapshot when it settles
    await queryClient.cancelQueries({ queryKey: statusKey, exact: true });
    queryClient.setQueryData(statusKey, event.status);
    if (resubscribed) {
      await queryClient.invalidateQueries({ queryKey: [ROOT] });
    } else if (event.revision !== event.status.revision) {
      // Something changed while the server was computing this snapshot
      await queryClient.invalidateQueries({ queryKey: statusKey, exact: true });
    }
    return;
  }

  await Promise.all([
    queryClient.invalidateQueries({ queryKey: statusKey, exact: true }),
    ...AFFECTED_QUERIES[event.type].map((name) =>
      queryClient.invalidateQueries({ queryKey: [ROOT, name] }),
    ),
  ]);
}
