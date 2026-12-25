import { CapsuleSyncError } from "../../shared/errors";
import type { BlobKind, BlobRef, Digest } from "../../shared/schemas";
import { REDACTION_POLICY_VERSION } from "../security/redact";

export type CircuitState = "closed" | "open" | "half-open";

export interface CircuitBreakerConfig {
  maxDailyPuts: number;
  failureThreshold?: number;
  cooldownMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  now?: () => number;
  random?: () => number;
}

export interface BudgetSnapshot {
  utcDay: string;
  putsReserved: number;
}

export function currentUtcDay(nowMs: number = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Enforces daily PUT budgets (UTC day rollover), exponential backoff with jitter,
 * transient failure circuit breaking, and ciphertext deduplication keyed by
 * recipientId + blobKind + contentDigest + policyVersion.
 */
export class BillingCircuitBreaker {
  private maxDailyPuts: number;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly now: () => number;
  private readonly random: () => number;

  private utcDay: string;
  private putsReserved = 0;
  private consecutiveFailures = 0;
  private state: CircuitState = "closed";
  private openUntilMs = 0;
  private readonly dedupeMap = new Map<string, BlobRef>();

  constructor(config: CircuitBreakerConfig) {
    this.maxDailyPuts = config.maxDailyPuts;
    this.failureThreshold = config.failureThreshold ?? 5;
    this.cooldownMs = config.cooldownMs ?? 60_000;
    this.initialBackoffMs = config.initialBackoffMs ?? 2_000;
    this.maxBackoffMs = config.maxBackoffMs ?? 15 * 60_000;
    this.now = config.now ?? (() => Date.now());
    this.random = config.random ?? (() => Math.random());
    this.utcDay = currentUtcDay(this.now());
  }

  setMaxDailyPuts(limit: number): void {
    this.maxDailyPuts = Math.max(1, Math.floor(limit));
  }

  restoreBudget(snapshot: BudgetSnapshot): void {
    const today = currentUtcDay(this.now());
    if (snapshot.utcDay === today) {
      this.utcDay = today;
      this.putsReserved = Math.max(0, Math.floor(snapshot.putsReserved));
    } else {
      this.utcDay = today;
      this.putsReserved = 0;
    }
  }

  getBudgetSnapshot(): BudgetSnapshot {
    this.rolloverIfNeeded();
    return { utcDay: this.utcDay, putsReserved: this.putsReserved };
  }

  private rolloverIfNeeded(): void {
    const today = currentUtcDay(this.now());
    if (today !== this.utcDay) {
      this.utcDay = today;
      this.putsReserved = 0;
    }
  }

  getCircuitState(): CircuitState {
    if (this.state === "open" && this.now() >= this.openUntilMs) {
      this.state = "half-open";
    }
    return this.state;
  }

  /**
   * Reserves one PUT attempt BEFORE transmission. Counts both successful and failed attempts.
   */
  reservePut(): void {
    this.rolloverIfNeeded();
    const state = this.getCircuitState();
    if (state === "open") {
      throw new CapsuleSyncError(
        "CIRCUIT_OPEN",
        "Upload circuit breaker is open after repeated transient failures.",
        true,
      );
    }
    if (this.putsReserved >= this.maxDailyPuts) {
      throw new CapsuleSyncError(
        "BUDGET_EXHAUSTED",
        `Daily PUT budget (${this.maxDailyPuts}) exhausted; resumes after UTC midnight.`,
        true,
      );
    }
    this.putsReserved += 1;
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.state = "closed";
    this.openUntilMs = 0;
  }

  recordTransientFailure(): void {
    this.consecutiveFailures += 1;
    if (this.state === "half-open" || this.consecutiveFailures >= this.failureThreshold) {
      this.state = "open";
      this.openUntilMs = this.now() + this.cooldownMs;
    }
  }

  computeBackoffMs(attempt: number, retryAfterSec?: number): number {
    if (retryAfterSec !== undefined && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
      return Math.min(retryAfterSec * 1000, this.maxBackoffMs);
    }
    const exp = Math.min(this.initialBackoffMs * Math.pow(2, Math.max(0, attempt - 1)), this.maxBackoffMs);
    // Full jitter in [0.5 * exp, exp] so retries never bunch up or hit 0ms.
    return Math.max(250, Math.floor(exp * (0.5 + 0.5 * this.random())));
  }

  private dedupeKey(
    recipientId: Digest,
    kind: BlobKind,
    contentDigest: Digest,
    policyVersion: number = REDACTION_POLICY_VERSION,
  ): string {
    return `${recipientId}:${kind}:${contentDigest}:v${policyVersion}`;
  }

  lookupDedupe(
    recipientId: Digest,
    kind: BlobKind,
    contentDigest: Digest,
    policyVersion: number = REDACTION_POLICY_VERSION,
  ): BlobRef | null {
    return this.dedupeMap.get(this.dedupeKey(recipientId, kind, contentDigest, policyVersion)) ?? null;
  }

  rememberDedupe(
    recipientId: Digest,
    kind: BlobKind,
    contentDigest: Digest,
    ref: BlobRef,
    policyVersion: number = REDACTION_POLICY_VERSION,
  ): void {
    this.dedupeMap.set(this.dedupeKey(recipientId, kind, contentDigest, policyVersion), ref);
  }
}
