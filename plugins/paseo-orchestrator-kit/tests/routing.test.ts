import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { classifyHeadroomTier } from "../server/catalog/headroom";
import { pruneExpiredCooldowns } from "../server/router/cooldowns";
import { routeForRole } from "../server/router/ranking";
import { createRouteModelTool } from "../server/router/tools";
import { CatalogService } from "../server/catalog/discovery";
import { StateStore } from "../server/state-store";
import type { CatalogSnapshot, Cooldown, DiscoveredModel } from "../shared/models";
import { DEFAULT_SETTINGS, settingsSchema } from "../shared/settings";
import { FakeClock, FakePaseoHarness, makeHookAgent } from "./fixtures/fake-paseo";

function makeModel(overrides: Partial<DiscoveredModel> & { provider: string; model: string }): DiscoveredModel {
  return {
    provider: overrides.provider,
    model: overrides.model,
    label: overrides.label ?? overrides.model,
    aliases: overrides.aliases ?? [],
    isDefault: overrides.isDefault ?? false,
    legacy: overrides.legacy ?? false,
    thinkingOptions: overrides.thinkingOptions ?? [],
    ...(overrides.defaultThinkingOptionId
      ? { defaultThinkingOptionId: overrides.defaultThinkingOptionId }
      : {}),
    family: overrides.family ?? `${overrides.provider}:${overrides.model}`,
    familySource: overrides.familySource ?? "inferred",
    poolId: overrides.poolId ?? overrides.provider,
    headroomPct: overrides.headroomPct !== undefined ? overrides.headroomPct : 50,
    tier: overrides.tier ?? "normal",
    quotaConfidence: overrides.quotaConfidence ?? "measured",
    paceAdjustment: overrides.paceAdjustment ?? 0,
    nearResetBonus: overrides.nearResetBonus ?? 0,
    coolingDownUntil: overrides.coolingDownUntil ?? null,
    requiresBillingReview: true,
  };
}

function makeCatalog(models: DiscoveredModel[], nowIso = "2026-06-01T12:00:00.000Z"): CatalogSnapshot {
  const providers = Array.from(new Set(models.map((m) => m.provider))).map((p) => ({
    provider: p,
    enabled: true,
    status: "ready" as const,
    modes: [],
    hasError: false,
    errorCode: null,
    usageStatus: "available" as const,
    usageWindowCount: 1,
  }));
  return {
    observedAt: nowIso,
    workspaceId: "ws-1",
    providers,
    models,
    usageAvailable: true,
    warnings: [],
  };
}

test("Empty role configuration uses automatic ranking", () => {
  const nowMs = Date.parse("2026-06-01T12:00:00.000Z");
  const catalog = makeCatalog([
    makeModel({ provider: "alpha", model: "tight-m", headroomPct: 20, tier: "tight" }),
    makeModel({ provider: "beta", model: "abundant-m", headroomPct: 85, tier: "abundant" }),
    makeModel({ provider: "gamma", model: "normal-m", headroomPct: 45, tier: "normal" }),
  ]);

  const result = routeForRole(catalog, DEFAULT_SETTINGS, [], { role: "feature" }, nowMs);
  assert.equal(result.status, "selected");
  assert.equal(result.pick?.provider, "beta");
  assert.equal(result.pick?.model, "abundant-m");
  assert.equal(result.pick?.source, "automatic");
  assert.equal(result.fallback?.provider, "gamma");
});

test("Pinned candidates preserve user order", () => {
  const nowMs = Date.parse("2026-06-01T12:00:00.000Z");
  const catalog = makeCatalog([
    makeModel({ provider: "alpha", model: "low-headroom", headroomPct: 20, tier: "tight" }),
    makeModel({ provider: "beta", model: "high-headroom", headroomPct: 90, tier: "abundant" }),
    makeModel({ provider: "gamma", model: "mid-headroom", headroomPct: 50, tier: "normal" }),
  ]);
  const settings = settingsSchema.parse({
    roles: [
      {
        id: "architecture",
        pins: [
          { provider: "alpha", model: "low-headroom" },
          { provider: "gamma", model: "mid-headroom" },
        ],
      },
    ],
  });

  const result = routeForRole(catalog, settings, [], { role: "architecture" }, nowMs);
  assert.equal(result.pick?.provider, "alpha");
  assert.equal(result.pick?.source, "pinned");
  assert.equal(result.fallback?.provider, "gamma");
  assert.equal(result.fallback?.source, "pinned");
});

