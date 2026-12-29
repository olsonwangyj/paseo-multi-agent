import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { applyKitEvent, kitStatusKey } from "../client/kit-events";
import {
  dismissIncident,
  getDismissed,
  pruneInactive,
  subscribeDismissed,
} from "../client/pill-dismiss-store";
import { listPillIncidents } from "../client/pill-incidents";
import {
  getRole,
  hasLegacyOverrides,
  resolveSettingsDraft,
  toSettingsText,
  upsertRole,
} from "../client/settings-draft";
import { formatHeadroom, formatMinutesUntil, formatTimeAgo } from "../client/utils";
import type { Cooldown } from "../shared/models";
import type { KitStatus } from "../shared/rpc";
import { DEFAULT_SETTINGS, settingsSchema } from "../shared/settings";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const ALERT_ID = crypto.randomUUID();
const RUN_ID = crypto.randomUUID();

function makeStatus(overrides: Partial<KitStatus> = {}): KitStatus {
  return {
    revision: 1,
    observedAt: new Date(NOW).toISOString(),
    modules: { routerEnabled: true, councilEnabled: true },
    quotaSummary: { headroomPct: 80, tier: "abundant", modelOrPool: "alpha/m1" },
    activeCooldowns: [],
    activeCouncil: null,
    guardSummary: {
      enabled: false,
      recentAlertCount: 0,
      auditTotal: 0,
      latestAlertId: null,
      latestAlertOutcome: null,
    },
    stateWarning: null,
    ...overrides,
  };
}

function cooldown(key: string, minutes: number): Cooldown {
  return {
    scope: "model",
    key,
    startedAt: new Date(NOW - 60_000).toISOString(),
    expiresAt: new Date(NOW + minutes * 60_000).toISOString(),
    reason: "rate-limit",
  };
}

function guard(
  latestAlertOutcome: KitStatus["guardSummary"]["latestAlertOutcome"],
  enabled = true,
): KitStatus["guardSummary"] {
  return {
    enabled,
    recentAlertCount: 2,
    auditTotal: 2,
    latestAlertId: ALERT_ID,
    latestAlertOutcome,
  };
}

const keysOf = (status: KitStatus, workspaceId: string | undefined = "ws-1") =>
  listPillIncidents(status, workspaceId, NOW).map((i) => i.key);

/** What the pill would render, as the component picks it. */
const visible = (hostId: string, status: KitStatus, workspaceId = "ws-1") =>
  listPillIncidents(status, workspaceId, NOW).find(
    (i) => !getDismissed(hostId).has(i.key),
  )?.label;

test("Healthy, unknown and disabled states produce no incidents", () => {
  assert.deepEqual(keysOf(makeStatus()), []);
  assert.deepEqual(
    keysOf(
      makeStatus({
        quotaSummary: { headroomPct: null, tier: "unknown", modelOrPool: null },
        guardSummary: guard("observed", false),
        activeCooldowns: [cooldown("expired", -1)],
      }),
    ),
    [],
  );
  assert.deepEqual(
    keysOf(
      makeStatus({
        modules: { routerEnabled: false, councilEnabled: true },
        quotaSummary: { headroomPct: 0, tier: "exhausted", modelOrPool: null },
      }),
    ),
    [],
  );
});

test("Incidents are ordered council, guard, soonest cooldown, quota", () => {
  const status = makeStatus({
    activeCouncil: { runId: RUN_ID, status: "round-2", roundsCompleted: 1 },
    guardSummary: guard("denial-sent"),
    activeCooldowns: [cooldown("late", 90), cooldown("soon", 18)],
    quotaSummary: { headroomPct: 14.6, tier: "tight", modelOrPool: "alpha/m1" },
  });
  const incidents = listPillIncidents(status, "ws-1", NOW);
  const startedAt = new Date(NOW - 60_000).toISOString();
  assert.deepEqual(
    incidents.map((i) => [i.key, i.label, i.icon]),
    [
      [`council:${RUN_ID}`, "Council 1/3", "Users"],
      [`guard:${ALERT_ID}:base`, "Guard 2", "ShieldAlert"],
      [`cooldown:model:soon:${startedAt}`, "Cooldown 18m", "Clock"],
      [`cooldown:model:late:${startedAt}`, "Cooldown 1h 30m", "Clock"],
      ["quota:ws-1:alpha/m1:tight", "Quota 15%", "Gauge"],
    ],
  );
  assert.deepEqual(incidents[0].params, {
    workspaceId: "ws-1",
    tab: "council",
    runId: RUN_ID,
  });
});

