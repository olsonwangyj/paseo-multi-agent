import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { truncateUtf8 } from "../shared/canonical";
import { CapsuleSyncError, toErrorPayload } from "../shared/errors";
import type { ResumeMode } from "../shared/rpc";
import {
  capsuleResumeCardSchema,
  conversationCapsuleSchema,
  MAX_CONVERSATION_BYTES,
  type CapsuleManifest,
  type CodeSnapshotMeta,
  type ConversationCapsule,
  type Digest,
  type HostId,
  type UUID,
} from "../shared/schemas";
import type { HostSettings } from "../shared/settings";
import { formatResumeContext } from "./context";
import { runGit } from "./git/exec";
import { fetchMissingBase } from "./git/fetch";
import { restoreCodeSnapshot } from "./git/restore";
import {
  META_AWAITING_FIRST_TURN,
  META_CONTEXT_REF,
  META_PARENT_GENERATION,
  META_PARENT_REV,
  META_SESSION_ID,
  type ContextRef,
} from "./lineage";
import { resolveProviderModel } from "./providers";
import type { RepositoryResolver, ResolvedRepoCandidate } from "./repositories";
import type { AgeCipher } from "./security/age";
import type { SecretStore } from "./security/secrets";
import { verifyManifest } from "./security/signatures";
import type { RevisionAncestryTracker } from "./storage/revisions";
import type { SnapshotStore } from "./storage/store";

export const RESUME_LABEL_KEY = "paseo-capsule-sync/resume";
const INTENT_TTL_MS = 2 * 60_000;
const MAX_REMEMBERED_OPERATIONS = 200;
const MAX_CACHED_CONTEXTS = 50;
const MAX_CACHED_CAPSULES = 20;

export interface PendingResumeIntent {
  intentId: string;
  expectedCwd: string;
  sessionId: UUID;
  revision: Digest;
  context: string;
  createdAtMs: number;
  ttlMs: number;
  delivery: "pending" | "system-prompt" | "initial-prompt";
  consumed: boolean;
}

export interface ResumeOperationResult {
  ok: boolean;
  operationId: UUID;
  agentId: string | null;
  workspaceId: string | null;
  worktreePath: string | null;
  delivery: "system-prompt" | "initial-prompt" | "none";
  initialPrompt: string | null;
  warnings: string[];
  error: { code: CapsuleSyncError["code"]; retryable: boolean; message: string } | null;
}

/** Everything done before the daemon was asked to create the agent, reusable by an exact retry. */
export interface PreparedResume {
  requestKey: string;
  manifest: CapsuleManifest;
  capsule: ConversationCapsule;
  warnings: string[];
  context: string;
  intent: PendingResumeIntent;
  worktreePath: string | null;
  restoredRepoPath: string | null;
  restoredBranchName: string | null;
  createOptions: Parameters<PaseoApi["agents"]["create"]>[0] | null;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    map.delete(map.keys().next().value as K);
  }
}

export class ResumeIntentStore {
  private readonly intents = new Map<string, PendingResumeIntent>();
  private readonly completedOps = new Map<UUID, ResumeOperationResult>();
  private readonly preparedOps = new Map<UUID, PreparedResume>();
  private readonly contexts = new Map<string, string>();
  private readonly capsules = new Map<Digest, ConversationCapsule>();

  getCompletedOperation(operationId: UUID): ResumeOperationResult | null {
    return this.completedOps.get(operationId) ?? null;
  }

  recordCompletedOperation(operationId: UUID, result: ResumeOperationResult): void {
    this.preparedOps.delete(operationId);
    setBounded(this.completedOps, operationId, result, MAX_REMEMBERED_OPERATIONS);
  }

  getPreparedOperation(operationId: UUID): PreparedResume | null {
    return this.preparedOps.get(operationId) ?? null;
  }

  recordPreparedOperation(operationId: UUID, prepared: PreparedResume): void {
    setBounded(this.preparedOps, operationId, prepared, MAX_REMEMBERED_OPERATIONS);
  }

  discardPreparedOperation(operationId: UUID): void {
    this.preparedOps.delete(operationId);
  }

  private contextKey(ref: ContextRef, cwd: string): string {
    return JSON.stringify([ref.sessionId, ref.rev, ref.mode, resolve(cwd)]);
  }

  rememberContext(ref: ContextRef, cwd: string, context: string): void {
    setBounded(this.contexts, this.contextKey(ref, cwd), context, MAX_CACHED_CONTEXTS);
  }

