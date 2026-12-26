# Paseo Multi-Agent Workspace

Shared rules, prompts, skills, quota routing, checklists, and Paseo plugins for running multiple AI coding agents across a dual-machine setup (**macOS + Windows**) powered by **Paseo** and **Git Worktrees**.

## Paseo Plugins

- **[Capsule Sync (`plugins/paseo-capsule-sync`)](plugins/paseo-capsule-sync/README.md)** — Encrypted, serverless cross-machine handoff for Paseo conversations and 3-layer Git worktrees (Cloudflare R2 + `age` encryption + OS native secret stores + wake auto-restore).
  ```bash
  paseo plugin add git:olsonwangyj/paseo-multi-agent:plugins/paseo-capsule-sync
  ```

## Adaptive Three-Track Workflow
Before editing code, the orchestrator emits a 4-line **Task Triage** (`Scope`, `Track`, `Routing`, `Plan`) and chooses the lightest track that fits the task's actual complexity:
- **Track 0 — Direct Solo**: `<= 3` files, single module/layer, low risk (or empty-repo `git init` + initial commit bootstrap only). Enforces a hard mid-flight fuse if scope grows past 3 files / ~200 lines.
- **Track 1 — Fast Track**: `4–8` files, single-subsystem feature, or `hard-dev` debugging -> 1 Paseo worker in an isolated Git Worktree (+ optional independent review).
- **Track 2 — Full Pipeline**: New project/plugin/subsystem from scratch, cross-layer changes, `>= 9` files, or high-risk architecture -> `P0 architecture (read-only) -> parallel isolated worktree dev -> P1 review -> integration acceptance`.
- **Expert Council (manual trigger only)**: 3-round blind multi-model debate via `.agents/skills/expert-council/SKILL.md`.

## Active Providers & Roles
- **Antigravity (`agy`)** — Primary orchestrator (`gemini-4-neon`), fast simple coding (`gemini-helium`), deep long-form work (`gemini-4-carbon`), plus built-in 3p pool (`claude-opus-5-5`)
- **Codex (`codex`)** — P0 architecture design (`gpt-6.3-astra`) and Expert Council panelist
- **Claude Code (`claude`)** — Auto-detected via `claude auth status`; unlocks `claude-fable-5-2` (P0 architecture) and `claude-opus-5-6` (P1/P2) automatically once signed in
- **GitHub Copilot (`copilot`)** — Installed as an optional manual tool (excluded from automated dispatch)

All providers reuse local CLI subscriptions — no pay-as-you-go API fallback.

## Repository Layout

```text
paseo-multi-agent/
├── LICENSE                             # MIT License
├── AGENTS.md                           # Shared rules, 3-track triage workflow & English policy
├── CLAUDE.md                           # Claude Code worker instructions
├── .agents/
│   ├── rules/
│   │   └── quota-routing.md            # Importance-tiered & abundance-aware routing policy
│   └── skills/
│       └── expert-council/
│           └── SKILL.md                # 3-round blind multi-model debate & convergence skill
├── plugins/
│   └── paseo-capsule-sync/             # Encrypted serverless cross-machine handoff Paseo plugin
├── prompts/
│   └── orchestrator-system-prompt.txt  # Concise system prompt for Paseo orchestrator
├── scripts/
│   ├── quota_router.py                 # Live quota & login-aware model picker CLI
│   └── install_global_router.py        # Installs global `quota-router` CLI & syncs Paseo profile
└── docs/
    ├── architecture/
    │   └── capsule-sync.md             # P0 architecture spec for paseo-capsule-sync
    ├── dual-machine-checklist.md       # Setup, bidirectional dispatch, and trial runbook
    └── tasks/
        └── dual-machine-todo.md        # Live dual-machine progress tracker
```

## Global Install & Profile Sync (Run Once Per Host)

Install `quota-router` globally into `~/.paseo/bin` so it works from **any** repository directory, and sync `prompts/orchestrator-system-prompt.txt` into your local Paseo `orchestrator` profile:

```bash
# macOS / Linux
python3 scripts/install_global_router.py --sync-profile

# Windows PowerShell
python scripts/install_global_router.py --sync-profile
```

## Quick Commands

```bash
# Check live quota pools, watermarks, and standalone Claude login detection (from any directory)
quota-router --status

# Pick optimal provider/model for a task role (one-line output for orchestrator)
quota-router --role architecture
quota-router --role hard-dev
quota-router --role feature
quota-router --role simple-dev
quota-router --role council
```

## Multi-Machine Sync Principles

- **Synced via this repository (English-only)**: Prompts, shared rules, skills, scripts, docs, and checklists.
- **Kept strictly local on each machine**: Installed binaries, account sign-in credentials, device pairing tokens, daemon passwords, local session databases, and host-specific absolute paths.
- **Application repositories**: Clone independently on Mac and Windows; collaborate via Git Worktrees, frequent atomic commits, branches, and PRs. Never sync live `.git` directories with cloud drives or Syncthing.
