import { z } from "zod";
import { utf8ByteLength } from "./canonical";
import { isPortablePath, isSafeRelativePath } from "./paths";

export const MAX_BLOB_BYTES = 10_000_000;
export const MAX_MANIFEST_BYTES = 8_192;
export const MAX_CONVERSATION_BYTES = 131_072;
export const MAX_CONTEXT_BYTES = 16_384;
export const MAX_TIMELINE_CARD_BYTES = 4_096;

export const HOST_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const hostIdSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    HOST_ID_PATTERN,
    "Host ID must be 1-64 lowercase letters, digits, '.', '_', or '-'",
  );
export type HostId = z.infer<typeof hostIdSchema>;

export function sanitizeHostId(raw: string): HostId {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-._]+$/, "")
    .slice(0, 64)
    .replace(/[-._]+$/, "");
  if (cleaned && HOST_ID_PATTERN.test(cleaned)) {
    return cleaned;
  }
  return "my-device";
}

export const uuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "Invalid UUID v4");
export type UUID = z.infer<typeof uuidSchema>;

export const digestSchema = z.string().regex(/^[0-9a-f]{64}$/, "Invalid SHA-256 hex digest");
export type Digest = z.infer<typeof digestSchema>;

export const gitOidSchema = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, "Invalid Git object ID");
export type GitOid = z.infer<typeof gitOidSchema>;

export const timestampSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, "Timestamp must be UTC ISO-8601 with ms");
export type Timestamp = z.infer<typeof timestampSchema>;

// Base64url-encoded 64-byte Ed25519 signature (86 unpadded base64url chars)
export const signatureSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{86}$/, "Invalid Ed25519 base64url signature");
export type Signature = z.infer<typeof signatureSchema>;

export const relativePathSchema = z
  .string()
  .refine(isSafeRelativePath, "Invalid repository-relative path");
export type RelativePath = z.infer<typeof relativePathSchema>;

export const portablePathSchema = z
  .string()
  .refine(isPortablePath, "Invalid portable workspace path");
export type PortablePath = z.infer<typeof portablePathSchema>;

export const blobKindSchema = z.enum(["conversation", "bundle"]);
export type BlobKind = z.infer<typeof blobKindSchema>;

export const blobRefSchema = z.strictObject({
  kind: blobKindSchema,
  sha256: digestSchema,
  bytes: z.number().int().min(1).max(MAX_BLOB_BYTES),
});
export type BlobRef = z.infer<typeof blobRefSchema>;

export const capsuleStateSchema = z.enum(["active", "completed", "interrupted", "closed"]);
export type CapsuleState = z.infer<typeof capsuleStateSchema>;

export const codeStatusSchema = z.enum(["none", "exact", "filtered", "blocked"]);
export type CodeStatus = z.infer<typeof codeStatusSchema>;

export const syncBadgeStatusSchema = z.enum([
  "synced",
  "pending_upload",
  "filtered",
  "blocked",
  "diverged",
]);
export type SyncBadgeStatus = z.infer<typeof syncBadgeStatusSchema>;

const baseManifestFields = {
  version: z.literal(1),
  sessionId: uuidSchema,
  sourceHost: hostIdSchema,
  /** Paseo server ID of the capturing daemon; the key is omitted entirely when unavailable. */
  sourceServerId: z.string().min(1).max(256).optional(),
  rev: digestSchema,
  parentRev: digestSchema.nullable(),
  generation: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  capturedAt: timestampSchema,
  state: capsuleStateSchema,
  codeStatus: codeStatusSchema,
  recipientId: digestSchema,
  conversation: blobRefSchema,
  bundle: blobRefSchema.nullable(),
  signature: signatureSchema,
};

export const capsuleManifestSchema = z
  .strictObject(baseManifestFields)
  .superRefine((manifest, ctx) => {
    if (manifest.generation === 1 && manifest.parentRev !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["parentRev"],
        message: "Generation 1 must have parentRev = null",
      });
    }
    if (manifest.generation > 1 && manifest.parentRev === null) {
      ctx.addIssue({
        code: "custom",
        path: ["parentRev"],
        message: "Generation > 1 requires a non-null parentRev",
      });
    }
    if (manifest.conversation.kind !== "conversation") {
      ctx.addIssue({
        code: "custom",
        path: ["conversation", "kind"],
        message: 'conversation.kind must equal "conversation"',
      });
    }
    if (manifest.bundle !== null && manifest.bundle.kind !== "bundle") {
      ctx.addIssue({
        code: "custom",
        path: ["bundle", "kind"],
        message: 'bundle.kind must equal "bundle"',
      });
    }
    if (utf8ByteLength(JSON.stringify(manifest)) > MAX_MANIFEST_BYTES) {
      ctx.addIssue({
        code: "custom",
        message: `Serialized manifest exceeds ${MAX_MANIFEST_BYTES} bytes`,
      });
    }
  });

