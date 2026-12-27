import {
  canonicalModelKey,
  type CatalogSnapshot,
  type Cooldown,
  type CooldownScope,
  type DiscoveredModel,
} from "../../shared/models";
import {
  recordCooldownOutputSchema,
  type RecordCooldownInput,
  type RecordCooldownOutput,
} from "../../shared/routing";
import type { StateStore } from "../state-store";

export function pruneExpiredCooldowns(
  cooldowns: readonly Cooldown[],
  nowMs: number,
): Cooldown[] {
  return cooldowns.filter((c) => {
    const exp = Date.parse(c.expiresAt);
    return Number.isFinite(exp) && exp > nowMs;
  });
}

export function getActiveCooldownForModel(
  model: Pick<DiscoveredModel, "provider" | "model" | "poolId">,
  cooldowns: readonly Cooldown[],
  nowMs: number,
): string | null {
  const modelKey = canonicalModelKey(model.provider, model.model);
  let latestMs = 0;

  for (const cd of cooldowns) {
    const expMs = Date.parse(cd.expiresAt);
    if (!Number.isFinite(expMs) || expMs <= nowMs) continue;

    const matches =
      (cd.scope === "provider" && cd.key === model.provider) ||
      (cd.scope === "model" && cd.key === modelKey) ||
      (cd.scope === "pool" && model.poolId !== null && cd.key === model.poolId);

    if (matches && expMs > latestMs) {
      latestMs = expMs;
    }
  }

  return latestMs > 0 ? new Date(latestMs).toISOString() : null;
}

export async function recordAgentCooldown(
  store: StateStore,
  catalog: CatalogSnapshot,
  input: RecordCooldownInput,
  nowMs: number,
): Promise<RecordCooldownOutput> {
  const providerKnown = catalog.providers.some(
    (p) => p.provider === input.provider,
  );
  if (!providerKnown) {
    return recordCooldownOutputSchema.parse({
      recorded: false,
      expiresAt: null,
      reasonCode: "unknown_provider",
    });
  }

  let scope: CooldownScope = "provider";
  let key = input.provider;

  if (input.model !== undefined) {
    const modelKnown = catalog.models.some(
      (m) => m.provider === input.provider && m.model === input.model,
    );
    if (!modelKnown) {
      return recordCooldownOutputSchema.parse({
        recorded: false,
        expiresAt: null,
        reasonCode: "unknown_model",
      });
    }
    scope = "model";
    key = canonicalModelKey(input.provider, input.model);
  }

  const startedAt = new Date(nowMs).toISOString();
  const requestedExpiresMs = nowMs + input.minutes * 60_000;
  let effectiveExpiresIso = new Date(requestedExpiresMs).toISOString();

  await store.mutate((draft) => {
    const active = pruneExpiredCooldowns(draft.cooldowns, nowMs);
    const existingIdx = active.findIndex(
      (c) => c.scope === scope && c.key === key,
    );

    if (existingIdx >= 0) {
      const existingExpMs = Date.parse(active[existingIdx].expiresAt);
      // Agent tool may extend cooldowns, never shorten an existing longer cooldown
      const finalExpMs = Math.max(existingExpMs, requestedExpiresMs);
      effectiveExpiresIso = new Date(finalExpMs).toISOString();
      active[existingIdx] = {
        scope,
        key,
        startedAt: active[existingIdx].startedAt,
        expiresAt: effectiveExpiresIso,
        reason: input.reason,
      };
    } else {
      active.push({
        scope,
        key,
        startedAt,
        expiresAt: effectiveExpiresIso,
        reason: input.reason,
      });
    }

    return {
      state: { ...draft, cooldowns: active },
      result: undefined,
    };
  });

  return recordCooldownOutputSchema.parse({
    recorded: true,
    expiresAt: effectiveExpiresIso,
  });
}

export async function clearManualCooldown(
  store: StateStore,
  scope: CooldownScope,
  key: string,
  nowMs: number,
): Promise<{ cleared: boolean; activeCooldowns: Cooldown[] }> {
  const { result } = await store.mutate((draft) => {
    const active = pruneExpiredCooldowns(draft.cooldowns, nowMs);
    const filtered = active.filter(
      (c) => !(c.scope === scope && c.key === key),
    );
    const cleared = filtered.length !== active.length;
    return {
      state: { ...draft, cooldowns: filtered },
      result: { cleared, activeCooldowns: filtered },
    };
  });

  return result;
}
