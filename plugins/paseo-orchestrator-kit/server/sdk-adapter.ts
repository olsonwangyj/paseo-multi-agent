import type { PaseoApi } from "@getpaseo/client";

export interface ResolvedWorkspaceInfo {
  workspaceId: string | null;
  cwd: string | undefined;
  branch: string | null;
}

export async function resolveWorkspaceInfo(
  paseo: PaseoApi,
  workspaceId?: string | null,
): Promise<ResolvedWorkspaceInfo> {
  if (!workspaceId) {
    return { workspaceId: null, cwd: undefined, branch: null };
  }

  try {
    const handle = paseo.workspaces.ref(workspaceId);
    const existing = handle.current();
    if (existing) {
      return {
        workspaceId,
        cwd: existing.workspaceDirectory || undefined,
        branch: existing.branch ?? null,
      };
    }
    const refreshed = await handle.refresh();
    if (refreshed) {
      return {
        workspaceId,
        cwd: refreshed.workspaceDirectory || undefined,
        branch: refreshed.branch ?? null,
      };
    }
  } catch {
    // Fall back to workspace list lookup
  }

  try {
    const list = await paseo.workspaces.list();
    const match = list.entries.find((entry) => entry.id === workspaceId);
    if (match) {
      return {
        workspaceId,
        cwd: match.workspaceDirectory || undefined,
        branch: match.branch ?? null,
      };
    }
  } catch {
    // Ignore workspace lookup failures
  }

  return { workspaceId, cwd: undefined, branch: null };
}

export function classifySanitizedErrorCode(err: unknown, fallback: string): string {
  if (typeof err === "object" && err !== null && "code" in err) {
    const raw = (err as { code?: unknown }).code;
    if (typeof raw === "string" && /^[a-zA-Z0-9._-]{1,64}$/.test(raw)) {
      return raw.toLowerCase();
    }
  }
  return fallback;
}
