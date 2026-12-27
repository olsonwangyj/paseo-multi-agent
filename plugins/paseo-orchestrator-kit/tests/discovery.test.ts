import assert from "node:assert/strict";
import test from "node:test";
import { CatalogService } from "../server/catalog/discovery";
import { DEFAULT_SETTINGS, settingsSchema } from "../shared/settings";
import { FakeClock, FakePaseoHarness } from "./fixtures/fake-paseo";

test("No providers installed", async () => {
  const clock = new FakeClock();
  const harness = new FakePaseoHarness({ now: clock.now, providers: [] });
  const service = new CatalogService({ now: clock.now });

  const snapshot = await service.discover(harness.paseo, DEFAULT_SETTINGS, []);
  assert.equal(snapshot.providers.length, 0);
  assert.equal(snapshot.models.length, 0);
});

test("One arbitrary custom provider installed", async () => {
  const clock = new FakeClock();
  const harness = new FakePaseoHarness({
    now: clock.now,
    providers: [
      {
        provider: "local-custom-engine",
        models: [
          {
            provider: "local-custom-engine",
            id: "custom-model-v1",
            label: "Custom Model v1",
            isDefault: true,
          },
        ],
      },
    ],
    usage: [
      {
        providerId: "local-custom-engine",
        displayName: "acct@example.test",
        status: "available",
        planLabel: "Standard",
        windows: [{ id: "w1", label: "Daily", remainingPct: 75 }],
      },
    ],
  });
  const service = new CatalogService({ now: clock.now });

  const snapshot = await service.discover(harness.paseo, DEFAULT_SETTINGS, []);
  assert.equal(snapshot.providers.length, 1);
  assert.equal(snapshot.models.length, 1);
  assert.equal(snapshot.models[0].provider, "local-custom-engine");
  assert.equal(snapshot.models[0].model, "custom-model-v1");
  assert.equal(snapshot.models[0].headroomPct, 75);
  assert.equal(snapshot.models[0].tier, "abundant");
  assert.equal(snapshot.models[0].quotaConfidence, "measured");
  // Ensure account displayName is never leaked into snapshot
  assert.equal(JSON.stringify(snapshot).includes("acct@example.test"), false);
});

test("Multiple unrelated providers installed", async () => {
  const clock = new FakeClock();
  const harness = new FakePaseoHarness({
    now: clock.now,
    providers: [
      {
        provider: "vendor-a",
        models: [
          {
            provider: "vendor-a",
            id: "model-x",
            label: "Model X",
            thinkingOptions: [
              { id: "low", label: "Low" },
              { id: "high", label: "High", isDefault: true },
            ],
          },
        ],
      },
      {
        provider: "vendor-b",
        models: [],
        listModelsResult: [
          {
            provider: "vendor-b",
            id: "model-y",
            label: "Model Y",
          },
        ],
      },
    ],
  });
  const service = new CatalogService({ now: clock.now });

  const snapshot = await service.discover(harness.paseo, DEFAULT_SETTINGS, []);
  assert.equal(snapshot.providers.length, 2);
  assert.equal(snapshot.models.length, 2);
  assert.equal(snapshot.models[0].defaultThinkingOptionId, "high");
  assert.equal(snapshot.models[1].provider, "vendor-b");
  assert.equal(snapshot.models[1].model, "model-y");
});

test("Provider discovery partially fails", async () => {
  const clock = new FakeClock();
  const harness = new FakePaseoHarness({
    now: clock.now,
    providers: [
      {
        provider: "broken-provider",
        models: [],
        listModelsThrow: new Error("Sensitive internal stack / token"),
      },
      {
        provider: "healthy-provider",
        models: [
          {
            provider: "healthy-provider",
            id: "ok-model",
            label: "OK Model",
          },
        ],
      },
    ],
  });
  const service = new CatalogService({ now: clock.now });

  const snapshot = await service.discover(harness.paseo, DEFAULT_SETTINGS, []);
  assert.equal(snapshot.providers.length, 2);
  const broken = snapshot.providers.find((p) => p.provider === "broken-provider");
  assert.equal(broken?.hasError, true);
  assert.equal(broken?.errorCode, "model_list_failed");
  assert.equal(JSON.stringify(snapshot).includes("Sensitive internal"), false);
  assert.equal(snapshot.models.length, 1);
  assert.equal(snapshot.models[0].model, "ok-model");
});

