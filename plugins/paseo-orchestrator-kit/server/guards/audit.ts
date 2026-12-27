import crypto from "node:crypto";
import type {
  PluginNotifications,
  PluginNotificationSendResult,
} from "@getpaseo/plugin/server";
import {
  auditEntrySchema,
  type AuditEntry,
  type GuardOutcome,
  type GuardReasonCode,
  type GuardRuleName,
  type GuardSource,
} from "../../shared/guardrails";
import type { StateStore } from "../state-store";

const EPHEMERAL_REF_SALT = crypto.randomBytes(16).toString("hex");

export function toOpaqueRef(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  return crypto
    .createHmac("sha256", EPHEMERAL_REF_SALT)
    .update(value)
    .digest("hex")
    .slice(0, 12);
}

export interface RecordAuditParams {
  rule: GuardRuleName;
  source: GuardSource;
  mode: "audit-only" | "deny";
  outcome: GuardOutcome;
  reasonCode: GuardReasonCode;
  agentId?: string | null;
  workspaceId?: string | null;
}

export async function recordSanitizedAudit(
  store: StateStore,
  params: RecordAuditParams,
  nowMs: number,
): Promise<AuditEntry> {
  const agentRef = toOpaqueRef(params.agentId);
  const workspaceRef = toOpaqueRef(params.workspaceId);

  const entry = auditEntrySchema.parse({
    id: crypto.randomUUID(),
    at: new Date(nowMs).toISOString(),
    rule: params.rule,
    source: params.source,
    mode: params.mode,
    outcome: params.outcome,
    ...(agentRef ? { agentRef } : {}),
    ...(workspaceRef ? { workspaceRef } : {}),
    reasonCode: params.reasonCode,
  });

  await store.appendAudit(entry);
  return entry;
}

const RULE_NOTIFICATION_BODY: Record<GuardRuleName, string> = {
  "force-push":
    "A protected Git force-push operation was denied. Open Orchestrator Kit to review the event.",
  "force-with-lease":
    "A Git force-with-lease operation was denied. Open Orchestrator Kit to review the event.",
  "hard-reset":
    "A protected Git hard-reset operation was denied. Open Orchestrator Kit to review the event.",
  "secret-read":
    "A sensitive file read operation was denied. Open Orchestrator Kit to review the event.",
  "secret-export":
    "A potential credential export operation was denied. Open Orchestrator Kit to review the event.",
};

export async function sendSanitizedGuardNotification(
  notifications: PluginNotifications,
  rule: GuardRuleName,
  outcome: "denial-confirmed" | "launch-rejected",
  key: string,
): Promise<PluginNotificationSendResult | null> {
  try {
    return await notifications.send({
      title: "Guardrail action",
      body: RULE_NOTIFICATION_BODY[rule],
      key,
      open: {
        type: "screen",
        screenId: "dashboard",
        params: { tab: "audit" },
      },
      data: {
        rule,
        outcome,
      },
    });
  } catch {
    return null;
  }
}
