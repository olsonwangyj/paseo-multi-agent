import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  COUNCIL_LIMITS,
  councilPreviewOutputSchema,
  councilRunSchema,
  councilRunSummarySchema,
  councilStatusSchema,
} from "./council";
import { auditEntrySchema, guardRuleNameSchema } from "./guardrails";
import {
  catalogSnapshotSchema,
  cooldownSchema,
  cooldownScopeSchema,
  idSchema,
  quotaConfidenceSchema,
  quotaTierSchema,
} from "./models";
import { routeResultSchema, routingPreviewInputSchema } from "./routing";

export const kitStatusSchema = z.strictObject({
  revision: z.int().min(0),
  observedAt: z.iso.datetime(),
  showPill: z.boolean(),
  modules: z.strictObject({
    routerEnabled: z.boolean(),
    councilEnabled: z.boolean(),
    promptPreset: z.enum(["none", "three-track", "custom"]),
    guardsEnabled: z.boolean(),
  }),
  quotaSummary: z.strictObject({
    label: z.string().max(128),
    headroomPct: z.number().min(0).max(100).nullable(),
    tier: quotaTierSchema,
    confidence: quotaConfidenceSchema,
    modelOrPool: z.string().max(256).nullable(),
  }),
  activeCooldowns: z.array(cooldownSchema),
  activeCouncil: z
    .strictObject({
      runId: z.uuid(),
      status: councilStatusSchema,
      roundsCompleted: z.int().min(0).max(3),
    })
    .nullable(),
  guardSummary: z.strictObject({
    enabled: z.boolean(),
    denyRuleCount: z.int().min(0).max(5),
    auditOnlyRuleCount: z.int().min(0).max(5),
    recentAlertCount: z.int().min(0),
  }),
  pendingCleanupCount: z.int().min(0),
  stateWarning: z.string().max(256).nullable(),
});
export type KitStatus = z.output<typeof kitStatusSchema>;

export const kitStatusRpc = defineRpc({
  name: "kit.status",
  input: z.strictObject({
    workspaceId: z.string().max(256).optional(),
    agentId: z.string().max(256).optional(),
  }),
  output: kitStatusSchema,
});

export const catalogListRpc = defineRpc({
  name: "catalog.list",
  input: z.strictObject({
    workspaceId: z.string().max(256).optional(),
  }),
  output: catalogSnapshotSchema,
});

export const catalogRefreshRpc = defineRpc({
  name: "catalog.refresh",
  input: z.strictObject({
    workspaceId: z.string().max(256).optional(),
  }),
  output: catalogSnapshotSchema,
});

export const routingPreviewRpc = defineRpc({
  name: "routing.preview",
  input: routingPreviewInputSchema,
  output: routeResultSchema,
});

export const cooldownClearRpc = defineRpc({
  name: "cooldown.clear",
  input: z.strictObject({
    scope: cooldownScopeSchema,
    key: idSchema,
  }),
  output: z.strictObject({
    cleared: z.boolean(),
    activeCooldowns: z.array(cooldownSchema),
  }),
});

export const councilPreviewRpc = defineRpc({
  name: "council.preview",
  input: z.strictObject({
    workspaceId: idSchema,
  }),
  output: councilPreviewOutputSchema,
});

export const councilDraftSchema = z.strictObject({
  draftId: z.uuid(),
  workspaceId: idSchema,
  agentId: idSchema.optional(),
  question: z.string().min(1).max(COUNCIL_LIMITS.maxQuestionChars),
  createdAt: z.iso.datetime(),
});
export type CouncilDraft = z.output<typeof councilDraftSchema>;

export const councilDraftCreateRpc = defineRpc({
  name: "council.draft.create",
  input: z.strictObject({
    workspaceId: idSchema,
    agentId: idSchema.optional(),
    question: z.string().min(1).max(COUNCIL_LIMITS.maxQuestionChars),
  }),
  output: z.strictObject({
    draftId: z.uuid(),
  }),
});

export const councilDraftGetRpc = defineRpc({
  name: "council.draft.get",
  input: z.strictObject({
    draftId: z.uuid(),
  }),
  output: z.strictObject({
    draft: councilDraftSchema.nullable(),
  }),
});

export const councilStartRpc = defineRpc({
  name: "council.start",
  input: z.strictObject({
    requestId: z.string().min(1).max(128),
    workspaceId: idSchema,
    agentId: idSchema.optional(),
    draftId: z.uuid().optional(),
    question: z.string().min(1).max(COUNCIL_LIMITS.maxQuestionChars),
    billingApproved: z.boolean().default(false),
  }),
  output: z.strictObject({
    runId: z.uuid(),
    status: councilStatusSchema,
    reused: z.boolean(),
  }),
});

export const councilAbortRpc = defineRpc({
  name: "council.abort",
  input: z.strictObject({
    runId: z.uuid(),
  }),
  output: z.strictObject({
    accepted: z.boolean(),
    status: councilStatusSchema.nullable(),
  }),
});

export const councilListRpc = defineRpc({
  name: "council.list",
  input: z.strictObject({
    cursor: z.int().min(0).default(0),
    limit: z.int().min(1).max(50).default(20),
  }),
  output: z.strictObject({
    items: z.array(councilRunSummarySchema),
    nextCursor: z.int().min(0).nullable(),
    total: z.int().min(0),
  }),
});

export const councilGetRpc = defineRpc({
  name: "council.get",
  input: z.strictObject({
    runId: z.uuid(),
  }),
  output: z.strictObject({
    run: councilRunSchema.nullable(),
  }),
});

export const councilClearRpc = defineRpc({
  name: "council.clear",
  input: z.strictObject({
    runId: z.uuid().optional(),
  }),
  output: z.strictObject({
    removed: z.int().min(0),
  }),
});

export const auditListRpc = defineRpc({
  name: "audit.list",
  input: z.strictObject({
    cursor: z.int().min(0).default(0),
    limit: z.int().min(1).max(100).default(50),
    rule: guardRuleNameSchema.optional(),
  }),
  output: z.strictObject({
    items: z.array(auditEntrySchema),
    nextCursor: z.int().min(0).nullable(),
    total: z.int().min(0),
  }),
});

export const auditClearRpc = defineRpc({
  name: "audit.clear",
  input: z.strictObject({}),
  output: z.strictObject({
    removed: z.int().min(0),
  }),
});

export const kitEventSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("snapshot"),
    revision: z.int().min(0),
    status: kitStatusSchema,
  }),
  z.strictObject({
    type: z.literal("quota-changed"),
    revision: z.int().min(0),
  }),
  z.strictObject({
    type: z.literal("cooldown-changed"),
    revision: z.int().min(0),
  }),
  z.strictObject({
    type: z.literal("council-changed"),
    revision: z.int().min(0),
    runId: z.uuid(),
  }),
  z.strictObject({
    type: z.literal("audit-changed"),
    revision: z.int().min(0),
  }),
  z.strictObject({
    type: z.literal("cleanup-changed"),
    revision: z.int().min(0),
  }),
]);
export type KitEvent = z.output<typeof kitEventSchema>;

export const kitEventsSubscription = defineSubscription({
  name: "kit.events",
  input: z.strictObject({
    workspaceId: z.string().max(256).optional(),
    agentId: z.string().max(256).optional(),
  }),
  event: kitEventSchema,
});
