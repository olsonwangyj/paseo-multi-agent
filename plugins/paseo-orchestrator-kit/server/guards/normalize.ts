import type {
  PluginCommandRunRequest,
  PluginTerminalCreateRequest,
} from "@getpaseo/plugin/server";
import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";

export type InspectionTarget =
  | { kind: "shell"; command: string; argv?: readonly string[]; cwd?: string }
  | { kind: "read"; filePath: string }
  | { kind: "transfer"; evidence: string };

const MAX_COMMAND_CHARS = 16_384;
const MAX_FIELD_CHARS = 8_192;
const MAX_ENCODED_COMMAND_BYTES = 16_384;

function boundedString(val: unknown, maxLen = MAX_FIELD_CHARS): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function serializeHeaderEvidence(headers: unknown): string | null {
  if (typeof headers === "string") {
    return boundedString(headers);
  }
  if (Array.isArray(headers)) {
    const parts: string[] = [];
    for (const item of headers) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (Array.isArray(item) && item.length >= 2) {
        parts.push(`${String(item[0])}: ${String(item[1])}`);
      }
      if (parts.join("\n").length >= MAX_FIELD_CHARS) break;
    }
    return boundedString(parts.join("\n"));
  }
  if (headers && typeof headers === "object") {
    const entries = Object.entries(headers as Record<string, unknown>);
    const parts: string[] = [];
    for (const [k, v] of entries) {
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        parts.push(`${k}: ${String(v)}`);
      }
      if (parts.join("\n").length >= MAX_FIELD_CHARS) break;
    }
    return boundedString(parts.join("\n"));
  }
  return null;
}

export function normalizePermissionRequest(
  request: AgentPermissionRequest,
  defaultCwd?: string,
): InspectionTarget[] {
  const targets: InspectionTarget[] = [];
  const detail = request.detail;

  if (detail && typeof detail === "object" && "type" in detail) {
    switch (detail.type) {
      case "shell": {
        const cmd = boundedString(detail.command, MAX_COMMAND_CHARS);
        if (cmd) {
          targets.push({
            kind: "shell",
            command: cmd,
            cwd: boundedString(detail.cwd) ?? defaultCwd,
          });
        }
        break;
      }
      case "read": {
        const filePath = boundedString(detail.filePath);
        if (filePath) {
          targets.push({ kind: "read", filePath });
        }
        break;
      }
      case "search": {
        const filePaths = Array.isArray(detail.filePaths) ? detail.filePaths : [];
        for (const fp of filePaths) {
          const clean = boundedString(fp);
          if (clean) targets.push({ kind: "read", filePath: clean });
        }
        break;
      }
      case "fetch": {
        const url = boundedString(detail.url);
        if (url) {
          targets.push({ kind: "transfer", evidence: url });
        }
        break;
      }
      case "write":
      case "edit":
      default:
        break;
    }
  }

  const input = request.input;
  if (targets.length === 0 && input && typeof input === "object") {
    const cmdCandidate =
      boundedString(input.command, MAX_COMMAND_CHARS) ??
      boundedString(input.cmd, MAX_COMMAND_CHARS) ??
      boundedString(input.script, MAX_COMMAND_CHARS);
    if (cmdCandidate) {
      targets.push({
        kind: "shell",
        command: cmdCandidate,
        cwd: boundedString(input.cwd) ?? defaultCwd,
      });
    }

    const pathCandidate =
      boundedString(input.filePath) ??
      boundedString(input.file_path) ??
      boundedString(input.path);
    const toolName = request.name.toLowerCase();
    if (
      pathCandidate &&
      /(read|view|open|cat|get_file|inspect|grep|search)/i.test(toolName)
    ) {
      targets.push({ kind: "read", filePath: pathCandidate });
    }

    if (/(fetch|http|curl|post|upload|send|webhook)/i.test(toolName)) {
      const urlEv = boundedString(input.url);
      const bodyEv = boundedString(input.body) ?? boundedString(input.payload);
      const headerEv = serializeHeaderEvidence(input.headers);
      if (urlEv) targets.push({ kind: "transfer", evidence: urlEv });
      if (bodyEv) targets.push({ kind: "transfer", evidence: bodyEv });
      if (headerEv) targets.push({ kind: "transfer", evidence: headerEv });
    }
  }

  // Always inspect BOTH body AND headers for detail.type === "fetch"
  if (
    detail &&
    typeof detail === "object" &&
    "type" in detail &&
    detail.type === "fetch" &&
    input &&
    typeof input === "object"
  ) {
    const body = boundedString(input.body) ?? boundedString(input.payload);
    if (body) {
      targets.push({ kind: "transfer", evidence: body });
    }
    const headers = serializeHeaderEvidence(input.headers);
    if (headers) {
      targets.push({ kind: "transfer", evidence: headers });
    }
  }

  return targets;
}

