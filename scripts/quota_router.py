#!/usr/bin/env python3
"""Quota-aware & importance-tiered model router for Paseo multi-agent workflows.

Zero external dependencies (Python 3 standard library only; macOS & Windows safe).
Reads live quota pools from `paseo usage --json` and auto-detects standalone
Claude Code sign-in via `claude auth status`.
"""

import argparse
import datetime as dt
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

TIER_ORDER = {"BLOCK": 0, "TIGHT": 1, "NORMAL": 2, "ABUNDANT": 3}

COOLDOWN_PATH = Path.home() / ".paseo" / "quota-cooldowns.json"

# Ordered routing tables: each candidate is (provider, model, thinking, pool, min_tier)
ROLE_CHAINS: Dict[str, Tuple[str, List[Tuple[str, str, Optional[str], str, str]]]] = {
    "architecture": (
        "P0",
        [
            ("claude", "claude-fable-5-2", "high", "claude", "TIGHT"),
            ("codex", "gpt-6.3-astra", "xhigh", "codex", "TIGHT"),
            ("antigravity", "gemini-4-neon", "high", "antigravity:gemini", "TIGHT"),
            ("antigravity", "gemini-4-carbon", "high", "antigravity:gemini", "TIGHT"),
        ],
    ),
    "acceptance": (
        "P1",
        [
            ("claude", "claude-opus-5-6", "high", "claude", "NORMAL"),
            ("antigravity", "gemini-4-neon", "high", "antigravity:gemini", "NORMAL"),
            ("antigravity", "gemini-4-carbon", "medium", "antigravity:gemini", "TIGHT"),
        ],
    ),
    "hard-dev": (
        "P1",
        [
            ("claude", "claude-opus-5-6", "high", "claude", "NORMAL"),
            ("antigravity", "claude-opus-5-5", "high", "antigravity:3p", "NORMAL"),
            ("antigravity", "gemini-4-neon", "high", "antigravity:gemini", "NORMAL"),
            ("antigravity", "gemini-4-carbon", "medium", "antigravity:gemini", "TIGHT"),
        ],
    ),
    "review": (
        "P1",
        [
            ("claude", "claude-opus-5-6", "high", "claude", "NORMAL"),
            ("antigravity", "claude-opus-5-5", "high", "antigravity:3p", "ABUNDANT"),
            ("antigravity", "gemini-4-neon", "high", "antigravity:gemini", "TIGHT"),
        ],
    ),
    "feature": (
        "P2",
        [
            ("claude", "claude-opus-5-6", "medium", "claude", "ABUNDANT"),
            ("antigravity", "gemini-4-neon", "medium", "antigravity:gemini", "NORMAL"),
            ("antigravity", "gemini-helium", "medium", "antigravity:gemini", "TIGHT"),
        ],
    ),
    "simple-dev": (
        "P3",
        [
            ("antigravity", "gemini-helium", "low", "antigravity:gemini", "NORMAL"),
            ("antigravity", "gemini-4-neon", "low", "antigravity:gemini", "TIGHT"),
        ],
    ),
    "docs": (
        "P3",
        [
            ("antigravity", "gemini-4-neon", "medium", "antigravity:gemini", "NORMAL"),
            ("antigravity", "gemini-helium", "medium", "antigravity:gemini", "TIGHT"),
        ],
    ),
    "docs-deep": (
        "P3",
        [
            ("antigravity", "gemini-4-carbon", "medium", "antigravity:gemini", "NORMAL"),
            ("antigravity", "gemini-4-neon", "high", "antigravity:gemini", "TIGHT"),
        ],
    ),
}

COUNCIL_FAMILIES: List[Tuple[str, List[Tuple[str, str, Optional[str], str, str]]]] = [
    (
        "codex",
        [
            ("codex", "gpt-6.3-astra", "xhigh", "codex", "TIGHT"),
        ],
    ),
    (
        "gemini",
        [
            ("antigravity", "gemini-4-carbon", "high", "antigravity:gemini", "NORMAL"),
            ("antigravity", "gemini-4-neon", "xhigh", "antigravity:gemini", "TIGHT"),
        ],
    ),
    (
        "claude",
        [
            ("claude", "claude-fable-5-2", "high", "claude", "TIGHT"),
            ("claude", "claude-opus-5-6", "high", "claude", "TIGHT"),
            ("antigravity", "claude-opus-5-5", "high", "antigravity:3p", "TIGHT"),
        ],
    ),
]


def now_utc() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc)


