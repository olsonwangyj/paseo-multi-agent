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
import type { StateStore } from "../state-store";
import {
  recordSanitizedAudit,
  sendSanitizedGuardNotification,
} from "./audit";

export const GUARDRAIL_DENY_MESSAGE =
  "This action violates an enabled guardrail.";

export interface PermissionMatch {
  rule: GuardRuleName;
  reasonCode: GuardReasonCode;
  mode: "audit-only" | "deny";
}

interface PendingDenialRecord {
  auditEntryId: string;
  rule: GuardRuleName;
  notify: boolean;
}

export class PermissionGuardCoordinator {
  private readonly store: StateStore;
  private readonly notifications: PluginNotifications;
  private readonly now: () => number;
  private readonly onAuditChanged?: () => void;

  private readonly seenRequests = new Set<string>();
  private readonly pendingDenials = new Map<string, PendingDenialRecord>();

  constructor(deps: {
    store: StateStore;
    notifications: PluginNotifications;
    now?: () => number;
    onAuditChanged?: () => void;
  }) {
    this.store = deps.store;
    this.notifications = deps.notifications;
    this.now = deps.now ?? (() => Date.now());
    this.onAuditChanged = deps.onAuditChanged;
  }

  private requestKey(agentId: string, requestId: string): string {
    return `${agentId}:${requestId}`;
  }

  async handlePermissionBefore(
    agent: PluginHookAgent,
    request: AgentPermissionRequest,
    match: PermissionMatch,
    settings: OrchestratorSettings,
    paseo: PaseoApi,
  ): Promise<void> {
    const key = this.requestKey(agent.id, request.id);
    if (this.seenRequests.has(key)) {
      return;
    }
    this.seenRequests.add(key);
    // Keep bounded dedupe set
    if (this.seenRequests.size > 2000) {
      const oldest = this.seenRequests.values().next().value;
      if (oldest) this.seenRequests.delete(oldest);
    }

    if (match.mode === "audit-only") {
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
      });
    }

    this.onAuditChanged?.();
  }

  async handlePermissionAfter(
    agent: PluginHookAgent,
    requestId: string,
    resolution: AgentPermissionResponse,
  ): Promise<void> {
    const key = this.requestKey(agent.id, requestId);
    const pending = this.pendingDenials.get(key);
    if (!pending) return;
    this.pendingDenials.delete(key);

    const outcome =
      resolution.behavior === "deny"
        ? ("denial-confirmed" as const)
        : ("allowed-before-denial" as const);

    await this.store.updateAuditOutcome(pending.auditEntryId, outcome);
    this.onAuditChanged?.();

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
