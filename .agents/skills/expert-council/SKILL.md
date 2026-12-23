---
name: expert-council
description: >-
  Run a structured, quota-disciplined 3-round multi-model debate across the
  strongest available model families in Paseo (blind proposals -> anonymous
  cross-critique & persuasion -> forced convergence) to solve exceptionally
  hard architecture, debugging, or trade-off problems. Manual trigger only.
---

# Expert Council (Multi-Model Debate & Convergence)

> **Trigger Rule:** Run **only** when the user explicitly asks for an Expert Council / multi-model debate on a hard problem. Never trigger automatically for routine work.

## 1. Assemble the Panel
Run `python3 scripts/quota_router.py --role council` to select up to **3 panelists from distinct model families** based on live quota and login state:
- **Codex family**: `codex/gpt-6.3-astra` (`xhigh` thinking) — rigorous boundaries, failure modes, edge cases
- **Gemini family**: `antigravity/gemini-4-carbon` (fallback: `antigravity/gemini-4-neon`, `high`/`xhigh`) — whole-repo reasoning, long-horizon synthesis
- **Claude family**: `claude/claude-fable-5-2` or `claude/claude-opus-5-6` (once standalone Claude is logged in), else `antigravity/claude-opus-5-5` (when `antigravity:3p` pool is `>= 10%`) — system abstraction and maintainability

If only 2 families are currently eligible, proceed cleanly with a 2-expert panel. The primary **`antigravity/gemini-4-neon`** orchestrator thread acts as **Moderator** (does not bias Round 1).

## 2. Three-Round Convergence Protocol

All panelists operate in **read-only mode** (no code edits during debate) and may run across `mac` and `rog` in parallel via Paseo `create_agent` (`subscribe: true`).

### Round 1 — Blind Independent Proposals (Parallel)
Spawn all panelists simultaneously with the exact same problem statement, repository context, and constraints. Panelists **cannot** see each other's outputs. Require each panelist to keep the response concise (under ~400 words) with 3 fixed sections:
1. **Proposed Solution** (concrete design, interfaces, or root-cause fix)
2. **Key Assumptions** (what must hold true)
3. **Top 2 Risks / Weaknesses** of their own proposal

### Round 2 — Anonymous Cross-Critique & Persuasion (Parallel, Cache-Friendly)
Anonymize Round 1 outputs as **Proposal A**, **Proposal B**, and **Proposal C** (strip model/provider names to prevent brand bias). Send the anonymized packet back to each panelist's **existing session** via `send_agent_prompt` (reusing prompt cache) and require 3 explicit sections:
1. **Where I Was Persuaded**: Specific ideas from other proposals that are strictly stronger than my own and should be adopted.
2. **Hard Objections**: Concrete technical flaws, counterexamples, or broken invariants in other proposals (no vague praise or hand-waving).
3. **Updated Position**: Either endorse a specific proposal (with exact patches) or state your revised synthesis.

**Early-Stop Check (Quota Saver):** If Round 2 reaches clear consensus (unanimous, or 2-to-1 where the minority raises no unresolved hard technical flaw), **stop immediately** and proceed to the Final Synthesis. Skip Round 3.

### Round 3 — Final Convergence Vote (Only If Core Disagreement Remains)
Extract only the **1–2 unresolved points of contention** and send them back to the existing sessions via `send_agent_prompt`. Ask each panelist for a crisp final vote (under ~200 words): either concede and adopt the strongest option, or state the exact trade-off condition under which their choice wins. **Hard cap: never exceed 3 rounds.**

## 3. Final Council Resolution (Moderator Output)
Present a concise decision brief to the user:
1. **Recommended Solution**: Unified design incorporating the strongest points endorsed during debate.
2. **Key Persuasion Shifts**: Which concrete arguments changed minds and which hidden pitfalls were caught early.
3. **Remaining Trade-Offs (If Any)**: Clear A vs. B options for the user to decide if panelists still diverge on a product or risk preference.
