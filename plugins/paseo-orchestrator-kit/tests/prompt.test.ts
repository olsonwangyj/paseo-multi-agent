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
} from "../server/prompt/injection";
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
    metadata: overrides.metadata ?? {},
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

test("Routing tools attach without touching the system prompt", () => {
  const existing = ["Existing team instruction"];
  const settings = settingsSchema.parse({ router: { recordCooldown: true } });

  for (const appendSystemPrompt of [undefined, existing]) {
    // v1 used this metadata to opt a session in to workflow instructions
    const req = makeOpenRequest({
      appendSystemPrompt,
      metadata: { "orchestratorKit.role": "orchestrator" },
    });
    const res = applyAgentOpenContributions(req, settings, dummyTools);
    assert.ok(res);
    assert.equal(res.appendSystemPrompt, appendSystemPrompt);
    assert.deepEqual(
      res.tools.map((t) => t.name),
      ["route_model", "record_cooldown"],
    );
    assert.deepEqual({ ...res, tools: [] }, { ...req, tools: [] });
  }
  assert.deepEqual(existing, ["Existing team instruction"]);

  const defaults = applyAgentOpenContributions(makeOpenRequest(), DEFAULT_SETTINGS, dummyTools);
  assert.deepEqual(
    defaults?.tools.map((t) => t.name),
    ["route_model"],
  );
});

test("Unsupported capabilities leave the request unchanged", () => {
  const settings = settingsSchema.parse({
    router: { enabled: true, recordCooldown: true },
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

test("Tools already attached by name are not duplicated", () => {
  const settings = settingsSchema.parse({ router: { recordCooldown: true } });
  const first = applyAgentOpenContributions(makeOpenRequest(), settings, dummyTools);
  assert.ok(first);
  assert.equal(applyAgentOpenContributions(first, settings, dummyTools), undefined);

  const partial = applyAgentOpenContributions(
    makeOpenRequest({ tools: [dummyTools.routeModel] }),
    settings,
    dummyTools,
  );
  assert.deepEqual(
    partial?.tools.map((t) => t.name),
    ["route_model", "record_cooldown"],
  );
});

test("Background, delegated, council, worker, and history-only opens receive no contributions", () => {
  const settings = settingsSchema.parse({
    router: { enabled: true, recordCooldown: true },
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

test("Disabled tool names and a disabled router are respected", () => {
  const settings = settingsSchema.parse({ router: { recordCooldown: true } });
  const res = applyAgentOpenContributions(
    makeOpenRequest({
      capabilities: {
        tools: true,
        disabledTools: ["route_model"],
        appendSystemPrompt: true,
        mcpServers: true,
      },
    }),
    settings,
    dummyTools,
  );
  assert.deepEqual(
    res?.tools.map((t) => t.name),
    ["record_cooldown"],
  );

  const routerOff = settingsSchema.parse({
    router: { enabled: false, recordCooldown: true },
  });
  assert.equal(
    applyAgentOpenContributions(makeOpenRequest(), routerOff, dummyTools),
    undefined,
  );
});
