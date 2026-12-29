import {
  getBuiltinRole,
  ROUTING_UI_ROLES,
  settingsSchema,
  type OrchestratorSettings,
  type RoleConfig,
} from "../shared/settings";

/** Raw text of the free-form fields, kept as typed until Save. */
export interface SettingsText {
  exhausted: string;
  conserve: string;
  abundant: string;
  roundSeconds: string;
  keepRuns: string;
  protectedBranches: string;
}

export type SettingsErrors = Partial<Record<keyof SettingsText | "panel", string>>;

export function toSettingsText(settings: OrchestratorSettings): SettingsText {
  return {
    exhausted: String(settings.thresholds.exhausted),
    conserve: String(settings.thresholds.conserve),
    abundant: String(settings.thresholds.abundant),
    roundSeconds: String(settings.council.roundSeconds),
    keepRuns: String(settings.council.keepRuns),
    protectedBranches: settings.guards.protectedBranches.join(", "),
  };
}

export function getRole(roles: readonly RoleConfig[], id: string): RoleConfig {
  return roles.find((r) => r.id === id) ?? { id, pins: [], excluded: [] };
}

/** Stores a role edit, dropping a built-in role that is back to its defaults. */
export function upsertRole(
  roles: readonly RoleConfig[],
  next: RoleConfig,
): RoleConfig[] {
  const isDefault =
    getBuiltinRole(next.id) !== undefined &&
    next.pins.length === 0 &&
    next.excluded.length === 0 &&
    next.minTier === undefined;
  if (isDefault) return roles.filter((r) => r.id !== next.id);
  return roles.some((r) => r.id === next.id)
    ? roles.map((r) => (r.id === next.id ? next : r))
    : [...roles, next];
}

/** Settings that still take effect but have no editor. */
export function hasLegacyOverrides(settings: OrchestratorSettings): boolean {
  return (
    settings.pools.length > 0 ||
    settings.mappings.length > 0 ||
    settings.roles.some((r) => !ROUTING_UI_ROLES.some((ui) => ui.id === r.id))
  );
}

export type SettingsSaveResult =
  | { ok: true; values: OrchestratorSettings }
  | { ok: false; errors: SettingsErrors; message: string };

/**
 * Builds the document to save. Controls the user cannot see fall back to their persisted
 * values, so an invalid edit left behind in a disabled module never blocks Save.
 */
export function resolveSettingsDraft(
  draft: OrchestratorSettings,
  text: SettingsText,
  persisted: OrchestratorSettings,
): SettingsSaveResult {
  const errors: SettingsErrors = {};
  const parseNumber = (key: keyof SettingsText): number => {
    const raw = text[key].trim();
    const value = Number(raw);
    if (!raw || !Number.isFinite(value)) {
      errors[key] = "Enter a number.";
      return Number.NaN;
    }
    return value;
  };

  const candidate: OrchestratorSettings = {
    ...draft,
    pools: persisted.pools,
    mappings: persisted.mappings,
  };

  if (!draft.router.enabled) {
    candidate.router = { ...persisted.router, enabled: false };
    candidate.roles = persisted.roles;
  }

  if (draft.router.enabled || draft.council.enabled) {
    candidate.thresholds = {
      exhausted: parseNumber("exhausted"),
      conserve: parseNumber("conserve"),
      abundant: parseNumber("abundant"),
    };
  } else {
    candidate.thresholds = persisted.thresholds;
    candidate.excluded = persisted.excluded;
  }

  if (draft.council.enabled) {
    candidate.council = {
      ...draft.council,
      roundSeconds: parseNumber("roundSeconds"),
      keepRuns: parseNumber("keepRuns"),
    };
    const { panel } = draft.council;
    if (panel.mode === "manual" && (panel.members.length < 2 || panel.members.length > 3)) {
      errors.panel = "Choose 2 or 3 models.";
    }
  } else {
    candidate.council = { ...persisted.council, enabled: false };
  }

  if (!draft.guards.enabled) {
    candidate.guards = { ...persisted.guards, enabled: false };
  } else if (draft.guards.hardReset === "off") {
    candidate.guards = {
      ...draft.guards,
      protectedBranches: persisted.guards.protectedBranches,
      unknownBranch: persisted.guards.unknownBranch,
    };
  } else {
    const protectedBranches = text.protectedBranches
      .split(",")
      .map((b) => b.trim())
      .filter(Boolean);
    if (protectedBranches.length === 0) {
      errors.protectedBranches = "Enter at least one branch.";
    }
    candidate.guards = { ...draft.guards, protectedBranches };
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors, message: "Fix the highlighted fields." };
  }

  const parsed = settingsSchema.safeParse(candidate);
  if (parsed.success) return { ok: true, values: parsed.data };

  for (const issue of parsed.error.issues) {
    const [section, field] = issue.path;
    if (section === "thresholds") {
      const key =
        field === "exhausted" || field === "conserve" ? field : "abundant";
      errors[key] ??= issue.message;
    } else if (
      section === "council" &&
      (field === "roundSeconds" || field === "keepRuns" || field === "panel")
    ) {
      errors[field] ??= issue.message;
    } else if (section === "guards" && field === "protectedBranches") {
      errors.protectedBranches ??= issue.message;
    }
  }
  return {
    ok: false,
    errors,
    message: parsed.error.issues[0]?.message ?? "Invalid settings.",
  };
}
