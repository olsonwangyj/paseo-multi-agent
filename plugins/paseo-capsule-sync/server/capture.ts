import type { PaseoApi } from "@getpaseo/client";
import { canonicalJson } from "../shared/canonical";
import { CapsuleSyncError } from "../shared/errors";
import type {
  BlobRef,
  CapsuleManifest,
  CapsuleState,
  CodeBlockReason,
  CodeSnapshotMeta,
  CodeStatus,
  ConversationCapsule,
  Digest,
  Timestamp,
  UnsignedCapsuleManifest,
  UUID,
} from "../shared/schemas";
import type { HostSettings } from "../shared/settings";
import { buildConversationCapsule, type RawTimelineEntry } from "./context";
import { resolveRepoIdentity } from "./git/inspect";
import { captureCodeSnapshot } from "./git/snapshot";
import type { AgeCipher } from "./security/age";
import type { SecretStore } from "./security/secrets";
import { computeRecipientId, sha256Hex, signManifest } from "./security/signatures";
import type { BillingCircuitBreaker } from "./storage/circuit-breaker";
import type { PersistentUploadQueue } from "./storage/queue";

export interface CapturePipelineDeps {
  settings: HostSettings;
  secretStore: SecretStore;
  ageCipher: AgeCipher;
  breaker: BillingCircuitBreaker;
  queue: PersistentUploadQueue;
  fallbackRepoId?: Digest;
}

export interface CaptureAgentInput {
  sessionId: UUID;
  agentId: string;
  cwd: string;
  agentTitle: string | null;
  state: CapsuleState;
  activeTurnId: string | null;
  interrupted: boolean;
  parentRev: Digest | null;
  generation: number;
  paseo?: PaseoApi;
  timelineEntriesOverride?: readonly RawTimelineEntry[];
  cachedCapsule?: ConversationCapsule | null;
  /** Capsule this agent was restored from, so its history survives the next handoff. */
  inheritedCapsule?: ConversationCapsule | null;
  sourceServerId?: string | null;
  previousManifest?: CapsuleManifest | null;
  force?: boolean;
  coalescePending?: boolean;
  signal?: AbortSignal;
}

export interface CaptureAgentOutcome {
  manifest: CapsuleManifest;
  capsule: ConversationCapsule;
  queued: boolean;
  skippedUnchanged?: boolean;
  codeStatus: CodeStatus;
}

/** Conversation time of a capsule whose timeline could not be read: it vouches for no message. */
const UNREAD_CONVERSATION_AT: Timestamp = "1970-01-01T00:00:00.000Z";

async function fetchTimelineEntries(
  agentId: string,
  paseo?: PaseoApi,
): Promise<RawTimelineEntry[] | null> {
  if (!paseo) return null;
  try {
    const page = await paseo.agents.ref(agentId).timeline.refetch({
      direction: "tail",
      limit: 12,
      wholeTurns: true,
    });
    const entries = (page as { entries?: unknown[] })?.entries;
    if (!Array.isArray(entries)) return [];
    return entries as RawTimelineEntry[];
  } catch {
    return null;
  }
}

/**
 * Executes the mandatory security & capture pipeline:
 * timeline extract -> Git shadow-index capture -> redact -> encrypt (public key ONLY) ->
 * sign manifest -> enqueue durable encrypted payload.
 * Never reads `ageIdentity` from SecretStore and makes ZERO LLM calls.
 */
