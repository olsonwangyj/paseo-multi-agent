# Paseo Multi-Agent Workspace

Shared rules, prompts, skills, quota routing, and checklists for running multiple AI coding agents across a dual-machine setup (**macOS + Windows**) powered by **Paseo** and **Git Worktrees**.

## Active Providers & Roles
- **Antigravity (`agy`)** — Primary orchestrator (`gemini-4-neon`), fast simple coding (`gemini-helium`), deep long-form work (`gemini-4-carbon`), plus built-in 3p pool (`claude-opus-5-5`)
- **Codex (`codex`)** — P0 architecture design (`gpt-6.3-astra`) and Expert Council panelist
- **Claude Code (`claude`)** — Auto-detected via `claude auth status`; unlocks `claude-fable-5-2` (P0 architecture) and `claude-opus-5-6` (P1/P2) automatically once signed in
- **GitHub Copilot (`copilot`)** — Installed as an optional manual tool (excluded from automated dispatch)

All providers reuse local CLI subscriptions — no pay-as-you-go API fallback.

## Repository Layout

```text
paseo-multi-agent/
├── AGENTS.md                           # Shared rules, two-track workflow & English policy
├── CLAUDE.md                           # Claude Code worker instructions
├── .agents/
│   ├── rules/
│   │   └── quota-routing.md            # Importance-tiered & abundance-aware routing policy
│   └── skills/
│       └── expert-council/
│           └── SKILL.md                # 3-round blind multi-model debate & convergence skill
├── prompts/
│   └── orchestrator-system-prompt.txt  # Concise system prompt for Paseo orchestrator
├── scripts/
│   └── quota_router.py                 # Live quota & login-aware model picker CLI
└── docs/
    ├── dual-machine-checklist.md       # Setup, bidirectional dispatch, and trial runbook
    └── tasks/
        └── dual-machine-todo.md        # Live dual-machine progress tracker
```

## Quick Commands

```bash
# Check live quota pools, watermarks, and standalone Claude login detection
python3 scripts/quota_router.py --status

# Pick optimal provider/model for a task role (one-line output for orchestrator)
python3 scripts/quota_router.py --role architecture
python3 scripts/quota_router.py --role hard-dev
python3 scripts/quota_router.py --role feature
python3 scripts/quota_router.py --role simple-dev
python3 scripts/quota_router.py --role council
```

## Multi-Machine Sync Principles

- **Synced via this repository (English-only)**: Prompts, shared rules, skills, scripts, docs, and checklists.
- **Kept strictly local on each machine**: Installed binaries, account sign-in credentials, device pairing tokens, daemon passwords, local session databases, and host-specific absolute paths.
- **Application repositories**: Clone independently on Mac and Windows; collaborate via Git Worktrees, frequent atomic commits, branches, and PRs. Never sync live `.git` directories with cloud drives or Syncthing.
