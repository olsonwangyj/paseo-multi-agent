import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CatalogService } from "../server/catalog/discovery";
import {
  COUNCIL_PURPOSE_KEY,
  COUNCIL_PURPOSE_VALUE,
  COUNCIL_RUN_ID_KEY,
  CouncilCleanupManager,
} from "../server/council/cleanup";
import { CouncilCoordinator } from "../server/council/coordinator";
import { StateStore } from "../server/state-store";
import { settingsSchema } from "../shared/settings";
import {
  createDeferred,
  FakeClock,
  FakePaseoHarness,
  type FakeProviderConfig,
} from "./fixtures/fake-paseo";

function twoProviders(): FakeProviderConfig[] {
  return [
    {
      provider: "vendor-a",
      models: [{ provider: "vendor-a", id: "m-a", label: "Model A" }],
    },
    {
      provider: "vendor-b",
      models: [{ provider: "vendor-b", id: "m-b", label: "Model B" }],
    },
  ];
}

function validTurnResponse(_agent: unknown, _prompt: string, turn: number) {
  if (turn === 1) {
    return {
      status: "idle" as const,
      final: null,
      error: null,
      lastMessage: JSON.stringify({
        round: 1,
        solution: "Use atomic writes and idempotent queues.",
        assumptions: ["Local filesystem"],
        risks: ["Disk full", "Lock timeout"],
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
        persuadedBy: ["Proposal A lock design"],
        objections: ["Check retry backoff"],
        updatedPosition: "Adopt Proposal A with retry backoff.",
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
      recommendation: "Adopt Proposal A with bounded retry backoff.",
      acceptedChanges: ["Bounded retry backoff"],
      remainingTradeOffs: ["Extra fsync latency"],
    }),
  };
}

async function setup(harness: FakePaseoHarness, clock: FakeClock, roundSeconds = 90) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orch-cleanup-"));
  const settings = settingsSchema.parse({
    council: { enabled: true, roundSeconds },
  });
  const store = new StateStore({
    filePath: path.join(dir, "state.json"),
    now: clock.now,
  });
  const catalog = new CatalogService({ now: clock.now });
  const cleanup = new CouncilCleanupManager({ store, now: clock.now });
  const coordinator = new CouncilCoordinator({
    getSettings: () => settings,
    catalog,
    store,
    cleanup,
    now: clock.now,
  });
  return { dir, settings, store, catalog, cleanup, coordinator };
}

test("Successful completion archives all owned agents and never archives triggering agent", async () => {
  const clock = new FakeClock();
  const harness = new FakePaseoHarness({
    now: clock.now,
    workspaces: [{ id: "ws-1", directory: "/repo" }],
    providers: twoProviders(),
    onRunAgent: validTurnResponse,
  });
  harness.seedAgent({
    id: "trigger-agent-1",
    workspaceId: "ws-1",
    provider: "vendor-a/m-a",
    cwd: "/repo",
    title: "User Orchestrator",
    background: false,
    metadata: {},
    archivedAt: null,
    config: { provider: "vendor-a/m-a" },
  });

  const env = await setup(harness, clock);
  try {
    const started = await env.coordinator.start(harness.paseo, {
      requestId: "req-clean-ok",
      workspaceId: "ws-1",
      agentId: "trigger-agent-1",
      question: "Clean archive check",
      billingApproved: true,
    });
    const finished = await env.coordinator.waitForRun(started.runId)!;
    assert.equal(finished.status, "completed");
    assert.equal(finished.cleanup, "complete");

    // Both council agents archived, trigger agent untouched
    assert.equal(harness.archivedAgentIds.length, 2);
    assert.equal(harness.archivedAgentIds.includes("trigger-agent-1"), false);
    assert.equal(harness.agents.get("trigger-agent-1")?.archivedAt, null);

    // Timeline card appended to trigger agent
    assert.equal(harness.timelineAppends.length, 1);
    assert.equal(harness.timelineAppends[0].agentId, "trigger-agent-1");
    assert.equal(harness.timelineAppends[0].item.kind, "council-result");

    const state = await env.store.load();
    assert.equal(state.cleanupQueue.length, 0);
  } finally {
    await fs.rm(env.dir, { recursive: true, force: true });
  }
});

