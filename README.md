# Paseo Multi-Agent Workspace

Shared rules, prompts, checklists, and orchestration configuration for running multiple AI coding agents across a dual-machine setup (**macOS + Windows / WSL2**) powered by **Paseo** and **Git Worktrees**.

## Supported Providers
- **Antigravity (`agy`)** — Orchestration (Gemini models), planning, requirements, and acceptance verification
- **Codex (`codex`)** — Architecture design, technical review, and scoped implementation
- **Claude Code (`claude`)** — Core feature implementation, debugging, and test fixing
- **GitHub Copilot (`copilot`)** — Additional parallel capacity (unit tests, scaffolding, and quota overflow)

All providers reuse existing local CLI subscriptions — no separate API billing required.

## Repository Layout

```text
paseo-multi-agent/
├── AGENTS.md                           # Shared rules for all agents
├── CLAUDE.md                           # Claude Code entry rules (references AGENTS.md)
├── .agents/
│   ├── rules/
│   │   └── quota-routing.md            # Draft quota-aware dispatch & fallback policy
│   └── skills/                         # Reusable workflow skills
├── prompts/
│   └── orchestrator-system-prompt.txt  # System prompt for the Paseo orchestrator agent
├── docs/
│   ├── dual-machine-checklist.md       # Setup, bidirectional dispatch, and trial runbook
│   ├── requirements/                   # Requirement specs
│   ├── architecture/                   # Architecture proposals
│   ├── tasks/                          # Task cards and execution notes
│   └── acceptance/                     # Acceptance verification reports
└── scripts/                            # Cross-machine helper scripts
```

## Multi-Machine Sync Principles

- **Synced via this repository (Private)**: Prompts, shared rules, skills, docs, non-secret `paseo.json` templates, and helper scripts.
- **Kept strictly local on each machine**: Installed binaries (`paseo`, `agy`, `claude`, `codex`, `copilot`), account sign-in credentials, device pairing tokens, daemon passwords, local session databases, and machine-specific absolute paths.
- **Application code repositories**: Clone each project independently on Mac and Windows/WSL2. Use **Git Worktrees**, feature branches, and pull requests to exchange work. Never sync live `.git` working directories with cloud drives or Syncthing.

## Quickstart for Adding a New Machine

1. Install **Paseo Desktop** (includes the local daemon and `paseo` CLI).
2. Install and sign in to your local CLIs: `agy` (1.5.1+), `claude`, `codex`, and optionally `copilot`.
   - Confirm `ANTHROPIC_API_KEY` is not accidentally set in your shell environment if you intend to use a Claude subscription.
3. Enable remote access and built-in orchestration:
   ```bash
   paseo daemon config set daemon.relay.enabled true
   paseo daemon config set daemon.tools.enabled true
   paseo daemon config set daemon.tools.groups.orchestration true
   paseo reload
   ```
   *(Optionally enable Tailscale direct connections in Paseo if your network/proxy setup allows it.)*
4. Pair your devices with `paseo pair` and register peer daemons bidirectionally using `paseo host add`.
5. Follow [docs/dual-machine-checklist.md](docs/dual-machine-checklist.md) to verify cross-machine dispatch.
