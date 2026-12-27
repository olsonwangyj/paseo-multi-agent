import type { KitEvent, KitStatus } from "../shared/rpc";

export interface KitEventSubscriber {
  push: (event: KitEvent) => Promise<void>;
  signal: AbortSignal;
}

export class KitEventBus {
  private revision = 0;
  private readonly subscribers = new Set<KitEventSubscriber>();

  getRevision(): number {
    return this.revision;
  }

  getSubscriberCount(): number {
    return this.subscribers.size;
  }

  nextRevision(): number {
    this.revision += 1;
    return this.revision;
  }

  addSubscriber(
    subscriber: KitEventSubscriber,
    initialStatus: KitStatus,
  ): () => void {
    if (subscriber.signal.aborted) {
      return () => undefined;
    }

    this.subscribers.add(subscriber);

    const snapshotEvent: KitEvent = {
      type: "snapshot",
      revision: this.revision,
      status: initialStatus,
    };

    void subscriber.push(snapshotEvent).catch(() => {
      this.subscribers.delete(subscriber);
    });

    const onAbort = () => {
      this.subscribers.delete(subscriber);
    };
    subscriber.signal.addEventListener("abort", onAbort, { once: true });

    return () => {
      subscriber.signal.removeEventListener("abort", onAbort);
      this.subscribers.delete(subscriber);
    };
  }

  emitQuotaChanged(): void {
    this.broadcast({ type: "quota-changed", revision: this.nextRevision() });
  }

  emitCooldownChanged(): void {
    this.broadcast({ type: "cooldown-changed", revision: this.nextRevision() });
  }

  emitCouncilChanged(runId: string): void {
    this.broadcast({
      type: "council-changed",
      revision: this.nextRevision(),
      runId,
    });
  }

  emitAuditChanged(): void {
    this.broadcast({ type: "audit-changed", revision: this.nextRevision() });
  }

  emitCleanupChanged(): void {
    this.broadcast({ type: "cleanup-changed", revision: this.nextRevision() });
  }

  private broadcast(event: KitEvent): void {
    for (const sub of Array.from(this.subscribers)) {
      if (sub.signal.aborted) {
        this.subscribers.delete(sub);
        continue;
      }
      void sub.push(event).catch(() => {
        this.subscribers.delete(sub);
      });
    }
  }

  dispose(): void {
    this.subscribers.clear();
  }
}
