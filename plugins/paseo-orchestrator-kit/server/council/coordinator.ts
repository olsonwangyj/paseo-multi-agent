import crypto from "node:crypto";
import type { PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import {
  COUNCIL_LIMITS,
  councilRunSummarySchema,
  type CouncilRound,
  type CouncilRun,
  type CouncilRunSummary,
  type CouncilStatus,
  type PanelMember,
  type Proposal,
  type RoundEntry,
} from "../../shared/council";
import {
  COUNCIL_CARD_KIND,
  COUNCIL_CARD_VERSION,
  truncateUtf8Text,
} from "../../shared/timeline";
import type { OrchestratorSettings } from "../../shared/settings";
import type { CatalogService } from "../catalog/discovery";
import { pruneExpiredCooldowns } from "../router/cooldowns";
import type { StateStore } from "../state-store";
import {
  anonymizeText,
  buildAnonymizationDictionary,
  validateAnonymizedText,
  type AnonymizationDictionary,
} from "./anonymize";
import {
  COUNCIL_PURPOSE_KEY,
  COUNCIL_PURPOSE_VALUE,
  COUNCIL_RUN_ID_KEY,
  CouncilCleanupManager,
} from "./cleanup";
import { previewCouncilPanel } from "./panel";
import {
  buildRound1Prompt,
  buildRound2Prompt,
  buildRound3Prompt,
  parseCritiqueOutput,
  parseFinalVoteOutput,
  parseProposalOutput,
  type AnonymizedProposalPacketItem,
} from "./prompts";
import {
  buildCouncilTimelineCard,
  extractContentionPoints,
  synthesizeCouncilResolution,
} from "./synthesis";

export interface CouncilCoordinatorDeps {
  getSettings: () => OrchestratorSettings;
  catalog: CatalogService;
  store: StateStore;
  cleanup: CouncilCleanupManager;
  now?: () => number;
  onCouncilChanged?: (runId: string) => void;
}

interface ActiveRunControl {
  runId: string;
  aborted: boolean;
  abortController: AbortController;
  promise: Promise<CouncilRun>;
}

export interface StartCouncilInput {
  requestId: string;
  workspaceId: string;
  agentId?: string;
  question: string;
  billingApproved?: boolean;
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ timedOut: true } | { aborted: true } | { timedOut: false; aborted: false; value: T }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      resolve({ aborted: true });
      return;
    }

    const onAbort = () => {
      clearTimeout(timer);
      resolve({ aborted: true });
    };

    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve({ timedOut: true });
    }, Math.max(1, timeoutMs));

    signal.addEventListener("abort", onAbort, { once: true });

    promise.then(
      (value) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve({ timedOut: false, aborted: false, value });
      },
      (err) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export class CouncilCoordinator {
  private readonly getSettings: () => OrchestratorSettings;
  private readonly catalog: CatalogService;
  private readonly store: StateStore;
  private readonly cleanup: CouncilCleanupManager;
  private readonly now: () => number;
  private readonly onCouncilChanged?: (runId: string) => void;

  private activeRun: ActiveRunControl | null = null;
  private readonly requestIdToRunId = new Map<string, string>();
  private readonly runPromises = new Map<string, Promise<CouncilRun>>();

  constructor(deps: CouncilCoordinatorDeps) {
    this.getSettings = deps.getSettings;
    this.catalog = deps.catalog;
    this.store = deps.store;
    this.cleanup = deps.cleanup;
    this.now = deps.now ?? (() => Date.now());
    this.onCouncilChanged = deps.onCouncilChanged;
  }

  getActiveRunIds(): Set<string> {
    return this.activeRun ? new Set([this.activeRun.runId]) : new Set();
  }

  getActiveSummary(): {
    runId: string;
    status: CouncilStatus;
    roundsCompleted: number;
  } | null {
    if (!this.activeRun) return null;
    return {
      runId: this.activeRun.runId,
      status: "preparing",
      roundsCompleted: 0,
    };
  }

  waitForRun(runId: string): Promise<CouncilRun> | undefined {
    return this.runPromises.get(runId);
  }

  async preview(paseo: PaseoApi, workspaceId: string) {
    const settings = this.getSettings();
    const state = await this.store.loadSafe();
    const nowMs = this.now();
    const cooldowns = pruneExpiredCooldowns(state.cooldowns, nowMs);
    const catalog = await this.catalog.discover(paseo, settings, cooldowns, {
      workspaceId,
    });
    return previewCouncilPanel(catalog, settings, cooldowns, nowMs);
  }

  async start(
    paseo: PaseoApi,
    input: StartCouncilInput,
  ): Promise<{ runId: string; status: CouncilStatus; reused: boolean }> {
    const settings = this.getSettings();
    if (!settings.council.enabled) {
      throw new Error("Expert council is disabled in settings.");
    }

    const trimmedQuestion = input.question.trim();
    if (!trimmedQuestion) {
      throw new Error("Council question cannot be empty.");
    }
    if (trimmedQuestion.length > COUNCIL_LIMITS.maxQuestionChars) {
      throw new Error("Council question exceeds maximum allowed length.");
    }

    // 1. Idempotency check by requestId (in-memory + persisted state)
    const knownRunId = this.requestIdToRunId.get(input.requestId);
    if (knownRunId) {
      const state = await this.store.loadSafe();
      const existing = state.councils.find((c) => c.id === knownRunId);
      if (existing) {
        return {
          runId: existing.id,
          status: existing.status,
          reused: true,
        };
      }
    }

    const existingState = await this.store.loadSafe();
    const persistedDup = existingState.councils.find(
      (c) => c.requestId === input.requestId,
    );
    if (persistedDup) {
      this.requestIdToRunId.set(input.requestId, persistedDup.id);
      return {
        runId: persistedDup.id,
        status: persistedDup.status,
        reused: true,
      };
    }

    // 2. Enforce max 1 concurrent run per host
    if (this.activeRun) {
      throw new Error("Another expert council run is already in progress.");
    }

    // 3. Freeze panel and settings snapshot for this run
    const runId = crypto.randomUUID();
    const nowMs = this.now();
    const cooldowns = pruneExpiredCooldowns(existingState.cooldowns, nowMs);
    const catalog = await this.catalog.discover(paseo, settings, cooldowns, {
      workspaceId: input.workspaceId,
    });
    const preview = previewCouncilPanel(
      catalog,
      settings,
      cooldowns,
      nowMs,
      runId,
    );

    if (!preview.ready) {
      throw new Error(
        preview.warnings[0] ??
          `Council cannot start (${preview.errorCode ?? "panel_unavailable"}).`,
      );
    }

    if (preview.requiresBillingApproval && !input.billingApproved) {
      throw new Error(
        "Billing review approval is required before starting an expert council.",
      );
    }

    const initialRun: CouncilRun = {
      id: runId,
      requestId: input.requestId,
      createdAt: new Date(nowMs).toISOString(),
      workspaceId: input.workspaceId,
      ...(input.agentId ? { triggerAgentId: input.agentId } : {}),
      status: "preparing",
      question: trimmedQuestion,
      panel: preview.panel,
      rounds: [],
      cleanup: "pending",
    };

    this.requestIdToRunId.set(input.requestId, runId);
    await this.store.upsertCouncilRun(initialRun, settings.council.keepRuns);
    this.onCouncilChanged?.(runId);

    const abortController = new AbortController();
    const control: ActiveRunControl = {
      runId,
      aborted: false,
      abortController,
      promise: Promise.resolve(initialRun),
    };

    const execution = this.executeRun(
      paseo,
      initialRun,
      catalog.models,
      settings.council.roundSeconds * 1000,
      settings.council.keepRuns,
      control,
    );

    control.promise = execution;
    this.activeRun = control;
    this.runPromises.set(runId, execution);

    void execution.finally(() => {
      if (this.activeRun?.runId === runId) {
        this.activeRun = null;
      }
    });

    return {
      runId,
      status: "preparing",
      reused: false,
    };
  }

  async abort(
    runId: string,
  ): Promise<{ accepted: boolean; status: CouncilStatus | null }> {
    if (this.activeRun && this.activeRun.runId === runId) {
      this.activeRun.aborted = true;
      this.activeRun.abortController.abort();
      return { accepted: true, status: "aborted" };
    }
    const state = await this.store.loadSafe();
    const run = state.councils.find((c) => c.id === runId);
    return {
      accepted: false,
      status: run?.status ?? null,
    };
  }

  async abortAll(): Promise<void> {
    if (!this.activeRun) return;
    const current = this.activeRun;
    current.aborted = true;
    current.abortController.abort();
    await Promise.race([
      current.promise.catch(() => undefined),
      new Promise<void>((resolve) =>
        setTimeout(resolve, COUNCIL_LIMITS.cleanupSettleTimeoutMs),
      ),
    ]);
  }

  async list(cursor = 0, limit = 20): Promise<{
    items: CouncilRunSummary[];
    nextCursor: number | null;
    total: number;
  }> {
    const state = await this.store.loadSafe();
    const sorted = [...state.councils].sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
    );
    const slice = sorted.slice(cursor, cursor + limit);
    const items = slice.map((run) =>
      councilRunSummarySchema.parse({
        id: run.id,
        createdAt: run.createdAt,
        ...(run.completedAt ? { completedAt: run.completedAt } : {}),
        workspaceId: run.workspaceId,
        status: run.status,
        questionPreview: truncateUtf8Text(run.question, 240),
        participantCount: run.panel.length,
        roundsCompleted: run.rounds.length,
        ...(run.resolution ? { consensus: run.resolution.consensus } : {}),
        cleanup: run.cleanup,
        ...(run.errorCode ? { errorCode: run.errorCode } : {}),
      }),
    );

    const nextCursor = cursor + limit < sorted.length ? cursor + limit : null;
    return { items, nextCursor, total: sorted.length };
  }

  async get(runId: string): Promise<CouncilRun | null> {
    const state = await this.store.loadSafe();
    return state.councils.find((c) => c.id === runId) ?? null;
  }

  async clear(runId?: string): Promise<number> {
    const activeId = this.activeRun?.runId ?? null;
    const { result } = await this.store.mutate((draft) => {
      const before = draft.councils.length;
      const next = runId
        ? draft.councils.filter((c) => c.id !== runId || c.id === activeId)
        : draft.councils.filter((c) => c.id === activeId);
      return {
        state: { ...draft, councils: next },
        result: before - next.length,
      };
    });
    if (result > 0) {
      this.onCouncilChanged?.(runId ?? crypto.randomUUID());
    }
    return result;
  }

  private async persistRun(run: CouncilRun, keepRuns: number): Promise<void> {
    await this.store.upsertCouncilRun(run, keepRuns);
    this.onCouncilChanged?.(run.id);
  }

  private async executeRun(
    paseo: PaseoApi,
    initialRun: CouncilRun,
    catalogModels: readonly import("../../shared/models").DiscoveredModel[],
    roundTimeoutMs: number,
    keepRuns: number,
    control: ActiveRunControl,
  ): Promise<CouncilRun> {
    const protectedAgentIds = new Set<string>(
      initialRun.triggerAgentId ? [initialRun.triggerAgentId] : [],
    );

    let run: CouncilRun = structuredClone(initialRun);
    const handles = new Map<number, PaseoAgentHandle>();
    const droppedSlots = new Set<number>();
    const workspace = paseo.workspaces.ref(run.workspaceId);
    const signal = control.abortController.signal;

    const persist = async () => {
      await this.persistRun(run, keepRuns);
    };

    try {
      // Phase 1: Create temporary background agents concurrently with durable cleanup records BEFORE creation
      const createdSlots = await Promise.all(
        run.panel.map(async (member) => {
          const agentId = crypto.randomUUID();
          member.agentId = agentId;

          // Record durable cleanup BEFORE issuing creation request
          await this.cleanup.registerPendingAgent(
            run.id,
            agentId,
            run.workspaceId,
          );

          const createPromise = workspace.agents.create({
            agentId,
            idempotencyKey: `council-${run.id}-slot-${member.slot}`,
            background: true,
            title: `Council participant ${member.label}`,
            metadata: {
              [COUNCIL_PURPOSE_KEY]: COUNCIL_PURPOSE_VALUE,
              [COUNCIL_RUN_ID_KEY]: run.id,
            },
            config: {
              provider: `${member.provider}/${member.model}`,
              ...(member.thinkingOptionId
                ? { thinkingOptionId: member.thinkingOptionId }
                : {}),
              ...(member.modeId ? { modeId: member.modeId } : {}),
              toolPolicy: {
                preapproved: [],
                unmatched: "deny",
              },
            },
          });

          // Handle late creation after timeout/abort so orphaned agents are immediately archived
          const settled = await withTimeout(
            createPromise,
            roundTimeoutMs,
            signal,
          ).catch((err) => ({ error: err }));

          if ("error" in settled) {
            return { slot: member.slot, ok: false as const };
          }
          if ("timedOut" in settled && settled.timedOut) {
            // Attach late-settlement cleanup hook
            void createPromise
              .then(async (lateHandle) => {
                await lateHandle.archive().catch(() => undefined);
                await this.cleanup.markAgentArchivedExternally(agentId);
              })
              .catch(() => undefined);
            return { slot: member.slot, ok: false as const };
          }
          if ("aborted" in settled && settled.aborted) {
            void createPromise
              .then(async (lateHandle) => {
                await lateHandle.archive().catch(() => undefined);
                await this.cleanup.markAgentArchivedExternally(agentId);
              })
              .catch(() => undefined);
            return { slot: member.slot, ok: false as const };
          }

          handles.set(member.slot, settled.value);
          return { slot: member.slot, ok: true as const };
        }),
      );

      if (control.aborted) {
        run.status = "aborted";
        run.errorCode = "aborted_by_user";
        return run;
      }

      const failedCreation = createdSlots.some((c) => !c.ok);
      if (failedCreation || handles.size < COUNCIL_LIMITS.minParticipants) {
        run.status = "failed";
        run.errorCode = "participant_creation_failed";
        return run;
      }

      const dictionary: AnonymizationDictionary = buildAnonymizationDictionary(
        run.panel,
        catalogModels,
      );
      const validLabels = run.panel.map((m) => m.label);

      // Helper to execute one synchronized round barrier across active participants
      const runBarrier = async (
        roundNumber: 1 | 2 | 3,
        promptForMember: (member: PanelMember) => string,
      ): Promise<CouncilRound> => {
        const startedAt = new Date(this.now()).toISOString();
        const deadlineMs = this.now() + roundTimeoutMs;

        const entries = await Promise.all(
          run.panel.map(async (member): Promise<RoundEntry> => {
            if (droppedSlots.has(member.slot)) {
              return {
                slot: member.slot,
                label: member.label,
                status: "error",
                errorCode: "participant_stopped",
              };
            }
            if (control.aborted) {
              return {
                slot: member.slot,
                label: member.label,
                status: "aborted",
              };
            }

            const handle = handles.get(member.slot);
            if (!handle) {
              droppedSlots.add(member.slot);
              return {
                slot: member.slot,
                label: member.label,
                status: "error",
                errorCode: "missing_handle",
              };
            }

            const remainingMs = Math.max(100, deadlineMs - this.now());
            const prompt = promptForMember(member);
            const runPromise = handle.run(prompt, {
              timeoutMs: remainingMs,
              activeTurnBehavior: "queue",
            });

            let settled;
            try {
              settled = await withTimeout(runPromise, remainingMs, signal);
            } catch {
              droppedSlots.add(member.slot);
              return {
                slot: member.slot,
                label: member.label,
                status: "error",
                errorCode: "participant_run_failed",
              };
            }

            if ("aborted" in settled && settled.aborted) {
              return {
                slot: member.slot,
                label: member.label,
                status: "aborted",
              };
            }
            if ("timedOut" in settled && settled.timedOut) {
              droppedSlots.add(member.slot);
              return {
                slot: member.slot,
                label: member.label,
                status: "timeout",
                errorCode: "round_timeout",
              };
            }

            const res = settled.value;
            if (res.status === "permission") {
              droppedSlots.add(member.slot);
              return {
                slot: member.slot,
                label: member.label,
                status: "permission",
                errorCode: "permission_requested_stopped",
              };
            }
            if (res.status === "timeout") {
              droppedSlots.add(member.slot);
              return {
                slot: member.slot,
                label: member.label,
                status: "timeout",
                errorCode: "round_timeout",
              };
            }
            if (res.status !== "idle") {
              droppedSlots.add(member.slot);
              return {
                slot: member.slot,
                label: member.label,
                status: "error",
                errorCode: "participant_error",
              };
            }

            if (roundNumber === 1) {
              const parsed = parseProposalOutput(res.lastMessage);
              if (!parsed) {
                return {
                  slot: member.slot,
                  label: member.label,
                  status: "invalid-output",
                  errorCode: "invalid_proposal_output",
                };
              }
              const sanitizedProposal: Proposal = {
                round: 1,
                solution: anonymizeText(parsed.solution, dictionary),
                assumptions: parsed.assumptions.map((a) =>
                  anonymizeText(a, dictionary),
                ),
                risks: [
                  anonymizeText(parsed.risks[0], dictionary),
                  anonymizeText(parsed.risks[1], dictionary),
                ],
              };
              const check = validateAnonymizedText(
                JSON.stringify(sanitizedProposal),
                dictionary,
              );
              if (!check.valid) {
                return {
                  slot: member.slot,
                  label: member.label,
                  status: "invalid-output",
                  errorCode: "anonymization_failed",
                };
              }
              return {
                slot: member.slot,
                label: member.label,
                status: "ok",
                proposal: sanitizedProposal,
                sanitizedText: sanitizedProposal.solution,
              };
            }

            if (roundNumber === 2) {
              const parsed = parseCritiqueOutput(res.lastMessage, validLabels);
              if (!parsed) {
                return {
                  slot: member.slot,
                  label: member.label,
                  status: "invalid-output",
                  errorCode: "invalid_critique_output",
                };
              }
              const sanitizedCritique = {
                round: 2 as const,
                persuadedBy: parsed.persuadedBy.map((s) =>
                  anonymizeText(s, dictionary),
                ),
                objections: parsed.objections.map((s) =>
                  anonymizeText(s, dictionary),
                ),
                updatedPosition: anonymizeText(
                  parsed.updatedPosition,
                  dictionary,
                ),
                preferredProposal: parsed.preferredProposal,
              };
              return {
                slot: member.slot,
                label: member.label,
                status: "ok",
                critique: sanitizedCritique,
                sanitizedText: sanitizedCritique.updatedPosition,
              };
            }

            const parsed = parseFinalVoteOutput(res.lastMessage, validLabels);
            if (!parsed) {
              return {
                slot: member.slot,
                label: member.label,
                status: "invalid-output",
                errorCode: "invalid_vote_output",
              };
            }
            const sanitizedVote = {
              round: 3 as const,
              preferredProposal: parsed.preferredProposal,
              recommendation: anonymizeText(parsed.recommendation, dictionary),
              acceptedChanges: parsed.acceptedChanges.map((s) =>
                anonymizeText(s, dictionary),
              ),
              remainingTradeOffs: parsed.remainingTradeOffs.map((s) =>
                anonymizeText(s, dictionary),
              ),
            };
            return {
              slot: member.slot,
              label: member.label,
              status: "ok",
              finalVote: sanitizedVote,
              sanitizedText: sanitizedVote.recommendation,
            };
          }),
        );

        return {
          round: roundNumber,
          startedAt,
          completedAt: new Date(this.now()).toISOString(),
          entries,
        };
      };

      // Round 1: Blind Proposals (identical prompt to all participants)
      run.status = "round-1";
      await persist();
      const round1Prompt = buildRound1Prompt(run.question);
      const round1 = await runBarrier(1, () => round1Prompt);
      run.rounds.push(round1);

      if (control.aborted) {
        run.status = "aborted";
        run.errorCode = "aborted_by_user";
        return run;
      }

      const validProposals: AnonymizedProposalPacketItem[] = round1.entries
        .filter((e) => e.status === "ok" && e.proposal !== undefined)
        .map((e) => ({
          label: e.label,
          solution: e.proposal!.solution,
          assumptions: e.proposal!.assumptions,
          risks: e.proposal!.risks,
        }));

      if (validProposals.length < COUNCIL_LIMITS.minParticipants) {
        run.status = "failed";
        run.errorCode = "insufficient_valid_proposals";
        return run;
      }

      // Round 2: Anonymous Cross-Critique (identical anonymized packet to all participants)
      run.status = "round-2";
      await persist();
      const round2Prompt = buildRound2Prompt(run.question, validProposals);
      const round2 = await runBarrier(2, () => round2Prompt);
      run.rounds.push(round2);

      if (control.aborted) {
        run.status = "aborted";
        run.errorCode = "aborted_by_user";
        return run;
      }

      const validCritiques = round2.entries.filter((e) => e.status === "ok");
      if (validCritiques.length === 0) {
        run.status = "failed";
        run.errorCode = "no_valid_critiques";
        return run;
      }

      // Round 3: Forced Convergence (always runs as Round 3)
      const contentionPoints = extractContentionPoints(round2);
      run.status = "round-3";
      await persist();
      const round3Prompt = buildRound3Prompt(
        run.question,
        contentionPoints,
        validLabels,
      );
      const round3 = await runBarrier(3, () => round3Prompt);
      round3.contentionPoints = contentionPoints;
      run.rounds.push(round3);

      if (control.aborted) {
        run.status = "aborted";
        run.errorCode = "aborted_by_user";
        return run;
      }

      // Synthesis (deterministic TypeScript aggregation, no extra LLM call)
      run.status = "synthesizing";
      await persist();
      run.resolution = synthesizeCouncilResolution(run.rounds);

      if (run.resolution.consensus === "unavailable") {
        run.status = "failed";
        run.errorCode = "no_valid_final_votes";
      } else {
        run.status = "completed";
      }

      return run;
    } catch {
      run.status = control.aborted ? "aborted" : "failed";
      run.errorCode = control.aborted ? "aborted_by_user" : "unexpected_error";
      return run;
    } finally {
      // Cleanup in ALL termination paths
      run.completedAt = new Date(this.now()).toISOString();
      run.cleanup = await this.cleanup
        .cleanupRun(paseo, run.id, protectedAgentIds)
        .catch(() => "retry-required" as const);

      await this.persistRun(run, keepRuns).catch(() => undefined);

      // Append concise timeline card to triggering agent if present; preserve dashboard results on failure
      if (run.triggerAgentId) {
        try {
          const card = buildCouncilTimelineCard(run);
          await paseo.agents.ref(run.triggerAgentId).timeline.append({
            type: "plugin",
            id: `council-${run.id}`,
            kind: COUNCIL_CARD_KIND,
            version: COUNCIL_CARD_VERSION,
            data: card,
          });
        } catch {
          // Timeline failure must not lose persisted council results
        }
      }
    }
  }
}