export type CapsuleManifest = z.infer<typeof capsuleManifestSchema>;

/** Immutable revision records store the complete signed CapsuleManifest. */
export const revisionRecordSchema = capsuleManifestSchema;
export type RevisionRecord = CapsuleManifest;

export type UnsignedCapsuleManifest = Omit<CapsuleManifest, "rev" | "signature">;

export const codeBlockReasonSchema = z.enum([
  "REPOSITORY_UNAVAILABLE",
  "UNSAFE_HISTORY",
  "UNSUPPORTED_INDEX",
  "UNSUPPORTED_PATH",
  "UNSUPPORTED_FILTER",
  "UNSTABLE_CAPTURE",
  "BUNDLE_TOO_LARGE",
  "MISSING_OBJECT",
]);
export type CodeBlockReason = z.infer<typeof codeBlockReasonSchema>;

export const exclusionCountsSchema = z.strictObject({
  denied: z.number().int().min(0),
  oversized: z.number().int().min(0),
  sensitive: z.number().int().min(0),
  binary: z.number().int().min(0),
  unsupported: z.number().int().min(0),
});
export type ExclusionCounts = z.infer<typeof exclusionCountsSchema>;

export const codeSnapshotMetaSchema = z
  .strictObject({
    version: z.literal(1),
    repoId: digestSchema,
    objectFormat: z.enum(["sha1", "sha256"]),
    sourceBranch: z.string().min(1).max(255).nullable(),
    headState: z.enum(["attached", "detached", "unborn"]),
    baseSha: gitOidSchema.nullable(),
    headSha: gitOidSchema.nullable(),
    indexTree: gitOidSchema,
    workTree: gitOidSchema,
    indexCommit: gitOidSchema.nullable(),
    workCommit: gitOidSchema.nullable(),
    bundle: blobRefSchema.nullable(),
    fingerprint: digestSchema,
    workspaceSubdir: relativePathSchema.nullable(),
    coverage: z.enum(["exact", "filtered"]),
    untrackedCount: z.number().int().min(0),
    unpushedCommitCount: z.number().int().min(0).default(0),
    excluded: exclusionCountsSchema,
    sourceAutoCrlf: z.enum(["true", "false", "input"]),
  })
  .superRefine((meta, ctx) => {
    const expectedOidLen = meta.objectFormat === "sha256" ? 64 : 40;
    const checkOid = (val: string | null, field: string) => {
      if (val !== null && val.length !== expectedOidLen) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `Expected ${expectedOidLen}-char OID for ${meta.objectFormat}`,
        });
      }
    };
    checkOid(meta.baseSha, "baseSha");
    checkOid(meta.headSha, "headSha");
    checkOid(meta.indexTree, "indexTree");
    checkOid(meta.workTree, "workTree");
    checkOid(meta.indexCommit, "indexCommit");
    checkOid(meta.workCommit, "workCommit");

    if (meta.headState === "unborn") {
      if (meta.headSha !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["headSha"],
          message: "Unborn HEAD must have headSha = null",
        });
      }
      if (meta.baseSha !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["baseSha"],
          message: "Unborn HEAD must have baseSha = null",
        });
      }
    } else if (meta.headSha === null) {
      ctx.addIssue({
        code: "custom",
        path: ["headSha"],
        message: "Non-unborn HEAD requires headSha",
      });
    }

    if (meta.headState === "detached" && meta.sourceBranch !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["sourceBranch"],
        message: "Detached HEAD must have sourceBranch = null",
      });
    }

    if (meta.bundle !== null) {
      if (meta.bundle.kind !== "bundle") {
        ctx.addIssue({
          code: "custom",
          path: ["bundle", "kind"],
          message: 'bundle.kind must be "bundle"',
        });
      }
      if (meta.indexCommit === null || meta.workCommit === null) {
        ctx.addIssue({
          code: "custom",
          path: ["indexCommit"],
          message: "Synthetic commit IDs are required when a bundle exists",
        });
      }
    }

    const totalExcluded =
      meta.excluded.denied +
      meta.excluded.oversized +
      meta.excluded.sensitive +
      meta.excluded.binary +
      meta.excluded.unsupported;
    if (totalExcluded > 0 && meta.coverage !== "filtered") {
      ctx.addIssue({
        code: "custom",
        path: ["coverage"],
        message: 'Any excluded mutable change requires coverage = "filtered"',
      });
    }
  });
