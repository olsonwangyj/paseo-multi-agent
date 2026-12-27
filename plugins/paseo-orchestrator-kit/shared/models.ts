import { z } from "zod";

export const idSchema = z.string().min(1).max(256);
export const providerIdSchema = z.string().min(1).max(128).regex(/^[^/\s]+$/, "Provider ID cannot contain whitespace or '/'");

export const modelRefSchema = z.strictObject({
  provider: providerIdSchema,
  model: idSchema,
});
export type ModelRef = z.output<typeof modelRefSchema>;

export const modelPickSchema = modelRefSchema.extend({
  thinkingOptionId: idSchema.optional(),
});
export type ModelPick = z.output<typeof modelPickSchema>;

export function canonicalModelKey(provider: string, model: string): string {
  return `${provider}/${model}`;
}

export function normalizeModelRef(ref: ModelRef): ModelRef {
  return {
    provider: ref.provider.trim(),
    model: ref.model.trim(),
  };
}

export const thinkingOptionSchema = z.strictObject({
  id: idSchema,
  label: z.string().min(1).max(256),
  isDefault: z.boolean().optional(),
});
export type ThinkingOption = z.output<typeof thinkingOptionSchema>;

export const quotaTierSchema = z.enum([
  "abundant",
  "normal",
  "tight",
  "exhausted",
  "unknown",
]);
export type QuotaTier = z.output<typeof quotaTierSchema>;

export const quotaConfidenceSchema = z.enum([
  "measured",
  "partial",
  "unknown",
  "ambiguous",
]);
export type QuotaConfidence = z.output<typeof quotaConfidenceSchema>;

export const cooldownScopeSchema = z.enum(["provider", "pool", "model"]);
export type CooldownScope = z.output<typeof cooldownScopeSchema>;

export const cooldownReasonSchema = z.enum([
  "rate-limit",
  "manual",
  "temporary-unavailable",
]);
export type CooldownReason = z.output<typeof cooldownReasonSchema>;

export const cooldownSchema = z.strictObject({
  scope: cooldownScopeSchema,
  key: idSchema,
  startedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  reason: cooldownReasonSchema,
});
export type Cooldown = z.output<typeof cooldownSchema>;

export const providerModeSchema = z.strictObject({
  id: idSchema,
  label: z.string().min(1).max(256),
});
export type ProviderMode = z.output<typeof providerModeSchema>;

export const sanitizedUsageWindowSchema = z.strictObject({
  id: idSchema,
  label: z.string().min(1).max(256),
  remainingPct: z.number().min(0).max(100).nullable(),
  resetsAt: z.iso.datetime().nullable(),
  durationSeconds: z.number().positive().nullable(),
});
export type SanitizedUsageWindow = z.output<typeof sanitizedUsageWindowSchema>;

export const discoveredModelSchema = z.strictObject({
  provider: providerIdSchema,
  model: idSchema,
  label: z.string().min(1).max(256),
  aliases: z.array(idSchema).max(64).default([]),
  isDefault: z.boolean().default(false),
  legacy: z.boolean().default(false),
  thinkingOptions: z.array(thinkingOptionSchema).max(64).default([]),
  defaultThinkingOptionId: idSchema.optional(),
  family: idSchema,
  familySource: z.enum(["configured", "inferred"]),
  poolId: idSchema.nullable(),
  headroomPct: z.number().min(0).max(100).nullable(),
  tier: quotaTierSchema,
  quotaConfidence: quotaConfidenceSchema,
  paceAdjustment: z.number(),
  nearResetBonus: z.number(),
  coolingDownUntil: z.iso.datetime().nullable(),
  requiresBillingReview: z.boolean(),
});
export type DiscoveredModel = z.output<typeof discoveredModelSchema>;

export const discoveredProviderSchema = z.strictObject({
  provider: providerIdSchema,
  enabled: z.boolean(),
  status: z.enum(["ready", "loading", "error", "unavailable"]),
  modes: z.array(providerModeSchema).max(64).default([]),
  hasError: z.boolean().default(false),
  errorCode: z.string().max(128).nullable().default(null),
  usageStatus: z.enum(["available", "unavailable", "error", "ambiguous", "disabled"]),
  usageWindowCount: z.int().min(0).default(0),
});
export type DiscoveredProvider = z.output<typeof discoveredProviderSchema>;

export const catalogSnapshotSchema = z.strictObject({
  observedAt: z.iso.datetime(),
  workspaceId: z.string().max(256).nullable(),
  providers: z.array(discoveredProviderSchema),
  models: z.array(discoveredModelSchema),
  usageAvailable: z.boolean(),
  warnings: z.array(z.string().max(256)).default([]),
});
export type CatalogSnapshot = z.output<typeof catalogSnapshotSchema>;
