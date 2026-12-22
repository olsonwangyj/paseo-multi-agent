# Shared Agent Guidelines (AGENTS.md)

This file defines shared collaboration and engineering guidelines for all coding agents (**Antigravity**, **Codex**, **Claude Code**, and **GitHub Copilot**).

## 1. Default Role Division
- **Antigravity (Gemini)**: Requirements clarification, task orchestration, cross-machine dispatch, and independent acceptance verification (see `prompts/orchestrator-system-prompt.txt`).
- **Codex**: Architecture design, interface and data contracts, independent code review, and well-scoped implementation when quota allows.
- **Claude Code**: Core feature implementation, multi-file refactoring, debugging, and test fixes.
- **GitHub Copilot**: Supplemental coding, unit tests, scaffolding, and overflow capacity when primary providers approach quota limits.

## 2. Repository & Branch Isolation
- Every write task must run in an isolated **Git Worktree** on a dedicated branch. Never edit the main branch working directory directly.
- Do not run `git push`, merge into the main branch, deploy, or delete unconfirmed workspaces without explicit human authorization.
- Never write secrets, API keys, tokens, pairing URLs, or personal credentials into code, commits, task cards, or documentation.

## 3. Documentation Locations
- Requirement specs: `docs/requirements/`
- Architecture designs: `docs/architecture/`
- Task records: `docs/tasks/`
- Acceptance reports: `docs/acceptance/`
- Quota routing policy (draft): `.agents/rules/quota-routing.md`
