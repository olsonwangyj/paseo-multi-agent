import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  auditClearRpc,
  auditListRpc,
  catalogListRpc,
  catalogRefreshRpc,
  cooldownClearRpc,
  councilAbortRpc,
  councilClearRpc,
  councilDraftCreateRpc,
  councilDraftGetRpc,
  councilGetRpc,
  councilListRpc,
  councilPreviewRpc,
  councilStartRpc,
  kitEventsSubscription,
  kitStatusRpc,
  routingPreviewRpc,
} from "./shared/rpc";
import { settingsDef } from "./shared/settings";
import {
  OrchestratorRuntime,
  type OrchestratorRuntimeOptions,
} from "./server/runtime";
import { SettingsManager } from "./server/settings-manager";

export function createServerContribution(
  overrides: Partial<Omit<OrchestratorRuntimeOptions, "notifications">> = {},
) {
  return function contribute(server: PluginServerContext) {
    const runtime = new OrchestratorRuntime({
      notifications: server.notifications,
      ...overrides,
    });
    const settingsManager = new SettingsManager();
    const settingsHandle = server.registerSettings(settingsDef);

    const stopSettingsListener = settingsManager.onChange((next) => {
      runtime.updateSettings(next);
    });
    settingsManager.attach(settingsHandle);

    // Lifecycle hooks (5 primary + 1 optional archive acceleration hook)
    const stopAgentOpen = server.addHook(
      "agent.open.before",
      async ({ request }, { paseo }) => {
        runtime.attachPaseo(paseo);
        return runtime.handleAgentOpen(request);
      },
    );

    const stopPermissionBefore = server.addHook(
      "agent.permission.before",
      async ({ agent, request }, { paseo, signal }) => {
        await runtime.handlePermissionBefore(agent, request, paseo, signal);
      },
    );

    const stopPermissionAfter = server.addHook(
      "agent.permission.after",
      async ({ agent, requestId, resolution }) => {
        await runtime.handlePermissionAfter(agent, requestId, resolution);
      },
    );

    const stopTerminalCreate = server.addHook(
      "terminal.create.before",
      async ({ request }, { paseo, signal }) => {
        await runtime.handleTerminalCreateBefore(request, paseo, signal);
      },
    );

    const stopCommandRun = server.addHook(
      "command.run.before",
      async ({ request }, { paseo, signal }) => {
        await runtime.handleCommandRunBefore(request, paseo, signal);
      },
    );

    const stopAgentArchive = server.addHook(
      "agent.archive.after",
      async ({ agent }) => {
        await runtime.handleAgentArchiveAfter(agent);
      },
    );

    // RPC handlers
    server.handle(kitStatusRpc, async (input, { paseo }) =>
      runtime.getStatus(paseo, input),
    );
    server.handle(catalogListRpc, async (input, { paseo }) =>
      runtime.listCatalog(paseo, input.workspaceId, false),
    );
    server.handle(catalogRefreshRpc, async (input, { paseo }) =>
      runtime.listCatalog(paseo, input.workspaceId, true),
    );
    server.handle(routingPreviewRpc, async (input, { paseo }) =>
      runtime.previewRouting(paseo, input),
    );
    server.handle(cooldownClearRpc, async (input) =>
      runtime.clearCooldown(input.scope, input.key),
    );
    server.handle(councilPreviewRpc, async (input, { paseo }) =>
      runtime.previewCouncil(paseo, input.workspaceId),
    );
    server.handle(councilDraftCreateRpc, async (input) =>
      runtime.stageCouncilDraft(input),
    );
    server.handle(councilDraftGetRpc, async (input) =>
      runtime.getCouncilDraft(input.draftId),
    );
    server.handle(councilStartRpc, async (input, { paseo }) =>
      runtime.startCouncil(paseo, input),
    );
    server.handle(councilAbortRpc, async (input) =>
      runtime.abortCouncil(input.runId),
    );
    server.handle(councilListRpc, async (input) =>
      runtime.listCouncils(input.cursor, input.limit),
    );
    server.handle(councilGetRpc, async (input) =>
      runtime.getCouncil(input.runId),
    );
    server.handle(councilClearRpc, async (input) =>
      runtime.clearCouncils(input.runId),
    );
    server.handle(auditListRpc, async (input) => runtime.listAudit(input));
    server.handle(auditClearRpc, async () => runtime.clearAudit());

    // Subscription handler (returns cleanup function to stay open)
    server.handle(kitEventsSubscription, async (input, context) =>
      runtime.subscribeEvents(input, context),
    );

    return async () => {
      stopSettingsListener();
      settingsManager.dispose();
      stopAgentOpen();
      stopPermissionBefore();
      stopPermissionAfter();
      stopTerminalCreate();
      stopCommandRun();
      stopAgentArchive();
      await runtime.dispose();
    };
  };
}

export default createServerContribution();
