import type { PaseoApi } from "@getpaseo/client";
import { CapsuleSyncError } from "../shared/errors";

interface ModelChoice {
  id: string;
  isDefault?: boolean;
  isSelectable?: boolean;
  legacy?: boolean;
}

function pickModel(models: readonly ModelChoice[] | null | undefined): string | null {
  const selectable = (models ?? []).filter((m) => m.id && m.isSelectable !== false);
  const current = selectable.filter((m) => !m.legacy);
  const pool = current.length > 0 ? current : selectable;
  return (pool.find((m) => m.isDefault) ?? pool[0])?.id ?? null;
}

async function listModel(paseo: PaseoApi, provider: string): Promise<string | null> {
  try {
    const listed = await paseo.providers.listModels(provider);
    return pickModel(listed.models);
  } catch {
    return null;
  }
}

/**
 * Resolves the `provider/model` string `agents.create` requires. A bare provider ID, which
 * settings may hold, gets that provider's default model. An explicit choice that cannot be
 * resolved fails: switching to another provider could bill an account the user did not pick.
 */
export async function resolveProviderModel(
  paseo: PaseoApi,
  preferred: string | null | undefined,
): Promise<string> {
  const choice = preferred?.trim() || null;
  if (choice?.includes("/")) {
    if (/^[^/]+\/.+$/.test(choice)) return choice;
    throw new CapsuleSyncError(
      "INVALID_INPUT",
      `Resume provider "${choice.slice(0, 80)}" must be "provider" or "provider/model".`,
    );
  }

  let entries: Awaited<ReturnType<PaseoApi["providers"]["snapshot"]>>["entries"] = [];
  try {
    entries = (await paseo.providers.snapshot())?.entries ?? [];
  } catch {
    // Fall through to the per-provider lookups below.
  }

  if (choice) {
    const model =
      pickModel(entries.find((e) => e.provider === choice)?.models) ??
      (await listModel(paseo, choice));
    if (model) return `${choice}/${model}`;
    throw new CapsuleSyncError(
      "AGENT_CREATE_FAILED",
      `Resume provider "${choice.slice(0, 80)}" has no selectable model on this host.`,
    );
  }

  for (const entry of entries) {
    if (entry.enabled === false || entry.status !== "ready") continue;
    const model = pickModel(entry.models);
    if (model) return `${entry.provider}/${model}`;
  }

  try {
    const { providers } = await paseo.providers.listAvailable();
    for (const { provider, available } of providers) {
      if (!available) continue;
      const model = await listModel(paseo, provider);
      if (model) return `${provider}/${model}`;
    }
  } catch {
    // Reported below.
  }

  throw new CapsuleSyncError(
    "AGENT_CREATE_FAILED",
    "No available local provider found on this host. Configure a provider in Paseo or set resumeProvider in Capsule Sync settings.",
  );
}
