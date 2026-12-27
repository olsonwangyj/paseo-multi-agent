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

test("Strict pin minTier rejects model from both pinned pick and automatic fallback with a single diagnostic", () => {
  const nowMs = Date.parse("2026-06-01T12:00:00.000Z");
  const catalog = makeCatalog([
    makeModel({ provider: "claude", model: "opus-5-6", headroomPct: 45, tier: "normal" }),
    makeModel({ provider: "antigravity", model: "neon", headroomPct: 35, tier: "normal" }),
  ]);

  // Case 1: Permissive role minTier ("tight") with strict pin ("abundant")
  const permissiveRoleSettings = settingsSchema.parse({
    roles: [
      {
        id: "feature",
        minTier: "tight",
        pins: [{ provider: "claude", model: "opus-5-6", minTier: "abundant" }],
      },
    ],
  });
  const res1 = routeForRole(catalog, permissiveRoleSettings, [], { role: "feature" }, nowMs);
  assert.equal(res1.status, "selected");
  assert.equal(res1.pick?.model, "neon");
  assert.equal(res1.pick?.source, "automatic");
  assert.equal(res1.fallback, null);
  const opusSkips1 = res1.skipped.filter((s) => s.model === "opus-5-6");
  assert.equal(opusSkips1.length, 1);
  assert.equal(opusSkips1[0].reasonCode, "below_min_tier");

  // Case 2: Unset role minTier with strict pin ("abundant")
  const unsetRoleSettings = settingsSchema.parse({
    roles: [
      {
        id: "feature",
        pins: [{ provider: "claude", model: "opus-5-6", minTier: "abundant" }],
      },
    ],
  });
  const res2 = routeForRole(catalog, unsetRoleSettings, [], { role: "feature" }, nowMs);
  assert.equal(res2.status, "selected");
  assert.equal(res2.pick?.model, "neon");
  assert.equal(res2.pick?.source, "automatic");
  assert.equal(res2.fallback, null);
  const opusSkips2 = res2.skipped.filter((s) => s.model === "opus-5-6");
  assert.equal(opusSkips2.length, 1);
  assert.equal(opusSkips2[0].reasonCode, "below_min_tier");
});

test("Strict pin minTier as the only model yields no-eligible-model with single below_min_tier", () => {
  const nowMs = Date.parse("2026-06-01T12:00:00.000Z");
  const catalog = makeCatalog([
    makeModel({ provider: "claude", model: "opus-5-6", headroomPct: 45, tier: "normal" }),
  ]);
  const settings = settingsSchema.parse({
    roles: [
      {
        id: "feature",
        pins: [{ provider: "claude", model: "opus-5-6", minTier: "abundant" }],
      },
    ],
  });

  const res = routeForRole(catalog, settings, [], { role: "feature" }, nowMs);
  assert.equal(res.status, "no-eligible-model");
  assert.equal(res.pick, null);
  assert.equal(res.fallback, null);
  assert.deepEqual(res.skipped, [
    { provider: "claude", model: "opus-5-6", reasonCode: "below_min_tier" },
  ]);
});

test("Loose pin minTier overrides stricter role minTier while unpinned tight models stay rejected", () => {
  const nowMs = Date.parse("2026-06-01T12:00:00.000Z");
  const catalog = makeCatalog([
    makeModel({ provider: "claude", model: "pinned-tight", headroomPct: 15, tier: "tight" }),
    makeModel({ provider: "beta", model: "unpinned-tight", headroomPct: 20, tier: "tight" }),
    makeModel({ provider: "gamma", model: "unpinned-normal", headroomPct: 45, tier: "normal" }),
  ]);
  const settings = settingsSchema.parse({
    roles: [
      {
        id: "feature",
        minTier: "normal",
        pins: [{ provider: "claude", model: "pinned-tight", minTier: "tight" }],
      },
    ],
  });

  const res = routeForRole(catalog, settings, [], { role: "feature" }, nowMs);
  assert.equal(res.status, "selected");
  assert.equal(res.pick?.model, "pinned-tight");
  assert.equal(res.pick?.source, "pinned");
  assert.equal(res.fallback?.model, "unpinned-normal");
  assert.equal(res.fallback?.source, "automatic");
  assert.deepEqual(res.skipped, [
    { provider: "beta", model: "unpinned-tight", reasonCode: "below_min_tier" },
  ]);
});

