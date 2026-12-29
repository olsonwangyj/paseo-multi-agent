import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { PeerPresenceMonitor, type PeerCapsuleHead } from "../server/peer-presence";
import { FakeDaemon, sessionOf, settle, TestCluster, waitFor, type TestHost } from "./helpers";

const WALL_NOW = Date.parse("2026-12-01T12:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(WALL_NOW - minutes * 60_000).toISOString();

describe("PeerPresenceMonitor", () => {
  let clock: number;
  let gone: number;
  let daemon: FakeDaemon;
  let monitor: PeerPresenceMonitor;

  const head = (partial: Partial<PeerCapsuleHead> = {}): PeerCapsuleHead => ({
    sourceHost: "laptop",
    sourceServerId: "srv-peer",
    state: "completed",
    capturedAt: minutesAgo(1),
    ...partial,
  });
  const verdict = (partial?: Partial<PeerCapsuleHead>) => {
    const result = monitor.evaluate(head(partial), WALL_NOW);
    return result.allowed ? "allowed" : result.reason;
  };

  beforeEach(() => {
    clock = 5_000;
    gone = 0;
    daemon = new FakeDaemon("srv-self");
    monitor = new PeerPresenceMonitor({
      onPeerGone: () => (gone += 1),
      monotonicNow: () => clock,
    });
  });
  afterEach(() => monitor.dispose());

  it("allows takeover only after 60 s of locally observed downtime", () => {
    daemon.setHost("srv-peer", "Laptop", "online");
    monitor.attach(daemon.api);
    assert.equal(verdict(), "online");

    // `lastOnlineAt` in the fake directory is years old and must not count as downtime.
    daemon.setHost("srv-peer", "Laptop", "offline", "host_offline");
    assert.equal(verdict(), "grace_period");
    clock += 59_999;
    assert.equal(verdict(), "grace_period");
    clock += 1;
    assert.equal(verdict(), "allowed");

    daemon.setHost("srv-peer", "Laptop", "online");
    assert.equal(verdict(), "online");
    daemon.setHost("srv-peer", "Laptop", "offline");
    assert.equal(verdict(), "grace_period", "a reconnect restarts the clock");
  });

  it("blocks while connecting without letting reconnect attempts restart the clock", () => {
    daemon.setHost("srv-peer", "Laptop", "offline");
    monitor.attach(daemon.api);
    clock += 40_000;
    daemon.setHost("srv-peer", "Laptop", "connecting");
    assert.equal(verdict(), "connecting");
    clock += 40_000;
    assert.equal(verdict(), "connecting");
    assert.equal(gone, 0);
    daemon.setHost("srv-peer", "Laptop", "offline");
    assert.equal(verdict(), "allowed");
    assert.equal(gone, 1, "the expired grace period is reported once the retry has failed");
  });

  it("blocks on authentication and other errors for any length of time", () => {
    daemon.hostRows = [];
    monitor.attach(daemon.api);
    for (const [status, code] of [
      ["error", "auth_failed"],
      ["offline", "auth_failed"],
      ["error", "host_offline"],
    ]) {
      daemon.setHost("srv-peer", "Laptop", status, code);
      clock += 3_600_000;
      assert.equal(verdict(), "unreachable", `${status}/${code}`);
    }
  });

  it("matches by server ID first, then by label, and never matches this host", () => {
    daemon.setHost("srv-self", "laptop", "offline");
    daemon.setHost("srv-other", "laptop", "online");
    daemon.setHost("srv-peer", "Renamed", "offline");
    monitor.attach(daemon.api);
    assert.equal(verdict(), "grace_period", "matched by ID despite the different label");
    assert.equal(verdict({ sourceServerId: null, sourceHost: "LAPTOP" }), "online");
    assert.equal(verdict({ sourceServerId: "srv-self" }), "self");
    // A different known server that merely shares the label is another machine.
    assert.equal(verdict({ sourceServerId: "srv-unknown" }), "not_quiescent");
  });

  it("treats peers the daemon does not know by capsule state and age", () => {
    for (const setup of ["no directory", "empty directory", "disabled"]) {
      if (setup === "empty directory") daemon.hostRows = [];
      if (setup === "disabled") daemon.setHost("srv-peer", "laptop", "disabled");
      monitor.dispose();
      monitor = new PeerPresenceMonitor({ onPeerGone: () => {}, monotonicNow: () => clock });
      monitor.attach(daemon.api);
      assert.equal(verdict(), "not_quiescent", setup);
      assert.equal(verdict({ state: "closed" }), "allowed", setup);
      assert.equal(verdict({ capturedAt: minutesAgo(9.99) }), "not_quiescent", setup);
      assert.equal(verdict({ capturedAt: minutesAgo(10) }), "allowed", setup);
    }
  });

  it("keeps the last known directory when a refresh fails", async () => {
    daemon.setHost("srv-peer", "Laptop", "online");
    await monitor.refresh(daemon.api);
    daemon.hostRows = null;
    await monitor.refresh(daemon.api);
    assert.equal(verdict({ state: "closed" }), "online");
  });

  it("trims server IDs and ignores ones a manifest could not carry", async () => {
    for (const [raw, expected] of [
      ["  srv-self  ", "srv-self"],
      ["s".repeat(256), "s".repeat(256)],
      ["s".repeat(257), null],
      ["   ", null],
    ] as const) {
      const other = new FakeDaemon(raw);
      other.setHost(" srv-peer ", "Laptop", "online");
      monitor.dispose();
      monitor = new PeerPresenceMonitor({ onPeerGone: () => {}, monotonicNow: () => clock });
      assert.equal(await monitor.getSelfServerId(other.api), expected);
      assert.equal(verdict({ sourceHost: "renamed" }), "online", "peer IDs are trimmed too");
    }
  });

  it("reuses one subscription and releases it exactly once", async () => {
    daemon.setHost("srv-peer", "Laptop", "online");
    monitor.attach(daemon.api);
    monitor.attach(daemon.api);
    await monitor.refresh(daemon.api);
    assert.equal(daemon.observeCount, 1);
    monitor.dispose();
    monitor.dispose();
    monitor.attach(daemon.api);
    assert.deepEqual([daemon.observeCount, daemon.releaseCount], [1, 1]);
  });
});

describe("Auto-restore from peers", () => {
  let cluster: TestCluster;
  let a: TestHost;
  let b: TestHost;
  let sessionId: string;

  beforeEach(async () => {
    cluster = await TestCluster.create("a", "b");
    const cwd = join(cluster.root, "plain-dir");
    await mkdir(cwd);
    a = cluster.start("a");
    a.daemon.hostRows = [];
    const agent = a.daemon.addAgent({ cwd });
    a.daemon.turn(agent, "Port the parser", "ok");
    await waitFor(() => Boolean(agent.metadata["capsuleSync.sessionId"]), "session metadata");
    sessionId = sessionOf(agent);
    await cluster.published("a", sessionId, 1, "completed");
  });
  afterEach(() => cluster.dispose());

  it("waits for the peer to go offline, then restores on its own when the grace ends", async () => {
    b = cluster.start("b", { peerOfflineGraceMs: 300 });
    b.daemon.setHost("srv-a", "a", "online");
    b.runtime.startBackgroundDrain();
    await b.runtime.pollPeerCapsules();
    assert.equal(b.daemon.createCount, 0);

    b.daemon.setHost("srv-a", "a", "offline");
    await b.runtime.pollPeerCapsules();
    assert.equal(b.daemon.createCount, 0, "still within the grace period");
    await waitFor(() => b.daemon.createCount === 1, "the debounced restore");
    await b.runtime.pollPeerCapsules();
    await settle();
    assert.equal(b.daemon.createCount, 1, "each revision is restored once");
    assert.equal(sessionOf([...b.daemon.agents.values()][0]), sessionId);
  });

  it("holds one subscription for the runtime and releases it on dispose", async () => {
    const daemon = new FakeDaemon("srv-b");
    daemon.setHost("srv-a", "a", "online");
    b = cluster.start("b", { daemon });
    for (let i = 0; i < 3; i += 1) {
      b.runtime.attachPaseo(b.daemon.api);
      await b.runtime.pollPeerCapsules();
    }
    assert.equal(b.daemon.observeCount, 1);
    await b.runtime.dispose();
    assert.equal(b.daemon.releaseCount, 1);
  });

  it("restores from an unregistered peer only once its capsule is quiet", async () => {
    let skewMs = 0;
    b = cluster.start("b", { now: () => Date.now() + skewMs });
    b.daemon.hostRows = [];
    await b.runtime.pollPeerCapsules();
    assert.equal(b.daemon.createCount, 0);
    skewMs = 10 * 60_000;
    await b.runtime.pollPeerCapsules();
    assert.equal(b.daemon.createCount, 1);
  });

  it("never takes over a session while its local agent is mid-turn", async () => {
    b = cluster.start("b", { now: () => Date.now() + 10 * 60_000 });
    const { agent } = await cluster.resume(b, "a", sessionId);
    b.daemon.turn(agent, "Continue on b", "ok");
    const onB = await cluster.published("b", sessionId, 2, "completed");
    b.runtime.onTurnBefore(b.daemon.hook(agent), "long-turn", b.daemon.api);

    const back = await cluster.resume(a, "b", sessionId);
    a.daemon.turn(back.agent, "Continue on a", "ok");
    await cluster.published("a", sessionId, onB.generation + 1, "completed");
    await b.runtime.pollPeerCapsules();
    assert.equal(b.daemon.createCount, 1);
  });
});
