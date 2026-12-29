import type { PaseoApi } from "@getpaseo/client";
import type { CapsuleState, HostId, Timestamp } from "../shared/schemas";

export const PEER_OFFLINE_GRACE_MS = 60_000;
export const UNREGISTERED_PEER_QUIESCENCE_MS = 10 * 60_000;
const DIRECTORY_TIMEOUT_MS = 5_000;

type HostDirectory = Awaited<ReturnType<PaseoApi["hosts"]["list"]>>;
type HostSummary = HostDirectory["hosts"][number];
type HostSubscription = ReturnType<PaseoApi["hosts"]["observe"]>;

export type TakeoverBlock =
  | "self"
  | "online"
  | "connecting"
  | "unreachable"
  | "grace_period"
  | "not_quiescent";
export type TakeoverVerdict = { allowed: true } | { allowed: false; reason: TakeoverBlock };

export interface PeerCapsuleHead {
  sourceHost: HostId;
  sourceServerId: string | null;
  state: CapsuleState;
  capturedAt: Timestamp;
}

export interface PeerPresenceOptions {
  /** Called when a peer has been cleanly offline for the whole grace period. */
  onPeerGone: () => void;
  graceMs?: number;
  /** Monotonic milliseconds. Wall-clock jumps after sleep must not expire the grace period. */
  monotonicNow?: () => number;
}

interface TrackedHost {
  summary: HostSummary;
  offlineSinceMs: number | null;
  timer: ReturnType<typeof setTimeout> | null;
  /** The grace period ran out while the daemon was mid-retry; report at the next clean offline. */
  reportWhenOffline: boolean;
}

/** A peer that is simply gone, as opposed to one the daemon cannot authenticate or talk to. */
function isCleanlyOffline(host: HostSummary): boolean {
  return host.status === "offline" && (!host.error || host.error.code === "host_offline");
}

/** Server IDs are published in manifests, which reject anything outside 1 to 256 characters. */
function normalizeServerId(serverId: string | null | undefined): string | null {
  const id = serverId?.trim() ?? "";
  return id.length >= 1 && id.length <= 256 ? id : null;
}

