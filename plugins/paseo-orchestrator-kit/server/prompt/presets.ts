import type { OrchestratorSettings } from "../../shared/settings";

export const WORKFLOW_MARKER = "[Orchestrator Kit workflow v1]" as const;

export const THREE_TRACK_PRESET = `${WORKFLOW_MARKER}
Apply this adaptive three-track workflow when orchestrating software tasks:

1. Upfront Task Triage
Before editing project files, emit a concise 4-line Task Triage:
- Scope: affected layers, approximate file count, and risk level.
- Track: Track 0 (Direct), Track 1 (Focused Worker), or Track 2 (Full Pipeline).
- Routing: selected role(s) and model/quota rationale via available routing tools when enabled.
- Plan: concrete milestones and verification commands.

2. Three-Track Selection
- Track 0 (Direct): small, low-risk changes within 1-3 files in a single layer with no new subsystem or architectural change.
- Track 1 (Focused Worker): clear single-subsystem features or complex debugging (4-8 files) executed in an isolated branch or worktree, with independent review when risk is non-trivial.
- Track 2 (Full Pipeline): mandatory for new subsystems, cross-layer changes, 9+ files, or high-risk state/concurrency/schema refactors. Run read-only architecture design, isolated implementation, independent review, and acceptance verification.
- Mid-Flight Escalation: if a Track 0 edit expands beyond 3 files or ~200 lines, stop editing directly, commit a clean checkpoint, and escalate to Track 1 or Track 2.

3. Engineering & Safety Invariants
- Write code, comments, documentation, and frequent atomic Git commits in English.
- Verify changes with automated typechecks, tests, and linters before finishing.
- Expert Council is manual-only and must never be invoked automatically.
- Never rewrite shared Git history with destructive force-push or protected hard-reset operations.
- Never disclose, log, or commit secrets, API keys, private keys, or personal credentials.
- Never silently switch to a pay-as-you-go or chargeable billing path without explicit user approval.`;

export function resolvePromptInstructionBlock(
  settings: OrchestratorSettings,
): string | null {
  if (settings.prompt.preset === "none") {
    return null;
  }
  if (settings.prompt.preset === "three-track") {
    return THREE_TRACK_PRESET;
  }
  const custom = settings.prompt.custom.trim();
  if (!custom) {
    return null;
  }
  if (custom.includes(WORKFLOW_MARKER)) {
    return custom;
  }
  return `${WORKFLOW_MARKER}\n${custom}`;
}
