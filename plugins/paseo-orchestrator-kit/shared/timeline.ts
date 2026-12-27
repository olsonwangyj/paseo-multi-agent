import { z } from "zod";
import { consensusSchema } from "./council";

export const COUNCIL_CARD_KIND = "council-result" as const;
export const COUNCIL_CARD_VERSION = 1 as const;
export const COUNCIL_CARD_MAX_BYTES = 8192;

export const councilCardSchema = z.strictObject({
  runId: z.uuid(),
  status: z.enum(["completed", "failed", "aborted"]),
  questionPreview: z.string().max(240),
  participantCount: z.int().min(2).max(3),
  roundsCompleted: z.int().min(0).max(3),
  recommendation: z.string().max(1400),
  persuasionShifts: z.array(z.string().max(240)).max(3),
  tradeOffs: z.array(z.string().max(240)).max(3),
  consensus: consensusSchema,
});
export type CouncilCardData = z.output<typeof councilCardSchema>;

export function truncateUtf8Text(input: string, maxChars: number): string {
  const normalized = input.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  if (maxChars <= 3) return normalized.slice(0, maxChars);
  return `${normalized.slice(0, maxChars - 3)}...`;
}

export function fitsTimelineCardBudget(card: CouncilCardData): boolean {
  const bytes = new TextEncoder().encode(JSON.stringify(card)).byteLength;
  return bytes <= COUNCIL_CARD_MAX_BYTES;
}