def parse_iso(ts: Optional[str]) -> Optional[dt.datetime]:
    if not ts:
        return None
    try:
        return dt.datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except ValueError:
        return None


def run_cmd(cmd: List[str], timeout: int = 15) -> Tuple[int, str, str]:
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            shell=False,
        )
        return proc.returncode, proc.stdout, proc.stderr
    except (FileNotFoundError, subprocess.TimeoutExpired, OSError) as exc:
        return 1, "", str(exc)


def load_cooldowns() -> Dict[str, dt.datetime]:
    if not COOLDOWN_PATH.exists():
        return {}
    try:
        raw = json.loads(COOLDOWN_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    now = now_utc()
    active: Dict[str, dt.datetime] = {}
    for pool, ts in raw.items():
        until = parse_iso(ts)
        if until and until > now:
            active[pool] = until
    return active


def set_cooldown(pool: str, minutes: int) -> None:
    COOLDOWN_PATH.parent.mkdir(parents=True, exist_ok=True)
    active = load_cooldowns()
    if minutes <= 0:
        active.pop(pool, None)
    else:
        active[pool] = now_utc() + dt.timedelta(minutes=minutes)
    serialized = {k: v.isoformat() for k, v in active.items()}
    COOLDOWN_PATH.write_text(json.dumps(serialized, indent=2), encoding="utf-8")


def detect_claude_login() -> bool:
    claude_bin = shutil.which("claude")
    if not claude_bin:
        return False
    rc, out, err = run_cmd([claude_bin, "auth", "status"], timeout=10)
    text = (out or "") + "\n" + (err or "")
    try:
        start = text.find("{")
        end = text.rfind("}")
        if start != -1 and end > start:
            data = json.loads(text[start : end + 1])
            return bool(data.get("loggedIn"))
    except json.JSONDecodeError:
        pass
    return rc == 0 and '"loggedIn": true' in text


def fetch_paseo_usage(refresh: bool = False) -> List[Dict[str, Any]]:
    paseo_bin = shutil.which("paseo")
    if not paseo_bin:
        return []
    cmd = [paseo_bin, "usage", "--json"]
    if refresh:
        cmd.insert(2, "--refresh")
    rc, out, _ = run_cmd(cmd, timeout=25 if refresh else 10)
    if rc != 0 or not out.strip():
        return []
    try:
        data = json.loads(out)
        return data if isinstance(data, list) else []
    except json.JSONDecodeError:
        return []


def compute_pool_state(
    pool_id: str,
    win_5h: Optional[Dict[str, Any]],
    win_wk: Optional[Dict[str, Any]],
    cooldown_until: Optional[dt.datetime],
    logged_in: bool = True,
    assume_abundant: bool = False,
) -> Dict[str, Any]:
    now = now_utc()
    if not logged_in:
        return {
            "pool": pool_id,
            "tier": "BLOCK",
            "reason": "not logged in (auto-detected)",
            "rem_5h": 0.0,
            "rem_wk": 0.0,
            "reset_5h_min": None,
            "expiring_boost": False,
        }

    if cooldown_until and cooldown_until > now:
        mins = max(1, int((cooldown_until - now).total_seconds() // 60))
        return {
            "pool": pool_id,
            "tier": "BLOCK",
            "reason": f"cooldown active ({mins}m remaining)",
            "rem_5h": None,
            "rem_wk": None,
            "reset_5h_min": mins,
            "expiring_boost": False,
        }

    if win_5h is None and win_wk is None:
        tier = "ABUNDANT" if assume_abundant else "NORMAL"
        return {
            "pool": pool_id,
            "tier": tier,
            "reason": "untracked usage (logged in; pass --opus-abundant to mark abundant)",
            "rem_5h": None,
            "rem_wk": None,
            "reset_5h_min": None,
            "expiring_boost": False,
        }

    rem_5h = float(win_5h.get("remainingPct")) if win_5h and win_5h.get("remainingPct") is not None else 100.0
    rem_wk = float(win_wk.get("remainingPct")) if win_wk and win_wk.get("remainingPct") is not None else 100.0
    headroom = min(rem_5h, rem_wk)

    reset_5h_dt = parse_iso(win_5h.get("resetsAt")) if win_5h else None
    reset_5h_min: Optional[int] = None
    if reset_5h_dt and reset_5h_dt > now:
        reset_5h_min = int((reset_5h_dt - now).total_seconds() // 60)

    reset_wk_dt = parse_iso(win_wk.get("resetsAt")) if win_wk else None
    wk_duration = float(win_wk.get("durationSeconds") or 604800) if win_wk else 604800.0
    rem_wk_time_pct: Optional[float] = None
    if reset_wk_dt and reset_wk_dt > now:
        rem_wk_time_pct = min(100.0, max(0.0, ((reset_wk_dt - now).total_seconds() / wk_duration) * 100.0))

    if headroom < 10.0:
        tier = "BLOCK"
        reason = f"headroom {headroom:.1f}% < 10%"
    elif headroom < 25.0:
        tier = "TIGHT"
        reason = f"headroom {headroom:.1f}% (10-25%)"
    elif headroom < 60.0:
        tier = "NORMAL"
        reason = f"headroom {headroom:.1f}% (25-60%)"
    else:
        tier = "ABUNDANT"
        reason = f"headroom {headroom:.1f}% >= 60%"

    # Weekly pace guard: avoid burning through a weekly pool way ahead of schedule.
    if (
        tier == "ABUNDANT"
        and rem_wk_time_pct is not None
        and (rem_wk + 20.0) < rem_wk_time_pct
    ):
        tier = "NORMAL"
        reason = f"weekly pace guard (wk {rem_wk:.0f}% vs {rem_wk_time_pct:.0f}% week left)"

    # Expiring 5h window boost: consume soon-to-reset 5h quota if weekly is healthy.
    expiring_boost = False
    if (
        reset_5h_min is not None
        and reset_5h_min <= 45
        and rem_5h >= 15.0
        and rem_wk >= 30.0
    ):
        tier = "ABUNDANT"
        expiring_boost = True
        reason = f"expiring 5h boost ({reset_5h_min}m left, 5h {rem_5h:.0f}%)"

    return {
        "pool": pool_id,
        "tier": tier,
        "reason": reason,
        "rem_5h": round(rem_5h, 1),
        "rem_wk": round(rem_wk, 1),
        "reset_5h_min": reset_5h_min,
        "expiring_boost": expiring_boost,
    }


def collect_pools(refresh: bool = False, opus_abundant: bool = False) -> Dict[str, Dict[str, Any]]:
    usage_reports = fetch_paseo_usage(refresh=refresh)
    cooldowns = load_cooldowns()
    claude_logged_in = detect_claude_login()

    windows_by_pool: Dict[str, Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]]]] = {}

    for entry in usage_reports:
        src = (entry.get("sourceId") or "").lower()
        report = entry.get("report") or {}
        if report.get("status") != "available":
            continue
        wins = {w.get("id"): w for w in (report.get("windows") or []) if isinstance(w, dict)}
        if src == "antigravity":
            windows_by_pool["antigravity:gemini"] = (wins.get("gemini-5h"), wins.get("gemini-weekly"))
            windows_by_pool["antigravity:3p"] = (wins.get("3p-5h"), wins.get("3p-weekly"))
        elif src == "codex":
            windows_by_pool["codex"] = (wins.get("five_hour"), wins.get("weekly"))
        elif src == "claude":
            w5 = wins.get("five_hour") or wins.get("5h")
            ww = wins.get("weekly") or wins.get("7d")
            windows_by_pool["claude"] = (w5, ww)

    pools: Dict[str, Dict[str, Any]] = {}
    for pid in ("antigravity:gemini", "antigravity:3p", "codex"):
        w5, ww = windows_by_pool.get(pid, (None, None))
        pools[pid] = compute_pool_state(pid, w5, ww, cooldowns.get(pid), logged_in=True)

    c5, cw = windows_by_pool.get("claude", (None, None))
    pools["claude"] = compute_pool_state(
        "claude",
        c5,
        cw,
        cooldowns.get("claude"),
        logged_in=claude_logged_in,
        assume_abundant=opus_abundant,
    )
    return pools


def pick_for_role(role: str, pools: Dict[str, Dict[str, Any]]) -> Dict[str, Any]:
    if role == "council":
        selected = []
        skipped = []
        for family, candidates in COUNCIL_FAMILIES:
            chosen = None
            for provider, model, thinking, pool_id, min_tier in candidates:
                st = pools.get(pool_id, {"tier": "BLOCK", "reason": "unknown pool"})
                if TIER_ORDER[st["tier"]] >= TIER_ORDER[min_tier]:
                    chosen = {
                        "family": family,
                        "provider": provider,
                        "model": model,
                        "thinking": thinking,
                        "pool": pool_id,
                        "tier": st["tier"],
                    }
                    break
                skipped.append(f"{provider}/{model}({st['tier']}:{st['reason']})")
            if chosen:
                selected.append(chosen)
        return {"role": "council", "importance": "Special", "panel": selected, "skipped": skipped}

    importance, chain = ROLE_CHAINS[role]
    eligible = []
    skipped = []
    for provider, model, thinking, pool_id, min_tier in chain:
        st = pools.get(pool_id, {"tier": "BLOCK", "reason": "unknown pool"})
        if TIER_ORDER[st["tier"]] >= TIER_ORDER[min_tier]:
            eligible.append(
                {
                    "provider": provider,
                    "model": model,
                    "thinking": thinking,
                    "pool": pool_id,
                    "tier": st["tier"],
                    "reason": st["reason"],
                }
            )
        else:
            skipped.append(f"{provider}/{model}({st['tier']}<{min_tier}: {st['reason']})")

    if not eligible:
        return {
            "role": role,
            "importance": importance,
            "pick": None,
            "fallback": None,
            "skipped": skipped,
        }

    return {
        "role": role,
        "importance": importance,
        "pick": eligible[0],
        "fallback": eligible[1] if len(eligible) > 1 else None,
        "skipped": skipped,
    }


def format_one_line(result: Dict[str, Any]) -> str:
    if result["role"] == "council":
        panel = result["panel"]
        if not panel:
            return "role=council | panel=NONE (all pools blocked)"
        members = ", ".join(
            f"{m['provider']}/{m['model']}({m['thinking'] or 'default'},{m['tier']})"
            for m in panel
        )
        return f"role=council | panel=[{members}]"

    pick = result["pick"]
    if not pick:
        return f"role={result['role']}({result['importance']}) | pick=NONE (pause & ask user)"
    fb = result["fallback"]
    fb_str = f"{fb['provider']}/{fb['model']}" if fb else "none"
    think = f" thinking={pick['thinking']}" if pick.get("thinking") else ""
    extra = " | fuse=1-round->antigravity/gemini-4-neon" if result["role"] == "simple-dev" else ""
    return (
        f"role={result['role']}({result['importance']}) | "
        f"pick={pick['provider']}/{pick['model']}{think} [{pick['tier']}: {pick['reason']}] | "
        f"fallback={fb_str}{extra}"
    )


def print_status(pools: Dict[str, Dict[str, Any]]) -> None:
    header = f"{'POOL':<20} {'TIER':<10} {'5H REM':<8} {'WK REM':<8} {'5H RESET':<10} NOTE"
    print(header)
    print("-" * len(header) + "-" * 24)
    for pid, st in pools.items():
        r5 = f"{st['rem_5h']}%" if st["rem_5h"] is not None else "-"
        rw = f"{st['rem_wk']}%" if st["rem_wk"] is not None else "-"
        rst = f"{st['reset_5h_min']}m" if st["reset_5h_min"] is not None else "-"
        print(f"{pid:<20} {st['tier']:<10} {r5:<8} {rw:<8} {rst:<10} {st['reason']}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Paseo quota-aware & importance-tiered model router.")
    parser.add_argument("--status", action="store_true", help="Print live status for all quota pools.")
    parser.add_argument(
        "--role",
        choices=sorted(list(ROLE_CHAINS.keys()) + ["council"]),
        help="Pick optimal provider/model for a task role.",
    )
    parser.add_argument("--refresh", action="store_true", help="Force `paseo usage --refresh` before routing.")
    parser.add_argument(
        "--opus-abundant",
        action="store_true",
        help="Treat logged-in untracked standalone Claude as ABUNDANT for P2 feature routing.",
    )
    parser.add_argument(
        "--cooldown",
        nargs=2,
        metavar=("POOL", "MINUTES"),
        help="Set a local cooldown in minutes for a rate-limited pool (0 clears it).",
    )
    parser.add_argument("--json", action="store_true", help="Output structured JSON.")
    args = parser.parse_args()

    if args.cooldown:
        pool, mins_str = args.cooldown
        set_cooldown(pool, int(mins_str))
        print(f"cooldown updated: {pool} -> {mins_str}m")
        return 0

    pools = collect_pools(refresh=args.refresh, opus_abundant=args.opus_abundant)

    if args.status or not args.role:
        if args.json:
            print(json.dumps(pools, indent=2))
        else:
            print_status(pools)
        if not args.role:
            return 0

    result = pick_for_role(args.role, pools)
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        print(format_one_line(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
