import assert from "node:assert/strict";
import test from "node:test";
import {
  defineAgentTool,
  type PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  applyAgentOpenContributions,
  PARENT_AGENT_LABEL,
  PURPOSE_METADATA_KEY,
  ROLE_METADATA_KEY,
} from "../server/prompt/injection";
import { THREE_TRACK_PRESET, WORKFLOW_MARKER } from "../server/prompt/presets";
import { DEFAULT_SETTINGS, settingsSchema } from "../shared/settings";

const dummyTools = {
  routeModel: defineAgentTool({
    name: "route_model",
    description: "test route",
    input: z.object({}),
    execute: () => ({ text: "ok" }),
  }),
  recordCooldown: defineAgentTool({
    name: "record_cooldown",
    description: "test cooldown",
    input: z.object({}),
    execute: () => ({ text: "ok" }),
  }),
};

function makeOpenRequest(
  overrides: Partial<PluginSessionOpenRequest> = {},
): PluginSessionOpenRequest {
  return {
    agentId: overrides.agentId ?? "agent-orch-1",
    workspaceId: overrides.workspaceId !== undefined ? overrides.workspaceId : "ws-1",
    provider: overrides.provider ?? "alpha",
    cwd: overrides.cwd ?? "/repo",
    reason: overrides.reason ?? "create",
    purpose: overrides.purpose ?? "interactive",
    title: overrides.title ?? "Main",
    background: overrides.background ?? false,
    labels: overrides.labels ?? {},
    metadata: overrides.metadata ?? { [ROLE_METADATA_KEY]: "orchestrator" },
    capabilities: overrides.capabilities ?? {
      tools: true,
      disabledTools: [],
      appendSystemPrompt: true,
      mcpServers: true,
    },
    appendSystemPrompt: overrides.appendSystemPrompt,
    tools: overrides.tools ?? [],
    env: overrides.env ?? {},
    mcpServers: overrides.mcpServers ?? {},
  };
}

test("Injection is disabled by default", () => {
  const req = makeOpenRequest();
  const res = applyAgentOpenContributions(req, DEFAULT_SETTINGS, dummyTools);
  // Router is enabled by default so route_model attaches, but prompt is NOT injected
  assert.ok(res);
  assert.equal(res.appendSystemPrompt, undefined);
  assert.deepEqual(
    res.tools.map((t) => t.name),
    ["route_model"],
  );
});

test("Unsupported capabilities leave the request unchanged", () => {
  const settings = settingsSchema.parse({
    router: { enabled: true, recordCooldown: true },
    prompt: { preset: "three-track", agentIds: ["agent-orch-1"] },
  });
  const req = makeOpenRequest({
    capabilities: {
      tools: false,
      disabledTools: [],
      appendSystemPrompt: false,
      mcpServers: false,
    },
  });
  const res = applyAgentOpenContributions(req, settings, dummyTools);
  assert.equal(res, undefined);
});

test("Existing instructions are preserved and repeated application does not duplicate instructions", () => {
  const settings = settingsSchema.parse({
    router: { enabled: false },
    prompt: { preset: "three-track", agentIds: ["agent-orch-1"] },
  });
  const req = makeOpenRequest({
    appendSystemPrompt: ["Existing team instruction"],
  });

  const first = applyAgentOpenContributions(req, settings, dummyTools);
  assert.ok(first);
  assert.equal(first.appendSystemPrompt?.length, 2);
  assert.equal(first.appendSystemPrompt?.[0], "Existing team instruction");
  assert.ok(first.appendSystemPrompt?.[1].includes(WORKFLOW_MARKER));

  // Second application on already-injected request must not duplicate
  const second = applyAgentOpenContributions(first, settings, dummyTools);
  assert.equal(second, undefined);
});

test("Background, delegated, council, worker, and history-only opens receive no contributions", () => {
  const settings = settingsSchema.parse({
    router: { enabled: true, recordCooldown: true },
    prompt: { preset: "three-track", agentIds: ["agent-orch-1"] },
  });

  assert.equal(
    applyAgentOpenContributions(makeOpenRequest({ background: true }), settings, dummyTools),
    undefined,
  );
  assert.equal(
    applyAgentOpenContributions(
      makeOpenRequest({ labels: { [PARENT_AGENT_LABEL]: "parent-1" } }),
      settings,
      dummyTools,
    ),
    undefined,
  );
  assert.equal(
    applyAgentOpenContributions(
      makeOpenRequest({ metadata: { [PURPOSE_METADATA_KEY]: "council" } }),
      settings,
      dummyTools,
    ),
    undefined,
  );
  assert.equal(
    applyAgentOpenContributions(
      makeOpenRequest({ metadata: { [PURPOSE_METADATA_KEY]: "worker" } }),
      settings,
      dummyTools,
    ),
    undefined,
  );
  assert.equal(
    applyAgentOpenContributions(
      makeOpenRequest({ purpose: "history" }),
      settings,
      dummyTools,
    ),
    undefined,
  );
});

test("Disabled tool names are respected and prompt/routing toggles remain independent", () => {
  const settings = settingsSchema.parse({
    router: { enabled: true, recordCooldown: true },
    prompt: { preset: "none" },
  });
  const req = makeOpenRequest({
    capabilities: {
      tools: true,
      disabledTools: ["route_model"],
      appendSystemPrompt: true,
      mcpServers: true,
    },
  });

  const res = applyAgentOpenContributions(req, settings, dummyTools);
  assert.ok(res);
  assert.deepEqual(
    res.tools.map((t) => t.name),
    ["record_cooldown"],
  );
  assert.equal(res.appendSystemPrompt, undefined);

  // Prompt enabled while router disabled
  const promptOnly = settingsSchema.parse({
    router: { enabled: false },
    prompt: { preset: "three-track", workspaceIds: ["ws-1"], agentIds: ["agent-orch-1"] },
  });
  const res2 = applyAgentOpenContributions(makeOpenRequest(), promptOnly, dummyTools);
  assert.ok(res2);
  assert.equal(res2.tools.length, 0);
  assert.equal(res2.appendSystemPrompt?.length, 1);

  // Non-selected agent without orchestrator metadata is not injected automatically
  const untaggedReq = makeOpenRequest({
    agentId: "other-agent",
    metadata: {},
  });
  assert.equal(
    applyAgentOpenContributions(untaggedReq, promptOnly, dummyTools),
    undefined,
  );
});

test("Three-track preset is provider-agnostic with no hardcoded personal identifiers", () => {
  assert.ok(THREE_TRACK_PRESET.includes(WORKFLOW_MARKER));
  const forbidden = ["gpt-6.3", "claude-fable", "gemini-4-neon", "mac", "rog"];
  for (const term of forbidden) {
    assert.equal(
      new RegExp(`\\b${term}\\b`, "i").test(THREE_TRACK_PRESET),
      false,
      `Preset must not contain ${term}`,
    );
  }
});