  rememberCapsule(rev: Digest, capsule: ConversationCapsule): void {
    setBounded(this.capsules, rev, capsule, MAX_CACHED_CAPSULES);
  }

  getRememberedCapsule(rev: Digest): ConversationCapsule | null {
    return this.capsules.get(rev) ?? null;
  }

  getRememberedContext(ref: ContextRef, cwd: string): string | null {
    return this.contexts.get(this.contextKey(ref, cwd)) ?? null;
  }

  register(params: {
    expectedCwd: string;
    sessionId: UUID;
    revision: Digest;
    context: string;
    ttlMs?: number;
  }): PendingResumeIntent {
    this.pruneExpired();
    const intent: PendingResumeIntent = {
      intentId: randomUUID(),
      expectedCwd: resolve(params.expectedCwd),
      sessionId: params.sessionId,
      revision: params.revision,
      context: params.context,
      createdAtMs: Date.now(),
      ttlMs: params.ttlMs ?? INTENT_TTL_MS,
      delivery: "pending",
      consumed: false,
    };
    this.intents.set(intent.intentId, intent);
    return intent;
  }

  /** Restarts the clock on an unconsumed intent before the same create request is sent again. */
  renew(intent: PendingResumeIntent): void {
    if (intent.consumed) return;
    intent.createdAtMs = Date.now();
    this.intents.set(intent.intentId, intent);
  }

  get(intentId: string): PendingResumeIntent | null {
    return this.intents.get(intentId) ?? null;
  }

  delete(intentId: string): void {
    this.intents.delete(intentId);
  }

  clear(): void {
    this.intents.clear();
    this.preparedOps.clear();
    this.contexts.clear();
    this.capsules.clear();
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [id, intent] of this.intents) {
      if (now - intent.createdAtMs > intent.ttlMs) {
        this.intents.delete(id);
      }
    }
  }

  /**
   * Handles Paseo's `agent.open.before` hook synchronously in memory.
   * Checks `request.capabilities.appendSystemPrompt` and NEVER awaits writes to the opening agent.
   */
  prepareAgentOpen(request: PluginSessionOpenRequest): PluginSessionOpenRequest | undefined {
    if (request.background || request.purpose !== "interactive") return undefined;
    const intentId = request.labels?.[RESUME_LABEL_KEY];
    if (!intentId) return undefined;

    const intent = this.intents.get(intentId);
    if (!intent || intent.consumed) return undefined;
    if (Date.now() - intent.createdAtMs > intent.ttlMs) {
      this.intents.delete(intentId);
      return undefined;
    }

    // Verify expected directory match (case-insensitive on Windows).
    const reqCwd = resolve(request.cwd);
    const cwdMatches =
      process.platform === "win32"
        ? reqCwd.toLowerCase() === intent.expectedCwd.toLowerCase()
        : reqCwd === intent.expectedCwd;
    if (!cwdMatches) {
      return undefined;
    }

    intent.consumed = true;
    this.intents.delete(intentId);

    if (!request.capabilities.appendSystemPrompt) {
      intent.delivery = "initial-prompt";
      return undefined;
    }

    intent.delivery = "system-prompt";
    return {
      ...request,
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), intent.context],
    };
  }
}

export interface DecryptedRevisionPayload {
  manifest: CapsuleManifest;
  capsule: ConversationCapsule;
}

