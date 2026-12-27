import type {
  PluginCommandRunRequest,
  PluginTerminalCreateRequest,
} from "@getpaseo/plugin/server";
import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";

export type InspectionTarget =
  | { kind: "shell"; command: string; cwd?: string }
  | { kind: "read"; filePath: string }
  | { kind: "transfer"; evidence: string };

const MAX_COMMAND_CHARS = 16_384;
const MAX_FIELD_CHARS = 8_192;

function boundedString(val: unknown, maxLen = MAX_FIELD_CHARS): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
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
      case "edit": {
        // Inspect file paths only if needed; writing secret material is checked via input below if present
        break;
      }
      default:
        // Unknown detail variants are safely ignored
        break;
    }
  }

  // Narrow provider-neutral input fallback when structured detail is absent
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

    const transferCandidate =
      boundedString(input.url) ??
      boundedString(input.body) ??
      boundedString(input.payload);
    if (
      transferCandidate &&
      /(fetch|http|curl|post|upload|send|webhook)/i.test(toolName)
    ) {
      targets.push({ kind: "transfer", evidence: transferCandidate });
    }
  }

  // Also check explicit transfer body/payload in input when detail.type === "fetch"
  if (
    detail &&
    typeof detail === "object" &&
    "type" in detail &&
    detail.type === "fetch" &&
    input &&
    typeof input === "object"
  ) {
    const body = boundedString(input.body) ?? boundedString(input.headers);
    if (body) {
      targets.push({ kind: "transfer", evidence: body });
    }
  }

  return targets;
}

export function normalizeTerminalCreateRequest(
  request: PluginTerminalCreateRequest,
): InspectionTarget[] {
  const targets: InspectionTarget[] = [];
  if (request.command) {
    const joined = [request.command, ...request.args].join(" ").trim();
    if (joined) {
      targets.push({
        kind: "shell",
        command: joined.slice(0, MAX_COMMAND_CHARS),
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

function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escape = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      // Preserve Windows drive/path backslashes unless escaping quote/space
      const next = segment[i + 1];
      if (next === '"' || next === "'" || next === " " || next === "\\") {
        escape = true;
        continue;
      }
      current += ch;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }

  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function splitTopLevelSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === quote && command[i - 1] !== "\\") {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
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
  return segments;
}

const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "pwsh", "powershell", "cmd"]);

export function parseShellSegments(
  command: string,
  depth = 0,
): ParsedCommandSegment[] {
  if (depth > 3 || !command.trim()) return [];
  const rawSegments = splitTopLevelSegments(command);
  const out: ParsedCommandSegment[] = [];

  for (const seg of rawSegments) {
    let tokens = tokenizeSegment(seg);
    // Strip leading environment assignments like FOO=bar
    while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) {
      tokens = tokens.slice(1);
    }
    // Unwrap `env` or `command` prefix
    if (tokens.length > 1 && (executableBaseName(tokens[0]) === "env" || executableBaseName(tokens[0]) === "command")) {
      tokens = tokens.slice(1);
      while (tokens.length > 0 && (/^-/.test(tokens[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]))) {
        tokens = tokens.slice(1);
      }
    }
    if (tokens.length === 0) continue;

    const exe = executableBaseName(tokens[0]);
    out.push({ raw: seg, executable: exe, tokens });

    // Unwrap nested shell wrapper commands: bash -c "...", pwsh -Command "...", cmd /c "..."
    if (SHELL_WRAPPERS.has(exe)) {
      for (let i = 1; i < tokens.length - 1; i += 1) {
        const flag = tokens[i].toLowerCase();
        if (
          flag === "-c" ||
          flag === "/c" ||
          flag === "-lc" ||
          flag === "-command" ||
          flag === "-encodedcommand"
        ) {
          const inner = tokens.slice(i + 1).join(" ");
          out.push(...parseShellSegments(inner, depth + 1));
          break;
        }
      }
    }
  }

  return out;
}
