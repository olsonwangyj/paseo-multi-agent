import { z } from "zod";
import {
  idSchema,
  modelRefSchema,
  providerIdSchema,
  quotaConfidenceSchema,
  quotaTierSchema,
} from "./models";
import { roleIdSchema } from "./settings";

export const rankedModelSchema = z.strictObject({
  provider: providerIdSchema,
  model: idSchema,
  thinkingOptionId: idSchema.optional(),
  family: idSchema,
  tier: quotaTierSchema,
  headroomPct: z.number().min(0).max(100).nullable(),
  quotaConfidence: quotaConfidenceSchema,
  source: z.enum(["pinned", "automatic"]),
  requiresBillingReview: z.boolean(),
});
export type RankedModel = z.output<typeof rankedModelSchema>;

export const skippedModelSchema = z.strictObject({
  provider: providerIdSchema,
  model: idSchema,
  reasonCode: z.string().min(1).max(128),
});
export type SkippedModel = z.output<typeof skippedModelSchema>;

export const routeResultSchema = z.strictObject({
  status: z.enum([
    "selected",
    "no-eligible-model",
    "unknown-role",
    "disabled",
  ]),
  role: z.string().min(1).max(64),
  importance: z.enum(["P0", "P1", "P2", "P3", "special", "custom"]),
  pick: rankedModelSchema.nullable(),
  fallback: rankedModelSchema.nullable(),
  panel: z.array(rankedModelSchema).max(3).optional(),
  skipped: z.array(skippedModelSchema),
  observedAt: z.iso.datetime(),
});
export type RouteResult = z.output<typeof routeResultSchema>;

export const routeModelInputSchema = z.strictObject({
  role: roleIdSchema,
  excluded: z.array(modelRefSchema).max(64).default([]),
});
export type RouteModelInput = z.output<typeof routeModelInputSchema>;

export const recordCooldownInputSchema = z.strictObject({
  provider: providerIdSchema,
  model: idSchema.optional(),
  minutes: z.int().min(1).max(1440),
  reason: z.enum(["rate-limit", "temporary-unavailable"]),
});
export type RecordCooldownInput = z.output<typeof recordCooldownInputSchema>;

export const recordCooldownOutputSchema = z.strictObject({
  recorded: z.boolean(),
  expiresAt: z.iso.datetime().nullable(),
  reasonCode: z.string().max(128).optional(),
});
export type RecordCooldownOutput = z.output<typeof recordCooldownOutputSchema>;

export const routingPreviewInputSchema = z.strictObject({
  role: roleIdSchema,
  workspaceId: z.string().max(256).optional(),
  excluded: z.array(modelRefSchema).max(64).default([]),
});
export type RoutingPreviewInput = z.output<typeof routingPreviewInputSchema>;
