import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { capsuleErrorSchema } from "./errors";
import {
  capsuleStateSchema,
  codeBlockReasonSchema,
  codeStatusSchema,
  digestSchema,
  exclusionCountsSchema,
  hostIdSchema,
  syncBadgeStatusSchema,
  timestampSchema,
  uuidSchema,
} from "./schemas";

export const secretNameSchema = z.enum([
  "ageIdentity",
  "accessKeyId",
  "secretAccessKey",
  "manifestSigningKey",
]);
export type SecretName = z.infer<typeof secretNameSchema>;

export const ancestryRelationSchema = z.enum([
  "identical",
  "peer_ahead",
  "local_ahead",
  "diverged",
  "ancestry_unknown",
  "rollback_blocked",
  "untrusted",
]);
export type AncestryRelation = z.infer<typeof ancestryRelationSchema>;

export const resumeModeSchema = z.enum(["full", "conversation-only", "fork"]);
export type ResumeMode = z.infer<typeof resumeModeSchema>;

export const capsuleHostHeadSchema = z.strictObject({
  hostId: hostIdSchema,
  rev: digestSchema,
  parentRev: digestSchema.nullable(),
  generation: z.number().int().min(1),
  capturedAt: timestampSchema,
  state: capsuleStateSchema,
  codeStatus: codeStatusSchema,
  hasBundle: z.boolean(),
  relation: ancestryRelationSchema,
  pendingLocal: z.boolean().default(false),
});
export type CapsuleHostHead = z.infer<typeof capsuleHostHeadSchema>;

export const capsuleSummaryItemSchema = z.strictObject({
  sessionId: uuidSchema,
  rev: digestSchema,
  parentRev: digestSchema.nullable(),
  generation: z.number().int().min(1),
  sourceHost: hostIdSchema,
  capturedAt: timestampSchema,
  state: capsuleStateSchema,
  codeStatus: codeStatusSchema,
  badgeStatus: syncBadgeStatusSchema,
  relation: ancestryRelationSchema,
  hasBundle: z.boolean(),
  peerRev: digestSchema.nullable(),
  peerCapturedAt: timestampSchema.nullable(),
  peerSourceHost: hostIdSchema.nullable(),
  headsByHost: z.record(hostIdSchema, capsuleHostHeadSchema),
  pendingLocal: z.boolean(),
});
export type CapsuleSummaryItem = z.infer<typeof capsuleSummaryItemSchema>;

