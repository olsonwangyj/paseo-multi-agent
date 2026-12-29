import type { CapsuleSummaryItem, RepoCandidate, ResumeMode } from "../shared/rpc";
import type { HostId } from "../shared/schemas";

interface StatusLike {
  queueDepth: number;
  putsToday: number;
  maxDailyPuts: number;
  circuitState: "closed" | "open" | "half-open";
  lastError: { message: string } | null;
  configIssues: string[];
}

export interface StatusAlert {
  tone: "danger" | "warning";
  message: string;
}

const BUDGET_ALERT_RATIO = 0.8;

/** The one thing worth interrupting for, most severe first; null while everything is healthy. */
export function statusAlert(
  status: StatusLike | undefined,
  listWarnings: readonly string[],
  loadError: string | null,
): StatusAlert | null {
  if (loadError) return { tone: "danger", message: `Unable to load capsules: ${loadError}` };
  if (status && status.circuitState !== "closed") {
    const reason = status.lastError ? `: ${status.lastError.message}` : ".";
    return { tone: "danger", message: `Uploads paused after repeated failures${reason}` };
  }
  if (status?.lastError) return { tone: "danger", message: status.lastError.message };
  const warnings = [...new Set([...(status?.configIssues ?? []), ...listWarnings])];
  if (warnings.length > 0) {
    const more = warnings.length > 1 ? ` (+${warnings.length - 1} more)` : "";
    return { tone: "warning", message: `${warnings[0]}${more}` };
  }
  if (status && status.putsToday >= status.maxDailyPuts * BUDGET_ALERT_RATIO) {
    return {
      tone: "warning",
      message: `Daily upload budget almost used: ${status.putsToday}/${status.maxDailyPuts}.`,
    };
  }
  return null;
}

/** Why a capsule may not be opened at all, or null when it may. */
export function blockedReason(relation: CapsuleSummaryItem["relation"]): string | null {
  if (relation === "untrusted") {
    return "Blocked: this capsule is not signed by a trusted host key.";
  }
  if (relation === "rollback_blocked") {
    return "Blocked: this capsule is older than one already accepted from the same host.";
  }
  return null;
}

/** A filter that no longer names a known host is dropped, but only once the list has loaded. */
export function nextHostFilter(
  current: "all" | HostId,
  list: { isSuccess: boolean; knownHosts: readonly HostId[] },
): "all" | HostId {
  if (current === "all" || !list.isSuccess || list.knownHosts.includes(current)) return current;
  return "all";
}

export interface ResumeChoices {
  /** Repositories to choose from; empty when there is nothing to decide. */
  repos: RepoCandidate[];
  selectedRepoId: string | undefined;
  /** Offer to leave the code behind because restoring it needs a decision or a fetch. */
  offerChatOnly: boolean;
  /** The capsule has code, but no local clone can receive it. */
  codeUnavailable: boolean;
  mode: Extract<ResumeMode, "full" | "conversation-only">;
  canResume: boolean;
  canFork: boolean;
}

/** Reduces a decrypted capsule to the controls it needs; a healthy one needs only `Resume`. */
export function resumeChoices(
  inspected: { code: unknown; repoCandidates: RepoCandidate[] },
  input: { diverged: boolean; chatOnly: boolean; pickedRepoId: string | undefined },
): ResumeChoices {
  const hasCode = inspected.code !== null;
  const candidates = hasCode ? inspected.repoCandidates : [];
  const ready = candidates.filter((c) => c.hasBase);
  const healthy = candidates.length === 1 && ready.length === 1;
  const codeUnavailable = hasCode && candidates.length === 0;
  const chatOnly = !hasCode || codeUnavailable || (input.chatOnly && !healthy);

  const picked = candidates.find((c) => c.id === input.pickedRepoId);
  const fallback =
    candidates.length === 1 ? candidates[0] : ready.length === 1 ? ready[0] : undefined;
  const selectedRepoId = chatOnly ? undefined : (picked ?? fallback)?.id;
  const canResume = chatOnly || selectedRepoId !== undefined;

  return {
    repos: healthy ? [] : candidates,
    selectedRepoId,
    offerChatOnly: candidates.length > 0 && !healthy,
    codeUnavailable,
    mode: chatOnly ? "conversation-only" : "full",
    canResume,
    // A fork restores the capsule's code too, so it needs the same repository.
    canFork: input.diverged && (!hasCode || selectedRepoId !== undefined),
  };
}

/** One operation ID per distinct request: an identical retry is idempotent, any change is new. */
export function createOperationTracker(generateId: () => string) {
  let current: { key: string; id: string } | null = null;
  return {
    idFor(key: string): string {
      if (current?.key !== key) current = { key, id: generateId() };
      return current.id;
    },
    clear(): void {
      current = null;
    },
  };
}