test("Unconfigured pin inherits role minTier and exact tier boundaries pass", () => {
  const nowMs = Date.parse("2026-06-01T12:00:00.000Z");

  // Inheritance: pin without minTier follows role.minTier ("normal")
  const inheritSettings = settingsSchema.parse({
    roles: [
      {
        id: "feature",
        minTier: "normal",
        pins: [{ provider: "alpha", model: "tight-m" }],
      },
    ],
  });
  const inheritRes = routeForRole(
    makeCatalog([
      makeModel({ provider: "alpha", model: "tight-m", headroomPct: 20, tier: "tight" }),
      makeModel({ provider: "beta", model: "normal-m", headroomPct: 40, tier: "normal" }),
    ]),
    inheritSettings,
    [],
    { role: "feature" },
    nowMs,
  );
  assert.equal(inheritRes.pick?.model, "normal-m");
  assert.deepEqual(inheritRes.skipped, [
    { provider: "alpha", model: "tight-m", reasonCode: "below_min_tier" },
  ]);

  // Exact boundaries for tight, normal, abundant
  for (const tier of ["tight", "normal", "abundant"] as const) {
    const boundarySettings = settingsSchema.parse({
      roles: [
        {
          id: "feature",
          pins: [{ provider: "alpha", model: "boundary-m", minTier: tier }],
        },
      ],
    });
    const boundaryRes = routeForRole(
      makeCatalog([
        makeModel({
          provider: "alpha",
          model: "boundary-m",
          headroomPct: tier === "tight" ? 10 : tier === "normal" ? 25 : 60,
          tier,
        }),
      ]),
      boundarySettings,
      [],
      { role: "feature" },
      nowMs,
    );
    assert.equal(boundaryRes.status, "selected");
    assert.equal(boundaryRes.pick?.model, "boundary-m");
    assert.equal(boundaryRes.pick?.source, "pinned");
    assert.equal(boundaryRes.skipped.length, 0);
  }
});

test("Real-world pin chain advances in order before automatic candidates", () => {
  const nowMs = Date.parse("2026-06-01T12:00:00.000Z");
  const settings = settingsSchema.parse({
    roles: [
      {
        id: "feature",
        pins: [
          { provider: "claude", model: "opus-5-6", minTier: "abundant" },
          { provider: "antigravity", model: "neon", minTier: "normal" },
          { provider: "claude", model: "sonnet-5-6", minTier: "tight" },
          { provider: "antigravity", model: "helium", minTier: "tight" },
        ],
      },
    ],
  });

  // opus-5-6 is normal (below abundant) -> advances to neon (normal) ahead of abundant automatic candidate
  const catalog1 = makeCatalog([
    makeModel({ provider: "claude", model: "opus-5-6", headroomPct: 50, tier: "normal" }),
    makeModel({ provider: "antigravity", model: "neon", headroomPct: 35, tier: "normal" }),
    makeModel({ provider: "claude", model: "sonnet-5-6", headroomPct: 18, tier: "tight" }),
    makeModel({ provider: "antigravity", model: "helium", headroomPct: 15, tier: "tight" }),
    makeModel({ provider: "other", model: "auto-abundant", headroomPct: 95, tier: "abundant" }),
  ]);
  const r1 = routeForRole(catalog1, settings, [], { role: "feature" }, nowMs);
  assert.equal(r1.pick?.model, "neon");
  assert.equal(r1.pick?.source, "pinned");
  assert.equal(r1.fallback?.model, "sonnet-5-6");
  assert.equal(r1.fallback?.source, "pinned");
  assert.deepEqual(r1.skipped, [
    { provider: "claude", model: "opus-5-6", reasonCode: "below_min_tier" },
  ]);

  // opus-5-6 normal, neon tight -> advances to sonnet-5-6 (tight), fallback helium (tight)
  const catalog2 = makeCatalog([
    makeModel({ provider: "claude", model: "opus-5-6", headroomPct: 50, tier: "normal" }),
    makeModel({ provider: "antigravity", model: "neon", headroomPct: 20, tier: "tight" }),
    makeModel({ provider: "claude", model: "sonnet-5-6", headroomPct: 18, tier: "tight" }),
    makeModel({ provider: "antigravity", model: "helium", headroomPct: 15, tier: "tight" }),
    makeModel({ provider: "other", model: "auto-abundant", headroomPct: 95, tier: "abundant" }),
  ]);
  const r2 = routeForRole(catalog2, settings, [], { role: "feature" }, nowMs);
  assert.equal(r2.pick?.model, "sonnet-5-6");
  assert.equal(r2.pick?.source, "pinned");
  assert.equal(r2.fallback?.model, "helium");
  assert.equal(r2.fallback?.source, "pinned");
  assert.equal(r2.skipped.filter((s) => s.reasonCode === "below_min_tier").length, 2);
});

