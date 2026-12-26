import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { digestSchema, hostIdSchema, MAX_BLOB_BYTES, MAX_CONTEXT_BYTES } from "./schemas";

/** Matches classic X25519 (`age1...`, 62 chars) and age v1.3+ hybrid PQ (`age1pq1...`, ~1959 chars) public recipients. */
export const AGE_PUBLIC_KEY_PATTERN =
  /^(?:age1[02-9ac-hj-np-z]{58}|age1pq1[02-9ac-hj-np-z]{1900,2100})$/;

/** Matches base64url-encoded Ed25519 SPKI DER public keys (44 bytes -> 59 unpadded chars). */
export const ED25519_SPKI_BASE64URL_PATTERN = /^[A-Za-z0-9_-]{58,64}$/;

export function isAgePublicKey(value: string): boolean {
  return AGE_PUBLIC_KEY_PATTERN.test(value.trim());
}

export function isEd25519PublicKey(value: string): boolean {
  return ED25519_SPKI_BASE64URL_PATTERN.test(value.trim());
}

export function validateEndpointUrl(endpoint: string, allowLoopbackHttp = false): string | null {
  const trimmed = endpoint.trim();
  if (!trimmed) return "Endpoint URL is required.";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "Endpoint must be a valid URL.";
  }
  if (parsed.username || parsed.password) {
    return "Endpoint must not contain embedded credentials.";
  }
  if (parsed.search || parsed.hash) {
    return "Endpoint must not contain query parameters or fragments.";
  }
  if (parsed.protocol === "https:") {
    return null;
  }
  if (
    allowLoopbackHttp &&
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]")
  ) {
    return null;
  }
  return "Endpoint must use HTTPS.";
}

const optionalSigningKeySchema = z
  .string()
  .refine((value) => value === "" || isEd25519PublicKey(value), "Invalid Ed25519 public signing key")
  .nullable()
  .transform((value) => (value === "" ? null : value));

export const storageBackendSchema = z.enum(["r2", "local-dir"]);
export type StorageBackend = z.infer<typeof storageBackendSchema>;

/**
 * Non-secret host settings persisted by Paseo (`scope: "host"`).
 * R2 Access Key ID, Secret Access Key, age private identity, and Ed25519 private signing key
 * are NEVER stored here — they live exclusively in Windows DPAPI or macOS Keychain.
 */
export const hostSettingsSchema = z.strictObject({
  enabled: z.boolean().default(false),
  hostId: hostIdSchema.default("mac"),
  backend: storageBackendSchema.default("r2"),
  r2Endpoint: z.string().max(512).default(""),
  r2Bucket: z.string().max(128).default(""),
  r2Region: z.string().min(1).max(64).default("auto"),
  r2Prefix: z.string().max(256).default("paseo-capsule-sync/v1"),
  localDirPath: z.string().max(1024).default(""),
  agePublicKey: z
    .string()
    .max(4096)
    .refine((value) => value === "" || isAgePublicKey(value), "Invalid age public key (expected age1... or age1pq1...)")
    .default(""),
  trustedSigningKeys: z
    .strictObject({
      mac: optionalSigningKeySchema.default(null),
      rog: optionalSigningKeySchema.default(null),
    })
    .default({ mac: null, rog: null }),
  repoRootMap: z
    .record(digestSchema, z.string().min(1).max(1024))
    .default({}),
  restoreRoot: z.string().max(1024).default(""),
  resumeProvider: z.string().min(1).max(128).nullable().default(null),
  captureCode: z.boolean().default(true),
  captureUntracked: z.boolean().default(true),
  autoRestoreOnWake: z.boolean().default(true),
  notifyOnPeerCapsule: z.boolean().default(true),
  peerPollIntervalSec: z.number().int().min(30).max(3600).default(120),
  activeIntervalSec: z.number().int().min(5).max(300).default(15),
  debounceSec: z.number().int().min(1).max(60).default(3),
  maxDailyPuts: z.number().int().min(1).max(100_000).default(4_096),
  maxBlobBytes: z.number().int().min(65_536).max(MAX_BLOB_BYTES).default(MAX_BLOB_BYTES),
  maxQueueBytes: z.number().int().min(1_048_576).max(1_073_741_824).default(268_435_456),
  maxContextBytes: z.number().int().min(1_024).max(MAX_CONTEXT_BYTES).default(MAX_CONTEXT_BYTES),
});

export type HostSettings = z.infer<typeof hostSettingsSchema>;

export const DEFAULT_HOST_SETTINGS: HostSettings = hostSettingsSchema.parse({});

export const settingsDef = defineSettings({
  id: "capsule-sync",
  scope: "host",
  version: 1,
  schema: hostSettingsSchema,
});

export function validateActiveHostSettings(
  settings: HostSettings,
  options?: { allowLoopbackHttp?: boolean },
): string[] {
  const issues: string[] = [];
  if (!settings.agePublicKey || !isAgePublicKey(settings.agePublicKey)) {
    issues.push("A valid age public key (age1...) is required.");
  }
  if (settings.backend === "r2") {
    const endpointIssue = validateEndpointUrl(settings.r2Endpoint, options?.allowLoopbackHttp);
    if (endpointIssue) issues.push(endpointIssue);
    if (!settings.r2Bucket.trim()) {
      issues.push("R2 bucket name is required.");
    }
  } else if (settings.backend === "local-dir") {
    if (!settings.localDirPath.trim()) {
      issues.push("Local directory path is required for the local-dir backend.");
    }
  }
  return issues;
}
