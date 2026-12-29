import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  PluginClientContext,
  PluginClientSlashCommandContribution,
  PluginOpenScreenInput,
} from "@getpaseo/plugin/client";
import { registerCommandCenterItems, registerSlashCommands } from "../client/commands";
import { createServerContribution } from "../index.server";
import { StateStore } from "../server/state-store";
import type { GuardOutcome } from "../shared/guardrails";
import {
  councilListRpc,
  councilPreviewRpc,
  councilStartRpc,
  kitEventsSubscription,
  kitStatusRpc,
} from "../shared/rpc";
import {
  FakeClock,
  FakePaseoHarness,
  FakePluginServerHost,
  type FakeUsageProvider,
} from "./fixtures/fake-paseo";

function usage(providerId: string, remainingPct: number): FakeUsageProvider {
  return {
    providerId,
    displayName: providerId,
    status: "available",
    planLabel: null,
    windows: [{ id: "daily", label: "Daily", remainingPct }],
  };
}

async function withKit(
  options: { usage?: FakeUsageProvider[]; settings?: unknown },
  run: (kit: {
    host: FakePluginServerHost;
    harness: FakePaseoHarness;
    store: StateStore;
    clock: FakeClock;
  }) => Promise<void>,
): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orch-status-"));
  const clock = new FakeClock();
  const harness = new FakePaseoHarness({
    now: clock.now,
    workspaces: [{ id: "ws-1", directory: dir }],
    providers: ["vendor-a", "vendor-b"].map((provider) => ({
      provider,
      models: [{ provider, id: "m", label: provider }],
    })),
    usage: options.usage,
  });
  const host = new FakePluginServerHost(harness);
  const filePath = path.join(dir, "state.json");
  const dispose = createServerContribution({
    stateFilePath: filePath,
    now: clock.now,
    usageRefreshIntervalMs: 0,
  })(host.context);
  if (options.settings) host.setSettings(options.settings);
  try {
    await run({ host, harness, clock, store: new StateStore({ filePath, now: clock.now }) });
  } finally {
    await dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const EXHAUSTED = { headroomPct: 0, tier: "exhausted", modelOrPool: null };
const UNKNOWN = { headroomPct: null, tier: "unknown", modelOrPool: null };

test("Status reports exhausted only when quota is the sole blocker", async () => {
  await withKit(
    { usage: [usage("vendor-a", 2), usage("vendor-b", 1)] },
    async ({ host, store, clock }) => {
      const both = await host.callRpc(kitStatusRpc, { workspaceId: "ws-1" });
      assert.deepEqual(both.quotaSummary, EXHAUSTED);

      // A cooldown on a model that is itself exhausted is not a usable alternative
      await store.upsertCooldown({
        scope: "provider",
        key: "vendor-b",
        startedAt: clock.iso(),
        expiresAt: new Date(clock.now() + 600_000).toISOString(),
        reason: "rate-limit",
      });
      const cooled = await host.callRpc(kitStatusRpc, { workspaceId: "ws-1" });
      assert.equal(cooled.activeCooldowns.length, 1);
      assert.deepEqual(cooled.quotaSummary, EXHAUSTED);
    },
  );
});

test("A healthy model held back by cooldown or minimum tier is not exhaustion", async () => {
  const quotas = [usage("vendor-a", 2), usage("vendor-b", 40)];

  await withKit({ usage: quotas }, async ({ host, store, clock }) => {
    await store.upsertCooldown({
      scope: "provider",
      key: "vendor-b",
      startedAt: clock.iso(),
      expiresAt: new Date(clock.now() + 600_000).toISOString(),
      reason: "rate-limit",
    });
    const status = await host.callRpc(kitStatusRpc, { workspaceId: "ws-1" });
    assert.deepEqual(status.quotaSummary, UNKNOWN);
  });

  await withKit(
    { usage: quotas, settings: { roles: [{ id: "feature", minTier: "abundant" }] } },
    async ({ host }) => {
      const status = await host.callRpc(kitStatusRpc, { workspaceId: "ws-1" });
      assert.deepEqual(status.quotaSummary, UNKNOWN);
    },
  );

  // Exclusions alone never read as exhaustion
  await withKit(
    {
      usage: quotas,
      settings: {
        excluded: [
          { provider: "vendor-a", model: "m" },
          { provider: "vendor-b", model: "m" },
        ],
      },
    },
    async ({ host }) => {
      const status = await host.callRpc(kitStatusRpc, { workspaceId: "ws-1" });
      assert.deepEqual(status.quotaSummary, UNKNOWN);
    },
  );
});

test("Guard summary exposes the audit total and the newest alert, including outcome changes", async () => {
  await withKit({ settings: { guards: { enabled: true } } }, async ({ host, store, clock }) => {
    const empty = await host.callRpc(kitStatusRpc, {});
    assert.deepEqual(empty.guardSummary, {
      enabled: true,
      recentAlertCount: 0,
      auditTotal: 0,
      latestAlertId: null,
      latestAlertOutcome: null,
    });

    const append = async (atMs: number, outcome: GuardOutcome) => {
      const id = crypto.randomUUID();
      await store.appendAudit({
        id,
        at: new Date(atMs).toISOString(),
        rule: "force-push",
        source: "permission",
        mode: "deny",
        outcome,
        reasonCode: "git_force_push_flag",
      });
      return id;
    };
    await append(clock.now() - 48 * 3600_000, "observed");
    await append(clock.now(), "denial-confirmed");
    const newest = await append(clock.now(), "denial-sent");
    // Appended last but older, so it must not count as the latest
    await append(clock.now() - 1000, "observed");

    const status = await host.callRpc(kitStatusRpc, {});
    assert.equal(status.guardSummary.auditTotal, 4);
    assert.equal(status.guardSummary.recentAlertCount, 3);
    assert.equal(status.guardSummary.latestAlertId, newest);
    assert.equal(status.guardSummary.latestAlertOutcome, "denial-sent");

    await store.updateAuditOutcome(newest, "allowed-before-denial");
    const escalated = await host.callRpc(kitStatusRpc, {});
    assert.equal(escalated.guardSummary.latestAlertId, newest);
    assert.equal(escalated.guardSummary.latestAlertOutcome, "allowed-before-denial");
  });
});

test("Only failed cleanups surface as a state warning", async () => {
  await withKit({}, async ({ host, store, clock }) => {
    // Let the startup reconciliation finish against an empty queue first
    await host.callRpc(kitStatusRpc, {});
    await new Promise((r) => setTimeout(r, 20));

    const record = {
      runId: crypto.randomUUID(),
      agentId: "council-agent",
      workspaceId: "ws-1",
      createdAt: clock.iso(),
    };
    await store.addCleanupRecord({ ...record, attempts: 0 });
    assert.equal((await host.callRpc(kitStatusRpc, {})).stateWarning, null);

    await store.removeCleanupRecord(record.runId, record.agentId);
    await store.addCleanupRecord({ ...record, attempts: 2 });
    assert.match(
      (await host.callRpc(kitStatusRpc, {})).stateWarning ?? "",
      /1 council agent could not be archived/,
    );
  });
});

test("Status and event inputs take only a workspace, and snapshots carry the status", async () => {
  assert.equal(kitStatusRpc.input.safeParse({ agentId: "a" }).success, false);
  assert.equal(kitEventsSubscription.input.safeParse({ agentId: "a" }).success, false);

  await withKit({}, async ({ host }) => {
    // The initial settings read bumps the revision, so let it land first
    await host.callRpc(kitStatusRpc, { workspaceId: "ws-1" });
    const sub = await host.openSubscription(kitEventsSubscription, { workspaceId: "ws-1" });
    const [event] = sub.events;
    assert.equal(event?.type, "snapshot");
    if (event?.type === "snapshot") {
      assert.equal(event.revision, event.status.revision);
    }
    await sub.close();
  });
});

test("A change during the snapshot leaves its status revision behind the event revision", async () => {
  await withKit({}, async ({ host, harness }) => {
    await host.callRpc(kitStatusRpc, { workspaceId: "ws-1" });
    harness.emitProviderUpdate();
    const opening = host.openSubscription(kitEventsSubscription, { workspaceId: "ws-1" });
    harness.emitProviderUpdate();
    const sub = await opening;
    const [event] = sub.events;
    assert.equal(event?.type, "snapshot");
    if (event?.type === "snapshot") {
      assert.ok(event.status.revision < event.revision);
    }
    await sub.close();
  });
});

test("council.start rejects an approval given for a different panel", async () => {
  await withKit({ settings: { council: { enabled: true } } }, async ({ host }) => {
    const preview = await host.callRpc(councilPreviewRpc, { workspaceId: "ws-1" });
    assert.equal(preview.requiresBillingApproval, true);
    const keys = preview.panel.map((m) => `${m.provider}/${m.model}`);
    const start = (requestId: string, extra: object) =>
      host.callRpc(councilStartRpc, {
        requestId,
        workspaceId: "ws-1",
        question: "Which panel?",
        ...extra,
      });

    for (const [idx, expectedPanelKeys] of [
      ["vendor-a/m", "vendor-x/m"],
      [keys[0]],
      [],
    ].entries()) {
      await assert.rejects(
        start(`mismatch-${idx}`, { billingApproved: true, expectedPanelKeys }),
        /panel changed/,
      );
    }
    await assert.rejects(
      start("no-approval", { expectedPanelKeys: keys }),
      /Billing review approval is required/,
    );
    assert.equal((await host.callRpc(councilListRpc, {})).total, 0);

    // Order is irrelevant
    const started = await start("match", {
      billingApproved: true,
      expectedPanelKeys: [...keys].reverse(),
    });
    assert.equal(started.reused, false);
  });
});

test("/council stages a draft when pre-approval is revoked or the panel changes after preview", async () => {
  const revoke = (host: FakePluginServerHost) =>
    host.setSettings({ council: { enabled: true } }, "rev-revoked");
  const swapPanel = (host: FakePluginServerHost, harness: FakePaseoHarness) => {
    harness.providers[1] = {
      provider: "vendor-c",
      models: [{ provider: "vendor-c", id: "m", label: "C" }],
    };
    harness.emitProviderUpdate();
  };

  for (const change of [revoke, swapPanel]) {
    await withKit(
      { settings: { council: { enabled: true, preapprovedBilling: true } } },
      async ({ host, harness }) => {
        let slash: PluginClientSlashCommandContribution<string> | undefined;
        registerSlashCommands({
          addSlashCommand: (c: PluginClientSlashCommandContribution<string>) => {
            slash = c;
            return () => undefined;
          },
        } as unknown as PluginClientContext);

        const opened: PluginOpenScreenInput[] = [];
        await (
          slash as Extract<
            PluginClientSlashCommandContribution<string>,
            { context: "agent" }
          >
        ).onSubmit({
          args: "Proceed?",
          agent: { id: "agent-1" },
          workspace: { id: "ws-1" },
          rpc: async (contract: typeof councilPreviewRpc, input: unknown) => {
            const result = await host.callRpc(contract, input);
            if (contract.name === councilPreviewRpc.name) change(host, harness);
            return result;
          },
          openScreen: (input: PluginOpenScreenInput) => opened.push(input),
        } as never);

        assert.equal(opened.length, 1);
        assert.ok(opened[0].params?.draftId);
        assert.equal(opened[0].params?.runId, undefined);
        assert.equal((await host.callRpc(councilListRpc, {})).total, 0);
      },
    );
  }
});

test("Command Center has a single entry", () => {
  const ids: string[] = [];
  registerCommandCenterItems({
    addCommandCenterItem: (item: { id: string }) => {
      ids.push(item.id);
      return () => undefined;
    },
  } as unknown as PluginClientContext);
  assert.deepEqual(ids, ["open-orchestrator-kit"]);
});
