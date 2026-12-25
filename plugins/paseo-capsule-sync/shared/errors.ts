import { z } from "zod";

/** Stable, sanitized error codes surfaced through RPC responses and logs. */
export const CAPSULE_ERROR_CODES = [
  "NOT_CONFIGURED",
  "DISABLED",
  "SECRET_MISSING",
  "SECRET_STORE_UNAVAILABLE",
  "AGE_NOT_INSTALLED",
  "AGE_FAILED",
  "INVALID_INPUT",
  "NOT_FOUND",
  "INTEGRITY",
  "UNTRUSTED_SIGNER",
  "BAD_SIGNATURE",
  "ROLLBACK",
  "DIVERGED",
  "CONFLICT",
  "MISSING_BASE",
  "OBJECT_FORMAT_MISMATCH",
  "CASE_COLLISION",
  "UNSAFE_PATH",
  "RESTORE_FAILED",
  "REPOSITORY_UNAVAILABLE",
  "STORAGE_AUTH",
  "STORAGE_UNAVAILABLE",
  "BUDGET_EXHAUSTED",
  "CIRCUIT_OPEN",
  "PAYLOAD_TOO_LARGE",
  "AGENT_CREATE_FAILED",
  "INTERNAL",
] as const;

export type CapsuleErrorCode = (typeof CAPSULE_ERROR_CODES)[number];

export const capsuleErrorSchema = z.strictObject({
  code: z.enum(CAPSULE_ERROR_CODES),
  retryable: z.boolean(),
  message: z.string().max(512),
});

export type CapsuleErrorPayload = z.infer<typeof capsuleErrorSchema>;

/**
 * Error type whose message is always safe to show the user: it never carries secret values,
 * raw command stderr, signed requests, or decrypted content.
 */
export class CapsuleSyncError extends Error {
  readonly code: CapsuleErrorCode;
  readonly retryable: boolean;

  constructor(code: CapsuleErrorCode, message: string, retryable = false) {
    super(message);
    this.name = "CapsuleSyncError";
    this.code = code;
    this.retryable = retryable;
  }

  toPayload(): CapsuleErrorPayload {
    return { code: this.code, retryable: this.retryable, message: this.message.slice(0, 512) };
  }
}

export function toErrorPayload(error: unknown): CapsuleErrorPayload {
  if (error instanceof CapsuleSyncError) return error.toPayload();
  return { code: "INTERNAL", retryable: false, message: "Unexpected internal error." };
}
