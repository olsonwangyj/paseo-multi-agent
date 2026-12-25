# Dual-Machine Setup & Mobile Control TODO

> Last updated: 2026-12-25 (updated on ROG host after syncing `main`, configuring ROG agent profiles, and verifying `quota_router.py` on Windows)  
> Reference runbook: [docs/dual-machine-checklist.md](../dual-machine-checklist.md)  
> Base commit: `main` @ `38c4abd`

## Current Status Summary

- **Mac host (`mac`)**: Core Paseo + CLI setup is complete, built-in tools & orchestration are enabled, 6 Agent Profiles are configured, protected Relay + daemon password are verified live, **Mac -> ROG** connected host is **`online`** (`0.22.3`, full permissions including `workspace.read/write/manage`), and live control from **Paseo Mobile** is verified.
- **Windows / ROG host (`rog`)**: Native Windows setup is complete (`paseo 0.22.3`, `agy 1.6.2`, `claude 2.1.352`, `codex 0.169.0`, `copilot 1.0.129` — all 4 providers reported `available`), Relay + built-in tools + orchestration + 6 matching Agent Profiles are enabled, `paseo-multi-agent` is synced on `main` and registered as a Paseo project, `scripts/quota_router.py` is verified on Windows, and **ROG -> Mac** connected host is configured with full permissions. *(Note: Claude subscription login is intentionally deferred until subscribing in Singapore — strictly subscription-only, zero API keys.)*
- **Next milestone**: Both hosts have completed local setup and Agent Profiles. Next up (when both hosts are awake): run Section 2 bidirectional subagent dispatch checks, mobile cellular/handoff verification, Mac CLI smoke prompts, and the E2E trial.

---

## 1. Mac Host & Mobile Control

- [x] Install Paseo Desktop & CLI (`paseo 0.22.3`) and confirm background daemon is running.
- [x] Install and make all 4 CLIs available in Paseo:
  - `agy` `1.6.1` (`antigravity` provider: `available`)
  - `claude` `2.1.355` (`claude` provider: `available`)
  - `codex` `0.179.0` (`codex` provider: `available`)
  - `copilot` `1.0.129` (`copilot` provider: `available`)
- [x] Confirm `ANTHROPIC_API_KEY` is unset in the shell environment (uses subscription auth, not API billing).
- [x] Clone `paseo-multi-agent` repository on Mac (`main`, synced to `7b28173` via `ssh.github.com:443`).
- [x] Enable Paseo Relay (`daemon.relay.enabled = true`).
- [x] Enable built-in tools & orchestration (`daemon.tools.enabled = true`, `daemon.tools.groups.orchestration = true`).
- [x] Verify **Mac <-> Paseo Mobile** live control (currently verified in this session).
- [x] Verify daemon password protection & `requireProtectedSecurity` in Paseo Desktop security settings (verified live during ROG -> Mac protected relay handshake).
- [ ] Run a quick subscription smoke prompt on `claude`, `codex`, and `copilot` CLIs individually (Antigravity verified live).
- [x] Create the **Orchestrator Agent Profile** on Mac (`daemon.agentProfiles` configured with `orchestrator`, `architect-codex`, `deep-carbon`, `fast-helium`, `opus-3p`, and `claude-bypass`, all defaulting to full-access/bypass modes with [prompts/orchestrator-system-prompt.txt](../../prompts/orchestrator-system-prompt.txt)).
- [ ] Test **Paseo Mobile** access over cellular data (off Wi-Fi).
- [x] Fix GitHub Git transport on Mac under proxy TUN mode (configured `Host github.com` in `~/.ssh/config` to use `ssh.github.com:443`).

---

## 2. Windows / ROG Host Setup

- [x] Decide Phase 1 environment on ROG: **all native Windows** selected (WSL2 stopped; single desktop-managed Paseo daemon).
- [x] Install Paseo Desktop & CLI (`paseo 0.22.3`) on ROG and confirm desktop-managed daemon is running.
- [x] Install all 4 CLIs on ROG and confirm `ANTHROPIC_API_KEY` & `OPENAI_API_KEY` are unset:
  - `agy` `1.6.2` (`antigravity` provider: `available`)
  - `codex` `0.169.0` (`codex` provider: `available`)
  - `claude` `2.1.352` (`claude` provider: `available`; subscription login deferred until Singapore — strictly subscription-only, no API billing)
  - `copilot` `1.0.129` (`copilot` provider: `available`)
- [x] Independently `git clone` `paseo-multi-agent` on ROG (via HTTPS), sync to `main`, and register as a Paseo project.
- [x] Enable Relay (`daemon.relay.enabled = true`, `requireProtectedSecurity = true`), built-in tools (`daemon.tools.enabled = true`), and orchestration (`daemon.tools.groups.orchestration = true`) on ROG.
- [x] Create the matching **Orchestrator Agent Profile** on ROG (`daemon.agentProfiles` configured with `orchestrator`, `architect-codex`, `deep-carbon`, `fast-helium`, `opus-3p`, and `claude-bypass`, all defaulting to full-access/bypass modes with [prompts/orchestrator-system-prompt.txt](../../prompts/orchestrator-system-prompt.txt), live-reloaded and verified via `list_profiles`).
- [ ] **Human-to-Host Access**: ROG paired with Paseo Mobile / UI; verify cellular data test & full desktop UI cross-check.
- [x] **Agent-to-Host Access**:
  - [x] **ROG -> Mac**: Registered as `mac` via `relay://` URI with password (bypassing Windows `paseo.cmd` `&` splitting) and verified **`online`** (`0.22.3`, full permissions).
  - [x] **Mac -> ROG**: Registered as `rog` via protected `relay://` link and verified **`online`** on Mac (`paseo host ls` / `inspect`: `0.22.3`, full permissions including `workspace.read/write/manage`, `error: null`).

---

## 3. Bidirectional Dispatch & E2E Trial

- [ ] **Mac -> ROG check**: Spawn approval-required Codex subagent on ROG from Mac orchestrator thread to verify `HEAD`, branch, `git status`, and `git --version`.
- [ ] **ROG -> Mac check**: Spawn approval-required Claude Code subagent on Mac from ROG orchestrator thread and confirm matching commit SHA.
- [ ] **Mobile Handoff check**: Open the primary thread on Paseo Mobile, list outputs without spawning new tasks, and verify child logs & approval prompts.
- [ ] **End-to-End Trial (`docs/quickstart-trial.md`)**:
  - [ ] Align acceptance checklist in orchestrator thread and wait for explicit go-ahead.
  - [ ] Codex (ROG, read-only) produces design outline, command sources, and risks.
  - [ ] Claude Code (Mac, isolated worktree) creates `docs/quickstart-trial.md` without stray edits.
  - [ ] Independent acceptance verification passes (exact file contents + `git status --short --untracked-files=all`).

---

## 4. Follow-Up Automation

- [x] Implement `scripts/quota_router.py` using `paseo usage --json` + automatic `claude auth status` login detection per [.agents/rules/quota-routing.md](../../.agents/rules/quota-routing.md) (4-tier abundance/headroom watermarks, P0-P3 role routing, Copilot excluded from auto-routing).
- [x] Add `.agents/skills/expert-council/SKILL.md` for manual-trigger 3-round multi-model blind debate & convergence.
