import type { PaseoApi } from "@getpaseo/client";
import type {
  PluginHookAgent,
  PluginNotifications,
} from "@getpaseo/plugin/server";
import type {
  AgentPermissionRequest,
  AgentPermissionResponse,
} from "@getpaseo/protocol/agent-types";
import type { GuardReasonCode, GuardRuleName } from "../../shared/guardrails";
import type { OrchestratorSettings } from "../../shared/settings";
import { StateStoreError, type StateStore } from "../state-store";
import {
  recordSanitizedAudit,
  sendSanitizedGuardNotification,
} from "./audit";

export const GUARDRAIL_DENY_MESSAGE =
  "This action violates an enabled guardrail.";

const DEFAULT_PENDING_DENIAL_TTL_MS = 5 * 60_000;
const MAX_PENDING_DENIALS = 200;

export interface PermissionMatch {
  rule: GuardRuleName;
  reasonCode: GuardReasonCode;
  mode: "audit-only" | "deny";
}

interface PendingDenialRecord {
  auditEntryId: string;
  rule: GuardRuleName;
  notify: boolean;
  createdAtMs: number;
}

export class PermissionGuardCoordinator {
  private readonly store: StateStore;
  private readonly notifications: PluginNotifications;
  private readonly now: () => number;
  private readonly pendingDenialTtlMs: number;
  private readonly onAuditChanged?: () => void;

  private readonly seenRequests = new Set<string>();
  private readonly pendingDenials = new Map<string, PendingDenialRecord>();

  constructor(deps: {
    store: StateStore;
    notifications: PluginNotifications;
    now?: () => number;
    pendingDenialTtlMs?: number;
    onAuditChanged?: () => void;
  }) {
    this.store = deps.store;
    this.notifications = deps.notifications;
    this.now = deps.now ?? (() => Date.now());
    this.pendingDenialTtlMs =
      deps.pendingDenialTtlMs ?? DEFAULT_PENDING_DENIAL_TTL_MS;
    this.onAuditChanged = deps.onAuditChanged;
  }

  getPendingDenialCount(): number {
    return this.pendingDenials.size;
  }

  private requestKey(agentId: string, requestId: string): string {
    return `${agentId}:${requestId}`;
  }

  async evictStalePendingDenials(): Promise<number> {
    const nowMs = this.now();
    const expired: Array<[string, PendingDenialRecord]> = [];

    for (const [key, rec] of this.pendingDenials.entries()) {
      if (nowMs - rec.createdAtMs >= this.pendingDenialTtlMs) {
        expired.push([key, rec]);
      }
    }

    // Also enforce bounded map size
    while (this.pendingDenials.size - expired.length > MAX_PENDING_DENIALS) {
      const oldest = this.pendingDenials.entries().next().value;
      if (!oldest) break;
      if (!expired.some(([k]) => k === oldest[0])) {
        expired.push(oldest);
      } else {
        break;
      }
    }

    for (const [key, rec] of expired) {
      this.pendingDenials.delete(key);
      try {
        await this.store.updateAuditOutcome(rec.auditEntryId, "unconfirmed");
        this.onAuditChanged?.();
      } catch (err) {
        if (!(err instanceof StateStoreError)) {
          // Ignore non-fatal background reconciliation errors
        }
      }
    }

    return expired.length;
  }

  async handlePermissionBefore(
    agent: PluginHookAgent,
    request: AgentPermissionRequest,
    match: PermissionMatch,
    settings: OrchestratorSettings,
    paseo: PaseoApi,
  ): Promise<void> {
    await this.evictStalePendingDenials();

    const key = this.requestKey(agent.id, request.id);
    if (this.seenRequests.has(key)) {
      return;
    }
    this.seenRequests.add(key);
    if (this.seenRequests.size > 2000) {
      const oldest = this.seenRequests.values().next().value;
      if (oldest) this.seenRequests.delete(oldest);
    }

    if (match.mode === "audit-only") {
      try {
        await recordSanitizedAudit(
          this.store,
          {
            rule: match.rule,
            source: "permission",
            mode: "audit-only",
            outcome: "observed",
            reasonCode: match.reasonCode,
            agentId: agent.id,
            workspaceId: agent.workspaceId,
          },
          this.now(),
        );
        this.onAuditChanged?.();
      } catch (err) {
        if (!(err instanceof StateStoreError)) throw err;
      }
      return;
    }

    // Attempt asynchronous denial of the pending permission
    let outcome: "denial-sent" | "response-failed" = "denial-sent";
    try {
      await paseo.agents.ref(agent.id).respondToPermission({
        requestId: request.id,
        response: {
          behavior: "deny",
          message: GUARDRAIL_DENY_MESSAGE,
        },
      });
    } catch {
      outcome = "response-failed";
    }

    try {
      const entry = await recordSanitizedAudit(
        this.store,
        {
          rule: match.rule,
          source: "permission",
          mode: "deny",
          outcome,
          reasonCode: match.reasonCode,
          agentId: agent.id,
          workspaceId: agent.workspaceId,
        },
        this.now(),
      );

      if (outcome === "denial-sent") {
        this.pendingDenials.set(key, {
          auditEntryId: entry.id,
          rule: match.rule,
          notify: settings.guards.notify,
          createdAtMs: this.now(),
        });
      }

      this.onAuditChanged?.();
    } catch (err) {
      if (!(err instanceof StateStoreError)) throw err;
    }
  }

  async handlePermissionAfter(
    agent: PluginHookAgent,
    requestId: string,
    resolution: AgentPermissionResponse,
  ): Promise<void> {
    await this.evictStalePendingDenials();

    const key = this.requestKey(agent.id, requestId);
    const pending = this.pendingDenials.get(key);
    if (!pending) return;
    this.pendingDenials.delete(key);

    const outcome =
      resolution.behavior === "deny"
        ? ("denial-confirmed" as const)
        : ("allowed-before-denial" as const);

    try {
      await this.store.updateAuditOutcome(pending.auditEntryId, outcome);
      this.onAuditChanged?.();
    } catch (err) {
      if (!(err instanceof StateStoreError)) throw err;
    }

    // Notify ONLY after confirmed denial
    if (outcome === "denial-confirmed" && pending.notify) {
      await sendSanitizedGuardNotification(
        this.notifications,
        pending.rule,
        "denial-confirmed",
        `guard-${pending.rule}-${pending.auditEntryId}`,
      );
    }
  }
}