test("Quota labels handle exhaustion and missing headroom", () => {
  const label = (quotaSummary: KitStatus["quotaSummary"]) =>
    listPillIncidents(makeStatus({ quotaSummary }), undefined, NOW)[0];
  const exhausted = label({ headroomPct: 0, tier: "exhausted", modelOrPool: null });
  assert.equal(exhausted.label, "Quota 0%");
  assert.equal(exhausted.key, "quota:global:all:exhausted");
  assert.equal(
    label({ headroomPct: null, tier: "tight", modelOrPool: "a/m" }).label,
    "Quota tight",
  );
});

test("Dismissing one incident reveals the next until none remain", () => {
  const host = "host-stack";
  const status = makeStatus({
    guardSummary: guard("observed"),
    activeCooldowns: [cooldown("late", 90), cooldown("soon", 18)],
    quotaSummary: { headroomPct: 12, tier: "tight", modelOrPool: "alpha/m1" },
  });
  const seen: string[] = [];
  for (const key of keysOf(status)) {
    seen.push(visible(host, status) ?? "none");
    dismissIncident(host, key);
  }
  assert.deepEqual(seen, ["Guard 2", "Cooldown 18m", "Cooldown 1h 30m", "Quota 12%"]);
  assert.equal(visible(host, status), undefined);
  assert.equal(visible("another-host", status), "Guard 2");
});

test("A dismissed guard alert returns only when the same alert escalates", () => {
  const host = "host-guard";
  const at = (outcome: KitStatus["guardSummary"]["latestAlertOutcome"]) =>
    makeStatus({ guardSummary: guard(outcome) });

  dismissIncident(host, keysOf(at("denial-sent"))[0]);
  assert.equal(visible(host, at("denial-confirmed")), undefined);
  assert.equal(visible(host, at("unconfirmed")), undefined);
  assert.equal(visible(host, at("allowed-before-denial")), "Guard 2");
  assert.equal(visible(host, at("response-failed")), "Guard 2");

  dismissIncident(host, keysOf(at("allowed-before-denial"))[0]);
  assert.equal(visible(host, at("allowed-before-denial")), undefined);
});

test("Pruning forgets ended incidents but keeps other workspaces' quota dismissals", () => {
  const host = "host-prune";
  const tight = makeStatus({
    quotaSummary: { headroomPct: 12, tier: "tight", modelOrPool: "alpha/m1" },
    activeCooldowns: [cooldown("soon", 18)],
  });
  const [cooldownKey, quotaKey] = keysOf(tight, "ws-1");
  const [, otherQuotaKey] = keysOf(tight, "ws-2");
  for (const key of [cooldownKey, quotaKey, otherQuotaKey]) dismissIncident(host, key);

  pruneInactive(host, keysOf(tight, "ws-1"), "ws-1");
  assert.equal(getDismissed(host).size, 3, "Active incidents stay dismissed");

  pruneInactive(host, [], "ws-1");
  assert.deepEqual([...getDismissed(host)], [otherQuotaKey]);
  assert.equal(visible(host, tight, "ws-1"), "Cooldown 18m", "A recurrence alerts again");

  pruneInactive(host, [], "ws-2");
  assert.equal(getDismissed(host).size, 0);
});

