# Paseo Multi-Agent Workspace

Paseo plugins, quota-aware routing CLI, and executable repository policy checks for running multi-agent coding workflows on macOS and Windows.

## Paseo Plugins

- **[Capsule Sync (`plugins/paseo-capsule-sync`)](plugins/paseo-capsule-sync/README.md)** — Encrypted, serverless cross-machine handoff for Paseo conversations and 3-layer Git worktrees (Cloudflare R2 + `age` encryption + OS native secret stores + wake auto-restore).
  ```bash
  paseo plugin add git:olsonwangyj/paseo-multi-agent:plugins/paseo-capsule-sync
  ```
- **[Orchestrator Kit (`plugins/paseo-orchestrator-kit`)](plugins/paseo-orchestrator-kit/README.md)** — Provider-agnostic quota-aware role routing, deterministic manual 3-round expert council, scoped workflow instructions, and code-level guardrails.
  ```bash
  paseo plugin add git:olsonwangyj/paseo-multi-agent:plugins/paseo-orchestrator-kit
  ```

## Repository Layout

```text
paseo-multi-agent/
├── AGENTS.md                        # Minimal agent verification & safety rules
├── LICENSE                          # MIT License
├── .github/workflows/ci.yml         # CI: repo lint, Python tests, plugin typecheck/test/pack
├── .githooks/                       # Optional pre-commit & commit-msg hooks
├── plugins/
│   ├── paseo-capsule-sync/          # Encrypted serverless cross-machine handoff plugin
│   └── paseo-orchestrator-kit/      # Provider-agnostic router, council, prompt & guardrails plugin
├── scripts/
│   ├── quota_router.py              # Live quota & login-aware model picker CLI
│   ├── install_global_router.py     # Installs global `quota-router` CLI & optional profile sync
│   └── repo_lint.py                 # Executable English, secret, boundary, registry & link linter
└── tests/                           # Standard-library Python tests for router, installer & linter
```

## Quick Commands

```bash
# Install global `quota-router` CLI into ~/.paseo/bin
python scripts/install_global_router.py

# Check live quota pools and pick optimal model for a role
quota-router --status
quota-router --role architecture
quota-router --role feature

# Run all executable repository checks
python scripts/repo_lint.py
python -m unittest discover -s tests -v

# Enable optional local Git hooks
git config core.hooksPath .githooks
```
