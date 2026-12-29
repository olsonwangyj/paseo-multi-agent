import { useCallback, useSyncExternalStore } from "react";

const NONE: ReadonlySet<string> = new Set();
const dismissedByHost = new Map<string, ReadonlySet<string>>();
const listeners = new Set<() => void>();

function replace(hostId: string, next: ReadonlySet<string>): void {
  if (next.size === 0) {
    dismissedByHost.delete(hostId);
  } else {
    dismissedByHost.set(hostId, next);
  }
  for (const listener of Array.from(listeners)) listener();
}

export function subscribeDismissed(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The returned set is immutable; its identity changes only when its contents do. */
export function getDismissed(hostId: string): ReadonlySet<string> {
  return dismissedByHost.get(hostId) ?? NONE;
}

export function dismissIncident(hostId: string, key: string): void {
  const current = getDismissed(hostId);
  if (current.has(key)) return;
  replace(hostId, new Set([...current, key]));
}

/**
 * Forgets dismissals whose incident has ended so a recurrence alerts again.
 * Call only with keys from a fresh, successful status. Quota incidents are observed per
 * workspace, so those belonging to other workspaces are left alone.
 */
export function pruneInactive(
  hostId: string,
  activeKeys: Iterable<string>,
  workspaceScope: string,
): void {
  const current = getDismissed(hostId);
  if (current.size === 0) return;
  const active = new Set(activeKeys);
  const next = new Set(
    [...current].filter(
      (key) =>
        active.has(key) ||
        (key.startsWith("quota:") && !key.startsWith(`quota:${workspaceScope}:`)),
    ),
  );
  if (next.size !== current.size) replace(hostId, next);
}

export function useDismissedIncidents(hostId: string): ReadonlySet<string> {
  const getSnapshot = useCallback(() => getDismissed(hostId), [hostId]);
  return useSyncExternalStore(subscribeDismissed, getSnapshot, getSnapshot);
}