test("Unknown quota is allowed only when effective minTier is unset and exhausted is always quota_exhausted", () => {
  const nowMs = Date.parse("2026-06-01T12:00:00.000Z");

  const unknownCatalog = makeCatalog([
    makeModel({
      provider: "alpha",
      model: "unknown-m",
      headroomPct: null,
      tier: "unknown",
      quotaConfidence: "unknown",
    }),
  ]);

  // Unset effective minTier allows unknown
  const allowedSettings = settingsSchema.parse({
    roles: [{ id: "feature", pins: [{ provider: "alpha", model: "unknown-m" }] }],
  });
  const allowedRes = routeForRole(unknownCatalog, allowedSettings, [], { role: "feature" }, nowMs);
  assert.equal(allowedRes.status, "selected");
  assert.equal(allowedRes.pick?.model, "unknown-m");

  // Explicit pin.minTier rejects unknown with below_min_tier
  const strictPinSettings = settingsSchema.parse({
    roles: [
      {
        id: "feature",
        pins: [{ provider: "alpha", model: "unknown-m", minTier: "tight" }],
      },
    ],
  });
  const rejectedRes = routeForRole(unknownCatalog, strictPinSettings, [], { role: "feature" }, nowMs);
  assert.equal(rejectedRes.status, "no-eligible-model");
  assert.deepEqual(rejectedRes.skipped, [
    { provider: "alpha", model: "unknown-m", reasonCode: "below_min_tier" },
  ]);

  // Exhausted always rejected with quota_exhausted even when pin.minTier is "tight"
  const exhaustedCatalog = makeCatalog([
    makeModel({ provider: "alpha", model: "exhausted-m", headroomPct: 5, tier: "exhausted" }),
  ]);
  const tightPinSettings = settingsSchema.parse({
    roles: [
      {
        id: "feature",
        pins: [{ provider: "alpha", model: "exhausted-m", minTier: "tight" }],
      },
    ],
  });
  const exhaustedRes = routeForRole(exhaustedCatalog, tightPinSettings, [], { role: "feature" }, nowMs);
  assert.equal(exhaustedRes.status, "no-eligible-model");
  assert.deepEqual(exhaustedRes.skipped, [
    { provider: "alpha", model: "exhausted-m", reasonCode: "quota_exhausted" },
  ]);
});

