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