test("The store replaces its set on change and stays silent otherwise", () => {
  const host = "host-identity";
  let calls = 0;
  const stop = subscribeDismissed(() => {
    calls += 1;
  });
  const before = getDismissed(host);
  dismissIncident(host, "council:x");
  const after = getDismissed(host);
  assert.notEqual(before, after);
  assert.equal(before.size, 0);

  dismissIncident(host, "council:x");
  pruneInactive(host, ["council:x"], "global");
  assert.equal(getDismissed(host), after);
  assert.equal(calls, 1);

  stop();
  pruneInactive(host, [], "global");
  assert.equal(calls, 1);
});

test("Snapshots hydrate the shared status query and refetch only when raced", async () => {
  const client = new QueryClient();
  const key = kitStatusKey("ws-1");
  assert.deepEqual(key, ["paseo-orchestrator-kit", "status", "ws-1"]);
  assert.equal(kitStatusKey(undefined)[2], "global");
  const auditKey = ["paseo-orchestrator-kit", "audit", "all"];
  client.setQueryData(auditKey, "cached");
  const isStale = (k: readonly unknown[]) => client.getQueryState(k)?.isInvalidated;

  const status = makeStatus({ revision: 4 });
  await applyKitEvent(client, "ws-1", { type: "snapshot", revision: 4, status });
  assert.deepEqual(client.getQueryData(key), status);
  assert.equal(isStale(key), false);

  await applyKitEvent(client, "ws-1", { type: "snapshot", revision: 5, status });
  assert.equal(isStale(key), true);
  assert.equal(isStale(auditKey), false);

  await applyKitEvent(client, "ws-1", { type: "snapshot", revision: 4, status }, true);
  assert.equal(isStale(auditKey), true, "A reconnect may have missed events");
  client.clear();
});

test("A snapshot is not overwritten by an older fetch still in flight", async () => {
  const client = new QueryClient();
  const key = kitStatusKey("ws-1");
  let finish: (status: KitStatus) => void = () => undefined;
  const fetching = client
    .fetchQuery({
      queryKey: key,
      queryFn: () => new Promise<KitStatus>((resolve) => (finish = resolve)),
    })
    .catch(() => undefined);

  await applyKitEvent(client, "ws-1", {
    type: "snapshot",
    revision: 9,
    status: makeStatus({ revision: 9 }),
  });
  finish(makeStatus({ revision: 3 }));
  await fetching;
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(client.getQueryData<KitStatus>(key)?.revision, 9);
  client.clear();
});

test("Change events invalidate only the queries they affect", async () => {
  const client = new QueryClient();
  const keys = {
    status: [...kitStatusKey("ws-1")],
    audit: ["paseo-orchestrator-kit", "audit", "all"],
    catalog: ["paseo-orchestrator-kit", "catalog", "ws-1"],
  };
  for (const key of Object.values(keys)) client.setQueryData(key, "cached");
  await applyKitEvent(client, "ws-1", { type: "audit-changed", revision: 2 });
  assert.deepEqual(
    Object.values(keys).map((key) => client.getQueryState(key)?.isInvalidated),
    [true, true, false],
  );
  client.clear();
});

const persisted = settingsSchema.parse({
  roles: [
    { id: "review", pins: [{ provider: "alpha", model: "m1" }] },
    { id: "security-review", minTier: "tight" },
  ],
  pools: [{ id: "pool-a", sourceId: "alpha" }],
  mappings: [{ provider: "alpha", model: "m1", pool: "pool-a" }],
  council: { enabled: true, roundSeconds: 120 },
  guards: { enabled: true, protectedBranches: ["main", "release/*"] },
});

test("Invalid edits hidden by a disabled module fall back to persisted values", () => {
  const draft = {
    ...persisted,
    excluded: [{ provider: "x", model: "y" }],
    roles: [],
    router: { enabled: false, recordCooldown: true },
    council: {
      ...persisted.council,
      enabled: false,
      panel: { mode: "manual" as const, members: [] },
    },
    guards: { ...persisted.guards, enabled: false, notify: true },
  };
  const text = {
    exhausted: "abc",
    conserve: "",
    abundant: "999",
    roundSeconds: "-1",
    keepRuns: "many",
    protectedBranches: "",
  };
  const result = resolveSettingsDraft(draft, text, persisted);
  assert.ok(result.ok);
  assert.deepEqual(result.values, {
    ...persisted,
    router: { ...persisted.router, enabled: false },
    council: { ...persisted.council, enabled: false },
    guards: { ...persisted.guards, enabled: false },
  });
});

