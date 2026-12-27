import type {
  AgentToolDefinition,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import type { OrchestratorSettings } from "../../shared/settings";
import { resolvePromptInstructionBlock, WORKFLOW_MARKER } from "./presets";

export const PARENT_AGENT_LABEL = "paseo.parent-agent-id" as const;
export const PURPOSE_METADATA_KEY = "orchestratorKit.purpose" as const;
export const ROLE_METADATA_KEY = "orchestratorKit.role" as const;

export interface SessionOpenTools {
  routeModel: AgentToolDefinition;
  recordCooldown: AgentToolDefinition;
}

function isExcludedSession(request: PluginSessionOpenRequest): boolean {
  if (request.purpose !== "interactive") return true;
  if (request.background) return true;
  if (request.labels[PARENT_AGENT_LABEL]) return true;

  const purpose = request.metadata[PURPOSE_METADATA_KEY];
  if (purpose === "council" || purpose === "worker") return true;

  return false;
}

function isPromptEligible(
  request: PluginSessionOpenRequest,
  settings: OrchestratorSettings,
): boolean {
  if (settings.prompt.preset === "none") return false;
  if (!request.capabilities.appendSystemPrompt) return false;

  // Workspace filter (if configured)
  if (settings.prompt.workspaceIds.length > 0) {
    if (
      !request.workspaceId ||
      !settings.prompt.workspaceIds.includes(request.workspaceId)
    ) {
      return false;
    }
  }

  // Positive orchestrator identification: explicit agentIds selection OR explicit orchestrator metadata
  const explicitlySelected = settings.prompt.agentIds.includes(request.agentId);
  const markedOrchestrator =
    request.metadata[ROLE_METADATA_KEY] === "orchestrator";
  if (!explicitlySelected && !markedOrchestrator) {
    return false;
  }

  // Deduplication check: never duplicate existing workflow instructions
  const existing = request.appendSystemPrompt ?? [];
  if (existing.some((block) => block.includes(WORKFLOW_MARKER))) {
    return false;
  }

  return true;
}

export function applyAgentOpenContributions(
  request: PluginSessionOpenRequest,
  settings: OrchestratorSettings,
  tools: SessionOpenTools,
): PluginSessionOpenRequest | void {
  if (isExcludedSession(request)) {
    return;
  }

  let nextAppendSystemPrompt = request.appendSystemPrompt;
  let changed = false;

  // 1. Prompt injection (independent of router toggle)
  if (isPromptEligible(request, settings)) {
    const block = resolvePromptInstructionBlock(settings);
    if (block) {
      nextAppendSystemPrompt = [...(request.appendSystemPrompt ?? []), block];
      changed = true;
    }
  }

  // 2. Native routing tools (independent of prompt toggle)
  let nextTools = request.tools;
  if (settings.router.enabled && request.capabilities.tools) {
    const disabled = new Set(request.capabilities.disabledTools);
    const existingNames = new Set(request.tools.map((t) => t.name));
    const toAttach: AgentToolDefinition[] = [];

    if (
      !disabled.has(tools.routeModel.name) &&
      !existingNames.has(tools.routeModel.name)
    ) {
      toAttach.push(tools.routeModel);
    }

    if (
      settings.router.recordCooldown &&
      !disabled.has(tools.recordCooldown.name) &&
      !existingNames.has(tools.recordCooldown.name)
    ) {
      toAttach.push(tools.recordCooldown);
    }

    if (toAttach.length > 0) {
      nextTools = [...request.tools, ...toAttach];
      changed = true;
    }
  }

  if (!changed) {
    return;
  }

  return {
    ...request,
    ...(nextAppendSystemPrompt !== undefined
      ? { appendSystemPrompt: nextAppendSystemPrompt }
      : {}),
    tools: nextTools,
  };
}
