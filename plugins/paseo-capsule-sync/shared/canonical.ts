/**
 * Canonical JSON serialization shared by revision hashing, fingerprints, and tests.
 *
 * Rules: object keys are sorted lexicographically (UTF-16 code unit order), array order is
 * preserved, `undefined` object properties are omitted, non-finite numbers are rejected, and
 * strings use standard JSON escaping. Pure module: safe for client, server, and tests.
 */
export function canonicalJson(value: unknown): string {
  return serialize(value, 0);
}

const MAX_DEPTH = 64;

function serialize(value: unknown, depth: number): string {
  if (depth > MAX_DEPTH) {
    throw new TypeError("canonicalJson: maximum depth exceeded");
  }
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) {
        throw new TypeError("canonicalJson: non-finite numbers are not allowed");
      }
      return JSON.stringify(value);
    case "string":
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((item) => serialize(item === undefined ? null : item, depth + 1)).join(",")}]`;
      }
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort();
      const parts = keys.map((key) => `${JSON.stringify(key)}:${serialize(record[key], depth + 1)}`);
      return `{${parts.join(",")}}`;
    }
    default:
      throw new TypeError(`canonicalJson: unsupported value type ${typeof value}`);
  }
}

/** UTF-8 encoded byte length without relying on TextEncoder (portable to every runtime). */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Truncates text to at most `maxBytes` UTF-8 bytes without splitting a code point. */
export function truncateUtf8(text: string, maxBytes: number, ellipsis = ""): string {
  if (utf8ByteLength(text) <= maxBytes) return text;
  const budget = Math.max(0, maxBytes - utf8ByteLength(ellipsis));
  let bytes = 0;
  let end = 0;
  while (end < text.length) {
    const code = text.charCodeAt(end);
    let width = 1;
    let units = 1;
    if (code >= 0x80 && code < 0x800) {
      width = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && end + 1 < text.length) {
      const next = text.charCodeAt(end + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        width = 4;
        units = 2;
      } else {
        width = 3;
      }
    } else if (code >= 0x800) {
      width = 3;
    }
    if (bytes + width > budget) break;
    bytes += width;
    end += units;
  }
  return text.slice(0, end) + ellipsis;
}