export type CodeSnapshotMeta = z.infer<typeof codeSnapshotMetaSchema>;

export const conversationEntrySchema = z.strictObject({
  role: z.enum(["user", "assistant"]),
  turnId: z.string().min(1).max(128),
  text: z.string().refine((s) => utf8ByteLength(s) <= 8_192, "Entry text exceeds 8 KiB"),
  at: timestampSchema,
});
export type ConversationEntry = z.infer<typeof conversationEntrySchema>;

export const lastTurnSchema = z.strictObject({
  id: z.string().min(1).max(128),
  state: z.enum(["active", "completed", "failed", "interrupted"]),
});

export const conversationCapsuleSchema = z
  .strictObject({
    version: z.literal(1),
    sessionId: uuidSchema,
    sourceHost: hostIdSchema,
    sourceOS: z.enum(["darwin", "win32", "linux"]),
    sourceShell: z.enum(["zsh", "powershell", "bash", "sh"]),
    capturedAt: timestampSchema,
    cwd: portablePathSchema,
    title: z.string().max(160),
    objective: z.string().refine((s) => utf8ByteLength(s) <= 2_048, "Objective exceeds 2 KiB"),
    summary: z.string().refine((s) => utf8ByteLength(s) <= 4_096, "Summary exceeds 4 KiB"),
    recentEntries: z.array(conversationEntrySchema).max(24),
    pendingItems: z
      .array(z.string().refine((s) => utf8ByteLength(s) <= 512, "Pending item exceeds 512 B"))
      .max(16),
    lastTurn: lastTurnSchema.nullable(),
    code: codeSnapshotMetaSchema.nullable(),
    codeBlockReason: codeBlockReasonSchema.nullable(),
    redactionCount: z.number().int().min(0),
  })
  .superRefine((capsule, ctx) => {
    if (utf8ByteLength(JSON.stringify(capsule)) > MAX_CONVERSATION_BYTES) {
      ctx.addIssue({
        code: "custom",
        message: `Decrypted conversation capsule exceeds ${MAX_CONVERSATION_BYTES} bytes`,
      });
    }
  });
export type ConversationCapsule = z.infer<typeof conversationCapsuleSchema>;

export const capsuleResumeCardSchema = z
  .strictObject({
    sourceHost: hostIdSchema,
    capturedAt: timestampSchema,
    revision: digestSchema,
    codeStatus: codeStatusSchema,
    interrupted: z.boolean(),
    excludedCount: z.number().int().min(0),
    unpushedCommitCount: z.number().int().min(0).default(0),
    sourceBranch: z.string().max(255).nullable().default(null),
    autoRestored: z.boolean().default(false),
    summary: z.string().max(2048).nullable().default(null),
  })
  .superRefine((data, ctx) => {
    if (utf8ByteLength(JSON.stringify(data)) > MAX_TIMELINE_CARD_BYTES) {
      ctx.addIssue({
        code: "custom",
        message: `Timeline card exceeds ${MAX_TIMELINE_CARD_BYTES} bytes`,
      });
    }
  });
export type CapsuleResumeCardData = z.infer<typeof capsuleResumeCardSchema>;

/** Validated storage object key patterns relative to the configured prefix. */
export const storageKeySchema = z
  .string()
  .regex(
    /^(?:blobs\/[0-9a-f]{64}\.(?:conversation|bundle)\.age|revisions\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/[0-9a-f]{64}\.json|manifests\/[a-z0-9][a-z0-9._-]{0,63}\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json)$/,
    "Invalid capsule storage key",
  );
export type StorageKey = z.infer<typeof storageKeySchema>;

const MANIFEST_STORAGE_KEY_RE =
  /^manifests\/([a-z0-9][a-z0-9._-]{0,63})\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json$/;

export function parseManifestStorageKey(key: string): { hostId: HostId; sessionId: UUID } | null {
  const match = MANIFEST_STORAGE_KEY_RE.exec(key);
  if (!match) return null;
  return { hostId: match[1], sessionId: match[2] };
}

export function blobStorageKey(kind: BlobKind, sha256: Digest): string {
  return `blobs/${sha256}.${kind}.age`;
}

export function revisionStorageKey(sessionId: UUID, rev: Digest): string {
  return `revisions/${sessionId}/${rev}.json`;
}

export function manifestStorageKey(hostId: HostId, sessionId: UUID): string {
  return `manifests/${hostId}/${sessionId}.json`;
}
