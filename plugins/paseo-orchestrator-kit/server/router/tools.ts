import {
  defineAgentTool,
  type AgentToolDefinition,
} from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import {
  recordCooldownInputSchema,
  recordCooldownOutputSchema,
  routeModelInputSchema,
  routeResultSchema,
} from "../../shared/routing";
import type { OrchestratorSettings } from "../../shared/settings";
import type { CatalogService } from "../catalog/discovery";
import type { StateStore } from "../state-store";
import { pruneExpiredCooldowns, recordAgentCooldown } from "./cooldowns";
import { routeForRole } from "./ranking";

export interface RouterToolDeps {
  getSettings: () => OrchestratorSettings;
  catalog: CatalogService;
  store: StateStore;
  now?: () => number;
  onCooldownRecorded?: () => void;
}

export function createRouteModelTool(deps: RouterToolDeps): AgentToolDefinition {
  const now = deps.now ?? (() => Date.now());
  return defineAgentTool({
    name: "route_model",
    title: "Route Model",
    description:
      "Recommends an eligible provider/model and fallback for a configured or built-in role based on live availability, quota headroom, exclusions, and cooldowns. Never starts an expert council.",
    input: routeModelInputSchema,
    async execute(input, context) {
      const settings = deps.getSettings();
      const state = await deps.store.loadSafe();
      const nowMs = now();
      const activeCooldowns = pruneExpiredCooldowns(state.cooldowns, nowMs);

      const snapshot = await deps.catalog.discover(
        context.paseo,
        settings,
        activeCooldowns,
        { workspaceId: context.agent.workspaceId ?? undefined },
      );

      const result = routeResultSchema.parse(
        routeForRole(
          snapshot,
          settings,
          activeCooldowns,
          {
            role: input.role,
            excluded: input.excluded,
            enforceRouterEnabled: true,
          },
          nowMs,
        ),
      );

      const summary =
        result.status === "selected" && result.pick
          ? `Selected ${result.pick.provider}/${result.pick.model} (${result.pick.tier}, ${result.pick.source}) for role '${result.role}'.`
          : `No model selected for role '${result.role}' (status: ${result.status}).`;

      return {
        text: summary,
        structuredContent: result,
        isError: false,
      };
    },
  });
}

export function createRecordCooldownTool(
  deps: RouterToolDeps,
): AgentToolDefinition {
  const now = deps.now ?? (() => Date.now());
  return defineAgentTool({
    name: "record_cooldown",
    title: "Record Cooldown",
    description:
      "Records or extends a temporary rate-limit or unavailability cooldown for a discovered provider or model.",
    input: recordCooldownInputSchema,
    async execute(input, context) {
      const settings = deps.getSettings();
      if (!settings.router.enabled || !settings.router.recordCooldown) {
        const disabled = recordCooldownOutputSchema.parse({
          recorded: false,
          expiresAt: null,
          reasonCode: "cooldown_tool_disabled",
        });
        return {
          text: "Cooldown recording is disabled in settings.",
          structuredContent: disabled,
          isError: false,
        };
      }

      const nowMs = now();
      const state = await deps.store.loadSafe();
      const activeCooldowns = pruneExpiredCooldowns(state.cooldowns, nowMs);
      const snapshot = await deps.catalog.discover(
        context.paseo as PaseoApi,
        settings,
        activeCooldowns,
        { workspaceId: context.agent.workspaceId ?? undefined },
      );

      const result = await recordAgentCooldown(
        deps.store,
        snapshot,
        input,
        nowMs,
      );

      if (result.recorded) {
        deps.catalog.invalidateAll();
        deps.onCooldownRecorded?.();
      }

      return {
        text: result.recorded
          ? `Recorded cooldown until ${result.expiresAt}.`
          : `Cooldown not recorded (${result.reasonCode ?? "rejected"}).`,
        structuredContent: result,
        isError: false,
      };
    },
  });
}
