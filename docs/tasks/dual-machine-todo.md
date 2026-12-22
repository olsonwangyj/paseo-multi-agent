# Dual-Machine Setup & Mobile Control TODO

> Last updated: 2026-12-23 (updated via Paseo Mobile controlling Mac host)  
> Reference runbook: [docs/dual-machine-checklist.md](../dual-machine-checklist.md)  
> Base commit: `main` @ `8f6f242`

## Current Status Summary

- **Mac host (`mac`)**: Core Paseo + CLI setup is complete, built-in tools & orchestration are enabled, Relay is active, and live control from **Paseo Mobile** is verified.
- **Windows / ROG host (`rog`)**: Not yet configured or registered (`paseo host ls` / `list_hosts` currently shows `0` remote hosts).
- **Next milestone**: Configure Mac orchestrator profile + fix GitHub Git transport under proxy TUN, then bring Windows/ROG online and complete bidirectional dispatch tests.

---

## 1. Mac Host & Mobile Control

- [x] Install Paseo Desktop & CLI (`paseo 0.22.3`) and confirm background daemon is running.
- [x] Install and make all 4 CLIs available in Paseo:
  - `agy` `1.6.1` (`antigravity` provider: `available`)
  - `claude` `2.1.355` (`claude` provider: `available`)
  - `codex` `0.179.0` (`codex` provider: `available`)
  - `copilot` `1.0.129` (`copilot` provider: `available`)
- [x] Confirm `ANTHROPIC_API_KEY` is unset in the shell environment (uses subscription auth, not API billing).
- [x] Clone `paseo-multi-agent` repository on Mac (`main` @ `8f6f242`).
- [x] Enable Paseo Relay (`daemon.relay.enabled = true`).
- [x] Enable built-in tools & orchestration (`daemon.tools.enabled = true`, `daemon.tools.groups.orchestration = true`).
- [x] Verify **Mac <-> Paseo Mobile** live control (currently verified in this session).
- [ ] Verify daemon password protection & `requireProtectedSecurity` in Paseo Desktop security settings.
- [ ] Run a quick subscription smoke prompt on `claude`, `codex`, and `copilot` CLIs individually (Antigravity verified live).
- [ ] Create the **Orchestrator Agent Profile** on Mac (`list_profiles` currently returns `0` profiles): Antigravity + Gemini model + `Default` approval mode + [prompts/orchestrator-system-prompt.txt](../../prompts/orchestrator-system-prompt.txt).
- [ ] Test **Paseo Mobile** access over cellular data (off Wi-Fi).
- [ ] Fix GitHub Git transport on Mac under proxy TUN mode (port `22` to `github.com` is closed by TUN; configure SSH over `ssh.github.com:443` or switch `origin` to HTTPS with `gh auth`).

---

## 2. Windows / ROG Host Setup

- [ ] Decide Phase 1 environment on ROG: **all inside WSL2** or **all native Windows** (do not run two Paseo daemons at once).
- [ ] Install Paseo Desktop & CLI on ROG; keep plugged in, online, and awake for testing.
- [ ] Install and sign in to `agy` (1.5.1+), `claude`, `codex`, and optionally `copilot` on ROG; confirm `ANTHROPIC_API_KEY` is unset.
- [ ] Independently `git clone` `paseo-multi-agent` (and test repo) on ROG and sync to the same remote `main` commit.
- [ ] Enable Relay, built-in tools, and orchestration on ROG (`daemon.relay.enabled`, `daemon.tools.enabled`, `daemon.tools.groups.orchestration`) and run `paseo reload`.
- [ ] Create the matching **Orchestrator Agent Profile** on ROG.
- [ ] **Human-to-Host Access**: Pair ROG into Mac's Paseo UI, Mac into ROG's Paseo UI, and ROG into Paseo Mobile (`paseo pair`).
- [ ] **Agent-to-Host Access**: Run bidirectional `paseo host add` (Mac -> ROG and ROG -> Mac) and confirm both hosts appear in `paseo host ls` / `list_hosts`.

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

- [ ] Implement `scripts/check-quota.*` using `paseo usage --json` per [.agents/rules/quota-routing.md](../../.agents/rules/quota-routing.md) once dual-machine orchestration is validated.