test("Model catalog omits thinking options", async () => {
  const clock = new FakeClock();
  const harness = new FakePaseoHarness({
    now: clock.now,
    providers: [
      {
        provider: "alpha",
        models: [
          {
            provider: "alpha",
            id: "plain-model",
            label: "Plain Model",
          },
        ],
      },
    ],
  });
  const service = new CatalogService({ now: clock.now });

  const snapshot = await service.discover(harness.paseo, DEFAULT_SETTINGS, []);
  assert.deepEqual(snapshot.models[0].thinkingOptions, []);
  assert.equal(snapshot.models[0].defaultThinkingOptionId, undefined);
});

test("Usage reporting is disabled", async () => {
  const clock = new FakeClock();
  const harness = new FakePaseoHarness({
    now: clock.now,
    providers: [
      {
        provider: "alpha",
        models: [{ provider: "alpha", id: "m1", label: "M1" }],
      },
    ],
    usage: new Error("Usage reporting disabled"),
  });
  const service = new CatalogService({ now: clock.now });

  const snapshot = await service.discover(harness.paseo, DEFAULT_SETTINGS, []);
  assert.equal(snapshot.usageAvailable, false);
  assert.equal(snapshot.models.length, 1);
  assert.equal(snapshot.models[0].tier, "unknown");
  assert.equal(snapshot.models[0].headroomPct, null);
  assert.equal(snapshot.models[0].quotaConfidence, "unknown");
});

test("Multiple accounts share one usage source", async () => {
  const clock = new FakeClock();
  const harness = new FakePaseoHarness({
    now: clock.now,
    providers: [
      {
        provider: "alpha",
        models: [{ provider: "alpha", id: "m1", label: "M1" }],
      },
    ],
    usage: [
      {
        providerId: "alpha",
        displayName: "work-account",
        status: "available",
        planLabel: null,
        windows: [{ id: "w", label: "W", remainingPct: 90 }],
      },
      {
        providerId: "alpha",
        displayName: "personal-account",
        status: "available",
        planLabel: null,
        windows: [{ id: "w", label: "W", remainingPct: 5 }],
      },
    ],
  });
  const service = new CatalogService({ now: clock.now });

  const snapshot = await service.discover(harness.paseo, DEFAULT_SETTINGS, []);
  assert.equal(snapshot.providers[0].usageStatus, "ambiguous");
  assert.equal(snapshot.models[0].quotaConfidence, "ambiguous");
  assert.equal(snapshot.models[0].tier, "unknown");
  assert.equal(snapshot.models[0].headroomPct, null);
});

test("Unselectable models are excluded", async () => {
  const clock = new FakeClock();
  const harness = new FakePaseoHarness({
    now: clock.now,
    providers: [
      {
        provider: "alpha",
        shownModels: ["selectable-1"],
        models: [
          {
            provider: "alpha",
            id: "selectable-1",
            label: "Selectable 1",
            isSelectable: true,
          },
          {
            provider: "alpha",
            id: "hidden-but-selectable",
            label: "Hidden But Selectable",
          },
          {
            provider: "alpha",
            id: "blocked-model",
            label: "Blocked Model",
            isSelectable: false,
          },
        ],
      },
    ],
  });
  const service = new CatalogService({ now: clock.now });

  const snapshot = await service.discover(harness.paseo, DEFAULT_SETTINGS, []);
  const ids = snapshot.models.map((m) => m.model);
  assert.deepEqual(ids, ["hidden-but-selectable", "selectable-1"]);
});

test("Legacy models remain discoverable and explicit pool mappings apply", async () => {
  const clock = new FakeClock();
  const harness = new FakePaseoHarness({
    now: clock.now,
    providers: [
      {
        provider: "alpha",
        models: [
          {
            provider: "alpha",
            id: "old-model",
            label: "Old Model",
            legacy: true,
          },
        ],
      },
    ],
    usage: [
      {
        providerId: "shared-pool-source",
        displayName: "Shared",
        status: "available",
        planLabel: null,
        windows: [
          { id: "fast", label: "Fast", usedPct: 30 },
          { id: "other", label: "Other", usedPct: 95 },
        ],
      },
    ],
  });
  const settings = settingsSchema.parse({
    pools: [{ id: "fast-pool", sourceId: "shared-pool-source", windows: ["fast"] }],
    mappings: [
      {
        provider: "alpha",
        model: "old-model",
        family: "custom-family",
        pool: "fast-pool",
      },
    ],
  });
  const service = new CatalogService({ now: clock.now });

  const snapshot = await service.discover(harness.paseo, settings, []);
  assert.equal(snapshot.models.length, 1);
  assert.equal(snapshot.models[0].legacy, true);
  assert.equal(snapshot.models[0].family, "custom-family");
  assert.equal(snapshot.models[0].familySource, "configured");
  assert.equal(snapshot.models[0].headroomPct, 70);
  assert.equal(snapshot.models[0].tier, "abundant");
});
