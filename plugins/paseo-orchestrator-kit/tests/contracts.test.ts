import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_SETTINGS,
  settingsDef,
  settingsSchema,
} from "../shared/settings";

test("Empty settings produce safe defaults", () => {
  const parsed = settingsSchema.parse({});
  assert.deepEqual(parsed.roles, []);
  assert.deepEqual(parsed.excluded, []);
  assert.deepEqual(parsed.mappings, []);
  assert.deepEqual(parsed.pools, []);
  assert.deepEqual(parsed.thresholds, {
    exhausted: 10,
    conserve: 25,
    abundant: 60,
  });
  assert.equal(parsed.showPill, true);
  assert.equal(parsed.router.enabled, true);
  assert.equal(parsed.router.recordCooldown, false);
  assert.equal(parsed.council.enabled, false);
  assert.deepEqual(parsed.council.panel, { mode: "auto" });
  assert.equal(parsed.council.roundSeconds, 90);
  assert.equal(parsed.council.keepRuns, 10);
  assert.equal(parsed.prompt.preset, "none");
  assert.equal(parsed.guards.enabled, false);
  assert.equal(parsed.guards.forcePush, "audit-only");
  assert.equal(parsed.guards.forceWithLease, "audit-only");
  assert.equal(parsed.guards.hardReset, "audit-only");
  assert.equal(parsed.guards.secretRead, "audit-only");
  assert.equal(parsed.guards.secretExport, "audit-only");
  assert.deepEqual(parsed.guards.protectedBranches, ["main", "master"]);
  assert.equal(parsed.guards.unknownBranch, "protect");
  assert.equal(parsed.guards.notify, false);
  assert.equal(settingsDef.id, "orchestrator-kit");
  assert.equal(settingsDef.scope, "host");
  assert.deepEqual(parsed, DEFAULT_SETTINGS);
});

test("Custom role identifiers are accepted", () => {
  const parsed = settingsSchema.parse({
    roles: [
      {
        id: "security-review",
        pins: [{ provider: "alpha", model: "model-a", thinkingOptionId: "high" }],
        minTier: "normal",
      },
      {
        id: "migration",
      },
    ],
  });
  assert.equal(parsed.roles.length, 2);
  assert.equal(parsed.roles[0].id, "security-review");
  assert.equal(parsed.roles[1].id, "migration");

  const invalidRole = settingsSchema.safeParse({
    roles: [{ id: "Invalid_Role" }],
  });
  assert.equal(invalidRole.success, false);
});

test("Duplicate role IDs are rejected", () => {
  const res = settingsSchema.safeParse({
    roles: [{ id: "review" }, { id: "review" }],
  });
  assert.equal(res.success, false);
});

test("Invalid threshold ordering is rejected", () => {
  assert.equal(
    settingsSchema.safeParse({
      thresholds: { exhausted: 0, conserve: 25, abundant: 60 },
    }).success,
    false,
  );
  assert.equal(
    settingsSchema.safeParse({
      thresholds: { exhausted: 30, conserve: 25, abundant: 60 },
    }).success,
    false,
  );
  assert.equal(
    settingsSchema.safeParse({
      thresholds: { exhausted: 10, conserve: 70, abundant: 60 },
    }).success,
    false,
  );
});

test("Unexpected credential fields are rejected", () => {
  const res = settingsSchema.safeParse({
    apiKey: "synthetic-not-allowed",
  });
  assert.equal(res.success, false);

  const nestedRes = settingsSchema.safeParse({
    router: {
      enabled: true,
      token: "synthetic-token",
    },
  });
  assert.equal(nestedRes.success, false);
});

test("Invalid pool references are rejected", () => {
  const res = settingsSchema.safeParse({
    pools: [{ id: "pool-a", sourceId: "alpha", windows: ["daily"] }],
    mappings: [{ provider: "alpha", model: "model-1", pool: "missing-pool" }],
  });
  assert.equal(res.success, false);

  const valid = settingsSchema.safeParse({
    pools: [{ id: "pool-a", sourceId: "alpha", windows: ["daily"] }],
    mappings: [{ provider: "alpha", model: "model-1", pool: "pool-a" }],
  });
  assert.equal(valid.success, true);
});

test("Cross-field invariants reject duplicate pins, conflicting role pin/exclusion, and duplicate manual council members", () => {
  assert.equal(
    settingsSchema.safeParse({
      roles: [
        {
          id: "review",
          pins: [
            { provider: "alpha", model: "m1" },
            { provider: "alpha", model: "m1" },
          ],
        },
      ],
    }).success,
    false,
  );

  assert.equal(
    settingsSchema.safeParse({
      roles: [
        {
          id: "review",
          pins: [{ provider: "alpha", model: "m1" }],
          excluded: [{ provider: "alpha", model: "m1" }],
        },
      ],
    }).success,
    false,
  );

  assert.equal(
    settingsSchema.safeParse({
      council: {
        panel: {
          mode: "manual",
          members: [
            { provider: "alpha", model: "m1" },
            { provider: "alpha", model: "m1" },
          ],
        },
      },
    }).success,
    false,
  );

  assert.equal(
    settingsSchema.safeParse({
      prompt: {
        preset: "custom",
        custom: "   ",
      },
    }).success,
    false,
  );
});