export async function loadAndDecryptRevision(params: {
  store: SnapshotStore;
  secretStore: SecretStore;
  ageCipher: AgeCipher;
  settings: HostSettings;
  sessionId: UUID;
  rev: Digest;
  sourceHost: HostId;
  signal?: AbortSignal;
}): Promise<DecryptedRevisionPayload> {
  const { store, secretStore, ageCipher, settings, sessionId, rev, sourceHost, signal } = params;

  let manifest = await store.getRevision(sessionId, rev, signal);
  if (!manifest) {
    const head = await store.getManifest(sourceHost, sessionId, signal);
    if (head && head.manifest.rev === rev) {
      manifest = head.manifest;
    }
  }
  if (!manifest) {
    throw new CapsuleSyncError("NOT_FOUND", "Requested capsule revision was not found.");
  }

  const verify = verifyManifest(manifest, settings.trustedSigningKeys[manifest.sourceHost]);
  if (!verify.ok) {
    throw new CapsuleSyncError(
      verify.reason === "UNTRUSTED_SIGNER" ? "UNTRUSTED_SIGNER" : "BAD_SIGNATURE",
      "Capsule manifest failed signature verification.",
    );
  }

  const convObj = await store.getBlob("conversation", manifest.conversation.sha256, signal);
  if (!convObj || convObj.body.byteLength !== manifest.conversation.bytes) {
    throw new CapsuleSyncError("INTEGRITY", "Encrypted conversation blob missing or size mismatch.");
  }

  const identityBuf = await secretStore.read("ageIdentity");
  let plainBytes: Uint8Array;
  try {
    plainBytes = await ageCipher.decrypt(convObj.body, identityBuf, {
      maxPlaintextBytes: MAX_CONVERSATION_BYTES,
      signal,
    });
  } finally {
    identityBuf.fill(0);
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(Buffer.from(plainBytes).toString("utf8"));
  } catch {
    throw new CapsuleSyncError("INTEGRITY", "Decrypted conversation capsule is malformed JSON.");
  }
  const parsed = conversationCapsuleSchema.safeParse(parsedRaw);
  if (!parsed.success) {
    throw new CapsuleSyncError("INTEGRITY", "Decrypted conversation capsule failed schema validation.");
  }

  // Cross-check bundle reference consistency between signed manifest and decrypted capsule.
  const capsuleBundle = parsed.data.code?.bundle ?? null;
  if (
    (manifest.bundle === null) !== (capsuleBundle === null) ||
    (manifest.bundle &&
      capsuleBundle &&
      (manifest.bundle.sha256 !== capsuleBundle.sha256 || manifest.bundle.bytes !== capsuleBundle.bytes))
  ) {
    throw new CapsuleSyncError(
      "INTEGRITY",
      "Signed manifest bundle reference does not match decrypted capsule metadata.",
    );
  }

  return { manifest, capsule: parsed.data };
}

export interface ResumeTransactionParams {
  store: SnapshotStore;
  secretStore: SecretStore;
  ageCipher: AgeCipher;
  settings: HostSettings;
  repoResolver: RepositoryResolver;
  intentStore: ResumeIntentStore;
  /** Accepted heads used to refuse capsules older than one already seen from the same host. */
  ancestry?: RevisionAncestryTracker;
  paseo?: PaseoApi;
  sessionId: UUID;
  rev: Digest;
  sourceHost: HostId;
  operationId: UUID;
  mode: ResumeMode;
  selectedRepoCandidateId?: string;
  provider?: string;
  acknowledgeWarnings: boolean;
  autoRestored?: boolean;
  intentTtlMs?: number;
  signal?: AbortSignal;
  /** Overrides the 15 s base-commit fetch budget (tests). */
  fetchBudgetMs?: number;
}

function currentEnvironment(): {
  currentOS: "darwin" | "win32" | "linux";
  currentShell: "zsh" | "powershell" | "bash";
} {
  if (process.platform === "win32") return { currentOS: "win32", currentShell: "powershell" };
  if (process.platform === "linux") return { currentOS: "linux", currentShell: "bash" };
  return { currentOS: "darwin", currentShell: "zsh" };
}

export function buildResumeContext(input: {
  capsule: ConversationCapsule;
  settings: HostSettings;
  cwd: string;
  mode: ResumeMode;
  diffStat?: string;
}): string {
  return formatResumeContext({
    capsule: input.capsule,
    currentHost: input.settings.hostId,
    ...currentEnvironment(),
    restoredWorkspacePath: input.cwd,
    diffStat: input.diffStat,
    mode: input.mode,
    maxContextBytes: input.settings.maxContextBytes,
  });
}

/** Resolves the destination repository from this request's own lookup, never from a cached ID. */
async function chooseRepository(
  params: ResumeTransactionParams,
  code: CodeSnapshotMeta,
): Promise<ResolvedRepoCandidate> {
  const candidates = await params.repoResolver.findMatchingRepos(
    code.repoId,
    code.baseSha,
    params.settings,
    params.paseo,
  );
  if (params.selectedRepoCandidateId) {
    const selected = candidates.find((c) => c.id === params.selectedRepoCandidateId);
    if (!selected) {
      throw new CapsuleSyncError(
        "INVALID_INPUT",
        "The selected repository does not match this capsule; refresh and choose again.",
      );
    }
    return selected;
  }
  if (candidates.length === 0) {
    throw new CapsuleSyncError(
      "REPOSITORY_UNAVAILABLE",
      "No matching local Git repository found. Map the repository in Capsule Sync settings or resume conversation-only.",
    );
  }
  const ready = candidates.filter((c) => c.hasBase);
  if (candidates.length === 1) return candidates[0];
  if (ready.length === 1) return ready[0];
  throw new CapsuleSyncError(
    "INVALID_INPUT",
    "Multiple matching local repositories found; select one explicitly.",
  );
}