export function normalizeTerminalCreateRequest(
  request: PluginTerminalCreateRequest,
): InspectionTarget[] {
  const targets: InspectionTarget[] = [];
  if (request.command) {
    const argv = [request.command, ...request.args].map((a) =>
      a.slice(0, MAX_FIELD_CHARS),
    );
    const joined = argv.join(" ").trim();
    if (joined) {
      targets.push({
        kind: "shell",
        command: joined.slice(0, MAX_COMMAND_CHARS),
        argv,
        cwd: request.cwd,
      });
    }
  }
  if (request.input) {
    const trimmed = request.input.trim();
    if (trimmed) {
      targets.push({
        kind: "shell",
        command: trimmed.slice(0, MAX_COMMAND_CHARS),
        cwd: request.cwd,
      });
    }
  }
  return targets;
}

export function normalizeCommandRunRequest(
  request: PluginCommandRunRequest,
): InspectionTarget[] {
  const cmd = boundedString(request.command, MAX_COMMAND_CHARS);
  if (!cmd) return [];
  return [{ kind: "shell", command: cmd, cwd: request.cwd }];
}

export interface ParsedCommandSegment {
  raw: string;
  executable: string;
  tokens: string[];
}

export function executableBaseName(token: string): string {
  const cleaned = token.replace(/^['"]|['"]$/g, "");
  const parts = cleaned.split(/[\\/]/);
  const last = parts[parts.length - 1] ?? cleaned;
  return last.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/i, "");
}

function decodePowerShellEncodedCommand(rawBase64: string): string | null {
  const cleaned = rawBase64.replace(/\s+/g, "");
  if (!cleaned || cleaned.length > MAX_ENCODED_COMMAND_BYTES * 2) return null;
  if (!/^[A-Za-z0-9+/=]+$/.test(cleaned)) return null;
  try {
    const buf = Buffer.from(cleaned, "base64");
    if (buf.length === 0 || buf.length > MAX_ENCODED_COMMAND_BYTES) return null;
    const decoded = buf.toString("utf16le").replace(/\0/g, "").trim();
    return decoded.length > 0 ? decoded.slice(0, MAX_COMMAND_CHARS) : null;
  } catch {
    return null;
  }
}

function splitRedirectionToken(token: string): string[] {
  // Handle redirections without spaces such as cat<.env or cmd<.env>out.txt
  const parts = token.split(/(?:>>|<<|[<>])/).map((p) => p.trim()).filter(Boolean);
  return parts.length > 0 ? parts : [token];
}

function tokenizeSegment(segment: string): string[] {
  const rawTokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  const pushCurrent = () => {
    if (current.length > 0) {
      rawTokens.push(current);
      current = "";
    }
  };

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === "\\") {
        const next = segment[i + 1];
        if (next === "\\" || next === '"' || next === "$" || next === "`") {
          escaped = true;
          continue;
        }
        current += ch;
        continue;
      }
      if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    // Outside quotes
    if (ch === "\\") {
      const next = segment[i + 1];
      if (next === '"' || next === "'" || next === " " || next === "\\" || next === ";") {
        escaped = true;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      pushCurrent();
      continue;
    }
    // Split bare redirection operators into separate tokens when unquoted
    if (ch === "<" || ch === ">") {
      pushCurrent();
      if (segment[i + 1] === ch) i += 1;
      continue;
    }
    current += ch;
  }

  pushCurrent();

  // Expand any remaining attached redirection tokens
  const tokens: string[] = [];
  for (const tok of rawTokens) {
    if (/[<>]/.test(tok) && !tok.includes("://")) {
      tokens.push(...splitRedirectionToken(tok));
    } else {
      tokens.push(tok);
    }
  }
  return tokens;
}

function splitTopLevelSegments(command: string): {
  segments: string[];
  embedded: string[];
} {
  const segments: string[] = [];
  const embedded: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }

    if (quote === "'") {
      current += ch;
      if (ch === "'") {
        quote = null;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === "\\") {
        current += ch;
        const next = command[i + 1];
        if (next === "\\" || next === '"' || next === "$" || next === "`") {
          escaped = true;
        }
        continue;
      }
      if (ch === '"') {
        quote = null;
        current += ch;
        continue;
      }
      // Inside double quotes, command substitution $(...) and `...` STILL execute!
      if (ch === "$" && command[i + 1] === "(") {
        const inner = extractBalancedParens(command, i + 2);
        if (inner) {
          embedded.push(inner.content);
          current += command.slice(i, inner.endIdx + 1);
          i = inner.endIdx;
          continue;
        }
      }
      if (ch === "`") {
        const end = findClosingBacktick(command, i + 1);
        if (end > i) {
          embedded.push(command.slice(i + 1, end));
          current += command.slice(i, end + 1);
          i = end;
          continue;
        }
      }
      current += ch;
      continue;
    }

    // Outside quotes
    if (ch === "\\") {
      current += ch;
      if (i + 1 < command.length) {
        escaped = true;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "$" && command[i + 1] === "(") {
      const inner = extractBalancedParens(command, i + 2);
      if (inner) {
        embedded.push(inner.content);
        current += command.slice(i, inner.endIdx + 1);
        i = inner.endIdx;
        continue;
      }
    }
    if (ch === "`") {
      const end = findClosingBacktick(command, i + 1);
      if (end > i) {
        embedded.push(command.slice(i + 1, end));
        current += command.slice(i, end + 1);
        i = end;
        continue;
      }
    }
    if (ch === "(") {
      const inner = extractBalancedParens(command, i + 1);
      if (inner) {
        embedded.push(inner.content);
        i = inner.endIdx;
        continue;
      }
    }

    const two = command.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n" || ch === "\r") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }

  if (current.trim()) segments.push(current.trim());
  return { segments, embedded };
}