test("Per-pin minTier is backward-compatible with legacy pins and keeps settings version 1", () => {
  assert.equal(settingsDef.version, 1);

  const legacy = settingsSchema.parse({
    roles: [
      {
        id: "feature",
        pins: [
          { provider: "claude", model: "opus-5-6" },
          { provider: "antigravity", model: "neon", thinkingOptionId: "medium" },
        ],
        minTier: "normal",
      },
    ],
  });

  assert.equal(legacy.roles[0].pins[0].minTier, undefined);
  assert.equal(legacy.roles[0].pins[1].minTier, undefined);
  assert.equal(legacy.roles[0].pins[1].thinkingOptionId, "medium");
  assert.equal(legacy.roles[0].minTier, "normal");
});

test("Valid per-pin minTier overrides round-trip with thinkingOptionId", () => {
  const parsed = settingsSchema.parse({
    roles: [
      {
        id: "feature",
        pins: [
          { provider: "claude", model: "opus-5-6", minTier: "abundant", thinkingOptionId: "high" },
          { provider: "antigravity", model: "neon", minTier: "normal", thinkingOptionId: "medium" },
          { provider: "claude", model: "sonnet-5-6", minTier: "tight" },
        ],
      },
    ],
  });

  assert.deepEqual(parsed.roles[0].pins, [
    { provider: "claude", model: "opus-5-6", minTier: "abundant", thinkingOptionId: "high" },
    { provider: "antigravity", model: "neon", minTier: "normal", thinkingOptionId: "medium" },
    { provider: "claude", model: "sonnet-5-6", minTier: "tight" },
  ]);
});

test("Invalid per-pin minTier values and unexpected pin fields are rejected", () => {
  const invalidValues: unknown[] = ["unknown", "exhausted", "high", "", null, 42];
  for (const badValue of invalidValues) {
    const res = settingsSchema.safeParse({
      roles: [
        {
          id: "feature",
          pins: [{ provider: "alpha", model: "m1", minTier: badValue }],
        },
      ],
    });
    assert.equal(res.success, false, `Expected minTier=${String(badValue)} to be rejected`);
  }

  const unexpectedField = settingsSchema.safeParse({
    roles: [
      {
        id: "feature",
        pins: [{ provider: "alpha", model: "m1", minTier: "normal", extraFlag: true }],
      },
    ],
  });
  assert.equal(unexpectedField.success, false);
});

test("Manual council members accept valid picks and reject minTier", () => {
  const validCouncil = settingsSchema.safeParse({
    council: {
      panel: {
        mode: "manual",
        members: [
          { provider: "alpha", model: "m1", thinkingOptionId: "high" },
          { provider: "beta", model: "m2" },
        ],
      },
    },
  });
  assert.equal(validCouncil.success, true);

  const rejectedCouncil = settingsSchema.safeParse({
    council: {
      panel: {
        mode: "manual",
        members: [
          { provider: "alpha", model: "m1", minTier: "abundant" },
          { provider: "beta", model: "m2" },
        ],
      },
    },
  });
  assert.equal(rejectedCouncil.success, false);
});

test("Duplicate pins with differing minTier and pin-vs-exclusion conflicts are rejected", () => {
  const dupPins = settingsSchema.safeParse({
    roles: [
      {
        id: "feature",
        pins: [
          { provider: "alpha", model: "m1", minTier: "abundant" },
          { provider: "alpha", model: "m1", minTier: "tight" },
        ],
      },
    ],
  });
  assert.equal(dupPins.success, false);

  const pinExcludedConflict = settingsSchema.safeParse({
    roles: [
      {
        id: "feature",
        pins: [{ provider: "alpha", model: "m1", minTier: "abundant" }],
        excluded: [{ provider: "alpha", model: "m1" }],
      },
    ],
  });
  assert.equal(pinExcludedConflict.success, false);
});

test("Mixed inherited and explicit pin minTiers work in built-in and custom roles", () => {
  const parsed = settingsSchema.parse({
    roles: [
      {
        id: "review",
        minTier: "normal",
        pins: [
          { provider: "claude", model: "opus-5-6", minTier: "abundant" },
          { provider: "antigravity", model: "neon" },
          { provider: "claude", model: "sonnet-5-6", minTier: "tight" },
        ],
      },
      {
        id: "security-audit",
        minTier: "tight",
        pins: [
          { provider: "claude", model: "opus-5-6", minTier: "abundant" },
          { provider: "antigravity", model: "neon" },
        ],
      },
    ],
  });

  assert.equal(parsed.roles.length, 2);
  assert.equal(parsed.roles[0].pins[0].minTier, "abundant");
  assert.equal(parsed.roles[0].pins[1].minTier, undefined);
  assert.equal(parsed.roles[0].pins[2].minTier, "tight");
  assert.equal(parsed.roles[1].pins[0].minTier, "abundant");
  assert.equal(parsed.roles[1].pins[1].minTier, undefined);
});
