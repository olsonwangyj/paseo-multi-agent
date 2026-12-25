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

export interface TrustedSigningKeys {
  mac: string | null;
  rog: string | null;
}

export interface AncestryClassification {
  relation: AncestryRelation;
  badgeStatus: SyncBadgeStatus;
  commonAncestor: Digest | null;
  detail: string;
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
}
