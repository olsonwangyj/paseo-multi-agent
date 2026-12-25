# Quota-Aware & Importance-Tiered Routing Policy

> Implementation: `scripts/quota_router.py` (standard-library Python, zero external dependencies, works on macOS and Windows). Install globally once per host via `python3 scripts/install_global_router.py` so `quota-router` works from any repository directory.

## 0. Cross-Repository Invocation
Check routing in this fallback order so new or empty workspaces never silently skip quota routing:
1. Global CLI on `PATH`: `quota-router --role <role>`
2. Global script path: `python ~/.paseo/bin/quota_router.py --role <role>` (Windows) or `python3 ~/.paseo/bin/quota_router.py --role <role>` (macOS/Linux)
3. Repo-local script (when inside `paseo-multi-agent`): `python`/`python3` `scripts/quota_router.py --role <role>`
4. Paseo MCP fallback: call `list_profiles` (returns live usage windows and all configured agent profiles directly without needing any local script path)

## 1. Core Principles
- **Auto-detect standalone Claude login**: Run `claude auth status` locally. When `loggedIn` is `false`, treat standalone `claude` (`claude-fable-5-2`, `claude-opus-5-6`) as `0%` / unavailable automatically — no manual config switch required. Once signed in, it activates automatically.
- **Never switch to pay-as-you-go APIs** when any subscription hits a rate limit.
- **Exclude GitHub Copilot from automated dispatch** (kept manual-only).
- **Separate "Abundance" from "Emergency Fallback"**: Reserve scarce pools (`codex`, `antigravity:3p`, standalone `claude`) for high-leverage work unless quota is genuinely Abundant (`>= 60%`) or about to expire.

## 2. Observed Quota Pools (`paseo usage --json`)
- `antigravity:gemini` -> `gemini-4-neon`, `gemini-4-carbon`, `gemini-helium` (`gemini-5h`, `gemini-weekly`)
- `antigravity:3p` -> `claude-opus-5-5`, `claude-sonnet-5-5` (`3p-5h`, `3p-weekly`) — small pool; conserve for `hard-dev` / `council`
- `codex` -> `gpt-6.3-astra` (`five_hour`, `weekly`) — conserve for `P0 architecture` / `council`
- `claude` (standalone) -> `claude-fable-5-2`, `claude-opus-5-6` — active only when `claude auth status` reports `loggedIn: true` (if no usage plugin reports numbers, treated as `normal` unless `--opus-abundant` is passed or a local cooldown is active)

## 3. Four-Tier Headroom Watermarks

For each observed pool, compute `headroom = min(remaining_5h_pct, remaining_wk_pct)`:

| Tier | Condition | Meaning |
| :--- | :--- | :--- |
| **ABUNDANT** | `headroom >= 60%` (or expiring-window boost) | Plenty of room — `P2 feature` may also use Opus |
| **NORMAL** | `25% <= headroom < 60%` | Not abundant — `P2 feature` routes to `gemini-4-neon`, preserving Opus for `P1` |
| **TIGHT** | `10% <= headroom < 25%` | Reserve for `P0` only; `P1` falls back to next eligible pool |
| **BLOCK** | `headroom < 10%` or not logged in / rate-limited | Circuit open — skip even for `P0` |

### Pace & Expiring-Window Adjustments
- **Expiring-window boost**: If `reset_5h_in_min <= 45`, `remaining_5h_pct >= 15%`, and `remaining_wk_pct >= 30%`, temporarily promote the pool to **ABUNDANT** to avoid wasting soon-to-reset 5-hour capacity.
- **Weekly pace guard**: If `remaining_wk_pct` is more than `20` percentage points behind remaining week time (`remaining_wk_pct + 20 < remaining_week_time_pct`), cap the pool at **NORMAL** (cannot count as **ABUNDANT**).

## 4. Role & Importance Routing Chains

| Role Flag | Importance | Minimum Tier | Ordered Candidate Chain |
| :--- | :---: | :---: | :--- |
| `architecture` | **P0** | `TIGHT` (`>= 10%`) | `claude/claude-fable-5-2` -> `codex/gpt-6.3-astra` (xhigh) -> `antigravity/gemini-4-neon` (high) -> `antigravity/gemini-4-carbon` |
| `acceptance` | **P1** | `NORMAL` (`>= 25%`) | `claude/claude-opus-5-6` -> `antigravity/gemini-4-neon` -> `antigravity/gemini-4-carbon` |
| `hard-dev` | **P1** | `NORMAL` (`>= 25%`) | `claude/claude-opus-5-6` -> `antigravity/claude-opus-5-5` -> `antigravity/gemini-4-neon` -> `antigravity/gemini-4-carbon` *(no `gpt-6.3-astra`)* |
| `review` | **P1** | `NORMAL` (`>= 25%`) | `claude/claude-opus-5-6` -> `antigravity/claude-opus-5-5` *(only if `ABUNDANT`)* -> `antigravity/gemini-4-neon` *(no `gpt-6.3-astra`)* |
| `feature` | **P2** | `ABUNDANT` for Opus; `NORMAL` for Neon | `claude/claude-opus-5-6` *(only if `ABUNDANT`)* -> `antigravity/gemini-4-neon` (low/medium) -> `antigravity/gemini-helium` |
| `simple-dev` | **P3** | `NORMAL` (`>= 25%`) | `antigravity/gemini-helium` *(1-round escalation fuse -> `antigravity/gemini-4-neon`)* |
| `docs` | **P3** | `NORMAL` (`>= 25%`) | `antigravity/gemini-4-neon` (medium) -> `antigravity/gemini-helium` |
| `docs-deep` | **P3** | `NORMAL` (`>= 25%`) | `antigravity/gemini-4-carbon` -> `antigravity/gemini-4-neon` (high) |
| `council` | **Special** | `TIGHT` (`>= 10%`) | Up to 3 distinct families: `codex/gpt-6.3-astra` (xhigh) + `antigravity/gemini-4-carbon` (or `neon`) + (`claude/claude-fable-5-2` / `claude/claude-opus-5-6` / `antigravity/claude-opus-5-5`) |

## 5. Anti-Thrashing Rule
- Never swap providers mid-task unless an active session hits a hard rate limit.
- Only query `quota-router` (or `list_profiles`) when starting a new Track 1/2 task or recovering from a rate-limit stop.
