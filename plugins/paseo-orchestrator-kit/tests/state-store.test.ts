import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { StateStore, StateStoreError } from "../server/state-store";

test("Concurrent updates preserve all committed records", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orch-state-conc-"));
  try {
    const filePath = path.join(dir, "state.json");
    const store = new StateStore({ filePath });

    await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        store.appendAudit({
          id: crypto.randomUUID(),
          at: new Date(1_780_000_000_000 + idx * 1000).toISOString(),
          rule: "force-push",
          source: "permission",
          mode: "audit-only",
          outcome: "observed",
          reasonCode: "git_force_push_flag",
        }),
      ),
    );

    const loaded = await store.load();
    assert.equal(loaded.audit.length, 12);
    assert.equal(loaded.revision, 12);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Interrupted writes preserve the prior document", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orch-state-int-"));
  try {
    const filePath = path.join(dir, "state.json");
    const store = new StateStore({ filePath });

    await store.upsertCooldown({
      scope: "provider",
      key: "alpha",
      startedAt: "2026-06-01T12:00:00.000Z",
      expiresAt: "2026-06-01T12:30:00.000Z",
      reason: "rate-limit",
    });

    await assert.rejects(
      store.mutate(() => {
        throw new Error("Simulated failure before commit");
      }),
      /Simulated failure/,
    );

    const after = await store.load();
    assert.equal(after.cooldowns.length, 1);
    assert.equal(after.cooldowns[0].key, "alpha");
    assert.equal(after.revision, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Corrupt state is preserved for recovery and never overwritten", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orch-state-corrupt-"));
  try {
    const filePath = path.join(dir, "state.json");
    const corruptRaw = "{ not valid json !!!";
    await fs.writeFile(filePath, corruptRaw, "utf8");

    const store = new StateStore({ filePath });

    await assert.rejects(store.load(), (err: unknown) => {
      return err instanceof StateStoreError && err.code === "corrupt-state";
    });
    assert.ok(store.getWarning());

    // Attempting to mutate must refuse to overwrite the corrupt file
    await assert.rejects(
      store.upsertCooldown({
        scope: "provider",
        key: "alpha",
        startedAt: "2026-06-01T12:00:00.000Z",
        expiresAt: "2026-06-01T12:30:00.000Z",
        reason: "manual",
      }),
      (err: unknown) =>
        err instanceof StateStoreError && err.code === "corrupt-state",
    );

    const rawOnDisk = await fs.readFile(filePath, "utf8");
    assert.equal(rawOnDisk, corruptRaw);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Unknown schema versions are rejected safely without overwriting", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orch-state-ver-"));
  try {
    const filePath = path.join(dir, "state.json");
    const futurePayload = JSON.stringify({
      version: 99,
      revision: 3,
      updatedAt: "2026-06-01T12:00:00.000Z",
      cooldowns: [],
      audit: [],
      councils: [],
      cleanupQueue: [],
    });
    await fs.writeFile(filePath, futurePayload, "utf8");

    const store = new StateStore({ filePath });

    await assert.rejects(store.load(), (err: unknown) => {
      return err instanceof StateStoreError && err.code === "unknown-version";
    });
    assert.ok(store.getWarning());

    const rawOnDisk = await fs.readFile(filePath, "utf8");
    assert.equal(rawOnDisk, futurePayload);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
