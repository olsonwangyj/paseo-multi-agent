# Quota-Aware Routing Policy (Draft)

> Status: Draft — ready to be wired into `scripts/` using `paseo usage --json` once dual-machine Paseo orchestration is validated.

## 1. Objectives
- Maximize existing subscription quotas across **Antigravity**, **Claude Code**, **Codex**, and **GitHub Copilot**.
- **Never** fall back to pay-as-you-go API billing when a subscription hits a rate limit.
- Avoid blocking the pipeline when one provider (especially Codex or Claude 5-hour windows) runs low.
- Prefer consuming short-window quota that is close to resetting while preserving tight weekly budgets.

## 2. Quota Data Sources
- **Native Paseo CLI**: `paseo usage --json` (and `paseo usage --refresh --json`) already reports live 5-hour and weekly percentages for supported providers such as Codex and Antigravity.
- **Paseo Ecosystem Plugins**: Optional sidebar/usage plugins (e.g., Provider Usage, Antigravity Console, `codexbar`) for unified visual monitoring.
- Planned helper script (`scripts/check-quota.*`) will normalize provider metrics to:
  `{ provider, remaining_5h_pct, remaining_week_pct, reset_5h_in_min, status }`

## 3. Headroom Score & Watermarks

For each provider, compute effective headroom:

```text
headroom = min(remaining_5h_pct, remaining_week_pct)
```

- **Expiring-window boost**: If `remaining_week_pct >= 30%`, `reset_5h_in_min <= 45`, and `remaining_5h_pct >= 15%`, prioritize that provider for incoming tasks so soon-to-reset 5-hour capacity is not wasted.

| Level | Condition | Dispatch Behavior |
| :--- | :--- | :--- |
| **Green (Normal)** | `headroom > 40%` | Dispatch normally according to default roles and concurrency |
| **Yellow (Conserve)** | `15% <= headroom <= 40%` | Restrict to high-leverage tasks only (e.g., Codex limited to read-only architecture and critical review; no boilerplate or unit tests); cap concurrency at `1` |
| **Red (Circuit Open)** | `headroom < 15%` or rate-limited | Stop assigning new tasks and route along the fallback chain below |

## 4. Fallback Chains

- **Codex Yellow / Red (Primary Protection Target)**:
  - Architecture & independent Code Review -> fall back to **Antigravity (`agy` / Gemini)** or **Claude Code (read-only review)**.
  - Scoped implementation / unit tests -> route to **Claude Code** or **GitHub Copilot**.
- **Claude Code Yellow / Red**:
  - Routine implementation, frontend tweaks, scaffolding, and tests -> route to **Antigravity (`agy`)** or **GitHub Copilot** (use Codex only if Codex is Green).
- **Antigravity Yellow / Red**:
  - Worker subtasks -> route to **Claude Code / GitHub Copilot / Codex**; keep the orchestrator thread concise.

## 5. Anti-Thrashing Guardrails
- Never swap providers mid-task unless an active session hits a hard rate limit (preserving context avoids wasted rework tokens).
- Re-evaluate provider selection only when spawning a new subtask or handing off after a rate-limit stop.
- If all primary providers are Red simultaneously, pause automated dispatching and ask the human operator how to proceed.
