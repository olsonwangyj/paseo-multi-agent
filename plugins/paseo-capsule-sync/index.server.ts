import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  captureNowRpc,
  inspectCapsuleRpc,
  listCapsulesRpc,
  resumeCapsuleRpc,
  retryCapsuleRpc,
  secretsSetRpc,
  secretsStatusRpc,
  statusCapsuleRpc,
  validateCapsuleRpc,
} from "./shared/rpc";
import { settingsDef } from "./shared/settings";
import { CapsuleSyncRuntime } from "./server/runtime";

export default function contribute(server: PluginServerContext) {
  const runtime = new CapsuleSyncRuntime();
  const settingsHandle = server.registerSettings(settingsDef);

  void settingsHandle.read().then((state) => {
    if (state.status === "ready") {
      runtime.updateSettings(state.values);
    }
    runtime.startBackgroundDrain();
  });

  const unsubSettings = settingsHandle.subscribe((state) => {
    if (state.status === "ready") {
      runtime.updateSettings(state.values);
    }
  });

  const stopTurnBefore = server.addHook("agent.turn.before", async ({ agent, turnId }, { paseo }) => {
    runtime.onTurnBefore(agent, turnId, paseo);
  });

  const stopTurnAfter = server.addHook(
    "agent.turn.after",
    async ({ agent, turnId, outcome }, { paseo }) => {
      runtime.onTurnAfter(agent, turnId, outcome, paseo);
    },
  );

  const stopAgentClose = server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
    runtime.onAgentClose(agent, paseo);
  });

  const stopAgentOpen = server.addHook("agent.open.before", async ({ request }) => {
    return runtime.prepareAgentOpen(request);
  });

  server.handle(listCapsulesRpc, async (input) => runtime.listCapsules(input));
  server.handle(inspectCapsuleRpc, async (input, { paseo }) => runtime.inspectCapsule(input, paseo));
  server.handle(captureNowRpc, async (input, { paseo }) => runtime.captureNow(input.agentId, paseo));
  server.handle(resumeCapsuleRpc, async (input, { paseo }) => runtime.resumeCapsule(input, paseo));
  server.handle(statusCapsuleRpc, async () => runtime.getStatus());
  server.handle(retryCapsuleRpc, async (input) =>
    runtime.tryDrainQueue({ sessionId: input.sessionId, force: true }),
  );
  server.handle(validateCapsuleRpc, async () => runtime.validateEnvironment());
  server.handle(secretsStatusRpc, async () => runtime.getSecretsStatus());
  server.handle(secretsSetRpc, async (input) => runtime.setSecret(input.name, input.value));

  return async () => {
    unsubSettings();
    stopTurnBefore();
    stopTurnAfter();
    stopAgentClose();
    stopAgentOpen();
    await runtime.dispose();
  };
}
