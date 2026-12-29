import type { AncestryRelation } from "../../shared/rpc";
import type {
  CapsuleManifest,
  Digest,
  HostId,
  RevisionRecord,
  SyncBadgeStatus,
  UUID,
} from "../../shared/schemas";
import { verifyManifest } from "../security/signatures";
import type { SnapshotStore } from "./store";

export type TrustedSigningKeys = Readonly<Record<string, string | null | undefined>>;

export interface AncestryClassification {
  relation: AncestryRelation;
  badgeStatus: SyncBadgeStatus;
  commonAncestor: Digest | null;
  detail: string;
}

export interface SessionHostClassification {
  manifest: CapsuleManifest;
  relation: AncestryRelation;
  isFrontier: boolean;
}

export interface SessionAncestryClassification extends AncestryClassification {
  primary: CapsuleManifest | null;
  topPeer: CapsuleManifest | null;
  hostResults: Map<HostId, SessionHostClassification>;
  divergedHosts: HostId[];
}

const MAX_ANCESTRY_WALK = 256;

export class RevisionAncestryTracker {
  private readonly cache = new Map<string, RevisionRecord>();
  private readonly acceptedHeads = new Map<string, { rev: Digest; generation: number }>();

  private cacheKey(sessionId: UUID, rev: Digest): string {
    return `${sessionId}:${rev}`;
  }

  private acceptedKey(hostId: HostId, sessionId: UUID): string {
    return `${hostId}:${sessionId}`;
  }

  recordAcceptedHead(manifest: CapsuleManifest): void {
    const key = this.acceptedKey(manifest.sourceHost, manifest.sessionId);
    const prev = this.acceptedHeads.get(key);
    if (!prev || manifest.generation >= prev.generation) {
      this.acceptedHeads.set(key, { rev: manifest.rev, generation: manifest.generation });
    }
    this.cache.set(this.cacheKey(manifest.sessionId, manifest.rev), manifest);
  }

  /** Newest generation accepted from any other host; 0 when no peer has published the session. */
  getNewestPeerGeneration(localHost: HostId, sessionId: UUID): number {
    let newest = 0;
    for (const [key, head] of this.acceptedHeads) {
      if (key.endsWith(`:${sessionId}`) && key !== this.acceptedKey(localHost, sessionId)) {
        newest = Math.max(newest, head.generation);
      }
    }
    return newest;
  }

  loadAcceptedHeads(
    heads: Record<string, { rev: Digest; generation: number }>,
  ): void {
    for (const [key, value] of Object.entries(heads)) {
      const prev = this.acceptedHeads.get(key);
      if (!prev || value.generation >= prev.generation) {
        this.acceptedHeads.set(key, { rev: value.rev, generation: value.generation });
      }
    }
  }

  exportAcceptedHeads(): Record<string, { rev: Digest; generation: number }> {
    const out: Record<string, { rev: Digest; generation: number }> = {};
    for (const [key, val] of this.acceptedHeads) {
      out[key] = { rev: val.rev, generation: val.generation };
    }
    return out;
  }

  /**
   * Returns true iff `ancestor.rev` is a strict signed ancestor of `descendant` (via verified revision chain).
   */
  async isStrictAncestor(
    store: SnapshotStore,
    trustedKeys: TrustedSigningKeys,
    ancestor: CapsuleManifest,
    descendant: CapsuleManifest,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (ancestor.sessionId !== descendant.sessionId) return false;
    if (ancestor.rev === descendant.rev) return false;
    const walk = await this.collectAncestors(store, trustedKeys, descendant, signal);
    if (!walk.ok) return false;
    return walk.ancestors.has(ancestor.rev);
  }

  seedRevision(record: RevisionRecord): void {
    this.cache.set(this.cacheKey(record.sessionId, record.rev), record);
  }