export const listCapsulesRpc = defineRpc({
  name: "capsules.list",
  input: z.strictObject({
    hostFilter: hostIdSchema.optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  output: z.strictObject({
    hostId: hostIdSchema,
    knownHosts: z.array(hostIdSchema),
    items: z.array(capsuleSummaryItemSchema),
    warnings: z.array(z.string().max(256)),
  }),
});

export const repoCandidateSchema = z.strictObject({
  id: z.string().min(1).max(128),
  label: z.string().min(1).max(256),
  repoId: digestSchema,
  hasBase: z.boolean(),
});
export type RepoCandidate = z.infer<typeof repoCandidateSchema>;

export const inspectCapsuleRpc = defineRpc({
  name: "capsules.inspect",
  input: z.strictObject({
    sessionId: uuidSchema,
    rev: digestSchema,
    sourceHost: hostIdSchema,
  }),
  output: z.strictObject({
    sessionId: uuidSchema,
    rev: digestSchema,
    sourceHost: hostIdSchema,
    sourceOS: z.enum(["darwin", "win32", "linux"]),
    sourceShell: z.enum(["zsh", "powershell", "bash", "sh"]),
    capturedAt: timestampSchema,
    state: capsuleStateSchema,
    codeStatus: codeStatusSchema,
    title: z.string().max(160),
    objective: z.string().max(2048),
    summary: z.string().max(4096),
    pendingItems: z.array(z.string().max(512)).max(16),
    interrupted: z.boolean(),
    redactionCount: z.number().int().min(0),
    codeBlockReason: codeBlockReasonSchema.nullable(),
    code: z
      .strictObject({
        repoId: digestSchema,
        sourceBranch: z.string().max(255).nullable(),
        headState: z.enum(["attached", "detached", "unborn"]),
        coverage: z.enum(["exact", "filtered"]),
        unpushedCommitCount: z.number().int().min(0),
        untrackedCount: z.number().int().min(0),
        excluded: exclusionCountsSchema,
      })
      .nullable(),
    repoCandidates: z.array(repoCandidateSchema),
    warnings: z.array(z.string().max(256)),
  }),
});

export const captureNowRpc = defineRpc({
  name: "capsules.capture-now",
  input: z.strictObject({
    agentId: z.string().min(1).max(128),
  }),
  output: z.strictObject({
    scheduled: z.boolean(),
    sessionId: uuidSchema.nullable(),
    rev: digestSchema.nullable(),
    codeStatus: codeStatusSchema.nullable(),
    queued: z.boolean(),
    message: z.string().max(256),
  }),
});

export const resumeCapsuleRpc = defineRpc({
  name: "capsules.resume",
  input: z.strictObject({
    sessionId: uuidSchema,
    rev: digestSchema,
    sourceHost: hostIdSchema,
    operationId: uuidSchema,
    mode: resumeModeSchema.default("full"),
    selectedRepoCandidateId: z.string().min(1).max(128).optional(),
    provider: z.string().min(1).max(128).optional(),
    acknowledgeWarnings: z.boolean().default(false),
  }),
  output: z.strictObject({
    ok: z.boolean(),
    operationId: uuidSchema,
    agentId: z.string().nullable(),
    workspaceId: z.string().nullable(),
    worktreePath: z.string().nullable(),
    delivery: z.enum(["system-prompt", "initial-prompt", "none"]),
    initialPrompt: z.string().max(16_384).nullable(),
    warnings: z.array(z.string().max(256)),
    error: capsuleErrorSchema.nullable(),
  }),
});

export const statusCapsuleRpc = defineRpc({
  name: "capsules.status",
  input: z.strictObject({}),
  output: z.strictObject({
    enabled: z.boolean(),
    hostId: hostIdSchema,
    backend: z.enum(["r2", "local-dir"]),
    queueDepth: z.number().int().min(0),
    queueBytes: z.number().int().min(0),
    putsToday: z.number().int().min(0),
    maxDailyPuts: z.number().int().min(1),
    circuitState: z.enum(["closed", "open", "half-open"]),
    lastSyncAt: timestampSchema.nullable(),
    lastError: capsuleErrorSchema.nullable(),
    divergedCount: z.number().int().min(0),
    latestPeer: z
      .strictObject({
        sessionId: uuidSchema,
        rev: digestSchema,
        sourceHost: hostIdSchema,
        capturedAt: timestampSchema,
        state: capsuleStateSchema,
        badgeStatus: syncBadgeStatusSchema,
      })
      .nullable(),
    configIssues: z.array(z.string().max(256)),
    secretsReady: z.boolean(),
  }),
});

export const retryCapsuleRpc = defineRpc({
  name: "capsules.retry",
  input: z.strictObject({
    sessionId: uuidSchema.optional(),
  }),
  output: z.strictObject({
    attempted: z.number().int().min(0),
    published: z.number().int().min(0),
    remaining: z.number().int().min(0),
    lastError: capsuleErrorSchema.nullable(),
  }),
});

export const validateCapsuleRpc = defineRpc({
  name: "capsules.validate",
  input: z.strictObject({}),
  output: z.strictObject({
    ok: z.boolean(),
    checks: z.array(
      z.strictObject({
        name: z.string().max(64),
        ok: z.boolean(),
        detail: z.string().max(256),
      }),
    ),
  }),
});

export const secretsStatusRpc = defineRpc({
  name: "secrets.status",
  input: z.strictObject({}),
  output: z.strictObject({
    storeKind: z.enum(["windows-dpapi", "macos-keychain", "memory", "unsupported"]),
    ageIdentity: z.boolean(),
    accessKeyId: z.boolean(),
    secretAccessKey: z.boolean(),
    manifestSigningKey: z.boolean(),
    signingPublicKey: z.string().nullable(),
    signingKeyFingerprint: z.string().nullable(),
  }),
});
