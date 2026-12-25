# Shared Agent Guidelines (AGENTS.md)

This file defines shared engineering, workflow, and safety rules for all coding agents (**Antigravity**, **Codex**, and **Claude Code**; **GitHub Copilot** is manual-only and excluded from automated routing).

## 1. Repository Language Policy
- **All committed filenames, documentation, code comments, scripts, and Git commit messages must be written in English.**
- Conversational chat replies to the user may use the user's preferred language.

## 2. Three-Track Adaptive Workflow (Quota-Conscious)
Before creating or editing any project file, the orchestrator must emit a brief 4-line **Task Triage** block (`Scope`, `Track`, `Routing`, `Plan`). Clear, detailed requirements reduce ambiguity — **not** implementation complexity; never downgrade a new subsystem or cross-layer task to Solo simply because the prompt is detailed.

- **Track 0 — Direct Solo (main thread)**: Allowed **only** when all criteria hold: `<= 3` files, single module/layer, low risk, no new subsystem/architecture (or empty-repo cold start: `git init` + minimal scaffold + initial commit only), or when the user explicitly requests direct solo execution.
- **Track 1 — Fast Track (1 Paseo worker + isolated worktree)**: For `4–8` files, clear single-subsystem features, `hard-dev` debugging, or when a specialist model or worktree isolation adds clear value. Add 1 independent `review` worker if risk is non-trivial. Do not generate ceremonial `docs/` boilerplate.
- **Track 2 — Full Pipeline (multi-agent team)**: Mandatory if **any** trigger holds: building a **new project/plugin/subsystem from scratch**, cross-layer changes (e.g., `client + server + shared`) or `>= 9` files, high-risk architecture/state/concurrency/schema refactors, or cleanly parallelizable modules. Run `P0 architecture (read-only) -> parallel isolated worktree dev -> P1 review -> integration acceptance`. Avoid context hoarding in the main thread: pass reference paths directly to the P0 Architect instead of reading entire reference repos first.
- **Mid-Flight Escalation & Cold-Start Fuse**: If a Track 0 task or empty-repo bootstrap completes its initial commit or grows past `3` files / `~200` lines, stop editing in the main thread, commit the checkpoint, and escalate to Track 1 or Track 2 in an isolated Git Worktree.
- **Expert Council (manual trigger only)**: For exceptionally hard design or debugging problems, follow `.agents/skills/expert-council/SKILL.md` only when explicitly requested by the user.

## 3. Role & Importance Routing
Run `quota-router --role <role>` (installed globally to `~/.paseo/bin/quota_router.py` via `scripts/install_global_router.py`, or `python3 scripts/quota_router.py --role <role>` inside this repo) before spawning a new Track 1/2 task. If the CLI is unavailable in the active workspace, inspect live quotas and profiles directly via Paseo MCP `list_profiles` instead of skipping routing. See `.agents/rules/quota-routing.md` for thresholds and auto-detection of standalone Claude login:
- **Orchestrator & Requirements Chat**: `antigravity/gemini-4-neon`
- **P0 Architecture (`architecture`)**: `claude/claude-fable-5-2` (once standalone Claude is logged in) -> `codex/gpt-6.3-astra` (xhigh) -> `antigravity/gemini-4-neon` -> `antigravity/gemini-4-carbon`
- **P1 Acceptance (`acceptance`)**: `claude/claude-opus-5-6` -> `antigravity/gemini-4-neon` -> `antigravity/gemini-4-carbon`
- **P1 Hard Dev / Debugging (`hard-dev`)**: `claude/claude-opus-5-6` -> `antigravity/claude-opus-5-5` (3p pool when `>= 25%`) -> `antigravity/gemini-4-neon` -> `antigravity/gemini-4-carbon` *(never `gpt-6.3-astra`)*
- **P1 Code Review (`review`)**: `claude/claude-opus-5-6` -> `antigravity/gemini-4-neon` *(never `gpt-6.3-astra`)*
- **P2 Regular Feature Dev (`feature`)**: `claude/claude-opus-5-6` when Opus quota is **Abundant (`>= 60%`)**; otherwise `antigravity/gemini-4-neon` (Low/Medium thinking)
- **P3 Simple Coding (`simple-dev`)**: `antigravity/gemini-helium` — **strictly** limited to tasks meeting all 4 criteria: (1) 1–3 files, no schema/API/architecture changes; (2) mechanical/well-patterned work (unit tests, mocks, styling/copy tweaks, boilerplate/CRUD fields, lint/config fixes, exact-line simple bugs); (3) immediately verifiable via test/typecheck/lint/diff; (4) low risk (no auth, billing, concurrency, or state-machine changes). **1-round escalation fuse**: if 1 pass fails or drifts, escalate immediately to `antigravity/gemini-4-neon`.
- **P3 Documentation**: Routine technical docs (`docs`) -> `antigravity/gemini-4-neon` (Medium); long-form deep specs (`docs-deep`) -> `antigravity/gemini-4-carbon`.

## 4. Git Discipline, Automation & Hard Redlines
- **Isolated Worktrees**: Run every Track 1 and Track 2 write task in an isolated **Git Worktree** and dedicated branch. Never edit the main branch working directory directly (the only exception is a Track 0 empty-repo cold start limited to `git init` + minimal initial commit before opening worktrees).
- **Frequent Atomic Commits**: Commit immediately in English after every small, verified milestone (do not accumulate large uncommitted diffs).
- **Authorized End-to-End Delivery**: After independent verification passes with relevant checks green, the orchestrator is authorized to `git push`, merge into `main`, deploy using project scripts, and clean up finished temporary worktrees.
- **Non-Negotiable Hard Redlines**:
  1. **NEVER** skip the upfront Task Triage or keep coding solo in the main thread past the 3-file / bootstrap fuse when a task qualifies for Track 1 or Track 2.
  2. **NEVER** run `git push --force` or rewrite shared remote Git history.
  3. **NEVER** commit or log secrets, API keys, tokens, pairing URLs, or personal credentials.
  4. **NEVER** silently fall back to pay-as-you-go API billing when a subscription hits a rate limit.

## 5. Documentation Locations (Use Only When Needed)
- Major specs & decisions: `docs/requirements/`, `docs/architecture/`, `docs/tasks/`, `docs/acceptance/`
- Rules & skills: `.agents/rules/`, `.agents/skills/`