test("Partial creation failure archives successful creations", async () => {
  const clock = new FakeClock();
  let calls = 0;
  const harness = new FakePaseoHarness({
    now: clock.now,
    workspaces: [{ id: "ws-1", directory: "/repo" }],
    providers: twoProviders(),
    onCreateAgent: async () => {
      calls += 1;
      if (calls === 2) {
        throw new Error("Simulated creation failure");
      }
    },
  });

  const env = await setup(harness, clock);
  try {
    const started = await env.coordinator.start(harness.paseo, {
      requestId: "req-partial-create",
      workspaceId: "ws-1",
      question: "Partial create test",
      billingApproved: true,
    });
    const finished = await env.coordinator.waitForRun(started.runId)!;
    assert.equal(finished.status, "failed");
    assert.equal(finished.errorCode, "participant_creation_failed");
    // The 1 successfully created agent was archived (and 2nd failed record cleaned up)
    assert.ok(harness.archivedAgentIds.length >= 1);
    const createdAgents = Array.from(harness.agents.values());
    assert.equal(createdAgents.length, 1);
    assert.notEqual(createdAgents[0].archivedAt, null);
  } finally {
    await fs.rm(env.dir, { recursive: true, force: true });
  }
});

test("Late creation after timeout/abort is reconciled and archived", async () => {
  const clock = new FakeClock();
  const lateCreate = createDeferred<void>();
  let calls = 0;

  const harness = new FakePaseoHarness({
    now: clock.now,
    workspaces: [{ id: "ws-1", directory: "/repo" }],
    providers: twoProviders(),
    onCreateAgent: async () => {
      calls += 1;
      if (calls === 2) {
        await lateCreate.promise;
      }
    },
  });

  const env = await setup(harness, clock);
  try {
    const started = await env.coordinator.start(harness.paseo, {
      requestId: "req-late-create",
      workspaceId: "ws-1",
      question: "Late create test",
      billingApproved: true,
    });

    await new Promise((r) => setTimeout(r, 20));
    await env.coordinator.abort(started.runId);
    const finished = await env.coordinator.waitForRun(started.runId)!;
    assert.equal(finished.status, "aborted");

    // Now the slow creation finishes late
    lateCreate.resolve();
    await new Promise((r) => setTimeout(r, 30));

    // Every created agent must be archived
    for (const agent of harness.agents.values()) {
      assert.notEqual(agent.archivedAt, null);
    }
  } finally {
    await fs.rm(env.dir, { recursive: true, force: true });
  }
});

test("Abort during rounds triggers cleanup", async () => {
  for (const targetRound of [1, 2, 3] as const) {
    const clock = new FakeClock();
    const roundGate = createDeferred<void>();
    const harness = new FakePaseoHarness({
      now: clock.now,
      workspaces: [{ id: "ws-1", directory: "/repo" }],
      providers: twoProviders(),
      onRunAgent: async (agent, prompt, turn) => {
        if (turn === targetRound) {
          await roundGate.promise;
        }
        return validTurnResponse(agent, prompt, turn);
      },
    });
    const env = await setup(harness, clock);
    try {
      const started = await env.coordinator.start(harness.paseo, {
        requestId: `req-abort-r${targetRound}`,
        workspaceId: "ws-1",
        question: `Abort during round ${targetRound}`,
        billingApproved: true,
      });

      await new Promise((r) => setTimeout(r, 25));
      const abortRes = await env.coordinator.abort(started.runId);
      assert.equal(abortRes.accepted, true);
      roundGate.resolve();

      const finished = await env.coordinator.waitForRun(started.runId)!;
      assert.equal(finished.status, "aborted");
      assert.equal(finished.cleanup, "complete");
      assert.equal(harness.archivedAgentIds.length, 2);
    } finally {
      await fs.rm(env.dir, { recursive: true, force: true });
    }
  }
});

test("Permission status stops the affected participant", async () => {
  const clock = new FakeClock();
  const callsByProvider = new Map<string, number>();

  const harness = new FakePaseoHarness({
    now: clock.now,
    workspaces: [{ id: "ws-1", directory: "/repo" }],
    providers: [
      ...twoProviders(),
      {
        provider: "vendor-c",
        models: [{ provider: "vendor-c", id: "m-c", label: "Model C" }],
      },
    ],
    onRunAgent: (agent, prompt, turn) => {
      callsByProvider.set(
        agent.provider,
        (callsByProvider.get(agent.provider) ?? 0) + 1,
      );
      if (agent.provider === "vendor-c/m-c" && turn === 1) {
        return {
          status: "permission" as const,
          final: null,
          error: null,
          lastMessage: null,
        };
      }
      return validTurnResponse(agent, prompt, turn);
    },
  });

  const env = await setup(harness, clock);
  try {
    const started = await env.coordinator.start(harness.paseo, {
      requestId: "req-perm-stop",
      workspaceId: "ws-1",
      question: "Permission stops participant",
      billingApproved: true,
    });
    const finished = await env.coordinator.waitForRun(started.runId)!;
    assert.equal(finished.status, "completed");
    // vendor-c/m-c stopped after turn 1 permission status and never received turn 2 or 3
    assert.equal(callsByProvider.get("vendor-c/m-c"), 1);
    assert.equal(
      finished.rounds[0].entries.some((e) => e.status === "permission"),
      true,
    );
  } finally {
    await fs.rm(env.dir, { recursive: true, force: true });
  }
});

