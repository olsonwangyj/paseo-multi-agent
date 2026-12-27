import { z } from "zod";
import { idSchema, providerIdSchema, quotaConfidenceSchema, quotaTierSchema } from "./models";

export const COUNCIL_LIMITS = {
  minParticipants: 2,
  maxParticipants: 3,
  maxConcurrentRuns: 1,
  maxQuestionChars: 8000,
  maxParticipantResponseBytes: 8192,
  maxRoundPacketBytes: 32768,
  maxTimelineCardBytes: 8192,
  maxPersistedCouncilBytes: 512 * 1024,
  cleanupSettleTimeoutMs: 5000,
} as const;

export const proposalLabelSchema = z.enum(["A", "B", "C"]);
export type ProposalLabel = z.output<typeof proposalLabelSchema>;

export const councilStatusSchema = z.enum([
  "queued",
  "preparing",
  "round-1",
  "round-2",
  "round-3",
  "synthesizing",
  "completed",
  "failed",
  "aborted",
]);
export type CouncilStatus = z.output<typeof councilStatusSchema>;

export const cleanupStatusSchema = z.enum([
  "pending",
  "complete",
  "retry-required",
]);
export type CleanupStatus = z.output<typeof cleanupStatusSchema>;

export const panelMemberSchema = z.strictObject({
  slot: z.int().min(0).max(2),
  label: proposalLabelSchema,
  provider: providerIdSchema,
  model: idSchema,
  thinkingOptionId: idSchema.optional(),
  modeId: idSchema.optional(),
  family: idSchema,
  familySource: z.enum(["configured", "inferred"]),
  tier: quotaTierSchema,
  headroomPct: z.number().min(0).max(100).nullable(),
  quotaConfidence: quotaConfidenceSchema,
  requiresBillingReview: z.boolean(),
  agentId: z.string().max(256).optional(),
});
export type PanelMember = z.output<typeof panelMemberSchema>;

export const proposalSchema = z.strictObject({
  round: z.literal(1),
  solution: z.string().min(1).max(6000),
  assumptions: z.array(z.string().min(1).max(500)).max(12),
  risks: z.tuple([z.string().min(1).max(500), z.string().min(1).max(500)]),
});
export type Proposal = z.output<typeof proposalSchema>;

export const critiqueSchema = z.strictObject({
  round: z.literal(2),
  persuadedBy: z.array(z.string().min(1).max(500)).max(10),
  objections: z.array(z.string().min(1).max(500)).max(10),
  updatedPosition: z.string().min(1).max(4000),
  preferredProposal: proposalLabelSchema.nullable(),
});
export type Critique = z.output<typeof critiqueSchema>;

export const finalVoteSchema = z.strictObject({
  round: z.literal(3),
  preferredProposal: proposalLabelSchema.nullable(),
  recommendation: z.string().min(1).max(4000),
  acceptedChanges: z.array(z.string().min(1).max(500)).max(10),
  remainingTradeOffs: z.array(z.string().min(1).max(500)).max(10),
});
export type FinalVote = z.output<typeof finalVoteSchema>;

export const roundEntrySchema = z.strictObject({
  slot: z.int().min(0).max(2),
  label: proposalLabelSchema,
  status: z.enum(["ok", "timeout", "permission", "error", "invalid-output", "aborted"]),
  proposal: proposalSchema.optional(),
  critique: critiqueSchema.optional(),
  finalVote: finalVoteSchema.optional(),
  sanitizedText: z.string().max(6000).optional(),
  errorCode: z.string().max(128).optional(),
});
export type RoundEntry = z.output<typeof roundEntrySchema>;

export const councilRoundSchema = z.strictObject({
  round: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  startedAt: z.iso.datetime(),
  completedAt: z.iso.datetime(),
  entries: z.array(roundEntrySchema).max(3),
  contentionPoints: z.array(z.string().max(500)).max(2).optional(),
});
export type CouncilRound = z.output<typeof councilRoundSchema>;

export const consensusSchema = z.enum([
  "unanimous",
  "majority",
  "unresolved",
  "unavailable",
]);
export type CouncilConsensus = z.output<typeof consensusSchema>;

export const councilResolutionSchema = z.strictObject({
  consensus: consensusSchema,
  winningProposal: proposalLabelSchema.nullable(),
  recommendation: z.string().max(4000),
  persuasionShifts: z.array(z.string().max(240)).max(6),
  acceptedChanges: z.array(z.string().max(300)).max(10),
  tradeOffs: z.array(z.string().max(300)).max(10),
  voteTally: z.record(z.string(), z.int().min(0).max(3)),
  tieBreakApplied: z.boolean(),
});
export type CouncilResolution = z.output<typeof councilResolutionSchema>;

export const councilRunSchema = z.strictObject({
  id: z.uuid(),
  requestId: z.string().min(1).max(128),
  createdAt: z.iso.datetime(),
  completedAt: z.iso.datetime().optional(),
  workspaceId: idSchema,
  triggerAgentId: idSchema.optional(),
  status: councilStatusSchema,
  question: z.string().min(1).max(COUNCIL_LIMITS.maxQuestionChars),
  panel: z.array(panelMemberSchema).max(3),
  rounds: z.array(councilRoundSchema).max(3),
  resolution: councilResolutionSchema.optional(),
  cleanup: cleanupStatusSchema,
  errorCode: z.string().max(128).optional(),
});
export type CouncilRun = z.output<typeof councilRunSchema>;

export const councilRunSummarySchema = z.strictObject({
  id: z.uuid(),
  createdAt: z.iso.datetime(),
  completedAt: z.iso.datetime().optional(),
  workspaceId: idSchema,
  status: councilStatusSchema,
  questionPreview: z.string().max(240),
  participantCount: z.int().min(0).max(3),
  roundsCompleted: z.int().min(0).max(3),
  consensus: consensusSchema.optional(),
  cleanup: cleanupStatusSchema,
  errorCode: z.string().max(128).optional(),
});
export type CouncilRunSummary = z.output<typeof councilRunSummarySchema>;

export const cleanupRecordSchema = z.strictObject({
  runId: z.uuid(),
  agentId: idSchema,
  workspaceId: idSchema,
  createdAt: z.iso.datetime(),
  attempts: z.int().min(0),
  retryAfter: z.iso.datetime().optional(),
});
export type CleanupRecord = z.output<typeof cleanupRecordSchema>;

export const councilPreviewOutputSchema = z.strictObject({
  enabled: z.boolean(),
  ready: z.boolean(),
  mode: z.enum(["auto", "manual"]),
  diversityBasis: z.enum(["configured", "approximate", "manual"]),
  panel: z.array(panelMemberSchema).max(3),
  requiresBillingApproval: z.boolean(),
  warnings: z.array(z.string().max(300)),
  errorCode: z.string().max(128).nullable(),
});
export type CouncilPreviewOutput = z.output<typeof councilPreviewOutputSchema>;
