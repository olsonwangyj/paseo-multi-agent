import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { createServerContribution } from "../index.server";
import { ROLE_METADATA_KEY } from "../server/prompt/injection";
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
} from "../shared/rpc";
import { settingsSchema } from "../shared/settings";
import {
  createDeferred,
  FakeClock,
  FakePaseoHarness,
  FakePluginServerHost,
  makeHookAgent,
} from "./fixtures/fake-paseo";

const PLUGIN_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

async function listFilesRecursive(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listFilesRecursive(full)));
    } else {
      results.push(full);
    }
  }
  return results;
}

function makeOpenReq(): PluginSessionOpenRequest {
  return {
    agentId: "orch-1",
    workspaceId: "ws-1",
    provider: "vendor-a",
    cwd: "/repo",
    reason: "create",
    purpose: "interactive",
    title: "Orchestrator",
    background: false,
    labels: {},
    metadata: { [ROLE_METADATA_KEY]: "orchestrator" },
    capabilities: {
      tools: true,
      disabledTools: [],
      appendSystemPrompt: true,
      mcpServers: true,
    },
    tools: [],
    env: {},
    mcpServers: {},
  };
}

test("All 16 combinations of the four primary module toggles operate independently", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orch-int-16-"));
  try {
    const clock = new FakeClock();
    const harness = new FakePaseoHarness({
      now: clock.now,
      workspaces: [{ id: "ws-1", directory: dir, branch: "main" }],
      providers: [
        {
          provider: "vendor-a",
          models: [{ provider: "vendor-a", id: "m-a", label: "Model A" }],
        },
        {
          provider: "vendor-b",
          models: [{ provider: "vendor-b", id: "m-b", label: "Model B" }],
        },
      ],
    });
    const host = new FakePluginServerHost(harness);
    const contribute = createServerContribution({
      stateFilePath: path.join(dir, "state.json"),
      now: clock.now,
      usageRefreshIntervalMs: 0,
    });
    const dispose = contribute(host.context);

    try {
      let comboIdx = 0;
      for (const routerEnabled of [false, true]) {
        for (const councilEnabled of [false, true]) {
          for (const promptOn of [false, true]) {
            for (const guardsEnabled of [false, true]) {
              comboIdx += 1;
              host.setSettings(
                {
                  router: { enabled: routerEnabled, recordCooldown: false },
                  council: { enabled: councilEnabled },
                  prompt: {
                    preset: promptOn ? "three-track" : "none",
                    agentIds: ["orch-1"],
                  },
                  guards: {
                    enabled: guardsEnabled,
                    forcePush: "deny",
                  },
                },
                `rev-${comboIdx}`,
              );

              // Check status reflects exact module flags
              const status = await host.callRpc(kitStatusRpc, { workspaceId: "ws-1" });
              assert.equal(status.modules.routerEnabled, routerEnabled);
              assert.equal(status.modules.councilEnabled, councilEnabled);
              assert.equal(
                status.modules.promptPreset,
                promptOn ? "three-track" : "none",
              );
              assert.equal(status.modules.guardsEnabled, guardsEnabled);

              // Check agent.open.before independence
              const opened = (await host.invokeHook("agent.open.before", {
                request: makeOpenReq(),
              })) as PluginSessionOpenRequest | undefined;
              const hasRouteTool = Boolean(
                opened?.tools.some((t) => t.name === "route_model"),
              );
              const hasPrompt = Boolean(
                opened?.appendSystemPrompt && opened.appendSystemPrompt.length > 0,
              );
              assert.equal(hasRouteTool, routerEnabled);
              assert.equal(hasPrompt, promptOn);

              // Check council preview readiness independent of routerEnabled
              const preview = await host.callRpc(councilPreviewRpc, {
                workspaceId: "ws-1",
              });
              assert.equal(preview.enabled, councilEnabled);
              assert.equal(preview.ready, true);

              // Check guardrail hook obeys guardsEnabled
              const prevResponses = harness.permissionResponses.length;
              await host.invokeHook("agent.permission.before", {
                agent: makeHookAgent(),
                request: {
                  id: `perm-combo-${comboIdx}`,
                  provider: "vendor-a",
                  name: "bash",
                  kind: "tool",
                  detail: { type: "shell", command: "git push --force origin main" },
                },
              });
              assert.equal(
                harness.permissionResponses.length - prevResponses,
                guardsEnabled ? 1 : 0,
              );
            }
          }
        }
      }
      assert.equal(comboIdx, 16);
    } finally {
      await dispose();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Simultaneous subscriptions, provider hot-swap invalidation, cold startup, settings change during active council, and clean disposal", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orch-int-live-"));
  try {
    const clock = new FakeClock();
    const round1Gate = createDeferred<void>();

    const harness = new FakePaseoHarness({
      now: clock.now,
      workspaces: [{ id: "ws-1", directory: dir }],
      providers: [
        {
          provider: "vendor-a",
          models: [{ provider: "vendor-a", id: "m-a", label: "Model A" }],
        },
        {
          provider: "vendor-b",
          models: [{ provider: "vendor-b", id: "m-b", label: "Model B" }],
        },
      ],
      onRunAgent: async (_agent, _prompt, turn) => {
        if (turn === 1) {
          await round1Gate.promise;
          return {
            status: "idle" as const,
            final: null,
            error: null,
            lastMessage: JSON.stringify({
              round: 1,
              solution: "Keep runtime settings frozen per run.",
              assumptions: ["Immutable run config"],
              risks: ["Stale panel", "Timeout"],
            }),
          };
        }
        if (turn === 2) {
          return {
            status: "idle" as const,
            final: null,
            error: null,
            lastMessage: JSON.stringify({
              round: 2,
              persuadedBy: ["Proposal A"],
              objections: ["None"],
              updatedPosition: "Agree with Proposal A.",
              preferredProposal: "A",
            }),
          };
        }
        return {
          status: "idle" as const,
          final: null,
          error: null,
          lastMessage: JSON.stringify({
            round: 3,
            preferredProposal: "A",
            recommendation: "Adopt frozen run settings.",
            acceptedChanges: ["Document snapshot"],
            remainingTradeOffs: ["Applies only to future runs"],
          }),
        };
      },
    });

    const host = new FakePluginServerHost(harness);
    const settingsGate = host.delayInitialSettingsRead();

    const contribute = createServerContribution({
      stateFilePath: path.join(dir, "state.json"),
      now: clock.now,
      usageRefreshIntervalMs: 50,
    });
    const dispose = contribute(host.context);

    // Cold startup before settings read completes still serves safe defaults
    const coldStatus = await host.callRpc(kitStatusRpc, { workspaceId: "ws-1" });
    assert.equal(coldStatus.modules.routerEnabled, true);
    assert.equal(coldStatus.modules.councilEnabled, false);

    // Release initial settings read and enable council
    settingsGate.resolve();
    await new Promise((r) => setTimeout(r, 15));
    host.setSettings({ council: { enabled: true } }, "rev-2");

    // Simultaneous dashboard + composer-pill subscriptions
    const subDash = await host.openSubscription(kitEventsSubscription, {
      workspaceId: "ws-1",
    });
    const subPill = await host.openSubscription(kitEventsSubscription, {
      workspaceId: "ws-1",
      agentId: "orch-1",
    });
    assert.equal(subDash.events[0]?.type, "snapshot");
    assert.equal(subPill.events[0]?.type, "snapshot");

    // Provider hot-swap invalidates discovery cache
    harness.providers.push({
      provider: "vendor-c",
      models: [{ provider: "vendor-c", id: "m-c", label: "Model C" }],
    });
    harness.emitProviderUpdate();
    const catAfterAdd = await host.callRpc(catalogListRpc, { workspaceId: "ws-1" });
    assert.equal(catAfterAdd.models.length, 3);
    assert.ok(subDash.events.some((e) => e.type === "quota-changed"));
    assert.ok(subPill.events.some((e) => e.type === "quota-changed"));

    // Start council, then change settings mid-flight (disabling council)
    const started = await host.callRpc(councilStartRpc, {
      requestId: "req-midflight",
      workspaceId: "ws-1",
      question: "Mid-flight settings change resilience",
      billingApproved: true,
    });
    host.setSettings({ council: { enabled: false } }, "rev-3");
    round1Gate.resolve();

    // Poll until completed (runs with fake harness in < 100ms)
    let detail = await host.callRpc(councilGetRpc, { runId: started.runId });
    for (let i = 0; i < 30 && detail.run?.status !== "completed"; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
      detail = await host.callRpc(councilGetRpc, { runId: started.runId });
    }
    assert.equal(detail.run?.status, "completed");
    assert.equal(detail.run?.panel.length, 3);

    // Verify all remaining RPCs work end-to-end
    const refreshed = await host.callRpc(catalogRefreshRpc, { workspaceId: "ws-1" });
    assert.equal(refreshed.models.length, 3);
    const routePrev = await host.callRpc(routingPreviewRpc, {
      role: "feature",
      workspaceId: "ws-1",
      excluded: [],
    });
    assert.equal(routePrev.status, "selected");
    const cdClear = await host.callRpc(cooldownClearRpc, {
      scope: "provider",
      key: "vendor-a",
    });
    assert.equal(cdClear.cleared, false);
    const cList = await host.callRpc(councilListRpc, {});
    assert.equal(cList.total, 1);
    const abortDone = await host.callRpc(councilAbortRpc, { runId: started.runId });
    assert.equal(abortDone.accepted, false);
    const cClear = await host.callRpc(councilClearRpc, {});
    assert.equal(cClear.removed, 1);
    const aList = await host.callRpc(auditListRpc, {});
    assert.equal(aList.total, 0);
    const aClear = await host.callRpc(auditClearRpc, {});
    assert.equal(aClear.removed, 0);

    await subDash.close();
    await subPill.close();
    await dispose();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Compilation boundaries, RPC/tool naming, English-only policy, and Paseo Registry compliance", async () => {
  // 1. Validate RPC & Subscription lowercase regex
  const rpcRegex = /^[a-z][a-z0-9._-]*$/;
  const allContracts = [
    kitStatusRpc,
    catalogListRpc,
    catalogRefreshRpc,
    routingPreviewRpc,
    cooldownClearRpc,
    councilPreviewRpc,
    councilDraftCreateRpc,
    councilDraftGetRpc,
    councilStartRpc,
    councilAbortRpc,
    councilListRpc,
    councilGetRpc,
    councilClearRpc,
    auditListRpc,
    auditClearRpc,
    kitEventsSubscription,
  ];
  for (const contract of allContracts) {
    assert.match(contract.name, rpcRegex, `Invalid RPC name: ${contract.name}`);
  }

  // 2. Scan all source files for compilation boundaries, no `any`, no personal strings, no Chinese text
  const allFiles = await listFilesRecursive(PLUGIN_ROOT);
  const tsFiles = allFiles.filter(
    (f) => (f.endsWith(".ts") || f.endsWith(".tsx")) && !f.includes(`${path.sep}tests${path.sep}`),
  );

  const personalLeakPatterns = [
    /gpt-6\.3-astra/i,
    /claude-fable-5-2/i,
    /gemini-4-neon/i,
    /gemini-4-carbon/i,
    /gemini-helium/i,
    /[\u4e00-\u9fff]/, // No Chinese characters anywhere in plugin
  ];

  for (const file of tsFiles) {
    const rel = path.relative(PLUGIN_ROOT, file).replace(/\\/g, "/");
    const content = await fs.readFile(file, "utf8");

    // Zero `any` casts in runtime code
    assert.equal(
      /\bas\s+any\b|:\s*any\b/.test(content),
      false,
      `Forbidden 'any' type in ${rel}`,
    );

    for (const pat of personalLeakPatterns) {
      assert.equal(
        pat.test(content),
        false,
        `Forbidden personal/non-English pattern ${pat} in ${rel}`,
      );
    }

    if (rel === "index.client.tsx" || rel.startsWith("client/")) {
      assert.equal(
        /from\s+["']node:/.test(content),
        false,
        `Client file ${rel} must not import node:*`,
      );
      assert.equal(
        /from\s+["'](?:\.\.?\/)+server\//.test(content),
        false,
        `Client file ${rel} must not import server/`,
      );
      assert.equal(
        /<(?:div|span|button|input|table)\b|className=|onClick=|\bwindow\.|\bdocument\./.test(
          content,
        ),
        false,
        `Client file ${rel} must use React Native primitives only (no HTML/DOM)`,
      );
    }

    if (rel === "index.server.ts" || rel.startsWith("server/")) {
      assert.equal(
        /from\s+["']react(-native)?["']/.test(content),
        false,
        `Server file ${rel} must not import react/react-native`,
      );
      assert.equal(
        /from\s+["'](?:\.\.?\/)+client\//.test(content),
        false,
        `Server file ${rel} must not import client/`,
      );
    }

    if (rel.startsWith("shared/")) {
      assert.equal(
        /from\s+["'](node:|react|react-native)/.test(content),
        false,
        `Shared file ${rel} must not import Node built-ins or React`,
      );
    }
  }

  // 3. Validate OVERVIEW.md Registry compliance
  const overview = await fs.readFile(path.join(PLUGIN_ROOT, "OVERVIEW.md"), "utf8");
  assert.equal(overview.includes("\u2014"), false, "OVERVIEW.md must not contain em dashes");
  assert.equal(/paseo plugin add|npm install|\bnpm i\b/i.test(overview), false);
  assert.equal(/[\u4e00-\u9fff]/.test(overview), false);
  assert.ok(overview.includes("Council provider data flow"));
  assert.ok(overview.includes("orchestrator-kit-state.json"));
  assert.ok(overview.includes("0.22.4"));

  // 4. Validate manifest & package.json
  const manifest = JSON.parse(
    await fs.readFile(path.join(PLUGIN_ROOT, "paseo-plugin.json"), "utf8"),
  ) as { id: string; requirements: { paseo: string } };
  assert.equal(manifest.id, "paseo-orchestrator-kit");
  assert.equal(manifest.requirements.paseo, ">=0.22.4");

  const parsedDefault = settingsSchema.parse({});
  assert.equal(parsedDefault.guards.enabled, false);
});
