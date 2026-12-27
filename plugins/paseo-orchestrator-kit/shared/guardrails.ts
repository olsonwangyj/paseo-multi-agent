import { z } from "zod";

export const guardRuleNameSchema = z.enum([
  "force-push",
  "force-with-lease",
  "hard-reset",
  "secret-read",
  "secret-export",
]);
export type GuardRuleName = z.output<typeof guardRuleNameSchema>;

export const guardSourceSchema = z.enum(["permission", "terminal", "command"]);
export type GuardSource = z.output<typeof guardSourceSchema>;

export const guardOutcomeSchema = z.enum([
  "observed",
  "denial-sent",
  "denial-confirmed",
  "allowed-before-denial",
  "launch-rejected",
  "response-failed",
  "unconfirmed",
]);
export type GuardOutcome = z.output<typeof guardOutcomeSchema>;

export const guardReasonCodeSchema = z.enum([
  "git_force_push_flag",
  "git_force_push_refspec",
  "git_force_with_lease",
  "git_hard_reset_protected_branch",
  "git_hard_reset_unknown_branch",
  "secret_file_read",
  "secret_command_read",
  "secret_material_export",
  "secret_file_transfer",
]);
export type GuardReasonCode = z.output<typeof guardReasonCodeSchema>;

export const auditEntrySchema = z.strictObject({
  id: z.uuid(),
  at: z.iso.datetime(),
  rule: guardRuleNameSchema,
  source: guardSourceSchema,
  mode: z.enum(["audit-only", "deny"]),
  outcome: guardOutcomeSchema,
  agentRef: z.string().regex(/^[a-f0-9]{12}$/).optional(),
  workspaceRef: z.string().regex(/^[a-f0-9]{12}$/).optional(),
  reasonCode: guardReasonCodeSchema,
});
export type AuditEntry = z.output<typeof auditEntrySchema>;

export const MAX_AUDIT_ENTRIES = 500;