test("Exhausted pins fall through to automatic ranking", () => {
  const nowMs = Date.parse("2026-06-01T12:00:00.000Z");
  const catalog = makeCatalog([
    makeModel({ provider: "alpha", model: "pinned-exhausted", headroomPct: 5, tier: "exhausted" }),
    makeModel({ provider: "beta", model: "healthy", headroomPct: 75, tier: "abundant" }),
  ]);
  const settings = settingsSchema.parse({
    roles: [
      {
        id: "review",
        pins: [{ provider: "alpha", model: "pinned-exhausted" }],
      },
    ],
  });

  const result = routeForRole(catalog, settings, [], { role: "review" }, nowMs);
  assert.equal(result.pick?.provider, "beta");
  assert.equal(result.pick?.source, "automatic");
  assert.ok(result.skipped.some((s) => s.model === "pinned-exhausted" && s.reasonCode === "quota_exhausted"));
});

test("Global exclusions override pins", () => {
  const nowMs = Date.parse("2026-06-01T12:00:00.000Z");
  const catalog = makeCatalog([
    makeModel({ provider: "alpha", model: "m1", headroomPct: 90, tier: "abundant" }),
    makeModel({ provider: "beta", model: "m2", headroomPct: 40, tier: "normal" }),
  ]);
  const settings = settingsSchema.parse({
    excluded: [{ provider: "alpha", model: "m1" }],
    roles: [
      {
        id: "hard-dev",
        pins: [{ provider: "alpha", model: "m1" }],
      },
    ],
  });

  const result = routeForRole(catalog, settings, [], { role: "hard-dev" }, nowMs);
  assert.equal(result.pick?.provider, "beta");
  assert.ok(result.skipped.some((s) => s.model === "m1" && s.reasonCode === "excluded_global"));
});

test("Role exclusions apply independently", () => {
  const nowMs = Date.parse("2026-06-01T12:00:00.000Z");
  const catalog = makeCatalog([
    makeModel({ provider: "alpha", model: "m1", headroomPct: 90, tier: "abundant" }),
    makeModel({ provider: "beta", model: "m2", headroomPct: 40, tier: "normal" }),
  ]);
  const settings = settingsSchema.parse({
    roles: [
      {
        id: "review",
        excluded: [{ provider: "alpha", model: "m1" }],
      },
    ],
  });

  const reviewRes = routeForRole(catalog, settings, [], { role: "review" }, nowMs);
  assert.equal(reviewRes.pick?.provider, "beta");

  const featureRes = routeForRole(catalog, settings, [], { role: "feature" }, nowMs);
  assert.equal(featureRes.pick?.provider, "alpha");
});

test("Unknown quota never becomes abundant", () => {
  const nowMs = Date.parse("2026-06-01T12:00:00.000Z");
  const catalog = makeCatalog([
    makeModel({
      provider: "alpha",
      model: "unknown-m",
      headroomPct: null,
      tier: "unknown",
      quotaConfidence: "unknown",
    }),
    makeModel({
      provider: "beta",
      model: "tight-m",
      headroomPct: 15,
      tier: "tight",
      quotaConfidence: "measured",
    }),
  ]);

  const res = routeForRole(catalog, DEFAULT_SETTINGS, [], { role: "feature" }, nowMs);
  assert.equal(res.pick?.provider, "beta");

  const strictSettings = settingsSchema.parse({
    roles: [{ id: "architecture", minTier: "tight" }],
  });
  const onlyUnknown = makeCatalog([
    makeModel({
      provider: "alpha",
      model: "unknown-m",
      headroomPct: null,
      tier: "unknown",
      quotaConfidence: "unknown",
    }),
  ]);
  const strictRes = routeForRole(onlyUnknown, strictSettings, [], { role: "architecture" }, nowMs);
  assert.equal(strictRes.status, "no-eligible-model");
  assert.equal(strictRes.pick, null);
});

test("Threshold boundaries at 10, 25 and 60 percent", () => {
  const t = DEFAULT_SETTINGS.thresholds;
  assert.equal(classifyHeadroomTier(9.99, t), "exhausted");
  assert.equal(classifyHeadroomTier(10, t), "tight");
  assert.equal(classifyHeadroomTier(24.99, t), "tight");
  assert.equal(classifyHeadroomTier(25, t), "normal");
  assert.equal(classifyHeadroomTier(59.99, t), "normal");
  assert.equal(classifyHeadroomTier(60, t), "abundant");
  assert.equal(classifyHeadroomTier(null, t), "unknown");
});

test("Cooldowns override measured quota and expired cooldowns disappear", () => {
  const clock = new FakeClock("2026-06-01T12:00:00.000Z");
  const catalog = makeCatalog([
    makeModel({ provider: "alpha", model: "m1", headroomPct: 95, tier: "abundant" }),
    makeModel({ provider: "beta", model: "m2", headroomPct: 40, tier: "normal" }),
  ]);
  const cooldowns: Cooldown[] = [
    {
      scope: "provider",
      key: "alpha",
      startedAt: "2026-06-01T11:50:00.000Z",
      expiresAt: "2026-06-01T12:15:00.000Z",
      reason: "rate-limit",
    },
  ];

  const during = routeForRole(catalog, DEFAULT_SETTINGS, cooldowns, { role: "feature" }, clock.now());
  assert.equal(during.pick?.provider, "beta");
  assert.ok(during.skipped.some((s) => s.provider === "alpha" && s.reasonCode === "cooldown_active"));

  clock.advanceMinutes(20);
  const pruned = pruneExpiredCooldowns(cooldowns, clock.now());
  assert.equal(pruned.length, 0);

  const after = routeForRole(catalog, DEFAULT_SETTINGS, pruned, { role: "feature" }, clock.now());
  assert.equal(after.pick?.provider, "alpha");
});

