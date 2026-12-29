import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import {
  canonicalModelKey,
  idSchema,
  modelPickSchema,
  modelRefSchema,
} from "./models";

export const roleIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,47}$/, "Role ID must be lowercase alphanumeric with hyphens");
export type RoleId = z.output<typeof roleIdSchema>;

const idsSchema = z.array(idSchema).max(128).default([]);
const excludedSchema = z.array(modelRefSchema).max(512).default([]);

export const minTierSchema = z.enum(["tight", "normal", "abundant"]);
export type MinTier = z.output<typeof minTierSchema>;

export const rolePinSchema = modelPickSchema.extend({
  minTier: minTierSchema.optional(),
});
export type RolePin = z.output<typeof rolePinSchema>;

export const roleConfigSchema = z.strictObject({
  id: roleIdSchema,
  pins: z.array(rolePinSchema).max(64).default([]),
  excluded: excludedSchema,
  minTier: minTierSchema.optional(),
});
export type RoleConfig = z.output<typeof roleConfigSchema>;

export const modelMappingSchema = modelRefSchema.extend({
  family: idSchema.optional(),
  pool: idSchema.optional(),
  councilModeId: idSchema.optional(),
});
export type ModelMapping = z.output<typeof modelMappingSchema>;

export const quotaPoolSchema = z.strictObject({
  id: idSchema,
  sourceId: idSchema,
  windows: idsSchema,
});
export type QuotaPool = z.output<typeof quotaPoolSchema>;

export const councilPanelSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("auto"),
  }),
  z.strictObject({
    mode: z.literal("manual"),
    members: z.array(modelPickSchema).min(2).max(3),
  }),
]);
export type CouncilPanelConfig = z.output<typeof councilPanelSchema>;

const pctSchema = z.number().min(0).max(100);

export const guardRuleModeSchema = z
  .enum(["off", "audit-only", "deny"])
  .default("audit-only");
export type GuardRuleMode = z.output<typeof guardRuleModeSchema>;

export const thresholdsSchema = z
  .strictObject({
    exhausted: pctSchema.default(10),
    conserve: pctSchema.default(25),
    abundant: pctSchema.default(60),
  })
  .refine(
    (t) => 0 < t.exhausted && t.exhausted < t.conserve && t.conserve < t.abundant && t.abundant <= 100,
    "Thresholds must satisfy 0 < exhausted < conserve < abundant <= 100",
  );
export type QuotaThresholds = z.output<typeof thresholdsSchema>;

export const settingsSchema = z
  .strictObject({
    roles: z.array(roleConfigSchema).max(128).default([]),
    excluded: excludedSchema,
    mappings: z.array(modelMappingSchema).max(1024).default([]),
    pools: z.array(quotaPoolSchema).max(128).default([]),

    thresholds: thresholdsSchema.prefault({}),

    router: z
      .strictObject({
        enabled: z.boolean().default(true),
        recordCooldown: z.boolean().default(false),
      })
      .prefault({}),

    council: z
      .strictObject({
        enabled: z.boolean().default(false),
        panel: councilPanelSchema.default({ mode: "auto" }),
        roundSeconds: z.int().min(15).max(300).default(90),
        keepRuns: z.int().min(0).max(50).default(10),
        strictReadOnly: z.boolean().default(false),
        preapprovedBilling: z.boolean().default(false),
      })
      .prefault({}),

    guards: z
      .strictObject({
        enabled: z.boolean().default(false),
        forcePush: guardRuleModeSchema,
        forceWithLease: guardRuleModeSchema,
        hardReset: guardRuleModeSchema,
        secretRead: guardRuleModeSchema,
        secretExport: guardRuleModeSchema,
        protectedBranches: z
          .array(idSchema)
          .min(1)
          .max(64)
          .default(["main", "master"]),
        unknownBranch: z.enum(["protect", "audit-only"]).default("protect"),
        notify: z.boolean().default(false),
      })
      .prefault({}),
  })
  .superRefine((data, ctx) => {
    // 1. Unique role identifiers + role-local invariants
    const seenRoles = new Set<string>();
    data.roles.forEach((role, roleIdx) => {
      if (seenRoles.has(role.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["roles", roleIdx, "id"],
          message: `Duplicate role identifier: ${role.id}`,
        });
      }
      seenRoles.add(role.id);

      const seenPins = new Set<string>();
      const roleExcluded = new Set<string>();
      role.excluded.forEach((ex, exIdx) => {
        const key = canonicalModelKey(ex.provider, ex.model);
        if (roleExcluded.has(key)) {
          ctx.addIssue({
            code: "custom",
            path: ["roles", roleIdx, "excluded", exIdx],
            message: `Duplicate excluded model in role ${role.id}: ${key}`,
          });
        }
        roleExcluded.add(key);
      });

      role.pins.forEach((pin, pinIdx) => {
        const key = canonicalModelKey(pin.provider, pin.model);
        if (seenPins.has(key)) {
          ctx.addIssue({
            code: "custom",
            path: ["roles", roleIdx, "pins", pinIdx],
            message: `Duplicate pinned model in role ${role.id}: ${key}`,
          });
        }
        seenPins.add(key);

        if (roleExcluded.has(key)) {
          ctx.addIssue({
            code: "custom",
            path: ["roles", roleIdx, "pins", pinIdx],
            message: `Model ${key} cannot be both pinned and excluded in role ${role.id}`,
          });
        }
      });
    });

    // 2. Unique pool identifiers
    const seenPools = new Set<string>();
    data.pools.forEach((pool, poolIdx) => {
      if (seenPools.has(pool.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["pools", poolIdx, "id"],
          message: `Duplicate pool identifier: ${pool.id}`,
        });
      }
      seenPools.add(pool.id);
    });

    // 3. Unique provider/model mapping entries + valid pool references
    const seenMappings = new Set<string>();
    data.mappings.forEach((mapping, mapIdx) => {
      const key = canonicalModelKey(mapping.provider, mapping.model);
      if (seenMappings.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["mappings", mapIdx],
          message: `Duplicate model mapping entry: ${key}`,
        });
      }
      seenMappings.add(key);

      if (mapping.pool !== undefined && !seenPools.has(mapping.pool)) {
        ctx.addIssue({
          code: "custom",
          path: ["mappings", mapIdx, "pool"],
          message: `Unknown quota pool reference: ${mapping.pool}`,
        });
      }
    });

    // 4. Distinct models for manual council membership
    if (data.council.panel.mode === "manual") {
      const seenMembers = new Set<string>();
      data.council.panel.members.forEach((member, idx) => {
        const key = canonicalModelKey(member.provider, member.model);
        if (seenMembers.has(key)) {
          ctx.addIssue({
            code: "custom",
            path: ["council", "panel", "members", idx],
            message: `Duplicate manual council member: ${key}`,
          });
        }
        seenMembers.add(key);
      });
    }
  });

