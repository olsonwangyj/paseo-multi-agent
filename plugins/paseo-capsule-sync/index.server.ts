import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  captureNowRpc,
  inspectCapsuleRpc,
  listCapsulesRpc,
  resumeCapsuleRpc,
  retryCapsuleRpc,
  secretsStatusRpc,
  statusCapsuleRpc,
  validateCapsuleRpc,
} from "./shared/rpc";
import { settingsDef } from "./shared/settings";
import { CapsuleSyncRuntime } from "./server/runtime";

export default function contribute(server: PluginServerContext) {
  const runtime = new CapsuleSyncRuntime({
    notifications: server.notifications,
  });
  const settingsHandle = server.registerSettings(settingsDef);
  let disposed = false;

  void settingsHandle
    .read()
    .then((state) => {
      if (disposed) return;
      if (state.status === "ready") {
        runtime.updateSettings(state.values);
      }
      runtime.startBackgroundDrain();
    })
    .catch(() => {
      // Never allow an unhandled rejection if daemon settings read fails during startup/shutdown.
      if (!disposed) {
        runtime.startBackgroundDrain();
      }
    });

  const unsubSettings = settingsHandle.subscribe((state) => {
    if (disposed) return;
    if (state.status === "ready") {
      runtime.updateSettings(state.values);
    }
  });

  const stopTurnBefore = server.addHook("agent.turn.before", async ({ agent, turnId }, { paseo }) => {
    runtime.attachPaseo(paseo);
    runtime.onTurnBefore(agent, turnId, paseo);
  });

  const stopTurnAfter = server.addHook(
    "agent.turn.after",
    async ({ agent, turnId, outcome }, { paseo }) => {
      runtime.attachPaseo(paseo);
      runtime.onTurnAfter(agent, turnId, outcome, paseo);
    },
  );

  const stopAgentClose = server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
    runtime.attachPaseo(paseo);
    runtime.onAgentClose(agent, paseo);
  });

  const stopAgentOpen = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    runtime.attachPaseo(paseo);
    return runtime.prepareAgentOpen(request);
  });

  server.handle(listCapsulesRpc, async (input, { paseo }) => {
    runtime.attachPaseo(paseo);
    return runtime.listCapsules(input);
  });
  server.handle(inspectCapsuleRpc, async (input, { paseo }) => {
    runtime.attachPaseo(paseo);
    return runtime.inspectCapsule(input, paseo);
  });
  server.handle(captureNowRpc, async (input, { paseo }) => {
    runtime.attachPaseo(paseo);
    return runtime.captureNow(input.agentId, paseo);
  });
  server.handle(resumeCapsuleRpc, async (input, { paseo }) => {
    runtime.attachPaseo(paseo);
    return runtime.resumeCapsule(input, paseo);
  });
  server.handle(statusCapsuleRpc, async (_input, { paseo }) => {
    runtime.attachPaseo(paseo);
    return runtime.getStatus();
  });
  server.handle(retryCapsuleRpc, async (input, { paseo }) => {
    runtime.attachPaseo(paseo);
    return runtime.tryDrainQueue({ sessionId: input.sessionId, force: true });
  });
  server.handle(validateCapsuleRpc, async (_input, { paseo }) => {
    runtime.attachPaseo(paseo);
    return runtime.validateEnvironment();
  });
  server.handle(secretsStatusRpc, async (_input, { paseo }) => {
    runtime.attachPaseo(paseo);
    return runtime.getSecretsStatus();
  });

  return async () => {
    disposed = true;
    unsubSettings();
    stopTurnBefore();
    stopTurnAfter();
    stopAgentClose();
    stopAgentOpen();
    await runtime.dispose();
  };
}
