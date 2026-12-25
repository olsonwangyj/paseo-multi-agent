import { CapsuleSyncError } from "../../shared/errors";
import { validateRelativePath } from "../../shared/paths";

/**
 * Detects case-folding and Unicode NFC collisions across repository-relative paths.
 * Returns the first colliding pair, or null if all paths are safely distinct across OSes.
 */
export function findCaseCollision(paths: readonly string[]): [string, string] | null {
  const seen = new Map<string, string>();
  for (const path of paths) {
    const folded = path.normalize("NFC").toLowerCase();
    const existing = seen.get(folded);
    if (existing !== undefined && existing !== path) {
      return [existing, path];
    }
    seen.set(folded, path);
  }
  return null;
}

/**
 * Validates every repository-relative path and checks for case/Unicode collisions.
 */
export function assertSafeRestorePaths(paths: readonly string[]): void {
  for (const path of paths) {
    const check = validateRelativePath(path);
    if (!check.ok) {
      throw new CapsuleSyncError(
        "UNSAFE_PATH",
        `Refused unsafe path during restore (${check.reason}).`,
      );
    }
  }
  const collision = findCaseCollision(paths);
  if (collision) {
    throw new CapsuleSyncError(
      "CASE_COLLISION",
      "Snapshot contains paths that collide on case-insensitive or NFC filesystems.",
    );
  }
}

export interface ParsedBundleHeader {
  version: 2 | 3;
  objectFormat: "sha1" | "sha256";
  prerequisites: string[];
  refs: { oid: string; ref: string }[];
  headerEndOffset: number;
}

/**
 * Parses and validates a Git v2/v3 bundle header and replaces prerequisite commit subjects
 * with a fixed neutral comment so commit subjects never leak in bundle headers.
 */
export function parseAndSanitizeBundle(
  bundleBytes: Uint8Array,
  expectedRef: string,
  expectedWorkCommit: string,
  expectedObjectFormat: "sha1" | "sha256",
): { parsed: ParsedBundleHeader; sanitized: Uint8Array } {
  const buf = Buffer.from(bundleBytes.buffer, bundleBytes.byteOffset, bundleBytes.byteLength);
  // Find blank line ("\n\n") separating header from packfile payload.
  const blankIdx = buf.indexOf(Buffer.from("\n\n", "utf8"));
  if (blankIdx === -1 || blankIdx > 64 * 1024) {
    throw new CapsuleSyncError("INTEGRITY", "Malformed Git bundle header.");
  }
  const headerText = buf.subarray(0, blankIdx).toString("utf8");
  const lines = headerText.split("\n");
  if (lines.length < 2) {
    throw new CapsuleSyncError("INTEGRITY", "Git bundle header is incomplete.");
  }

  let version: 2 | 3;
  if (lines[0] === "# v3 git bundle") {
    version = 3;
  } else if (lines[0] === "# v2 git bundle") {
    version = 2;
  } else {
    throw new CapsuleSyncError("INTEGRITY", "Unsupported Git bundle version.");
  }

  let objectFormat: "sha1" | "sha256" = "sha1";
  const prerequisites: string[] = [];
  const refs: { oid: string; ref: string }[] = [];
  const sanitizedLines: string[] = [lines[0]];

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith("@")) {
      const cap = line.slice(1);
      if (cap.startsWith("object-format=")) {
        const fmt = cap.slice("object-format=".length);
        if (fmt !== "sha1" && fmt !== "sha256") {
          throw new CapsuleSyncError("OBJECT_FORMAT_MISMATCH", "Unsupported bundle object format.");
        }
        objectFormat = fmt;
      }
      sanitizedLines.push(line);
    } else if (line.startsWith("-")) {
      const match = /^-([0-9a-f]{40}|[0-9a-f]{64})(?:\s.*)?$/.exec(line);
      if (!match) {
        throw new CapsuleSyncError("INTEGRITY", "Invalid prerequisite line in Git bundle.");
      }
      prerequisites.push(match[1]);
      // Strip original commit subject text from prerequisite line.
      sanitizedLines.push(`-${match[1]} prerequisite`);
    } else {
      const match = /^([0-9a-f]{40}|[0-9a-f]{64})\s+(\S+)$/.exec(line);
      if (!match) {
        throw new CapsuleSyncError("INTEGRITY", "Invalid reference line in Git bundle.");
      }
      refs.push({ oid: match[1], ref: match[2] });
      sanitizedLines.push(line);
    }
  }

  if (objectFormat !== expectedObjectFormat) {
    throw new CapsuleSyncError(
      "OBJECT_FORMAT_MISMATCH",
      `Bundle object format (${objectFormat}) does not match expected (${expectedObjectFormat}).`,
    );
  }
  if (refs.length !== 1 || refs[0].ref !== expectedRef || refs[0].oid !== expectedWorkCommit) {
    throw new CapsuleSyncError(
      "INTEGRITY",
      "Git bundle contains unexpected references or commit target.",
    );
  }

  const sanitizedHeader = Buffer.from(sanitizedLines.join("\n") + "\n\n", "utf8");
  const packPayload = buf.subarray(blankIdx + 2);
  const sanitized = Buffer.concat([sanitizedHeader, packPayload]);

  return {
    parsed: {
      version,
      objectFormat,
      prerequisites,
      refs,
      headerEndOffset: blankIdx + 2,
    },
    sanitized: new Uint8Array(sanitized),
  };
}
