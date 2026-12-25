import { validateRelativePath } from "../../shared/paths";
import { MAX_BLOB_BYTES } from "../../shared/schemas";

export type FileEligibilityResult =
  | { allowed: true }
  | { allowed: false; reason: "unsafe_path" | "denied" | "oversized"; detail: string };

const DENIED_SEGMENT_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..*)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /^id_/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.jks$/i,
  /\.keystore$/i,
  /secret/i,
  /token/i,
  /credential/i,
  /^\.git$/i,
  /^node_modules$/i,
  /^\.paseo$/i,
  /^paseo\.db(?:$|-)/i,
];

/**
 * Checks whether any path segment matches the mandatory security denylist.
 * Matches case-insensitively across nested directories.
 */
export function isDeniedPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/");
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (!segment) continue;
    for (const pattern of DENIED_SEGMENT_PATTERNS) {
      if (pattern.test(segment)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Evaluates a repository-relative path and file size before reading mutable contents.
 */
export function checkFileEligibility(
  relativePath: string,
  byteSize: number,
  maxBlobBytes: number = MAX_BLOB_BYTES,
): FileEligibilityResult {
  const pathCheck = validateRelativePath(relativePath);
  if (!pathCheck.ok) {
    return {
      allowed: false,
      reason: "unsafe_path",
      detail: `Rejected path (${pathCheck.reason})`,
    };
  }
  if (isDeniedPath(relativePath)) {
    return {
      allowed: false,
      reason: "denied",
      detail: "Path matched security denylist",
    };
  }
  const effectiveCap = Math.min(maxBlobBytes, MAX_BLOB_BYTES);
  if (!Number.isFinite(byteSize) || byteSize < 0 || byteSize > effectiveCap) {
    return {
      allowed: false,
      reason: "oversized",
      detail: `File exceeds ${effectiveCap} byte limit`,
    };
  }
  return { allowed: true };
}
