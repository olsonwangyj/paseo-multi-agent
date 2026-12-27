import {
  councilResolutionSchema,
  type CouncilConsensus,
  type CouncilResolution,
  type CouncilRound,
  type CouncilRun,
  type ProposalLabel,
} from "../../shared/council";
import {
  COUNCIL_CARD_MAX_BYTES,
  councilCardSchema,
  fitsTimelineCardBudget,
  truncateUtf8Text,
  type CouncilCardData,
} from "../../shared/timeline";

function dedupeOrdered(items: readonly string[], limit: number, maxChars: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const cleaned = truncateUtf8Text(item, maxChars);
    if (!cleaned) continue;
    const norm = cleaned.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(cleaned);
    if (out.length >= limit) break;
  }
  return out;
}

export function extractContentionPoints(round2: CouncilRound | undefined): string[] {
  if (!round2) return [];
  const counts = new Map<string, { text: string; count: number }>();

  for (const entry of round2.entries) {
    if (entry.status !== "ok" || !entry.critique) continue;
    for (const obj of entry.critique.objections) {
      const cleaned = truncateUtf8Text(obj, 450);
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      const prev = counts.get(key);
      if (prev) {
        prev.count += 1;
      } else {
        counts.set(key, { text: cleaned, count: 1 });
      }
    }
  }

  return Array.from(counts.values())
    .sort((a, b) => b.count - a.count || a.text.localeCompare(b.text))
    .slice(0, 2)
    .map((item) => item.text);
}

export function synthesizeCouncilResolution(
  rounds: readonly CouncilRound[],
): CouncilResolution {
  const round1 = rounds.find((r) => r.round === 1);
  const round2 = rounds.find((r) => r.round === 2);
  const round3 = rounds.find((r) => r.round === 3);

  const validVotes = (round3?.entries ?? []).filter(
    (e) => e.status === "ok" && e.finalVote !== undefined,
  );

  const tally: Record<string, number> = {};
  const voteChoices: ProposalLabel[] = [];

  for (const entry of validVotes) {
    const choice = entry.finalVote?.preferredProposal ?? null;
    if (choice !== null) {
      tally[choice] = (tally[choice] ?? 0) + 1;
      voteChoices.push(choice);
    }
  }

  const persuasionShifts = dedupeOrdered(
    (round2?.entries ?? [])
      .filter((e) => e.status === "ok" && e.critique)
      .flatMap((e) => e.critique?.persuadedBy ?? []),
    6,
    240,
  );

  const acceptedChanges = dedupeOrdered(
    validVotes.flatMap((e) => e.finalVote?.acceptedChanges ?? []),
    10,
    300,
  );

  const tradeOffs = dedupeOrdered(
    [
      ...validVotes.flatMap((e) => e.finalVote?.remainingTradeOffs ?? []),
      ...(round2?.entries ?? [])
        .filter((e) => e.status === "ok" && e.critique)
        .flatMap((e) => e.critique?.objections ?? []),
    ],
    10,
    300,
  );

  if (validVotes.length === 0) {
    return councilResolutionSchema.parse({
      consensus: "unavailable",
      winningProposal: null,
      recommendation:
        "No valid Round 3 convergence votes were received from council participants.",
      persuasionShifts,
      acceptedChanges,
      tradeOffs,
      voteTally: tally,
      tieBreakApplied: false,
    });
  }

  const sortedTallies = Object.entries(tally).sort(
    ([labelA, countA], [labelB, countB]) =>
      countB - countA || labelA.localeCompare(labelB),
  );

  let consensus: CouncilConsensus = "unresolved";
  let winningProposal: ProposalLabel | null = null;
  let tieBreakApplied = false;

  if (sortedTallies.length === 0) {
    consensus = "unresolved";
    winningProposal = null;
  } else {
    const [topLabel, topCount] = sortedTallies[0];
    const isTie = sortedTallies.length > 1 && sortedTallies[1][1] === topCount;

    if (isTie) {
      consensus = "unresolved";
      tieBreakApplied = true;
      // Stable deterministic tie-breaker: alphabetical proposal label (A < B < C)
      winningProposal = topLabel as ProposalLabel;
    } else if (topCount === validVotes.length && validVotes.length >= 2) {
      consensus = "unanimous";
      winningProposal = topLabel as ProposalLabel;
    } else if (topCount > validVotes.length / 2) {
      consensus = "majority";
      winningProposal = topLabel as ProposalLabel;
    } else {
      consensus = "unresolved";
      tieBreakApplied = true;
      winningProposal = topLabel as ProposalLabel;
    }
  }

  // Pick deterministic recommendation text from matching voters or Round 1 proposal
  const matchingVote =
    validVotes
      .filter((e) => e.finalVote?.preferredProposal === winningProposal)
      .sort((a, b) => a.label.localeCompare(b.label))[0] ??
    validVotes.sort((a, b) => a.label.localeCompare(b.label))[0];

  const baseRecommendation =
    matchingVote?.finalVote?.recommendation ??
    round1?.entries.find((e) => e.label === winningProposal)?.proposal?.solution ??
    "Review the full council discussion for detailed proposals and objections.";

  const recommendation =
    consensus === "unresolved"
      ? truncateUtf8Text(
          `Unresolved split vote (${tieBreakApplied && winningProposal ? `tie-break reference: Proposal ${winningProposal}` : "no clear majority"}). ${baseRecommendation}`,
          4000,
        )
      : truncateUtf8Text(baseRecommendation, 4000);

  return councilResolutionSchema.parse({
    consensus,
    winningProposal,
    recommendation,
    persuasionShifts,
    acceptedChanges,
    tradeOffs,
    voteTally: tally,
    tieBreakApplied,
  });
}