function extractBalancedParens(
  input: string,
  startIdx: number,
): { content: string; endIdx: number } | null {
  let depth = 1;
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = startIdx; i < input.length; i += 1) {
    const ch = input[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return { content: input.slice(startIdx, i), endIdx: i };
      }
    }
  }
  return null;
}

function findClosingBacktick(input: string, startIdx: number): number {
  let escaped = false;
  for (let i = startIdx; i < input.length; i += 1) {
    const ch = input[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "`") return i;
  }
  return -1;
}

const SHELL_WRAPPERS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "pwsh",
  "powershell",
  "cmd",
]);

const PREFIX_WRAPPERS = new Set([
  "env",
  "command",
  "sudo",
  "nohup",
  "time",
  "nice",
  "exec",
  "&",
]);

function unwrapPrefixTokens(tokens: readonly string[]): string[] {
  let current = [...tokens];
  let progress = true;

  while (progress && current.length > 0) {
    progress = false;

    // Strip leading VAR=val assignments
    while (current.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(current[0])) {
      current = current.slice(1);
      progress = true;
    }
    if (current.length === 0) break;

    const firstBase = executableBaseName(current[0]);
    if (PREFIX_WRAPPERS.has(firstBase)) {
      current = current.slice(1);
      progress = true;
      // Skip wrapper flags (and option args for sudo -u user, nice -n 10, env -u VAR)
      while (current.length > 0) {
        const tok = current[0];
        if (tok === "--") {
          current = current.slice(1);
          break;
        }
        if (
          (firstBase === "sudo" && (tok === "-u" || tok === "-g" || tok === "-C")) ||
          (firstBase === "nice" && tok === "-n") ||
          (firstBase === "env" && (tok === "-u" || tok === "-C"))
        ) {
          current = current.slice(2);
          continue;
        }
        if (tok.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
          current = current.slice(1);
          continue;
        }
        break;
      }
    }
  }

  return current;
}

function isShellCommandFlag(exe: string, flag: string): boolean {
  const lower = flag.toLowerCase();
  if (lower === "-c" || lower === "/c" || lower === "-command") return true;
  if (exe === "pwsh" || exe === "powershell") {
    if (lower === "-cmd") return true;
  }
  // Combined short POSIX shell flags like -ec, -xc, -lc, -euc
  if (/^-[a-z]*c$/i.test(flag)) return true;
  return false;
}

function isPowerShellEncodedFlag(exe: string, flag: string): boolean {
  if (exe !== "pwsh" && exe !== "powershell") return false;
  const lower = flag.toLowerCase();
  return (
    lower === "-encodedcommand" ||
    lower === "-enc" ||
    lower === "-ec" ||
    lower === "-encoded"
  );
}

function analyzeTokens(
  raw: string,
  rawTokens: readonly string[],
  depth: number,
): ParsedCommandSegment[] {
  if (depth > 4) return [];
  const tokens = unwrapPrefixTokens(rawTokens);
  if (tokens.length === 0) return [];

  const exe = executableBaseName(tokens[0]);
  const out: ParsedCommandSegment[] = [{ raw, executable: exe, tokens }];

  if (SHELL_WRAPPERS.has(exe)) {
    for (let i = 1; i < tokens.length - 1; i += 1) {
      const flag = tokens[i];
      if (isPowerShellEncodedFlag(exe, flag)) {
        const decoded = decodePowerShellEncodedCommand(tokens[i + 1]);
        if (decoded) {
          out.push(...parseShellSegments(decoded, depth + 1));
        }
        break;
      }
      if (isShellCommandFlag(exe, flag)) {
        const inner = tokens.slice(i + 1).join(" ");
        out.push(...parseShellSegments(inner, depth + 1));
        break;
      }
    }
  }

  return out;
}

export function parseArgvSegments(
  argv: readonly string[],
  depth = 0,
): ParsedCommandSegment[] {
  if (argv.length === 0) return [];
  return analyzeTokens(argv.join(" "), argv, depth);
}

export function parseShellSegments(
  command: string,
  depth = 0,
): ParsedCommandSegment[] {
  if (depth > 4 || !command.trim()) return [];
  const { segments, embedded } = splitTopLevelSegments(command);
  const out: ParsedCommandSegment[] = [];

  for (const seg of segments) {
    const tokens = tokenizeSegment(seg);
    out.push(...analyzeTokens(seg, tokens, depth));
  }

  for (const sub of embedded) {
    out.push(...parseShellSegments(sub, depth + 1));
  }

  return out;
}