function sameLabel(a: string | null, b: string): boolean {
  return a !== null && a.trim().toLowerCase() === b.trim().toLowerCase();
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer!: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Tracks which paired Paseo hosts are reachable so a session is only taken over once its peer is
 * really gone. The daemon's `lastOnlineAt` is the time a connection was made, not lost, so
 * downtime is measured here from the first observed `offline`.
 */
export class PeerPresenceMonitor {
  private readonly graceMs: number;
  private readonly now: () => number;
  private readonly hosts = new Map<string, TrackedHost>();
  private subscription: HostSubscription | null = null;
  private unsubscribe: (() => void) | null = null;
  private selfServerId: string | null = null;
  /** Stays false on daemons without a host directory. */
  private directoryKnown = false;
  private disposed = false;

  constructor(private readonly options: PeerPresenceOptions) {
    this.graceMs = options.graceMs ?? PEER_OFFLINE_GRACE_MS;
    this.now = options.monotonicNow ?? (() => performance.now());
  }

  /** Starts the single host subscription; later calls reuse it. */
  attach(paseo: PaseoApi): void {
    if (this.disposed || this.subscription) return;
    try {
      const subscription = paseo.hosts.observe();
      this.subscription = subscription;
      subscription.ready.catch(() => this.dropSubscription(subscription));
      this.unsubscribe = subscription.subscribe({
        snapshot: (directory) => this.applyDirectory(directory),
        update: (message) => {
          if (message.type === "hosts.changed") this.applyDirectory(message.payload.directory);
        },
        error: () => this.dropSubscription(subscription),
      });
    } catch {
      // Older daemons have no host directory; every peer is then treated as unregistered.
      this.subscription = null;
    }
  }

  private dropSubscription(subscription: HostSubscription): void {
    if (this.subscription !== subscription) return;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.subscription = null;
    void subscription.release().catch(() => {});
  }

  /** Reads the directory once, which also covers daemons or moments without a live subscription. */
  async refresh(paseo: PaseoApi): Promise<void> {
    if (this.disposed) return;
    this.attach(paseo);
    try {
      this.applyDirectory(await withTimeout(paseo.hosts.list(), DIRECTORY_TIMEOUT_MS));
    } catch {
      // Keep the last known directory: a failed read is no evidence that a peer went away.
    }
  }

  async getSelfServerId(paseo: PaseoApi | undefined): Promise<string | null> {
    if (this.selfServerId === null && paseo) await this.refresh(paseo);
    return this.selfServerId;
  }

  private applyDirectory(directory: HostDirectory): void {
    if (this.disposed) return;
    this.directoryKnown = true;
    this.selfServerId = normalizeServerId(directory.self.serverId);
    const present = new Set<string>();
    for (const summary of directory.hosts) {
      present.add(summary.registrationId);
      this.applyHost({ ...summary, serverId: normalizeServerId(summary.serverId) });
    }
    for (const [id, host] of this.hosts) {
      if (present.has(id)) continue;
      if (host.timer) clearTimeout(host.timer);
      this.hosts.delete(id);
    }
  }

  private applyHost(summary: HostSummary): void {
    let host = this.hosts.get(summary.registrationId);
    if (!host) {
      host = { summary, offlineSinceMs: null, timer: null, reportWhenOffline: false };
      this.hosts.set(summary.registrationId, host);
    }
    host.summary = summary;

    // A daemon retrying a lost peer flaps offline -> connecting -> offline. `connecting` therefore
    // blocks takeover while it lasts but does not restart the clock.
    if (summary.status === "connecting") return;

    if (!isCleanlyOffline(summary)) {
      if (host.timer) clearTimeout(host.timer);
      host.timer = null;
      host.offlineSinceMs = null;
      host.reportWhenOffline = false;
      return;
    }
    if (host.offlineSinceMs === null) {
      host.offlineSinceMs = this.now();
      this.armGraceTimer(host, this.graceMs);
    } else if (host.reportWhenOffline) {
      host.reportWhenOffline = false;
      this.options.onPeerGone();
    }
  }

  private armGraceTimer(host: TrackedHost, delayMs: number): void {
    host.timer = setTimeout(() => {
      host.timer = null;
      const remaining = this.remainingGrace(host);
      if (remaining === null) return;
      if (remaining > 0) {
        this.armGraceTimer(host, remaining);
      } else if (isCleanlyOffline(host.summary)) {
        this.options.onPeerGone();
      } else {
        host.reportWhenOffline = true;
      }
    }, Math.ceil(delayMs));
    host.timer.unref?.();
  }

  private remainingGrace(host: TrackedHost): number | null {
    if (host.offlineSinceMs === null) return null;
    return Math.max(0, this.graceMs - (this.now() - host.offlineSinceMs));
  }

  private matchHosts(head: PeerCapsuleHead): TrackedHost[] {
    const others = [...this.hosts.values()].filter(
      ({ summary }) => summary.serverId === null || summary.serverId !== this.selfServerId,
    );
    const { sourceServerId } = head;
    const byId = sourceServerId
      ? others.filter(({ summary }) => summary.serverId === sourceServerId)
      : [];
    // Two known, different server IDs are different machines even when their labels agree.
    const matches =
      byId.length > 0
        ? byId
        : others.filter(
            ({ summary }) =>
              (!sourceServerId || summary.serverId === null) &&
              sameLabel(summary.label, head.sourceHost),
          );
    const primary = matches.filter(({ summary }) => summary.error?.code !== "duplicate_host");
    return primary.length > 0 ? primary : matches;
  }

  /** Decides whether this host may continue a peer's session without asking the user. */
  evaluate(head: PeerCapsuleHead, wallNowMs: number): TakeoverVerdict {
    if (head.sourceServerId && head.sourceServerId === this.selfServerId) {
      return { allowed: false, reason: "self" };
    }
    const registered = this.directoryKnown
      ? this.matchHosts(head).filter(({ summary }) => summary.status !== "disabled")
      : [];

    if (registered.length === 0) {
      // Only the app may know this peer, so its liveness is judged from the capsule itself.
      const quiet =
        wallNowMs - Date.parse(head.capturedAt) >= UNREGISTERED_PEER_QUIESCENCE_MS;
      return head.state === "closed" || quiet
        ? { allowed: true }
        : { allowed: false, reason: "not_quiescent" };
    }

    if (registered.some(({ summary }) => summary.status === "online")) {
      return { allowed: false, reason: "online" };
    }
    const connecting = registered.filter(({ summary }) => summary.status === "connecting");
    if (connecting.length > 0) {
      for (const host of connecting) {
        if (this.remainingGrace(host) === 0) host.reportWhenOffline = true;
      }
      return { allowed: false, reason: "connecting" };
    }
    if (registered.some(({ summary }) => !isCleanlyOffline(summary))) {
      return { allowed: false, reason: "unreachable" };
    }
    return registered.every((host) => this.remainingGrace(host) === 0)
      ? { allowed: true }
      : { allowed: false, reason: "grace_period" };
  }

  dispose(): void {
    this.disposed = true;
    if (this.subscription) this.dropSubscription(this.subscription);
    for (const host of this.hosts.values()) {
      if (host.timer) clearTimeout(host.timer);
    }
    this.hosts.clear();
  }
}
