# Paseo Dual-Machine Setup & Trial Checklist (Orchestrator Edition)

Use a non-sensitive test repository to validate **Mac -> Windows**, **Windows -> Mac**, and **Mobile handoff**. Both machines are peers: either can act as orchestrator or execution host, while each individual task has a single orchestrator. Hostnames below (`mac`, `rog`) are examples; select models actually available on each account.

**Primary Entry Point:** Use Paseo across desktop and mobile. Run the primary thread with **Antigravity** (using an available Gemini model). Delegate architecture/review to **Codex**, implementation to **Claude Code** (with **GitHub Copilot** available as optional extra capacity), and final acceptance to the primary orchestrator thread. No Raft, Paseo Hub, or extra API keys are required in Phase 1.

**Switching Devices:** Open the same Paseo conversation from another device — the task continues running on its original host. Google's [ACP session spec](https://antigravity.google/docs/ide/extensions/acp/#sessions) cannot directly resume sessions created inside the native Antigravity App or IDE; carry over goals, decisions, and open items into a new Paseo thread for existing projects.

> **Live Progress Tracker:** See [docs/tasks/dual-machine-todo.md](tasks/dual-machine-todo.md) for host-by-host progress and next steps (last updated `2026-12-25`).

## 1. Connect Both Machines

- [x] Install [Paseo Desktop](https://paseo.sh/docs/installation) on both computers (bundles the background daemon and `paseo` CLI). Label them `mac` and `rog`. Keep both plugged in, online, and awake during testing.
  - [x] `mac`: Paseo Desktop + CLI `0.22.3` installed and running.
  - [x] `rog`: Paseo Desktop + CLI `0.22.3` installed and running (desktop-managed daemon).
- [ ] Install and sign in to `agy` (1.5.1+), `claude`, `codex`, and optionally `copilot` on each host. Run a short test prompt on each CLI to verify active subscription billing. Confirm `ANTHROPIC_API_KEY` is not unintentionally set in the Claude Code environment (never paste secrets into chats).
  - [x] `mac`: `agy` (`1.6.1`), `claude` (`2.1.355`), `codex` (`0.179.0`), and `copilot` (`1.0.129`) installed and reported `available` in Paseo; `ANTHROPIC_API_KEY` is unset.
  - [ ] `mac`: Run individual CLI subscription smoke prompts on `claude`, `codex`, and `copilot` (Antigravity verified live).
  - [x] `rog`: `agy` (`1.6.2`), `codex` (`0.169.0`), `claude` (`2.1.352`), and `copilot` (`1.0.129`) installed and all 4 reported `available` in Paseo; `ANTHROPIC_API_KEY` & `OPENAI_API_KEY` are unset.
  - [ ] `rog`: Sign in to `claude` after subscribing in Singapore (subscription-only, no API billing).
- [x] Pick **one** environment on Windows for Phase 1: either run everything (repos, CLIs, sign-in, and Paseo daemon) inside **WSL2** and connect the Windows desktop UI to it, or run everything natively on **Windows**. Do not run two Paseo daemons simultaneously across Windows and WSL2.
  - [x] `rog`: Native Windows selected (WSL2 stopped; single Paseo daemon).
- [x] Independently `git clone` the same test repository on both machines and fetch remote tracking branches. Record each host's repo path, default branch, and base commit SHA. Never sync live `.git` directories with cloud drives or Syncthing.
  - [x] `mac`: `paseo-multi-agent` cloned on `main` (synced to `7b28173`; configured SSH `github.com` over `ssh.github.com:443` so `git pull`/`push` works cleanly under proxy TUN).
  - [x] `rog`: `paseo-multi-agent` cloned via HTTPS on `main`, synced to `38c4abd`, and registered as a Paseo project.
- [x] Configure remote access and security on both daemons:
  - Keep daemon password protection and `requireProtectedSecurity` enabled.
  - Enable **Paseo end-to-end encrypted Relay** (`paseo daemon config set daemon.relay.enabled true`) — works cleanly alongside local proxy TUN modes and mobile VPN apps.
  - Optionally enable **Tailscale** direct access if it does not conflict with your proxy/VPN setup.
  - Issue per-device pairing invitations via `paseo pair`; never commit pairing links into Git or paste them into task logs.
  - [x] `mac`: `daemon.relay.enabled = true`, daemon password protection, and `requireProtectedSecurity` verified live.
  - [x] `rog`: `daemon.relay.enabled = true` and `requireProtectedSecurity = true` verified live.
- [ ] **Human-to-Host Access:** Add each desktop to the other desktop's Paseo UI, and add both desktops to Paseo Mobile. Test mobile access over cellular data.
  - [x] `mac` <-> Paseo Mobile: Live mobile control verified.
  - [x] `rog`: Paired with Paseo Mobile / UI.
  - [ ] Cellular data test & full desktop UI cross-check: Pending.
- [x] **Agent-to-Host Access:** Confirm `paseo` runs in the terminal on both hosts. Run `paseo host add` on Mac to register ROG, and run `paseo host add` on ROG to register Mac (adding hosts in the desktop UI does not replace bidirectional daemon registration). Verify with `paseo host ls` on both hosts.
  - [x] `rog` -> `mac`: Registered as `mac` via `relay://` URI with password and verified `online` (`0.22.3`, full permissions).
  - [x] `mac` -> `rog`: Registered as `rog` via protected `relay://` link and verified `online` on Mac (`0.22.3`, full permissions including `workspace.read`, `workspace.write`, `workspace.manage`; `error: null`).
- [x] Confirm built-in tools and orchestration are enabled on both hosts (`daemon.tools.enabled = true`, `daemon.tools.groups.orchestration = true`). Create an orchestrator Agent Profile using Antigravity + an available Gemini model + `Default` approval mode, and attach [prompts/orchestrator-system-prompt.txt](../prompts/orchestrator-system-prompt.txt) as the system prompt (or send it as the opening message if your UI build does not expose a system prompt field).
  - [x] `mac`: `daemon.tools.enabled = true` and `daemon.tools.groups.orchestration = true` verified.
  - [x] `rog`: `daemon.tools.enabled = true` and `daemon.tools.groups.orchestration = true` verified.
  - [x] `mac` & `rog`: Orchestrator and specialist Agent Profiles (`orchestrator`, `architect-codex`, `deep-carbon`, `fast-helium`, `opus-3p`, `claude-bypass`) configured on both hosts.

## 2. Verify Bidirectional Cross-Host Dispatch

Open an existing workspace for the test repo on both machines. Run the two connection checks below inside a Paseo Antigravity orchestrator thread (replace bracketed placeholders first).

### Mac -> ROG Test

> Use Paseo's `list_hosts` to locate `rog`, query workspaces only on that host, and select `[ROG test workspace]`. Spawn an approval-required subagent using the signed-in Codex provider and `[model]`, explicitly passing `serverId`, `workspaceId`, and `provider`/`model`. Ask it to run only `git rev-parse HEAD`, `git branch --show-current`, `git status --short`, and `git --version`. Return target host, branch, commit SHA, working tree status, and Git version. Wait for the subagent to report back before summarizing. Do not update dependencies, edit files, commit, push, or dispatch further tasks. If any host, permission, or model is missing, report the gap instead of running locally.

### ROG -> Mac Test

> Use Paseo's `list_hosts` to locate `mac`, and in `[Mac test workspace]` spawn an approval-required subagent using the signed-in Claude Code provider and `[model]`. Explicitly pass `serverId`, `workspaceId`, and `provider`/`model`. Ask it to run only `git rev-parse HEAD`, `git branch --show-current`, `git status --short`, and `git --version`. Return target host, branch, commit SHA, working tree status, and Git version, and compare the commit SHA with `[SHA from previous step]`. Do not edit files, commit, push, or dispatch further tasks. Report blockers instead of falling back locally.

### Mobile Handoff Test

Open the same primary orchestrator thread on Paseo Mobile and send: `"List the execution hosts, subagents, and actual outputs from the two checks above without starting new tasks."` Switch to the target host in the mobile app to inspect child session logs and verify approval prompts work as expected.

## 3. End-to-End Design -> Implementation -> Acceptance Trial

Use a non-sensitive repo with a `README.md` synced to the same remote tracking commit on both hosts. Creating a single untracked file tests whether acceptance catches changes invisible to plain `git diff`.

**Step A — Send in Mac's primary orchestrator thread:**

> I want to add a short local onboarding guide at `docs/quickstart-trial.md` covering prerequisites, how to start the project, and one verification command. Every command must be backed by evidence in the repository; mark anything missing as "TBD". Align on the acceptance checklist with me first and wait for my go-ahead.

**Step B — After approving the checklist, send:**

> Go ahead. Task ID: `[unique-task-id]`, base commit: `[remote branch + SHA]`. First dispatch Codex in read-only mode on ROG's `[test workspace]` to inspect the repo and propose the document outline, command sources, and risks. After reviewing the design, hand the approved context to Claude Code on Mac to implement in a new isolated worktree for `[Mac test repo]`. Stop if the target file already exists. Only create this single file — do not install dependencies, run services, commit, push, or merge. Finally, verify the exact file contents and command evidence in Claude's modified workspace and run `git status --short --untracked-files=all` to confirm change scope. If the primary thread cannot inspect that workspace directly, spawn a read-only Gemini verification session in that workspace to report raw evidence. Request rework from the original Claude session if any check fails. Report every stage back to this thread.

**Pass Criteria:**
- [ ] Orchestrator confirms acceptance criteria and waits for explicit go-ahead.
- [ ] Real Codex activity exists on ROG and real Claude Code activity exists on Mac; implementation starts only after design returns, with zero manual copy-pasting.
- [ ] Mobile can follow progress in the same primary thread and handle approval prompts.
- [ ] Acceptance report includes actual file contents, command evidence, and branch/worktree path; neither host's primary working directory has stray changes.
- [ ] Unmet or unchecked criteria are explicitly flagged before any workspace cleanup.

## 4. Moving to Real Projects & Troubleshooting

Keep task specs, verification commands, tool versions, and reviewed `paseo.json` files in Git. Point every provider's rule file to `AGENTS.md`. Keep secrets, login sessions, device tokens, and host-specific paths local.

When another host needs to test unmerged work, push the feature branch after authorization and fetch that exact commit on the peer host. Separate ports, databases, and test fixtures if both hosts run services simultaneously.

| Symptom | Check First |
| :--- | :--- |
| Mobile sees both hosts, but orchestrator only sees local host | Verify bidirectional `paseo host add`, enabled tools/orchestration, and reload the orchestrator session |
| Orchestrator chats normally but cannot dispatch | Verify `daemon.tools.enabled` and `daemon.tools.groups.orchestration`, and confirm `list_hosts` / `create_agent` / `send_agent_prompt` are exposed |
| Can list remote sessions, cannot create worktrees | Check target repo path on peer host and confirm `workspace.manage` permission |
| CLI works locally, not found remotely | Check daemon user, `PATH`, Windows vs. WSL2 boundary, and CLI sign-in inside that environment |
| Output stalls after switching devices | Confirm execution host is awake and daemon is online; check existing agent status before retrying |
| Test results diverge between hosts | Compare commit SHA, lockfiles, runtime versions, OS differences, and test data |
| `paseo host add` hits `authentication_failed` on password-protected relay / Windows `.cmd` splits `&` | Use `relay://<endpoint>/<serverId>?key=<url-encoded-key>&ssl=true&security=protected&password=<url-encoded-password>` instead of `#offer=...`; on Windows PowerShell, invoke `Paseo.exe` (`ELECTRON_RUN_AS_NODE=1`) directly so `paseo.cmd` does not split `&` |

### Official References

[Remote Access](https://paseo.sh/docs/server/remote-access) · [Access & Permissions](https://paseo.sh/docs/server/access-and-permissions) · [Orchestration](https://paseo.sh/docs/orchestration) · [MCP Reference](https://paseo.sh/docs/reference/mcp) · [Worktrees](https://paseo.sh/docs/worktrees) · [Agent Profiles](https://paseo.sh/docs/agent-profiles)

[Antigravity Provider](https://paseo.sh/docs/providers/antigravity) · [Claude Code Provider](https://paseo.sh/docs/providers/claude-code) · [Codex Provider](https://paseo.sh/docs/providers/codex) · [Copilot Provider](https://paseo.sh/docs/providers/copilot)
