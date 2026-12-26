export const REDACTION_POLICY_VERSION = 1;
export const REDACTION_MARKER = "[REDACTED]";
export const ENTROPY_THRESHOLD = 4.5;

export interface RedactionResult {
  text: string;
  redactionCount: number;
  categories: string[];
}

export interface SecretScanResult {
  sensitive: boolean;
  count: number;
  categories: string[];
}

export interface BufferScanResult {
  sensitive: boolean;
  isBinary: boolean;
  opaqueBinary: boolean;
  categories: string[];
}

interface PatternRule {
  category: string;
  regex: RegExp;
  replace: (...args: string[]) => string;
}

const PATTERN_RULES: readonly PatternRule[] = [
  {
    category: "private_key_block",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => REDACTION_MARKER,
  },
  {
    category: "age_identity",
    regex: /\bAGE-SECRET-KEY-(?:PQ-)?1[0-9A-Z]{58}\b/g,
    replace: () => REDACTION_MARKER,
  },
  {
    category: "aws_access_key",
    regex: /\b(?:AKIA|ASIA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}\b/g,
    replace: () => REDACTION_MARKER,
  },
  {
    category: "github_token",
    regex: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,255}|github_pat_[A-Za-z0-9_]{22,255})\b/g,
    replace: () => REDACTION_MARKER,
  },
  {
    category: "provider_api_key",
    regex: /\b(?:sk-ant-[A-Za-z0-9_-]{20,255}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,255}|xox[baprs]-[A-Za-z0-9-]{10,255}|AIza[0-9A-Za-z_-]{35})\b/g,
    replace: () => REDACTION_MARKER,
  },
  {
    category: "bearer_header",
    regex: /(\b(?:Authorization\s*:\s*)?Bearer\s+)([A-Za-z0-9._~+/=-]{16,512})/gi,
    replace: (_match, prefix) => `${prefix}${REDACTION_MARKER}`,
  },
  {
    category: "credential_url",
    regex: /\b(?:https?|ssh|postgres(?:ql)?|mysql|redis|amqp|mongodb(?:\+srv)?):\/\/[^/\s:@"'<>]+:[^/\s@"'<>]+@[^\s"'<>]+/gi,
    replace: () => REDACTION_MARKER,
  },
  {
    category: "pairing_url",
    regex: /\bpaseo:\/\/[^\s"'<>]*(?:token|pair|secret|key)=[^\s"'<>]+/gi,
    replace: () => REDACTION_MARKER,
  },
  {
    category: "secret_assignment",
    regex: /((?:^|[\s,{(\["';])(?:[A-Za-z0-9_.-]*[_-])?(?:password|passwd|pwd|secret(?:[_-]?access)?[_-]?key|secret|api[_-]?key|access[_-]?key(?:[_-]?id)?|auth[_-]?token|private[_-]?key|client[_-]?secret|(?:github|gitlab|slack|cloudflare|api|access|refresh|bearer|session|npm|pypi|r2)[_-]?token|credentials?)\s*[:=]\s*["']?)(?!\[REDACTED\])([^\s"'`;,)\]}]{8,256})(["']?)/gim,
    replace: (_match, prefix, _value, suffix) => `${prefix}${REDACTION_MARKER}${suffix}`,
  },
];

// Exclude validated Git SHAs (40 or 64 hex), UUIDs, age public recipients, and placeholder tokens.
const PURE_HEX_40_OR_64 = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGE_PUBLIC_RECIPIENT = /^(?:age1[02-9ac-hj-np-z]{58}|age1pq1[02-9ac-hj-np-z]{1900,2100})$/;
const CANDIDATE_TOKEN_REGEX = /[A-Za-z0-9+/=_-]{24,512}/g;

/**
 * Computes Shannon entropy in bits per character: H(X) = -sum(p(c) * log2(p(c))).
 */
export function shannonEntropy(input: string): number {
  if (input.length === 0) return 0;
  const counts = new Map<number, number>();
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  let entropy = 0;
  const len = input.length;
  for (const count of counts.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function isHighEntropySecretCandidate(token: string): boolean {
  if (token.length < 24 || token.length > 512) return false;
  if (token === REDACTION_MARKER) return false;
  if (PURE_HEX_40_OR_64.test(token)) return false;
  if (UUID_PATTERN.test(token)) return false;
  if (AGE_PUBLIC_RECIPIENT.test(token)) return false;

  // Require plausible credential character diversity so normal identifiers/prose don't trip.
  let hasUpper = false;
  let hasLower = false;
  let hasDigit = false;
  let hasSymbol = false;
  for (let i = 0; i < token.length; i += 1) {
    const c = token.charCodeAt(i);
    if (c >= 65 && c <= 90) hasUpper = true;
    else if (c >= 97 && c <= 122) hasLower = true;
    else if (c >= 48 && c <= 57) hasDigit = true;
    else hasSymbol = true;
  }
  const classes =
    (hasUpper ? 1 : 0) + (hasLower ? 1 : 0) + (hasDigit ? 1 : 0) + (hasSymbol ? 1 : 0);
  if (classes < 3) return false;
  if (!hasDigit && !hasSymbol) return false;

  return shannonEntropy(token) >= ENTROPY_THRESHOLD;
}

/**
 * Deterministically redacts secret patterns and high-entropy credentials from text
 * (transcripts, summaries, previews). Never use to rewrite restorable source files.
 */
export function redactText(input: string): RedactionResult {
  let text = input;
  let redactionCount = 0;
  const categories = new Set<string>();

  for (const rule of PATTERN_RULES) {
    rule.regex.lastIndex = 0;
    text = text.replace(rule.regex, (...args: string[]) => {
      redactionCount += 1;
      categories.add(rule.category);
      return rule.replace(...args);
    });
  }

  CANDIDATE_TOKEN_REGEX.lastIndex = 0;
  text = text.replace(CANDIDATE_TOKEN_REGEX, (token) => {
    if (isHighEntropySecretCandidate(token)) {
      redactionCount += 1;
      categories.add("high_entropy");
      return REDACTION_MARKER;
    }
    return token;
  });

  return {
    text,
    redactionCount,
    categories: [...categories].sort(),
  };
}

/**
 * Scans text for sensitive material without mutating it.
 */
export function scanTextForSecrets(input: string): SecretScanResult {
  const result = redactText(input);
  return {
    sensitive: result.redactionCount > 0,
    count: result.redactionCount,
    categories: result.categories,
  };
}

const OPAQUE_BINARY_SIGNATURES: readonly { name: string; magic: readonly number[] }[] = [
  { name: "zip", magic: [0x50, 0x4b, 0x03, 0x04] },
  { name: "gzip", magic: [0x1f, 0x8b] },
  { name: "7z", magic: [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c] },
  { name: "rar", magic: [0x52, 0x61, 0x72, 0x21] },
  { name: "zstd", magic: [0x28, 0xb5, 0x2f, 0xfd] },
  { name: "xz", magic: [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00] },
  { name: "bzip2", magic: [0x42, 0x5a, 0x68] },
  { name: "pdf", magic: [0x25, 0x50, 0x44, 0x46, 0x2d] },
  {
    name: "sqlite",
    magic: [
      0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33,
      0x00,
    ],
  },
];

function startsWithMagic(buf: Uint8Array, magic: readonly number[]): boolean {
  if (buf.length < magic.length) return false;
  for (let i = 0; i < magic.length; i += 1) {
    if (buf[i] !== magic[i]) return false;
  }
  return true;
}

export function isBinaryBuffer(buf: Uint8Array): boolean {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function isOpaqueBinaryBuffer(buf: Uint8Array): boolean {
  for (const sig of OPAQUE_BINARY_SIGNATURES) {
    if (startsWithMagic(buf, sig.magic)) return true;
  }
  return false;
}

/**
 * Scans arbitrary file bytes (text or binary) for secrets and opaque compressed formats.
 * Eligible binaries (e.g., images or raw binary fixtures without credential signatures)
 * pass with `sensitive: false, opaqueBinary: false` so they round-trip byte-for-byte.
 */
export function scanBufferForSecrets(buf: Uint8Array): BufferScanResult {
  const isBinary = isBinaryBuffer(buf);
  const opaqueBinary = isOpaqueBinaryBuffer(buf);
  if (opaqueBinary) {
    return {
      sensitive: false,
      isBinary: true,
      opaqueBinary: true,
      categories: ["opaque_binary"],
    };
  }
  if (isBinary) {
    // Byte-oriented scan over printable ASCII sequences for recognizable credential patterns.
    const latin1 = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString("latin1");
    const categories = new Set<string>();
    for (const rule of PATTERN_RULES) {
      rule.regex.lastIndex = 0;
      if (rule.regex.test(latin1)) {
        categories.add(rule.category);
      }
    }
    return {
      sensitive: categories.size > 0,
      isBinary: true,
      opaqueBinary: false,
      categories: [...categories].sort(),
    };
  }

  const text = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString("utf8");
  const scan = scanTextForSecrets(text);
  return {
    sensitive: scan.sensitive,
    isBinary: false,
    opaqueBinary: false,
    categories: scan.categories,
  };
}