test("Rejection precedence, cooldowns, exclusions, and missing pin diagnostics are preserved with per-pin minTier", () => {
  const nowMs = Date.parse("2026-06-01T12:00:00.000Z");
  const catalog = makeCatalog([
    makeModel({ provider: "p-global", model: "m-global", headroomPct: 5, tier: "exhausted" }),
    makeModel({ provider: "p-role", model: "m-role", headroomPct: 5, tier: "exhausted" }),
    makeModel({ provider: "p-req", model: "m-req", headroomPct: 20, tier: "tight" }),
    makeModel({ provider: "p-cool", model: "m-cool", headroomPct: 20, tier: "tight" }),
    makeModel({ provider: "p-exh", model: "m-exh", headroomPct: 5, tier: "exhausted" }),
    makeModel({
      provider: "p-tier",
      model: "m-tier",
      headroomPct: 20,
      tier: "tight",
      thinkingOptions: [{ id: "low", label: "Low" }],
    }),
    makeModel({ provider: "p-ok", model: "m-ok", headroomPct: 80, tier: "abundant" }),
  ]);
  const cooldowns: Cooldown[] = [
    {
      scope: "provider",
      key: "p-cool",
      startedAt: "2026-06-01T11:55:00.000Z",
      expiresAt: "2026-06-01T12:10:00.000Z",
      reason: "rate-limit",
    },
  ];
  const settings = settingsSchema.parse({
    excluded: [{ provider: "p-global", model: "m-global" }],
    roles: [
      {
        id: "feature",
        excluded: [{ provider: "p-role", model: "m-role" }],
        pins: [
          { provider: "p-global", model: "m-global", minTier: "abundant" },
          { provider: "p-req", model: "m-req", minTier: "abundant" },
          { provider: "p-cool", model: "m-cool", minTier: "tight" },
          { provider: "p-exh", model: "m-exh", minTier: "abundant" },
          { provider: "p-tier", model: "m-tier", minTier: "abundant", thinkingOptionId: "invalid" },
          { provider: "p-missing", model: "m-missing", minTier: "tight" },
        ],
      },
    ],
  });

  const res = routeForRole(
    catalog,
    settings,
    cooldowns,
    { role: "feature", excluded: [{ provider: "p-req", model: "m-req" }] },
    nowMs,
  );

  assert.equal(res.pick?.model, "m-ok");
  const reasonByModel = new Map(res.skipped.map((s) => [s.model, s.reasonCode]));
  assert.equal(reasonByModel.get("m-global"), "excluded_global");
  assert.equal(reasonByModel.get("m-role"), "excluded_role");
  assert.equal(reasonByModel.get("m-req"), "excluded_request");
  assert.equal(reasonByModel.get("m-cool"), "cooldown_active");
  assert.equal(reasonByModel.get("m-exh"), "quota_exhausted");
  assert.equal(reasonByModel.get("m-tier"), "below_min_tier");
  assert.equal(reasonByModel.get("m-missing"), "pinned_unavailable");
  assert.equal(res.skipped.filter((s) => s.model === "m-missing").length, 1);
});

