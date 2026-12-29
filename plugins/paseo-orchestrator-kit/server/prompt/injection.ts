import type {
  AgentToolDefinition,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import type { OrchestratorSettings } from "../../shared/settings";

export const PARENT_AGENT_LABEL = "paseo.parent-agent-id" as const;
export const PURPOSE_METADATA_KEY = "orchestratorKit.purpose" as const;

export interface SessionOpenTools {
  routeModel: AgentToolDefinition;
  recordCooldown: AgentToolDefinition;
}

function isExcludedSession(request: PluginSessionOpenRequest): boolean {
  if (request.purpose !== "interactive") return true;
  if (request.background) return true;
  if (request.labels[PARENT_AGENT_LABEL]) return true;

  const purpose = request.metadata[PURPOSE_METADATA_KEY];
  return purpose === "council" || purpose === "worker";
}

/** Attaches routing tools only. The session's system prompt is never modified. */
export function applyAgentOpenContributions(
  request: PluginSessionOpenRequest,
  settings: OrchestratorSettings,
  tools: SessionOpenTools,
): PluginSessionOpenRequest | void {
  if (
    isExcludedSession(request) ||
    !settings.router.enabled ||
    !request.capabilities.tools
  ) {
    return;
  }

  const unavailable = new Set([
    ...request.capabilities.disabledTools,
    ...request.tools.map((t) => t.name),
  ]);
  const toAttach = [
    tools.routeModel,
    ...(settings.router.recordCooldown ? [tools.recordCooldown] : []),
  ].filter((tool) => !unavailable.has(tool.name));

  if (toAttach.length === 0) return;
  return { ...request, tools: [...request.tools, ...toAttach] };
}