test("Archive failure persists a retry record and restart reconciliation archives only verified owned agents", async () => {
  const clock = new FakeClock();
  let failArchive = true;

  const harness = new FakePaseoHarness({
    now: clock.now,
    workspaces: [{ id: "ws-1", directory: "/repo" }],
    providers: twoProviders(),
    onRunAgent: validTurnResponse,
    onArchiveAgent: async () => {
      if (failArchive) {
        throw new Error("Transient daemon archive failure");
      }
    },
  });

  // Seed an unrelated user background agent that MUST NOT be archived by reconciliation
  harness.seedAgent({
    id: "unrelated-bg-agent",
    workspaceId: "ws-1",
    provider: "vendor-a/m-a",
    cwd: "/repo",
    title: "Other Plugin Background Worker",
    background: true,
    metadata: { "otherPlugin.purpose": "sync" },
    archivedAt: null,
    config: { provider: "vendor-a/m-a" },
  });

  // Seed an orphaned owned council agent from a previous crash
  const oldRunId = crypto.randomUUID();
  harness.seedAgent({
    id: "orphan-council-agent",
    workspaceId: "ws-1",
    provider: "vendor-b/m-b",
    cwd: "/repo",
    title: "Orphan Council Participant",
    background: true,
    metadata: {
      [COUNCIL_PURPOSE_KEY]: COUNCIL_PURPOSE_VALUE,
      [COUNCIL_RUN_ID_KEY]: oldRunId,
    },
    archivedAt: null,
    config: { provider: "vendor-b/m-b" },
  });

  const env = await setup(harness, clock);
  try {
    const started = await env.coordinator.start(harness.paseo, {
      requestId: "req-retry-cleanup",
      workspaceId: "ws-1",
      question: "Retry cleanup persistence",
      billingApproved: true,
    });
    const finished = await env.coordinator.waitForRun(started.runId)!;
    assert.equal(finished.status, "completed");
    assert.equal(finished.cleanup, "retry-required");

    const stateAfterFail = await env.store.load();
    assert.equal(stateAfterFail.cleanupQueue.length, 2);
    assert.equal(stateAfterFail.cleanupQueue[0].attempts, 1);

    // Simulate restart reconciliation after retry backoff with archive now succeeding
    failArchive = false;
    clock.advanceMinutes(5);
    const rec = await env.cleanup.reconcile(harness.paseo, new Set());
    assert.equal(rec.archived, 3); // 2 from failed run + 1 verified orphan
    assert.equal(rec.remaining, 0);

    // Unrelated background agent was NEVER archived
    assert.equal(harness.agents.get("unrelated-bg-agent")?.archivedAt, null);
    assert.notEqual(harness.agents.get("orphan-council-agent")?.archivedAt, null);

    // Run cleanup status updated to complete
    const updatedRun = await env.coordinator.get(started.runId);
    assert.equal(updatedRun?.cleanup, "complete");
  } finally {
    await fs.rm(env.dir, { recursive: true, force: true });
  }
});

test("Timeline failure preserves dashboard results", async () => {
  const clock = new FakeClock();
  const harness = new FakePaseoHarness({
    now: clock.now,
    workspaces: [{ id: "ws-1", directory: "/repo" }],
    providers: twoProviders(),
    onRunAgent: validTurnResponse,
    onTimelineAppend: async () => {
      throw new Error("Timeline append rejected");
    },
  });

  const env = await setup(harness, clock);
  try {
    const started = await env.coordinator.start(harness.paseo, {
      requestId: "req-timeline-fail",
      workspaceId: "ws-1",
      agentId: "trigger-agent-2",
      question: "Timeline failure resilience",
      billingApproved: true,
    });
    const finished = await env.coordinator.waitForRun(started.runId)!;
    assert.equal(finished.status, "completed");
    assert.equal(finished.cleanup, "complete");

    const persisted = await env.coordinator.get(started.runId);
    assert.equal(persisted?.status, "completed");
    assert.equal(persisted?.resolution?.consensus, "unanimous");
  } finally {
    await fs.rm(env.dir, { recursive: true, force: true });
  }
});
