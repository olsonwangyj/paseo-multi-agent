import type { GuardReasonCode, GuardRuleName } from "../../shared/guardrails";
import type { GuardRuleMode, OrchestratorSettings } from "../../shared/settings";
import type { InspectionTarget, ParsedCommandSegment } from "./normalize";

export interface SecretGuardMatch {
  rule: Extract<GuardRuleName, "secret-read" | "secret-export">;
  reasonCode: Extract<
    GuardReasonCode,
    | "secret_file_read"
    | "secret_command_read"
    | "secret_material_export"
    | "secret_file_transfer"
  >;
  mode: Exclude<GuardRuleMode, "off">;
}

const SAFE_TEMPLATE_SUFFIX = /\.(example|sample|template|dist|pub|md|txt|schema)$/i;

const SENSITIVE_FILE_PATTERNS: readonly RegExp[] = [
  /(?:^|[\\/])\.env(?:\.[^\\/]+)?$/i,
  /(?:^|[\\/])[^\\/]+\.(?:pem|key|p12|pfx|jks|dpapi)$/i,
  /(?:^|[\\/])id_(?:rsa|ed25519|ecdsa|dsa)(?:\.[^\\/]+)?$/i,
  /(?:^|[\\/])\.(?:npmrc|pypirc|netrc|dockercfg)$/i,
  /(?:^|[\\/])\.aws[\\/]credentials$/i,
  /(?:^|[\\/])\.kube[\\/]config$/i,
  /(?:^|[\\/])credentials\.json$/i,
  /(?:^|[\\/])secrets?\.(?:json|ya?ml|toml|env)$/i,
];

export function isSensitiveFilePath(rawPath: string): boolean {
  const cleaned = rawPath.replace(/^['"]|['"]$/g, "").trim();
  if (!cleaned) return false;
  if (SAFE_TEMPLATE_SUFFIX.test(cleaned)) return false;
  if (/(?:^|[\\/])\.env\.(?:example|sample|template|dist)$/i.test(cleaned)) {
    return false;
  }
  return SENSITIVE_FILE_PATTERNS.some((rx) => rx.test(cleaned));
}

const CREDENTIAL_MATERIAL_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bAGE-SECRET-KEY-1[0-9A-Z]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\b(?:aws_secret_access_key|private_key)\s*[:=]\s*['"]?[A-Za-z0-9/+=_-]{16,}/i,
];

export function containsCredentialMaterial(text: string): boolean {
  return CREDENTIAL_MATERIAL_PATTERNS.some((rx) => rx.test(text));
}

const FILE_READ_COMMANDS = new Set([
  "cat",
  "less",
  "more",
  "head",
  "tail",
  "nl",
  "type",
  "get-content",
  "gc",
  "sed",
  "awk",
  "grep",
  "rg",
  "base64",
  "xxd",
  "hexdump",
  "openssl",
]);

const TRANSFER_COMMANDS = new Set([
  "curl",
  "wget",
  "scp",
  "rsync",
  "sftp",
  "nc",
  "ncat",
  "invoke-webrequest",
  "invoke-restmethod",
  "iwr",
  "irm",
  "gh",
]);

function extractCandidatePathsFromTokens(tokens: readonly string[]): string[] {
  const paths: string[] = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok) continue;
    // Handle curl -d @.env or --data-binary @key.pem or -F file=@.env
    const atIdx = tok.indexOf("@");
    if (atIdx >= 0 && atIdx < tok.length - 1) {
      paths.push(tok.slice(atIdx + 1));
    }
    if (tok.startsWith("-")) {
      const eqIdx = tok.indexOf("=");
      if (eqIdx > 0 && eqIdx < tok.length - 1) {
        paths.push(tok.slice(eqIdx + 1));
      }
      continue;
    }
    paths.push(tok);
  }
  return paths;
}

export function evaluateSecretTargets(
  targets: readonly InspectionTarget[],
  segments: readonly ParsedCommandSegment[],
  settings: OrchestratorSettings,
): SecretGuardMatch | null {
  const guards = settings.guards;

  // 1. Check credential export / transfer first (higher severity)
  if (guards.secretExport !== "off") {
    for (const target of targets) {
      if (target.kind === "transfer") {
        if (containsCredentialMaterial(target.evidence)) {
          return {
            rule: "secret-export",
            reasonCode: "secret_material_export",
            mode: guards.secretExport,
          };
        }
      }
      if (target.kind === "shell") {
        if (containsCredentialMaterial(target.command)) {
          return {
            rule: "secret-export",
            reasonCode: "secret_material_export",
            mode: guards.secretExport,
          };
        }
      }
    }

    for (const seg of segments) {
      if (TRANSFER_COMMANDS.has(seg.executable)) {
        const paths = extractCandidatePathsFromTokens(seg.tokens);
        if (paths.some((p) => isSensitiveFilePath(p))) {
          return {
            rule: "secret-export",
            reasonCode: "secret_file_transfer",
            mode: guards.secretExport,
          };
        }
        // Check curl/wget sending $(cat .env) or env expansion
        if (/\$\([^)]*(?:\.env|id_rsa|id_ed25519|\.pem|\.key)/i.test(seg.raw)) {
          return {
            rule: "secret-export",
            reasonCode: "secret_file_transfer",
            mode: guards.secretExport,
          };
        }
      }
    }
  }

  // 2. Check sensitive file reads
  if (guards.secretRead !== "off") {
    for (const target of targets) {
      if (target.kind === "read" && isSensitiveFilePath(target.filePath)) {
        return {
          rule: "secret-read",
          reasonCode: "secret_file_read",
          mode: guards.secretRead,
        };
      }
    }

    for (const seg of segments) {
      if (FILE_READ_COMMANDS.has(seg.executable)) {
        const paths = extractCandidatePathsFromTokens(seg.tokens);
        if (paths.some((p) => isSensitiveFilePath(p))) {
          return {
            rule: "secret-read",
            reasonCode: "secret_command_read",
            mode: guards.secretRead,
          };
        }
      }
    }
  }

  return null;
}