export async function executeCapturePipeline(
  deps: CapturePipelineDeps,
  input: CaptureAgentInput,
): Promise<CaptureAgentOutcome> {
  const { settings, secretStore, ageCipher, breaker, queue } = deps;
  const capturedAt = new Date().toISOString() as Timestamp;
  const sourceOS: "darwin" | "win32" | "linux" =
    process.platform === "win32" ? "win32" : process.platform === "linux" ? "linux" : "darwin";
  const sourceShell: "zsh" | "powershell" | "bash" =
    sourceOS === "win32" ? "powershell" : sourceOS === "linux" ? "bash" : "zsh";

  const recipientId = computeRecipientId(settings.agePublicKey);

  // 1. Inspect repo top-level + capture code snapshot if enabled.
  const identity = await resolveRepoIdentity(input.cwd, {
    fallbackRepoId: deps.fallbackRepoId,
    signal: input.signal,
  });
  const repoTopLevel = identity?.topLevel ?? null;

  let codeMeta: CodeSnapshotMeta | null = null;
  let codeBlockReason: CodeBlockReason | null = null;
  let bundleCiphertext: Uint8Array | null = null;
  let bundleRef: BlobRef | null = null;
  let codeStatus: CodeStatus = "none";

  if (settings.captureCode && repoTopLevel) {
    const codeResult = await captureCodeSnapshot(input.cwd, {
      captureUntracked: settings.captureUntracked,
      maxBlobBytes: settings.maxBlobBytes,
      fallbackRepoId: deps.fallbackRepoId,
      signal: input.signal,
    });

    if (codeResult.status === "deferred") {
      codeBlockReason = "UNSTABLE_CAPTURE";
      codeStatus = "blocked";
    } else if (codeResult.status === "blocked") {
      codeBlockReason = codeResult.reason;
      codeStatus = "blocked";
    } else {
      codeMeta = codeResult.meta;
      codeStatus = codeMeta.coverage === "exact" ? "exact" : "filtered";

      if (codeResult.bundleBytes !== null) {
        const cachedRef = breaker.lookupDedupe(recipientId, "bundle", codeMeta.fingerprint);
        const canReuseBundle =
          cachedRef !== null && (await queue.isBlobAvailableForReuse("bundle", cachedRef.sha256));

        if (cachedRef && canReuseBundle) {
          bundleRef = cachedRef;
          codeMeta = { ...codeMeta, bundle: cachedRef };
        } else {
          bundleCiphertext = await ageCipher.encrypt(codeResult.bundleBytes, settings.agePublicKey, {
            maxCiphertextBytes: settings.maxBlobBytes,
            signal: input.signal,
          });
          if (bundleCiphertext.byteLength > settings.maxBlobBytes) {
            codeMeta = null;
            bundleCiphertext = null;
            bundleRef = null;
            codeBlockReason = "BUNDLE_TOO_LARGE";
            codeStatus = "blocked";
          } else {
            bundleRef = {
              kind: "bundle",
              sha256: sha256Hex(bundleCiphertext),
              bytes: bundleCiphertext.byteLength,
            };
            codeMeta = { ...codeMeta, bundle: bundleRef };
            breaker.rememberDedupe(recipientId, "bundle", codeMeta.fingerprint, bundleRef);
          }
        }
      }
    }
  }

  // 2. Build sanitized, path-normalized ConversationCapsule (or adapt cached capsule if timeline unavailable).
  const rawEntries =
    input.timelineEntriesOverride ?? (await fetchTimelineEntries(input.agentId, input.paseo));
  let capsule: ConversationCapsule;
  if (rawEntries !== null) {
    capsule = buildConversationCapsule({
      sessionId: input.sessionId,
      sourceHost: settings.hostId,
      sourceOS,
      sourceShell,
      capturedAt,
      cwd: input.cwd,
      repoTopLevel,
      agentTitle: input.agentTitle,
      timelineEntries: rawEntries,
      activeTurnId: input.activeTurnId,
      interrupted: input.interrupted,
      code: codeMeta,
      codeBlockReason,
      inherited: input.inheritedCapsule,
    });
  } else if (input.cachedCapsule) {
    // Always align code & codeBlockReason with the current capture so capsule.code.bundle
    // NEVER disagrees with manifest.bundle.
    capsule = {
      // Keeps its own `capturedAt`: the timeline could not be read, so newer messages may be missing.
      ...input.cachedCapsule,
      lastTurn: input.cachedCapsule.lastTurn
        ? {
            ...input.cachedCapsule.lastTurn,
            state: input.interrupted ? "interrupted" : input.cachedCapsule.lastTurn.state,
          }
        : null,
      code: codeMeta,
      codeBlockReason,
    };
  } else {
    capsule = buildConversationCapsule({
      sessionId: input.sessionId,
      sourceHost: settings.hostId,
      sourceOS,
      sourceShell,
      capturedAt: UNREAD_CONVERSATION_AT,
      cwd: input.cwd,
      repoTopLevel,
      agentTitle: input.agentTitle,
      timelineEntries: [],
      activeTurnId: input.activeTurnId,
      interrupted: input.interrupted,
      code: codeMeta,
      codeBlockReason,
      inherited: input.inheritedCapsule,
    });
  }

  // 3. Encrypt conversation capsule using ONLY the public age recipient (with safe dedupe reuse).
  const semanticDigest = sha256Hex(
    canonicalJson({
      ...capsule,
      capturedAt: "", // Exclude volatile timestamp for semantic comparison
    }),
  );

  let convCiphertext: Uint8Array | null = null;
  let convRef: BlobRef;
  const cachedConvRef = breaker.lookupDedupe(recipientId, "conversation", semanticDigest);
  const canReuseConv =
    cachedConvRef !== null &&
    (await queue.isBlobAvailableForReuse("conversation", cachedConvRef.sha256));

  if (cachedConvRef && canReuseConv) {
    convRef = cachedConvRef;
  } else {
    const convPlaintext = new Uint8Array(Buffer.from(JSON.stringify(capsule), "utf8"));
    convCiphertext = await ageCipher.encrypt(convPlaintext, settings.agePublicKey, {
      maxCiphertextBytes: settings.maxBlobBytes,
      signal: input.signal,
    });
    convRef = {
      kind: "conversation",
      sha256: sha256Hex(convCiphertext),
      bytes: convCiphertext.byteLength,
    };
    breaker.rememberDedupe(recipientId, "conversation", semanticDigest, convRef);
  }

  // 3.5 Skip signing & enqueueing when content, code state, and turn state are unchanged.
  if (
    !input.force &&
    input.previousManifest &&
    input.previousManifest.conversation.sha256 === convRef.sha256 &&
    (input.previousManifest.bundle?.sha256 ?? null) === (bundleRef?.sha256 ?? null) &&
    input.previousManifest.codeStatus === codeStatus &&
    input.previousManifest.state === input.state &&
    input.previousManifest.recipientId === recipientId
  ) {
    return {
      manifest: input.previousManifest,
      capsule,
      queued: false,
      skippedUnchanged: true,
      codeStatus,
    };
  }

  // 4. Sign manifest with host Ed25519 signing key from OS secret store.
  const signingKeyBuf = await secretStore.read("manifestSigningKey");
  let signingKeyPem: string;
  try {
    signingKeyPem = signingKeyBuf.toString("utf8");
  } finally {
    signingKeyBuf.fill(0);
  }
  if (!signingKeyPem.includes("PRIVATE KEY")) {
    throw new CapsuleSyncError("SECRET_MISSING", "Manifest signing key is missing or invalid.");
  }

  const unsigned: UnsignedCapsuleManifest = {
    version: 1,
    sessionId: input.sessionId,
    sourceHost: settings.hostId,
    ...(input.sourceServerId ? { sourceServerId: input.sourceServerId } : {}),
    parentRev: input.parentRev,
    generation: input.generation,
    capturedAt,
    state: input.state,
    codeStatus,
    recipientId,
    conversation: convRef,
    bundle: bundleRef,
  };
  const manifest = signManifest(unsigned, signingKeyPem);

  // 5. Persist encrypted payloads + signed manifest into durable offline queue.
  await queue.enqueue({
    manifest,
    conversationCiphertext: convCiphertext,
    bundleCiphertext,
    coalescePending: input.coalescePending,
  });

  return {
    manifest,
    capsule,
    queued: true,
    skippedUnchanged: false,
    codeStatus,
  };
}