test("Branch fields are ignored while the hard-reset rule is off", () => {
  const draft = {
    ...persisted,
    guards: { ...persisted.guards, hardReset: "off" as const },
  };
  const text = { ...toSettingsText(persisted), protectedBranches: " , " };
  const hidden = resolveSettingsDraft(draft, text, persisted);
  assert.ok(hidden.ok);
  assert.deepEqual(hidden.values.guards.protectedBranches, ["main", "release/*"]);

  const shown = resolveSettingsDraft(persisted, text, persisted);
  assert.equal(shown.ok, false);
  assert.ok(!shown.ok && shown.errors.protectedBranches);
});

test("Visible invalid fields are reported against their own control", () => {
  const text = toSettingsText(persisted);
  const errorsFor = (patch: Partial<typeof text>, draft = persisted) => {
    const result = resolveSettingsDraft(draft, { ...text, ...patch }, persisted);
    return result.ok ? [] : Object.keys(result.errors);
  };
  assert.deepEqual(errorsFor({}), []);
  assert.deepEqual(errorsFor({ exhausted: "" }), ["exhausted"]);
  assert.deepEqual(errorsFor({ conserve: "90" }), ["abundant"]);
  assert.deepEqual(errorsFor({ roundSeconds: "5" }), ["roundSeconds"]);
  assert.deepEqual(errorsFor({ keepRuns: "1.5" }), ["keepRuns"]);
  assert.deepEqual(
    errorsFor({}, {
      ...persisted,
      council: {
        ...persisted.council,
        panel: { mode: "manual", members: [{ provider: "a", model: "m" }] },
      },
    }),
    ["panel"],
  );
});

test("Saving preserves settings that have no editor", () => {
  const result = resolveSettingsDraft(
    { ...persisted, roles: upsertRole(persisted.roles, { ...getRole(persisted.roles, "review"), pins: [] }) },
    toSettingsText(persisted),
    persisted,
  );
  assert.ok(result.ok);
  assert.deepEqual(result.values.pools, persisted.pools);
  assert.deepEqual(result.values.mappings, persisted.mappings);
  assert.deepEqual(
    result.values.roles.map((r) => r.id),
    ["security-review"],
  );
  assert.equal(hasLegacyOverrides(persisted), true);
  assert.equal(hasLegacyOverrides(DEFAULT_SETTINGS), false);
  assert.equal(
    hasLegacyOverrides(settingsSchema.parse({ roles: [{ id: "council", minTier: "tight" }] })),
    true,
  );
});

test("Auto clears pins without wiping a role's exclusions or minimum tier", () => {
  const roles = settingsSchema.parse({
    roles: [
      {
        id: "docs",
        minTier: "normal",
        pins: [{ provider: "alpha", model: "m1" }],
        excluded: [{ provider: "beta", model: "m2" }],
      },
    ],
  }).roles;
  const [docs] = upsertRole(roles, { ...getRole(roles, "docs"), pins: [] });
  assert.deepEqual(docs, {
    id: "docs",
    minTier: "normal",
    pins: [],
    excluded: [{ provider: "beta", model: "m2" }],
  });
});

test("Compact formatting", () => {
  const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
  assert.equal(formatHeadroom(null), "\u2014");
  assert.equal(formatHeadroom(73.6), "74%");
  assert.equal(formatMinutesUntil(at(61_000), NOW), "2m");
  assert.equal(formatMinutesUntil(at(-1), NOW), "expired");
  assert.equal(formatTimeAgo(at(-30_000), NOW), "just now");
  assert.equal(formatTimeAgo(at(-3 * 3600_000), NOW), "3h ago");
  assert.equal(formatTimeAgo(at(-49 * 3600_000), NOW), "2d ago");
});