export function buildCouncilTimelineCard(run: CouncilRun): CouncilCardData {
  const status: CouncilCardData["status"] =
    run.status === "completed" || run.status === "aborted"
      ? run.status
      : "failed";

  const participantCount = Math.min(3, Math.max(2, run.panel.length));
  const roundsCompleted = run.rounds.length;
  const questionPreview = truncateUtf8Text(run.question, 240);

  let recommendation = truncateUtf8Text(
    run.resolution?.recommendation ??
      (status === "aborted"
        ? "Expert council was aborted by the user."
        : `Expert council did not complete (${run.errorCode ?? "unknown_error"}).`),
    1400,
  );
  let persuasionShifts = (run.resolution?.persuasionShifts ?? [])
    .slice(0, 3)
    .map((s) => truncateUtf8Text(s, 240));
  let tradeOffs = (run.resolution?.tradeOffs ?? [])
    .slice(0, 3)
    .map((s) => truncateUtf8Text(s, 240));
  const consensus = run.resolution?.consensus ?? "unavailable";

  let card = councilCardSchema.parse({
    runId: run.id,
    status,
    questionPreview,
    participantCount,
    roundsCompleted,
    recommendation,
    persuasionShifts,
    tradeOffs,
    consensus,
  });

  // Enforce strict 8 KiB budget
  while (!fitsTimelineCardBudget(card) && recommendation.length > 100) {
    recommendation = truncateUtf8Text(
      recommendation,
      Math.floor(recommendation.length * 0.75),
    );
    persuasionShifts = persuasionShifts.slice(0, 1);
    tradeOffs = tradeOffs.slice(0, 1);
    card = councilCardSchema.parse({
      runId: run.id,
      status,
      questionPreview,
      participantCount,
      roundsCompleted,
      recommendation,
      persuasionShifts,
      tradeOffs,
      consensus,
    });
  }

  if (
    Buffer.byteLength(JSON.stringify(card), "utf8") > COUNCIL_CARD_MAX_BYTES
  ) {
    card = councilCardSchema.parse({
      runId: run.id,
      status,
      questionPreview: truncateUtf8Text(questionPreview, 120),
      participantCount,
      roundsCompleted,
      recommendation: truncateUtf8Text(recommendation, 400),
      persuasionShifts: [],
      tradeOffs: [],
      consensus,
    });
  }

  return card;
}