export type OrchestratorSettings = z.output<typeof settingsSchema>;

export const DEFAULT_SETTINGS: OrchestratorSettings = settingsSchema.parse({});

/**
 * Drops the fields removed in v2 before the strict v2 schema validates the document,
 * so a malformed legacy `prompt` cannot block the upgrade. Everything else, including
 * unknown keys, is passed through for the schema to accept or reject.
 */
export function migrateOrchestratorSettings(
  values: unknown,
  fromVersion: number,
): unknown {
  if (
    fromVersion >= 2 ||
    typeof values !== "object" ||
    values === null ||
    Array.isArray(values)
  ) {
    return values;
  }
  const next: Record<string, unknown> = { ...values };
  delete next.prompt;
  delete next.showPill;
  return next;
}

export const settingsDef = defineSettings({
  id: "orchestrator-kit",
  scope: "host",
  version: 2,
  schema: settingsSchema,
  migrate: migrateOrchestratorSettings,
});

export type RoleImportance = "P0" | "P1" | "P2" | "P3" | "special" | "custom";

export interface BuiltinRoleMeta {
  readonly id: RoleId;
  readonly label: string;
  readonly importance: Exclude<RoleImportance, "custom">;
  readonly guidance: string;
}

export const BUILTIN_ROLES: readonly BuiltinRoleMeta[] = [
  {
    id: "architecture",
    label: "Architecture",
    importance: "P0",
    guidance: "Best available eligible model for high-impact design and specifications.",
  },
  {
    id: "acceptance",
    label: "Acceptance",
    importance: "P1",
    guidance: "Healthy quota for independent verification and final integration checks.",
  },
  {
    id: "hard-dev",
    label: "Hard Dev",
    importance: "P1",
    guidance: "Healthy quota for complex debugging, refactors, and core implementation.",
  },
  {
    id: "review",
    label: "Code Review",
    importance: "P1",
    guidance: "Healthy quota for independent code review and regression audits.",
  },
  {
    id: "feature",
    label: "Feature Dev",
    importance: "P2",
    guidance: "Healthy quota for standard feature delivery.",
  },
  {
    id: "simple-dev",
    label: "Simple Dev",
    importance: "P3",
    guidance: "Healthy quota for bounded mechanical edits with one-pass escalation.",
  },
  {
    id: "docs",
    label: "Documentation",
    importance: "P3",
    guidance: "Healthy quota for routine technical documentation.",
  },
  {
    id: "docs-deep",
    label: "Deep Docs",
    importance: "P3",
    guidance: "Healthy quota for long-form architecture and design documents.",
  },
  {
    id: "council",
    label: "Expert Council",
    importance: "special",
    guidance: "Diverse eligible panel suggestion; never starts a council automatically.",
  },
] as const;

/** Roles offered in the UI. "council" stays routable through the route_model tool. */
export const ROUTING_UI_ROLES: readonly BuiltinRoleMeta[] = BUILTIN_ROLES.filter(
  (role) => role.id !== "council",
);

const BUILTIN_ROLE_MAP = new Map<string, BuiltinRoleMeta>(
  BUILTIN_ROLES.map((r) => [r.id, r]),
);

export function getBuiltinRole(roleId: string): BuiltinRoleMeta | undefined {
  return BUILTIN_ROLE_MAP.get(roleId);
}

export function resolveRoleImportance(
  roleId: string,
  configuredRoles: readonly RoleConfig[],
): RoleImportance | null {
  const builtin = BUILTIN_ROLE_MAP.get(roleId);
  if (builtin) return builtin.importance;
  if (configuredRoles.some((r) => r.id === roleId)) return "custom";
  return null;
}
