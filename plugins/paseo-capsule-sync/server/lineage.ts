import { z } from "zod";
import { resumeModeSchema } from "../shared/rpc";
import { digestSchema, hostIdSchema, uuidSchema, type Digest, type UUID } from "../shared/schemas";

/** Agent metadata keys that carry a session's identity and lineage across idle closes and restarts. */
export const META_SESSION_ID = "capsuleSync.sessionId";
export const META_PARENT_REV = "capsuleSync.parentRev";
export const META_PARENT_GENERATION = "capsuleSync.parentGeneration";
export const META_AWAITING_FIRST_TURN = "capsuleSync.awaitingFirstTurn";
export const META_CONTEXT_REF = "capsuleSync.contextRef";
export const META_SUPERSEDED_BY = "capsuleSync.supersededBy";

/** Agent label the daemon sets on every child agent. */
export const PARENT_AGENT_LABEL = "paseo.parent-agent-id";

export interface ParentHead {
  rev: Digest;
  generation: number;
}

/**
 * The single rule for choosing which revision a new capture descends from: the newer of this
 * host's own head and the head the agent was restored from. Preferring the local head
 * unconditionally would fork every `A -> B -> A` handback off A's stale revision.
 */
export function selectParentHead(
  localHead: ParentHead | null,
  restoredHead: ParentHead | null,
): ParentHead | null {
  if (restoredHead && restoredHead.generation > (localHead?.generation ?? 0)) {
    return restoredHead;
  }
  return localHead;
}

/** The revision whose conversation an agent was seeded with. */
export const contextRefSchema = z.object({
  sessionId: uuidSchema,
  rev: digestSchema,
  sourceHost: hostIdSchema,
  mode: resumeModeSchema,
});
export type ContextRef = z.infer<typeof contextRefSchema>;

export interface AgentLineage {
  sessionId: UUID | null;
  parentHead: ParentHead | null;
  awaitingFirstTurn: boolean;
  contextRef: ContextRef | null;
  supersededBy: string | null;
}

export function readAgentLineage(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): AgentLineage {
  const session = uuidSchema.safeParse(metadata?.[META_SESSION_ID]);
  const rev = digestSchema.safeParse(metadata?.[META_PARENT_REV]);
  const generation = metadata?.[META_PARENT_GENERATION];
  const contextRef = contextRefSchema.safeParse(metadata?.[META_CONTEXT_REF]);
  const supersededBy = metadata?.[META_SUPERSEDED_BY];
  return {
    sessionId: session.success ? session.data : null,
    parentHead:
      rev.success && typeof generation === "number" && Number.isInteger(generation) && generation > 0
        ? { rev: rev.data, generation }
        : null,
    awaitingFirstTurn: metadata?.[META_AWAITING_FIRST_TURN] === true,
    contextRef: contextRef.success ? contextRef.data : null,
    supersededBy: typeof supersededBy === "string" && supersededBy ? supersededBy : null,
  };
}

/** Only top-level agents the user talks to own a session; helpers and child agents never do. */
export function isForegroundAgent(agent: {
  background: boolean;
  parentAgentId: string | null;
}): boolean {
  return !agent.background && agent.parentAgentId === null;
}