  private async fetchVerifiedRevision(
    store: SnapshotStore,
    trustedKeys: TrustedSigningKeys,
    sessionId: UUID,
    rev: Digest,
    signal?: AbortSignal,
  ): Promise<
    | { ok: true; record: RevisionRecord }
    | { ok: false; reason: "MISSING" | "UNTRUSTED" | "INVALID" }
  > {
    const cached = this.cache.get(this.cacheKey(sessionId, rev));
    if (cached) {
      const check = verifyManifest(cached, trustedKeys[cached.sourceHost]);
      return check.ok ? { ok: true, record: cached } : { ok: false, reason: "UNTRUSTED" };
    }

    const fetched = await store.getRevision(sessionId, rev, signal);
    if (!fetched) return { ok: false, reason: "MISSING" };
    const check = verifyManifest(fetched, trustedKeys[fetched.sourceHost]);
    if (!check.ok) {
      return {
        ok: false,
        reason: check.reason === "UNTRUSTED_SIGNER" || check.reason === "BAD_SIGNATURE" ? "UNTRUSTED" : "INVALID",
      };
    }
    this.cache.set(this.cacheKey(sessionId, rev), fetched);
    return { ok: true, record: fetched };
  }

  /**
   * Walks signed parent revisions from `head` and checks generation invariants and cycles.
   */
  private async collectAncestors(
    store: SnapshotStore,
    trustedKeys: TrustedSigningKeys,
    head: CapsuleManifest,
    signal?: AbortSignal,
  ): Promise<
    | { ok: true; ancestors: Set<Digest>; chain: Digest[]; complete: boolean }
    | { ok: false; reason: "UNTRUSTED" | "CYCLE_OR_CORRUPT" | "MISSING_ANCESTOR" }
  > {
    const headVerify = verifyManifest(head, trustedKeys[head.sourceHost]);
    if (!headVerify.ok) {
      return { ok: false, reason: "UNTRUSTED" };
    }
    this.cache.set(this.cacheKey(head.sessionId, head.rev), head);

    const ancestors = new Set<Digest>([head.rev]);
    const chain: Digest[] = [head.rev];
    let current = head;

    for (let step = 0; step < MAX_ANCESTRY_WALK; step += 1) {
      if (current.parentRev === null) {
        if (current.generation !== 1) {
          return { ok: false, reason: "CYCLE_OR_CORRUPT" };
        }
        return { ok: true, ancestors, chain, complete: true };
      }

      if (ancestors.has(current.parentRev)) {
        return { ok: false, reason: "CYCLE_OR_CORRUPT" };
      }

      const parentRes = await this.fetchVerifiedRevision(
        store,
        trustedKeys,
        head.sessionId,
        current.parentRev,
        signal,
      );
      if (!parentRes.ok) {
        if (parentRes.reason === "UNTRUSTED") return { ok: false, reason: "UNTRUSTED" };
        if (parentRes.reason === "MISSING") return { ok: false, reason: "MISSING_ANCESTOR" };
        return { ok: false, reason: "CYCLE_OR_CORRUPT" };
      }

      const parent = parentRes.record;
      if (parent.sessionId !== head.sessionId || parent.generation !== current.generation - 1) {
        return { ok: false, reason: "CYCLE_OR_CORRUPT" };
      }

      ancestors.add(parent.rev);
      chain.push(parent.rev);
      current = parent;
    }

    return { ok: true, ancestors, chain, complete: false };
  }

  /**
   * Checks whether a manifest represents an illegal rollback relative to a previously accepted head.
   */
  isRollback(manifest: CapsuleManifest): boolean {
    const prev = this.acceptedHeads.get(this.acceptedKey(manifest.sourceHost, manifest.sessionId));
    if (!prev) return false;
    if (manifest.rev === prev.rev) return false;
    return manifest.generation < prev.generation;
  }