type AgentLookup = { status: "found"; agentId: string; workspaceId: string | null } | { status: "none" | "unknown" };

async function findAgentForIntent(paseo: PaseoApi, intentId: string): Promise<AgentLookup> {
  try {
    const listed = await paseo.agents.list({
      filter: { labels: { [RESUME_LABEL_KEY]: intentId } },
      page: { limit: 5 },
    });
    const agent = listed.entries.find((e) => e.agent.labels[RESUME_LABEL_KEY] === intentId)?.agent;
    return agent
      ? { status: "found", agentId: agent.id, workspaceId: agent.workspaceId ?? null }
      : { status: "none" };
  } catch {
    return { status: "unknown" };
  }
}

/** True only when the daemon itself answered with a rejection; lost connections stay ambiguous. */
function isDaemonRejection(err: unknown): boolean {
  return err instanceof Error && err.name === "DaemonRpcError";
}

export async function executeResumeTransaction(
  params: ResumeTransactionParams,
): Promise<ResumeOperationResult> {
  const existing = params.intentStore.getCompletedOperation(params.operationId);
  if (existing) return existing;

  let warnings: string[] = [];
  const failure = (
    error: ResumeOperationResult["error"],
    worktreePath: string | null = null,
  ): ResumeOperationResult => ({
    ok: false,
    operationId: params.operationId,
    agentId: null,
    workspaceId: null,
    worktreePath,
    delivery: "none",
    initialPrompt: null,
    warnings,
    error,
  });

  try {
    const requestKey = JSON.stringify([
      params.sessionId,
      params.rev,
      params.sourceHost,
      params.mode,
      params.selectedRepoCandidateId ?? null,
      params.provider ?? null,
    ]);
    let prepared = params.intentStore.getPreparedOperation(params.operationId);
    if (prepared && prepared.requestKey !== requestKey) {
      throw new CapsuleSyncError(
        "INVALID_INPUT",
        "This operation ID already belongs to a different resume request.",
      );
    }

    if (prepared) {
      warnings = prepared.warnings;
      params.intentStore.renew(prepared.intent);
    } else {
      const { manifest, capsule } = await loadAndDecryptRevision({
        store: params.store,
        secretStore: params.secretStore,
        ageCipher: params.ageCipher,
        settings: params.settings,
        sessionId: params.sessionId,
        rev: params.rev,
        sourceHost: params.sourceHost,
        signal: params.signal,
      });

      if (params.ancestry?.isRollback(manifest)) {
        throw new CapsuleSyncError(
          "ROLLBACK",
          "This capsule is older than one already accepted from the same host.",
        );
      }

      if (capsule.lastTurn?.state === "interrupted" || capsule.lastTurn?.state === "active") {
        warnings.push(
          "Previous turn was interrupted. Prior commands and tool calls will not be replayed.",
        );
      }
      if (capsule.code?.coverage === "filtered") {
        warnings.push("Code snapshot was filtered by security rules; some files were excluded.");
      }
      if (capsule.codeBlockReason) {
        warnings.push(
          `Code capture was blocked (${capsule.codeBlockReason}); conversation-only resume.`,
        );
      }
      if (warnings.length > 0 && !params.acknowledgeWarnings) {
        return failure({
          code: "INVALID_INPUT",
          retryable: false,
          message: "Acknowledge capsule warnings before resuming.",
        });
      }

      // Resolve everything that can fail cheaply before a worktree exists.
      const providerModel = params.paseo
        ? await resolveProviderModel(
            params.paseo,
            params.provider ?? params.settings.resumeProvider,
          )
        : null;

      let worktreePath: string | null = null;
      let restoredRepoPath: string | null = null;
      let restoredBranchName: string | null = null;
      let agentCwd: string;
      let diffStat = "";

      if (params.mode !== "conversation-only" && capsule.code) {
        const chosen = await chooseRepository(params, capsule.code);
        if (
          capsule.code.baseSha &&
          !chosen.hasBase &&
          !(await fetchMissingBase({
            repoPath: chosen.localPath,
            repoId: capsule.code.repoId,
            baseSha: capsule.code.baseSha,
            signal: params.signal,
            budgetMs: params.fetchBudgetMs,
          }))
        ) {
          throw new CapsuleSyncError(
            "MISSING_BASE",
            `Base commit ${capsule.code.baseSha.slice(0, 8)} is missing locally and could not be fetched.`,
          );
        }

        let bundleBytes: Uint8Array | null = null;
        if (manifest.bundle) {
          const bundleObj = await params.store.getBlob(
            "bundle",
            manifest.bundle.sha256,
            params.signal,
          );
          if (!bundleObj || bundleObj.body.byteLength !== manifest.bundle.bytes) {
            throw new CapsuleSyncError(
              "INTEGRITY",
              "Encrypted Git bundle missing or size mismatch.",
            );
          }
          const identityBuf = await params.secretStore.read("ageIdentity");
          try {
            bundleBytes = await params.ageCipher.decrypt(bundleObj.body, identityBuf, {
              signal: params.signal,
            });
          } finally {
            identityBuf.fill(0);
          }
        }

        const restored = await restoreCodeSnapshot({
          destRepoPath: chosen.localPath,
          restoreRoot:
            params.settings.restoreRoot.trim() || join(homedir(), ".paseo", "capsule-worktrees"),
          sessionId: params.mode === "fork" ? (randomUUID() as UUID) : params.sessionId,
          revision: params.rev,
          meta: capsule.code,
          bundleBytes,
          verifyRepoId: !chosen.explicit,
          signal: params.signal,
        });
        worktreePath = restored.worktreePath;
        restoredRepoPath = chosen.localPath;
        restoredBranchName = restored.branchName;
        agentCwd = restored.workspaceCwd;
        diffStat = restored.diffStat;
      } else {
        const restoreRoot = params.settings.restoreRoot.trim();
        if (restoreRoot) await mkdir(restoreRoot, { recursive: true });
        agentCwd = restoreRoot || homedir();
      }

      const context = buildResumeContext({
        capsule,
        settings: params.settings,
        cwd: agentCwd,
        mode: params.mode,
        diffStat,
      });
      const isFork = params.mode === "fork";
      const nextSessionId = isFork ? (randomUUID() as UUID) : params.sessionId;
      const contextRef: ContextRef = {
        sessionId: params.sessionId,
        rev: params.rev,
        sourceHost: manifest.sourceHost,
        mode: params.mode,
      };
      params.intentStore.rememberContext(contextRef, agentCwd, context);
      params.intentStore.rememberCapsule(params.rev, capsule);
      const intent = params.intentStore.register({
        expectedCwd: agentCwd,
        sessionId: nextSessionId,
        revision: params.rev,
        context,
        ttlMs: params.intentTtlMs,
      });

      prepared = {
        requestKey,
        manifest,
        capsule,
        warnings,
        context,
        intent,
        worktreePath,
        restoredRepoPath,
        restoredBranchName,
        createOptions: providerModel
          ? {
              idempotencyKey: `capsule-resume-${params.operationId}`,
              cwd: agentCwd,
              title: capsule.title,
              config: { provider: providerModel },
              labels: { [RESUME_LABEL_KEY]: intent.intentId },
              metadata: {
                [META_SESSION_ID]: nextSessionId,
                [META_PARENT_REV]: isFork ? null : params.rev,
                [META_PARENT_GENERATION]: isFork ? 0 : manifest.generation,
                [META_AWAITING_FIRST_TURN]: true,
                [META_CONTEXT_REF]: contextRef,
              },
            }
          : null,
      };
    }

    const { manifest, capsule, context, intent, worktreePath } = prepared;
    const interrupted =
      capsule.lastTurn?.state === "interrupted" || capsule.lastTurn?.state === "active";

    if (!params.paseo || !prepared.createOptions) {
      // Headless / test mode without Paseo daemon creates no agent, returns prepared context.
      const headlessResult: ResumeOperationResult = {
        ok: true,
        operationId: params.operationId,
        agentId: null,
        workspaceId: null,
        worktreePath,
        delivery: "initial-prompt",
        initialPrompt: context,
        warnings,
        error: null,
      };
      params.intentStore.recordCompletedOperation(params.operationId, headlessResult);
      return headlessResult;
    }

    let createdAgent: { id: string; workspaceId: string | null };
    try {
      const created = await params.paseo.agents.create(prepared.createOptions);
      createdAgent = { id: created.id, workspaceId: created.workspaceId ?? null };
    } catch (err) {
      const lookup = await findAgentForIntent(params.paseo, intent.intentId);
      if (lookup.status === "found") {
        // The agent exists even though the reply was lost, so this restore did succeed.
        createdAgent = { id: lookup.agentId, workspaceId: lookup.workspaceId };
      } else if (lookup.status === "none" && isDaemonRejection(err)) {
        params.intentStore.delete(intent.intentId);
        params.intentStore.discardPreparedOperation(params.operationId);
        await removeRestoredWorktree(prepared);
        throw new CapsuleSyncError(
          "AGENT_CREATE_FAILED",
          "Failed to create local resumed agent; restored worktree was cleaned up.",
        );
      } else {
        // An agent may still be starting in this worktree, so nothing is removed.
        params.intentStore.recordPreparedOperation(params.operationId, prepared);
        return failure(
          {
            code: "AGENT_CREATE_FAILED",
            retryable: true,
            message:
              "Paseo did not confirm the new agent. The restored worktree was kept; try again to continue.",
          },
          worktreePath,
        );
      }
    }

    const excludedCount = capsule.code
      ? capsule.code.excluded.denied +
        capsule.code.excluded.oversized +
        capsule.code.excluded.sensitive +
        capsule.code.excluded.binary +
        capsule.code.excluded.unsupported
      : 0;

    const delivery =
      intent.delivery === "system-prompt" ? "system-prompt" : "initial-prompt";

    let cardSummary: string | null = null;
    if (params.autoRestored || delivery !== "system-prompt") {
      const summaryParts: string[] = [];
      if (capsule.objective.trim()) {
        summaryParts.push(`Objective: ${capsule.objective.trim()}`);
      }
      if (capsule.summary.trim() && capsule.summary.trim() !== capsule.objective.trim()) {
        summaryParts.push(capsule.summary.trim());
      }
      if (capsule.pendingItems.length > 0) {
        summaryParts.push(`Pending: ${capsule.pendingItems.slice(0, 5).join("; ")}`);
      }
      if (summaryParts.length > 0) {
        cardSummary = truncateUtf8(summaryParts.join("\n"), 1_500, "...");
      }
    }

    // Timeline card serialization and append failure must NEVER fail the resume transaction
    // after worktree creation and agent creation have already succeeded.
    try {
      const baseCard = {
        sourceHost: manifest.sourceHost,
        capturedAt: manifest.capturedAt,
        revision: manifest.rev,
        codeStatus: manifest.codeStatus,
        interrupted,
        excludedCount,
        unpushedCommitCount: capsule.code?.unpushedCommitCount ?? 0,
        sourceBranch: capsule.code?.sourceBranch ?? null,
        autoRestored: Boolean(params.autoRestored),
      };

      let cardData: ReturnType<typeof capsuleResumeCardSchema.parse> | null = null;
      const summaryBudgets = cardSummary !== null ? [1_500, 800, 300, 0] : [0];
      for (const budget of summaryBudgets) {
        const candidateSummary =
          budget > 0 && cardSummary !== null ? truncateUtf8(cardSummary, budget, "...") : null;
        const parsed = capsuleResumeCardSchema.safeParse({
          ...baseCard,
          summary: candidateSummary,
        });
        if (parsed.success) {
          cardData = parsed.data;
          break;
        }
      }

      if (cardData) {
        await params.paseo.agents.ref(createdAgent.id).timeline.append({
          type: "plugin",
          id: `capsule-resume-${params.operationId}`,
          kind: "capsule-resume",
          version: 1,
          data: cardData,
        });
      } else {
        warnings.push("Resumed agent created, but timeline summary card exceeded size limit.");
      }
    } catch {
      warnings.push("Resumed agent created, but timeline summary card could not be appended.");
    }

    const result: ResumeOperationResult = {
      ok: true,
      operationId: params.operationId,
      agentId: createdAgent.id,
      workspaceId: createdAgent.workspaceId,
      worktreePath,
      delivery,
      initialPrompt: delivery === "initial-prompt" ? context : null,
      warnings,
      error: null,
    };
    params.intentStore.recordCompletedOperation(params.operationId, result);
    return result;
  } catch (err) {
    return failure(toErrorPayload(err));
  }
}

async function removeRestoredWorktree(prepared: PreparedResume): Promise<void> {
  const { worktreePath, restoredRepoPath, restoredBranchName } = prepared;
  if (!restoredRepoPath) return;
  if (worktreePath) {
    await runGit(["-C", restoredRepoPath, "worktree", "remove", "--force", worktreePath]).catch(
      () => {},
    );
    await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
  }
  if (restoredBranchName) {
    await runGit(["-C", restoredRepoPath, "branch", "-D", restoredBranchName]).catch(() => {});
  }
}