test("Invalid thinking selections are handled", () => {
  const nowMs = Date.parse("2026-06-01T12:00:00.000Z");
  const catalog = makeCatalog([
    makeModel({
      provider: "alpha",
      model: "m1",
      headroomPct: 80,
      tier: "abundant",
      thinkingOptions: [{ id: "low", label: "Low" }],
      defaultThinkingOptionId: "low",
    }),
    makeModel({
      provider: "beta",
      model: "m2",
      headroomPct: 70,
      tier: "abundant",
    }),
  ]);
  const settings = settingsSchema.parse({
    roles: [
      {
        id: "architecture",
        pins: [
          { provider: "alpha", model: "m1", thinkingOptionId: "removed-option" },
          { provider: "beta", model: "m2" },
        ],
      },
    ],
  });

  const res = routeForRole(catalog, settings, [], { role: "architecture" }, nowMs);
  assert.equal(res.pick?.provider, "beta");
  assert.equal(res.pick?.source, "pinned");
  assert.ok(
    res.skipped.some(
      (s) => s.provider === "alpha" && s.reasonCode === "invalid_thinking_option",
    ),
  );
});

test("Custom roles route successfully", () => {
  const nowMs = Date.parse("2026-06-01T12:00:00.000Z");
  const catalog = makeCatalog([
    makeModel({ provider: "alpha", model: "m1", headroomPct: 70, tier: "abundant" }),
  ]);
  const settings = settingsSchema.parse({
    roles: [{ id: "security-audit" }],
  });

  const res = routeForRole(catalog, settings, [], { role: "security-audit" }, nowMs);
  assert.equal(res.status, "selected");
  assert.equal(res.importance, "custom");
  assert.equal(res.pick?.model, "m1");

  const unknown = routeForRole(catalog, settings, [], { role: "nonexistent-role" }, nowMs);
  assert.equal(unknown.status, "unknown-role");
});

test("Equal scores produce deterministic results", () => {
  const nowMs = Date.parse("2026-06-01T12:00:00.000Z");
  const mZ = makeModel({ provider: "zeta", model: "m-z", headroomPct: 70, tier: "abundant" });
  const mA = makeModel({ provider: "alpha", model: "m-a", headroomPct: 70, tier: "abundant" });
  const mB = makeModel({ provider: "alpha", model: "m-b", headroomPct: 70, tier: "abundant" });

  const r1 = routeForRole(makeCatalog([mZ, mB, mA]), DEFAULT_SETTINGS, [], { role: "feature" }, nowMs);
  const r2 = routeForRole(makeCatalog([mA, mZ, mB]), DEFAULT_SETTINGS, [], { role: "feature" }, nowMs);
  assert.deepEqual(r1.pick, r2.pick);
  assert.deepEqual(r1.fallback, r2.fallback);
  assert.equal(r1.pick?.model, "m-a");
  assert.equal(r1.fallback?.model, "m-b");
});

test("Council routing never executes a council", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "orch-kit-route-"));
  try {
    const clock = new FakeClock();
    const harness = new FakePaseoHarness({
      now: clock.now,
      workspaces: [{ id: "ws-1", directory: tmpDir }],
      providers: [
        {
          provider: "p1",
          models: [{ provider: "p1", id: "m1", label: "M1" }],
        },
        {
          provider: "p2",
          models: [{ provider: "p2", id: "m2", label: "M2" }],
        },
        {
          provider: "p3",
          models: [{ provider: "p3", id: "m3", label: "M3" }],
        },
      ],
    });
    const store = new StateStore({
      filePath: path.join(tmpDir, "state.json"),
      now: clock.now,
    });
    const catalog = new CatalogService({ now: clock.now });
    const tool = createRouteModelTool({
      getSettings: () => DEFAULT_SETTINGS,
      catalog,
      store,
      now: clock.now,
    });

    const out = await tool.execute(
      { role: "council", excluded: [] },
      {
        agent: makeHookAgent(),
        paseo: harness.paseo,
        notifications: harness.notifications,
        signal: new AbortController().signal,
      },
    );

    const structured = out.structuredContent as { status: string; panel?: unknown[] };
    assert.equal(structured.status, "selected");
    assert.equal(structured.panel?.length, 3);
    // Crucial invariant: zero agents created!
    assert.equal(harness.createdAgentCalls.length, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