  /**
   * Classifies the ancestry relationship between `localManifest` and `peerManifest`
   * strictly via signed immutable revision records (never timestamps or generations alone).
   */
  async classify(
    store: SnapshotStore,
    trustedKeys: TrustedSigningKeys,
    localManifest: CapsuleManifest | null,
    peerManifest: CapsuleManifest | null,
    options?: { pendingLocal?: boolean; signal?: AbortSignal },
  ): Promise<AncestryClassification> {
    const pendingLocal = options?.pendingLocal ?? false;

    const toCodeBadge = (manifest: CapsuleManifest, fallback: SyncBadgeStatus): SyncBadgeStatus => {
      if (pendingLocal) return "pending_upload";
      if (manifest.codeStatus === "blocked") return "blocked";
      if (manifest.codeStatus === "filtered") return "filtered";
      return fallback;
    };

    // Verify signatures before trusting any metadata (including generation for rollback checks).
    if (localManifest) {
      const verify = verifyManifest(localManifest, trustedKeys[localManifest.sourceHost]);
      if (!verify.ok) {
        return {
          relation: "untrusted",
          badgeStatus: "blocked",
          commonAncestor: null,
          detail: "Local manifest signature could not be verified.",
        };
      }
    }
    if (peerManifest) {
      const verify = verifyManifest(peerManifest, trustedKeys[peerManifest.sourceHost]);
      if (!verify.ok) {
        return {
          relation: "untrusted",
          badgeStatus: "blocked",
          commonAncestor: null,
          detail: "Peer manifest signature could not be verified.",
        };
      }
    }

    if (localManifest && this.isRollback(localManifest)) {
      return {
        relation: "rollback_blocked",
        badgeStatus: "blocked",
        commonAncestor: null,
        detail: "Local manifest regressed to an older generation than previously accepted.",
      };
    }
    if (peerManifest && this.isRollback(peerManifest)) {
      return {
        relation: "rollback_blocked",
        badgeStatus: "blocked",
        commonAncestor: null,
        detail: "Peer manifest regressed to an older generation than previously accepted.",
      };
    }

    if (localManifest && !peerManifest) {
      return {
        relation: "local_ahead",
        badgeStatus: toCodeBadge(localManifest, "synced"),
        commonAncestor: localManifest.rev,
        detail: "Local checkpoint only.",
      };
    }

    if (!localManifest && peerManifest) {
      return {
        relation: "peer_ahead",
        badgeStatus: toCodeBadge(peerManifest, "synced"),
        commonAncestor: peerManifest.rev,
        detail: "Newer peer checkpoint available.",
      };
    }

    if (!localManifest || !peerManifest) {
      return {
        relation: "ancestry_unknown",
        badgeStatus: "blocked",
        commonAncestor: null,
        detail: "No manifest available.",
      };
    }

    if (localManifest.rev === peerManifest.rev) {
      return {
        relation: "identical",
        badgeStatus: toCodeBadge(peerManifest, "synced"),
        commonAncestor: peerManifest.rev,
        detail: "Both hosts are at the same revision.",
      };
    }

    const [localWalk, peerWalk] = await Promise.all([
      this.collectAncestors(store, trustedKeys, localManifest, options?.signal),
      this.collectAncestors(store, trustedKeys, peerManifest, options?.signal),
    ]);

    if (!localWalk.ok) {
      if (localWalk.reason === "UNTRUSTED") {
        return {
          relation: "untrusted",
          badgeStatus: "blocked",
          commonAncestor: null,
          detail: "Local revision ancestry failed signature verification.",
        };
      }
      return {
        relation: "ancestry_unknown",
        badgeStatus: "blocked",
        commonAncestor: null,
        detail: "Local revision ancestry is incomplete or corrupted.",
      };
    }

    if (!peerWalk.ok) {
      if (peerWalk.reason === "UNTRUSTED") {
        return {
          relation: "untrusted",
          badgeStatus: "blocked",
          commonAncestor: null,
          detail: "Peer revision ancestry failed signature verification.",
        };
      }
      return {
        relation: "ancestry_unknown",
        badgeStatus: "blocked",
        commonAncestor: null,
        detail: "Peer revision ancestry is incomplete or corrupted.",
      };
    }

    if (peerWalk.ancestors.has(localManifest.rev)) {
      return {
        relation: "peer_ahead",
        badgeStatus: toCodeBadge(peerManifest, "synced"),
        commonAncestor: localManifest.rev,
        detail: "Peer revision descends cleanly from local head.",
      };
    }

    if (localWalk.ancestors.has(peerManifest.rev)) {
      return {
        relation: "local_ahead",
        badgeStatus: toCodeBadge(localManifest, "synced"),
        commonAncestor: peerManifest.rev,
        detail: "Local revision descends cleanly from peer head.",
      };
    }

    // Find common ancestor if any.
    let commonAncestor: Digest | null = null;
    for (const rev of localWalk.chain) {
      if (peerWalk.ancestors.has(rev)) {
        commonAncestor = rev;
        break;
      }
    }

    return {
      relation: "diverged",
      badgeStatus: "diverged",
      commonAncestor,
      detail: "Both hosts continued independently; choose which revision to resume or fork.",
    };
  }

