/**
 * Pure repository-relative path validation (Section 5.14 of the architecture spec).
 * Rejects absolute, drive-qualified, UNC, traversal, NUL/control characters, alternate data
 * streams, Windows reserved device names, trailing dots or spaces, and `.git` aliases.
 */
export type PathRejection =
  | "EMPTY"
  | "TOO_LONG"
  | "ABSOLUTE"
  | "BACKSLASH"
  | "CONTROL_CHARACTER"
  | "EMPTY_SEGMENT"
  | "TRAVERSAL"
  | "GIT_ALIAS"
  | "RESERVED_NAME"
  | "INVALID_CHARACTER"
  | "TRAILING_DOT_OR_SPACE"
  | "SEGMENT_TOO_LONG";

export type PathValidation = { ok: true } | { ok: false; reason: PathRejection };

const MAX_PATH_LENGTH = 4096;
const MAX_SEGMENT_LENGTH = 255;
const RESERVED_NAME = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?$/i;
const GIT_ALIAS = /^(?:\.git[. ]*|git~\d+)$/i;
// Characters Windows refuses in file names; ':' also covers drive letters and ADS.
const INVALID_CHARACTER = /[<>:"|?*]/;

export function validateRelativePath(path: string): PathValidation {
  if (path.length === 0) return { ok: false, reason: "EMPTY" };
  if (path.length > MAX_PATH_LENGTH) return { ok: false, reason: "TOO_LONG" };
  for (let index = 0; index < path.length; index += 1) {
    const code = path.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return { ok: false, reason: "CONTROL_CHARACTER" };
  }
  if (path.includes("\\")) return { ok: false, reason: "BACKSLASH" };
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return { ok: false, reason: "ABSOLUTE" };
  const segments = path.split("/");
  for (const segment of segments) {
    if (segment.length === 0) return { ok: false, reason: "EMPTY_SEGMENT" };
    if (segment.length > MAX_SEGMENT_LENGTH) return { ok: false, reason: "SEGMENT_TOO_LONG" };
    if (segment === "." || segment === "..") return { ok: false, reason: "TRAVERSAL" };
    if (GIT_ALIAS.test(segment)) return { ok: false, reason: "GIT_ALIAS" };
    if (INVALID_CHARACTER.test(segment)) return { ok: false, reason: "INVALID_CHARACTER" };
    if (RESERVED_NAME.test(segment)) return { ok: false, reason: "RESERVED_NAME" };
    if (segment.endsWith(".") || segment.endsWith(" ")) {
      return { ok: false, reason: "TRAILING_DOT_OR_SPACE" };
    }
  }
  return { ok: true };
}

export function isSafeRelativePath(path: string): boolean {
  return validateRelativePath(path).ok;
}

export const WORKSPACE_ROOT_PLACEHOLDER = "${WORKSPACE_ROOT}";

export function isPortablePath(value: string): boolean {
  if (value === WORKSPACE_ROOT_PLACEHOLDER) return true;
  const prefix = `${WORKSPACE_ROOT_PLACEHOLDER}/`;
  return value.startsWith(prefix) && isSafeRelativePath(value.slice(prefix.length));
}
