# Shared Agent Guidelines (AGENTS.md)

This file defines shared engineering, workflow, and safety rules for all coding agents (**Antigravity**, **Codex**, and **Claude Code**; **GitHub Copilot** is manual-only and excluded from automated routing).

## 1. Repository Language Policy
- **All committed filenames, documentation, code comments, scripts, and Git commit messages must be written in English.**
- Conversational chat replies to the user may use the user's preferred language.

## 2. Two-Track Workflow (Quota-Conscious)
- **Fast Track (~80% of tasks — single-agent direct)**: For bug fixes, 1–5 file edits, or clear small features, dispatch **one** appropriately chosen worker to read, implement, test, and commit end-to-end. Do not spawn extra design/review agents or generate ceremonial `docs/` files.
- **Full Pipeline (~20% of tasks — multi-agent team)**: Reserve full orchestration (`P0 architecture -> parallel isolated worktree dev -> review -> integration acceptance`) for new subsystems, cross-layer features, or high-risk refactors.
- **Expert Council (manual trigger only)**: For exceptionally hard design or debugging problems, follow `.agents/skills/expert-council/SKILL.md` only when explicitly requested by the user.

## 3. Role & Importance Routing
Use `python3 scripts/quota_router.py --role <role>` before spawning a new task (see `.agents/rules/quota-routing.md` for thresholds and auto-detection of standalone Claude login):
- **Orchestrator & Requirements Chat**: `antigravity/gemini-4-neon`
- **P0 Architecture (`architecture`)**: `claude/claude-fable-5-2` (once standalone Claude is logged in) -> `codex/gpt-6.3-astra` (xhigh) -> `antigravity/gemini-4-neon` -> `antigravity/gemini-4-carbon`
- **P1 Acceptance (`acceptance`)**: `claude/claude-opus-5-6` -> `antigravity/gemini-4-neon` -> `antigravity/gemini-4-carbon`
- **P1 Hard Dev / Debugging (`hard-dev`)**: `claude/claude-opus-5-6` -> `antigravity/claude-opus-5-5` (3p pool when `>= 25%`) -> `antigravity/gemini-4-neon` -> `antigravity/gemini-4-carbon` *(never `gpt-6.3-astra`)*
- **P1 Code Review (`review`)**: `claude/claude-opus-5-6` -> `antigravity/gemini-4-neon` *(never `gpt-6.3-astra`)*
- **P2 Regular Feature Dev (`feature`)**: `claude/claude-opus-5-6` when Opus quota is **Abundant (`>= 60%`)**; otherwise `antigravity/gemini-4-neon` (Low/Medium thinking)
- **P3 Simple Coding (`simple-dev`)**: `antigravity/gemini-helium` — **strictly** limited to tasks meeting all 4 criteria: (1) 1–3 files, no schema/API/architecture changes; (2) mechanical/well-patterned work (unit tests, mocks, styling/copy tweaks, boilerplate/CRUD fields, lint/config fixes, exact-line simple bugs); (3) immediately verifiable via test/typecheck/lint/diff; (4) low risk (no auth, billing, concurrency, or state-machine changes). **1-round escalation fuse**: if 1 pass fails or drifts, escalate immediately to `antigravity/gemini-4-neon`.
- **P3 Documentation**: Routine technical docs (`docs`) -> `antigravity/gemini-4-neon` (Medium); long-form deep specs (`docs-deep`) -> `antigravity/gemini-4-carbon`.

## 4. Git Discipline, Automation & Hard Redlines
- **Isolated Worktrees**: Run every write task in an isolated **Git Worktree** and dedicated branch. Never edit the main branch working directory directly.
- **Frequent Atomic Commits**: Commit immediately in English after every small, verified milestone (do not accumulate large uncommitted diffs).
- **Authorized End-to-End Delivery**: After independent verification passes with relevant checks green, the orchestrator is authorized to `git push`, merge into `main`, deploy using project scripts, and clean up finished temporary worktrees.
- **Non-Negotiable Hard Redlines**:
  1. **NEVER** run `git push --force` or rewrite shared remote Git history.
  2. **NEVER** commit or log secrets, API keys, tokens, pairing URLs, or personal credentials.
  3. **NEVER** silently fall back to pay-as-you-go API billing when a subscription hits a rate limit.

## 5. Documentation Locations (Use Only When Needed)
- Major specs & decisions: `docs/requirements/`, `docs/architecture/`, `docs/tasks/`, `docs/acceptance/`
- Rules & skills: `.agents/rules/`, `.agents/skills/`