  /**
   * Classifies a session across any number of hosts (1, 2, 3, or N computers)
   * strictly via signed immutable revision records.
   */
  async classifySession(
    store: SnapshotStore,
    trustedKeys: TrustedSigningKeys,
    localHost: HostId,
    manifestsByHost: ReadonlyMap<HostId, CapsuleManifest>,
    options?: { pendingLocal?: boolean; signal?: AbortSignal },
  ): Promise<SessionAncestryClassification> {
    const pendingLocal = options?.pendingLocal ?? false;
    const hostResults = new Map<HostId, SessionHostClassification>();

    const toCodeBadge = (manifest: CapsuleManifest, fallback: SyncBadgeStatus): SyncBadgeStatus => {
      if (pendingLocal) return "pending_upload";
      if (manifest.codeStatus === "blocked") return "blocked";
      if (manifest.codeStatus === "filtered") return "filtered";
      return fallback;
    };

    const pickLatest = (manifests: CapsuleManifest[]): CapsuleManifest | null => {
      if (manifests.length === 0) return null;
      return [...manifests].sort((a, b) => {
        const diff = Date.parse(b.capturedAt) - Date.parse(a.capturedAt);
        if (diff !== 0) return diff;
        return a.sourceHost.localeCompare(b.sourceHost);
      })[0];
    };

    const allEntries = [...manifestsByHost.entries()];
    if (allEntries.length === 0) {
      return {
        relation: "ancestry_unknown",
        badgeStatus: "blocked",
        commonAncestor: null,
        detail: "No manifest available.",
        primary: null,
        topPeer: null,
        hostResults,
        divergedHosts: [],
      };
    }

    const localManifest = manifestsByHost.get(localHost) ?? null;
    const peerManifests = allEntries
      .filter(([host]) => host !== localHost)
      .map(([, manifest]) => manifest);
    const latestPeer = pickLatest(peerManifests);

    // 1. Verify signatures for every host manifest before trusting metadata.
    let hasUntrusted = false;
    let hasRollback = false;
    for (const [hostId, manifest] of allEntries) {
      const verify = verifyManifest(manifest, trustedKeys[manifest.sourceHost]);
      if (!verify.ok) {
        hasUntrusted = true;
        hostResults.set(hostId, { manifest, relation: "untrusted", isFrontier: false });
      } else if (this.isRollback(manifest)) {
        hasRollback = true;
        hostResults.set(hostId, { manifest, relation: "rollback_blocked", isFrontier: false });
      }
    }

    if (hasUntrusted) {
      for (const [hostId, manifest] of allEntries) {
        if (!hostResults.has(hostId)) {
          hostResults.set(hostId, { manifest, relation: "untrusted", isFrontier: false });
        }
      }
      return {
        relation: "untrusted",
        badgeStatus: "blocked",
        commonAncestor: null,
        detail: "One or more host manifests failed signature verification.",
        primary: localManifest ?? latestPeer,
        topPeer: latestPeer,
        hostResults,
        divergedHosts: [],
      };
    }

    if (hasRollback) {
      for (const [hostId, manifest] of allEntries) {
        if (!hostResults.has(hostId)) {
          hostResults.set(hostId, { manifest, relation: "rollback_blocked", isFrontier: false });
        }
      }
      return {
        relation: "rollback_blocked",
        badgeStatus: "blocked",
        commonAncestor: null,
        detail: "A host manifest regressed to an older generation than previously accepted.",
        primary: localManifest ?? latestPeer,
        topPeer: latestPeer,
        hostResults,
        divergedHosts: [],
      };
    }

    // 2. Fast path when all present hosts point to the exact same revision (including single-host sessions).
    const uniqueByRev = new Map<Digest, CapsuleManifest>();
    for (const [, manifest] of allEntries) {
      if (!uniqueByRev.has(manifest.rev)) {
        uniqueByRev.set(manifest.rev, manifest);
      }
    }

    if (uniqueByRev.size === 1) {
      if (localManifest && peerManifests.length === 0) {
        hostResults.set(localHost, {
          manifest: localManifest,
          relation: "local_ahead",
          isFrontier: true,
        });
        return {
          relation: "local_ahead",
          badgeStatus: toCodeBadge(localManifest, "synced"),
          commonAncestor: localManifest.rev,
          detail: "Local checkpoint only.",
          primary: localManifest,
          topPeer: null,
          hostResults,
          divergedHosts: [],
        };
      }

      if (!localManifest && latestPeer) {
        for (const [hostId, manifest] of allEntries) {
          hostResults.set(hostId, { manifest, relation: "peer_ahead", isFrontier: true });
        }
        return {
          relation: "peer_ahead",
          badgeStatus: toCodeBadge(latestPeer, "synced"),
          commonAncestor: latestPeer.rev,
          detail: "Newer peer checkpoint available.",
          primary: latestPeer,
          topPeer: latestPeer,
          hostResults,
          divergedHosts: [],
        };
      }

      const primary = localManifest ?? latestPeer!;
      for (const [hostId, manifest] of allEntries) {
        hostResults.set(hostId, { manifest, relation: "identical", isFrontier: true });
      }
      return {
        relation: "identical",
        badgeStatus: toCodeBadge(primary, "synced"),
        commonAncestor: primary.rev,
        detail: "All hosts are at the same revision.",
        primary,
        topPeer: latestPeer,
        hostResults,
        divergedHosts: [],
      };
    }

    // 3. Multiple distinct revisions exist: walk signed ancestry chains for each unique revision.
    const walks = new Map<Digest, { ancestors: Set<Digest>; chain: Digest[] }>();
    const walkEntries = await Promise.all(
      [...uniqueByRev.entries()].map(async ([rev, manifest]) => ({
        rev,
        walk: await this.collectAncestors(store, trustedKeys, manifest, options?.signal),
      })),
    );

    for (const { rev, walk } of walkEntries) {
      if (!walk.ok) {
        const errRelation: AncestryRelation =
          walk.reason === "UNTRUSTED" ? "untrusted" : "ancestry_unknown";
        for (const [hostId, manifest] of allEntries) {
          hostResults.set(hostId, { manifest, relation: errRelation, isFrontier: false });
        }
        return {
          relation: errRelation,
          badgeStatus: "blocked",
          commonAncestor: null,
          detail:
            walk.reason === "UNTRUSTED"
              ? "Revision ancestry failed signature verification."
              : "Revision ancestry is incomplete or corrupted.",
          primary: localManifest ?? latestPeer,
          topPeer: latestPeer,
          hostResults,
          divergedHosts: [],
        };
      }
      walks.set(rev, { ancestors: walk.ancestors, chain: walk.chain });
    }

    // 4. Identify maximal (frontier) revisions that are not strict ancestors of any other revision.
    const uniqueRevs = [...uniqueByRev.keys()];
    const frontierRevs = uniqueRevs.filter(
      (rev) => !uniqueRevs.some((other) => other !== rev && walks.get(other)!.ancestors.has(rev)),
    );
    const frontierSet = new Set<Digest>(frontierRevs);

    // 5. Diverged if more than one incomparable frontier revision exists.
    if (frontierRevs.length > 1) {
      const frontierManifests = allEntries
        .filter(([, m]) => frontierSet.has(m.rev))
        .map(([, m]) => m);
      const divergedHosts = [...new Set(frontierManifests.map((m) => m.sourceHost))].sort();
      const primary =
        (localManifest && frontierSet.has(localManifest.rev) ? localManifest : null) ??
        pickLatest(frontierManifests)!;
      const topPeer =
        pickLatest(frontierManifests.filter((m) => m.sourceHost !== localHost)) ?? latestPeer;

      let commonAncestor: Digest | null = null;
      const firstChain = walks.get(frontierRevs[0])!.chain;
      for (const rev of firstChain) {
        if (frontierRevs.every((fr) => walks.get(fr)!.ancestors.has(rev))) {
          commonAncestor = rev;
          break;
        }
      }

      for (const [hostId, manifest] of allEntries) {
        const isFrontier = frontierSet.has(manifest.rev);
        let hostRel: AncestryRelation = isFrontier
          ? "diverged"
          : localManifest
            ? "local_ahead"
            : "peer_ahead";
        if (!isFrontier && localManifest) {
          if (manifest.rev === localManifest.rev) {
            hostRel = "identical";
          } else if (walks.get(localManifest.rev)?.ancestors.has(manifest.rev)) {
            hostRel = "local_ahead";
          } else {
            hostRel = "peer_ahead";
          }
        }
        hostResults.set(hostId, { manifest, relation: hostRel, isFrontier });
      }

      return {
        relation: "diverged",
        badgeStatus: "diverged",
        commonAncestor,
        detail: "Multiple hosts continued independently; choose which revision to resume or fork.",
        primary,
        topPeer,
        hostResults,
        divergedHosts,
      };
    }

    // 6. Exactly one frontier revision: all hosts form a clean linear history culminating at topRev.
    const topRev = frontierRevs[0];
    if (localManifest && localManifest.rev === topRev) {
      for (const [hostId, manifest] of allEntries) {
        hostResults.set(hostId, {
          manifest,
          relation: manifest.rev === topRev ? "identical" : "local_ahead",
          isFrontier: manifest.rev === topRev,
        });
      }
      return {
        relation: "local_ahead",
        badgeStatus: toCodeBadge(localManifest, "synced"),
        commonAncestor: latestPeer?.rev ?? localManifest.rev,
        detail: "Local revision descends cleanly from peer heads.",
        primary: localManifest,
        topPeer: latestPeer,
        hostResults,
        divergedHosts: [],
      };
    }

    const topPeerManifests = peerManifests.filter((m) => m.rev === topRev);
    const primary = pickLatest(topPeerManifests) ?? latestPeer!;
    for (const [hostId, manifest] of allEntries) {
      let hostRel: AncestryRelation;
      if (localManifest && manifest.rev === localManifest.rev) {
        hostRel = "identical";
      } else if (localManifest && walks.get(localManifest.rev)?.ancestors.has(manifest.rev)) {
        hostRel = "local_ahead";
      } else {
        hostRel = "peer_ahead";
      }
      hostResults.set(hostId, {
        manifest,
        relation: hostRel,
        isFrontier: manifest.rev === topRev,
      });
    }

    return {
      relation: "peer_ahead",
      badgeStatus: toCodeBadge(primary, "synced"),
      commonAncestor: localManifest ? localManifest.rev : primary.rev,
      detail: "Peer revision descends cleanly from local head.",
      primary,
      topPeer: primary,
      hostResults,
      divergedHosts: [],
    };
  }
}
