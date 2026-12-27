import type { PanelMember } from "../../shared/council";
import type { DiscoveredModel } from "../../shared/models";

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface AnonymizationDictionary {
  terms: string[];
  agentIds: string[];
}

export function buildAnonymizationDictionary(
  panel: readonly PanelMember[],
  catalogModels: readonly DiscoveredModel[],
): AnonymizationDictionary {
  const termSet = new Set<string>();
  const agentIds = new Set<string>();

  for (const member of panel) {
    termSet.add(`${member.provider}/${member.model}`);
    termSet.add(member.provider);
    termSet.add(member.model);
    if (member.family.includes(":")) {
      const stem = member.family.split(":")[1];
      if (stem && stem.length >= 4) termSet.add(stem);
    } else if (member.family.length >= 4) {
      termSet.add(member.family);
    }
    if (member.agentId) {
      agentIds.add(member.agentId);
    }
  }

  for (const model of catalogModels) {
    const isPanelMember = panel.some(
      (p) => p.provider === model.provider && p.model === model.model,
    );
    if (!isPanelMember) continue;
    termSet.add(model.label);
    for (const alias of model.aliases) {
      if (alias.length >= 3) termSet.add(alias);
    }
  }

  // Longest-match-first replacement; ignore ultra-short tokens (< 3 chars) to prevent corrupting ordinary prose
  const terms = Array.from(termSet)
    .map((t) => t.normalize("NFKC").trim())
    .filter((t) => t.length >= 3)
    .sort((a, b) => b.length - a.length || a.localeCompare(b));

  return {
    terms,
    agentIds: Array.from(agentIds).sort((a, b) => b.length - a.length),
  };
}

const LOCAL_PATH_PATTERNS: readonly RegExp[] = [
  /[A-Za-z]:\\(?:[^\\\s"'`<>|]+\\)*[^\\\s"'`<>|]*/g,
  /(?:\/Users\/|\/home\/|\/private\/var\/|\/tmp\/)[^\s"'`<>|]+/g,
];

const ATTRIBUTION_LINE_PATTERNS: readonly RegExp[] = [
  /^\s*(?:model|provider|author|participant|identity)\s*:\s*.*$/gim,
  /\b(?:as|speaking as|from)\s+(?:the\s+)?\[?redacted-model\]?(?:\s+model)?\b/gi,
];

export function anonymizeText(
  raw: string,
  dictionary: AnonymizationDictionary,
): string {
  // 1. Normalize Unicode and line endings/whitespace
  let text = raw
    .normalize("NFKC")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  // 2. Remove local filesystem paths
  for (const pattern of LOCAL_PATH_PATTERNS) {
    text = text.replace(pattern, "[redacted-path]");
  }

  // 3. Remove participant agent IDs
  for (const agentId of dictionary.agentIds) {
    if (agentId.length < 3) continue;
    const rx = new RegExp(escapeRegExp(agentId), "gi");
    text = text.replace(rx, "[redacted-agent]");
  }

  // 4. Longest-match-first boundary-aware replacement of provider/model/alias names
  for (const term of dictionary.terms) {
    const escaped = escapeRegExp(term);
    // Match when bounded by non-identifier chars so ordinary words containing substrings are not corrupted
    const rx = new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, "gi");
    text = text.replace(rx, "[redacted-model]");
  }

  // 5. Remove explicit self-identification lines
  for (const pattern of ATTRIBUTION_LINE_PATTERNS) {
    text = text.replace(pattern, "[redacted-attribution]");
  }

  return text.trim();
}

export function validateAnonymizedText(
  text: string,
  dictionary: AnonymizationDictionary,
): { valid: boolean; leakedTerms: string[] } {
  const normalized = text.normalize("NFKC");
  const leaked: string[] = [];

  for (const agentId of dictionary.agentIds) {
    if (agentId.length >= 3 && normalized.toLowerCase().includes(agentId.toLowerCase())) {
      leaked.push("agent_id");
    }
  }

  for (const term of dictionary.terms) {
    const rx = new RegExp(
      `(?<![A-Za-z0-9_])${escapeRegExp(term)}(?![A-Za-z0-9_])`,
      "i",
    );
    if (rx.test(normalized)) {
      leaked.push(term);
    }
  }

  return {
    valid: leaked.length === 0,
    leakedTerms: leaked,
  };
}