test("Invalid thinking option falls back to automatic only if model satisfies role.minTier", () => {
  const nowMs = Date.parse("2026-06-01T12:00:00.000Z");

  // Case 1: Model satisfies role.minTier -> falls back to automatic with default thinking
  const eligibleCatalog = makeCatalog([
    makeModel({
      provider: "alpha",
      model: "normal-m",
      headroomPct: 45,
      tier: "normal",
      thinkingOptions: [{ id: "low", label: "Low" }],
      defaultThinkingOptionId: "low",
    }),
  ]);
  const normalRoleSettings = settingsSchema.parse({
    roles: [
      {
        id: "feature",
        minTier: "normal",
        pins: [{ provider: "alpha", model: "normal-m", thinkingOptionId: "removed" }],
      },
    ],
  });
  const r1 = routeForRole(eligibleCatalog, normalRoleSettings, [], { role: "feature" }, nowMs);
  assert.equal(r1.status, "selected");
  assert.equal(r1.pick?.model, "normal-m");
  assert.equal(r1.pick?.source, "automatic");
  assert.equal(r1.pick?.thinkingOptionId, "low");
  assert.deepEqual(r1.skipped, [
    { provider: "alpha", model: "normal-m", reasonCode: "invalid_thinking_option" },
  ]);

  // Case 2: Looser pin (tight under role.minTier normal) with invalid thinking MUST NOT leak into automatic
  const loosePinCatalog = makeCatalog([
    makeModel({
      provider: "alpha",
      model: "tight-m",
      headroomPct: 18,
      tier: "tight",
      thinkingOptions: [{ id: "low", label: "Low" }],
      defaultThinkingOptionId: "low",
    }),
  ]);
  const loosePinSettings = settingsSchema.parse({
    roles: [
      {
        id: "feature",
        minTier: "normal",
        pins: [
          {
            provider: "alpha",
            model: "tight-m",
            minTier: "tight",
            thinkingOptionId: "removed",
          },
        ],
      },
    ],
  });
  const r2 = routeForRole(loosePinCatalog, loosePinSettings, [], { role: "feature" }, nowMs);
  assert.equal(r2.status, "no-eligible-model");
  assert.equal(r2.pick, null);
  assert.equal(r2.fallback, null);
  assert.deepEqual(r2.skipped, [
    { provider: "alpha", model: "tight-m", reasonCode: "invalid_thinking_option" },
  ]);
});

test("Duplicate catalog entries produce at most one skip diagnostic per canonical model key", () => {
  const nowMs = Date.parse("2026-06-01T12:00:00.000Z");
  const dupModel = makeModel({ provider: "claude", model: "opus-5-6", headroomPct: 45, tier: "normal" });
  const catalog = makeCatalog([
    dupModel,
    dupModel,
    makeModel({ provider: "antigravity", model: "neon", headroomPct: 80, tier: "abundant" }),
  ]);
  const settings = settingsSchema.parse({
    roles: [
      {
        id: "feature",
        pins: [{ provider: "claude", model: "opus-5-6", minTier: "abundant" }],
      },
    ],
  });

  const res = routeForRole(catalog, settings, [], { role: "feature" }, nowMs);
  assert.equal(res.pick?.model, "neon");
  assert.deepEqual(res.skipped, [
    { provider: "claude", model: "opus-5-6", reasonCode: "below_min_tier" },
  ]);
});

test("Council role respects per-pin minTier while preserving family diversity", () => {
  const nowMs = Date.parse("2026-06-01T12:00:00.000Z");
  const catalog = makeCatalog([
    makeModel({ provider: "claude", model: "opus-5-6", family: "claude", headroomPct: 45, tier: "normal" }),
    makeModel({ provider: "claude", model: "sonnet-5-6", family: "claude", headroomPct: 35, tier: "normal" }),
    makeModel({ provider: "antigravity", model: "neon", family: "gemini", headroomPct: 50, tier: "normal" }),
    makeModel({ provider: "codex", model: "gpt-astra", family: "gpt", headroomPct: 18, tier: "tight" }),
  ]);
  const settings = settingsSchema.parse({
    roles: [
      {
        id: "council",
        minTier: "normal",
        pins: [
          { provider: "claude", model: "opus-5-6", minTier: "abundant" },
          { provider: "codex", model: "gpt-astra", minTier: "tight" },
        ],
      },
    ],
  });

  const res = routeForRole(catalog, settings, [], { role: "council" }, nowMs);
  assert.equal(res.status, "selected");
  assert.equal(res.panel?.length, 3);
  // opus-5-6 rejected by pin minTier: abundant; gpt-astra allowed by pin minTier: tight
  assert.deepEqual(
    res.panel?.map((m) => m.model),
    ["gpt-astra", "neon", "sonnet-5-6"],
  );
  // Family diversity preserved across all 3 selected panel members
  assert.equal(new Set(res.panel?.map((m) => m.family)).size, 3);
  assert.deepEqual(res.skipped, [
    { provider: "claude", model: "opus-5-6", reasonCode: "below_min_tier" },
  ]);
});
