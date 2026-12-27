import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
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
  type ConversationCapsule,
  type Digest,
  type HostId,
  type UUID,
} from "../shared/schemas";
import type { HostSettings } from "../shared/settings";
import { formatResumeContext } from "./context";
import { runGit } from "./git/exec";
import { restoreCodeSnapshot } from "./git/restore";
import type { RepositoryResolver } from "./repositories";
import type { AgeCipher } from "./security/age";
import type { SecretStore } from "./security/secrets";
import { verifyManifest } from "./security/signatures";
import type { SnapshotStore } from "./storage/store";

export const RESUME_LABEL_KEY = "paseo-capsule-sync/resume";
const INTENT_TTL_MS = 2 * 60_000;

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

export class ResumeIntentStore {
  private readonly intents = new Map<string, PendingResumeIntent>();
  private readonly completedOps = new Map<UUID, ResumeOperationResult>();

  getCompletedOperation(operationId: UUID): ResumeOperationResult | null {
    return this.completedOps.get(operationId) ?? null;
  }

  recordCompletedOperation(operationId: UUID, result: ResumeOperationResult): void {
    this.completedOps.set(operationId, result);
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

  get(intentId: string): PendingResumeIntent | null {
    return this.intents.get(intentId) ?? null;
  }

  delete(intentId: string): void {
    this.intents.delete(intentId);
  }

  clear(): void {
    this.intents.clear();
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

export async function executeResumeTransaction(params: {
  store: SnapshotStore;
  secretStore: SecretStore;
  ageCipher: AgeCipher;
  settings: HostSettings;
  repoResolver: RepositoryResolver;
  intentStore: ResumeIntentStore;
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
  fallbackWorkspaceCwd?: string;
  signal?: AbortSignal;
}): Promise<ResumeOperationResult> {
  const existing = params.intentStore.getCompletedOperation(params.operationId);
  if (existing) return existing;

  const warnings: string[] = [];

  try {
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

    const interrupted =
      capsule.lastTurn?.state === "interrupted" || capsule.lastTurn?.state === "active";
    if (interrupted) {
      warnings.push("Previous turn was interrupted. Prior commands and tool calls will not be replayed.");
    }
    if (capsule.code?.coverage === "filtered") {
      warnings.push("Code snapshot was filtered by security rules; some files were excluded.");
    }
    if (capsule.codeBlockReason) {
      warnings.push(`Code capture was blocked (${capsule.codeBlockReason}); conversation-only resume.`);
    }

    if (warnings.length > 0 && !params.acknowledgeWarnings) {
      return {
        ok: false,
        operationId: params.operationId,
        agentId: null,
        workspaceId: null,
        worktreePath: null,
        delivery: "none",
        initialPrompt: null,
        warnings,
        error: {
          code: "INVALID_INPUT",
          retryable: false,
          message: "Acknowledge capsule warnings before resuming.",
        },
      };
    }

    let worktreePath: string | null = null;
    let restoredRepoPath: string | null = null;
    let restoredBranchName: string | null = null;
    let agentCwd: string;
    let diffStat = "";

    const shouldRestoreCode = params.mode !== "conversation-only" && capsule.code !== null;
    if (shouldRestoreCode && capsule.code) {
      const candidates = await params.repoResolver.findMatchingRepos(
        capsule.code.repoId,
        capsule.code.baseSha,
        params.settings,
        params.paseo,
      );
      let chosen = params.selectedRepoCandidateId
        ? params.repoResolver.getByCandidateId(params.selectedRepoCandidateId)
        : null;
      if (!chosen) {
        if (candidates.length === 1) {
          chosen = candidates[0];
        } else if (candidates.length === 0) {
          throw new CapsuleSyncError(
            "REPOSITORY_UNAVAILABLE",
            "No matching local Git repository found. Map the repository in Capsule Sync settings or resume conversation-only.",
          );
        } else {
          throw new CapsuleSyncError(
            "INVALID_INPUT",
            "Multiple matching local repositories found; select one explicitly.",
          );
        }
      }

      let bundleBytes: Uint8Array | null = null;
      if (manifest.bundle) {
        const bundleObj = await params.store.getBlob("bundle", manifest.bundle.sha256, params.signal);
        if (!bundleObj || bundleObj.body.byteLength !== manifest.bundle.bytes) {
          throw new CapsuleSyncError("INTEGRITY", "Encrypted Git bundle missing or size mismatch.");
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

      const restoreRoot =
        params.settings.restoreRoot.trim() || join(homedir(), ".paseo", "capsule-worktrees");

      const restored = await restoreCodeSnapshot({
        destRepoPath: chosen.localPath,
        restoreRoot,
        sessionId: params.mode === "fork" ? (randomUUID() as UUID) : params.sessionId,
        revision: params.rev,
        meta: capsule.code,
        bundleBytes,
        verifyRepoId: false, // Already matched by RepositoryResolver / explicit user repoRootMap
        signal: params.signal,
      });

      worktreePath = restored.worktreePath;
      restoredRepoPath = chosen.localPath;
      restoredBranchName = restored.branchName;
      agentCwd = restored.workspaceCwd;
      diffStat = restored.diffStat;
    } else {
      agentCwd = params.fallbackWorkspaceCwd || params.settings.restoreRoot.trim() || homedir();
    }

    const currentOS: "darwin" | "win32" | "linux" =
      process.platform === "win32" ? "win32" : process.platform === "linux" ? "linux" : "darwin";
    const currentShell: "zsh" | "powershell" | "bash" =
      currentOS === "win32" ? "powershell" : currentOS === "linux" ? "bash" : "zsh";

    const context = formatResumeContext({
      capsule,
      currentHost: params.settings.hostId,
      currentOS,
      currentShell,
      restoredWorkspacePath: agentCwd,
      diffStat,
      mode: params.mode,
      maxContextBytes: params.settings.maxContextBytes,
    });

    const nextSessionId = params.mode === "fork" ? (randomUUID() as UUID) : params.sessionId;
    const intent = params.intentStore.register({
      expectedCwd: agentCwd,
      sessionId: nextSessionId,
      revision: params.rev,
      context,
      ttlMs: params.intentTtlMs,
    });

    if (!params.paseo) {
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

    const cleanupOnCreateFailure = async () => {
      params.intentStore.delete(intent.intentId);
      if (worktreePath && restoredRepoPath) {
        await runGit(["-C", restoredRepoPath, "worktree", "remove", "--force", worktreePath]).catch(
          () => {},
        );
        await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
      }
      if (restoredBranchName && restoredRepoPath) {
        await runGit(["-C", restoredRepoPath, "branch", "-D", restoredBranchName]).catch(() => {});
      }
    };

    // Select an available local provider (never inherit remote provider credentials or session state).
    let selectedProvider = params.provider ?? params.settings.resumeProvider ?? null;
    if (!selectedProvider) {
      try {
        const available = await params.paseo.providers.listAvailable();
        const ready = available.providers.find((p) => p.available === true);
        selectedProvider = ready?.provider ?? null;
      } catch {
        selectedProvider = null;
      }
    }
    if (!selectedProvider) {
      await cleanupOnCreateFailure();
      throw new CapsuleSyncError(
        "AGENT_CREATE_FAILED",
        "No available local provider found on this host. Configure a provider in Paseo or set resumeProvider in Capsule Sync settings.",
      );
    }

    let createdAgent;
    try {
      createdAgent = await params.paseo.agents.create({
        idempotencyKey: `capsule-resume-${params.operationId}`,
        cwd: agentCwd,
        title: capsule.title,
        config: {
          provider: selectedProvider,
        },
        labels: {
          [RESUME_LABEL_KEY]: intent.intentId,
        },
        metadata: {
          "capsuleSync.sessionId": nextSessionId,
          "capsuleSync.parentRev": params.mode === "fork" ? null : params.rev,
          "capsuleSync.parentGeneration": params.mode === "fork" ? 0 : manifest.generation,
        },
      });
    } catch {
      await cleanupOnCreateFailure();
      throw new CapsuleSyncError(
        "AGENT_CREATE_FAILED",
        "Failed to create local resumed agent; restored worktree was cleaned up.",
      );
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
    return {
      ok: false,
      operationId: params.operationId,
      agentId: null,
      workspaceId: null,
      worktreePath: null,
      delivery: "none",
      initialPrompt: null,
      warnings,
      error: toErrorPayload(err),
    };
  }
}
