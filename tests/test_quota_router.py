"""Executable invariant tests for scripts/quota_router.py.

Replaces prose policy claims previously duplicated across AGENTS.md and
.agents/rules/quota-routing.md with automated regression assertions.
"""

from __future__ import annotations

import datetime as dt
import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "scripts"))

import quota_router as qr  # noqa: E402


def iso_in_minutes(minutes: float) -> str:
    return (qr.now_utc() + dt.timedelta(minutes=minutes)).isoformat().replace("+00:00", "Z")


class QuotaRouterInvariantTests(unittest.TestCase):
    def test_copilot_never_in_automated_routing(self) -> None:
        for role, (_imp, chain) in qr.ROLE_CHAINS.items():
            for provider, model, *_ in chain:
                self.assertNotEqual(provider, "copilot", f"copilot forbidden in role {role}")
                self.assertNotIn("copilot", model.lower(), f"copilot model forbidden in role {role}")
        for family, chain in qr.COUNCIL_FAMILIES:
            self.assertNotEqual(family, "copilot")
            for provider, model, *_ in chain:
                self.assertNotEqual(provider, "copilot")
                self.assertNotIn("copilot", model.lower())

    def test_codex_astra_excluded_from_hard_dev_and_review(self) -> None:
        for forbidden_role in ("hard-dev", "review"):
            _imp, chain = qr.ROLE_CHAINS[forbidden_role]
            models = [(p, m) for p, m, *_ in chain]
            self.assertNotIn(("codex", "gpt-6.3-astra"), models)

    def test_headroom_tier_boundaries(self) -> None:
        cases = [
            (9.9, "BLOCK"),
            (10.0, "TIGHT"),
            (24.9, "TIGHT"),
            (25.0, "NORMAL"),
            (59.9, "NORMAL"),
            (60.0, "ABUNDANT"),
            (100.0, "ABUNDANT"),
        ]
        for pct, expected in cases:
            st = qr.compute_pool_state(
                "antigravity:gemini",
                {"remainingPct": pct, "resetsAt": iso_in_minutes(200)},
                {"remainingPct": pct, "resetsAt": iso_in_minutes(1000), "durationSeconds": 604800},
                cooldown_until=None,
                logged_in=True,
            )
            self.assertEqual(st["tier"], expected, f"pct={pct} expected {expected}, got {st}")

    def test_headroom_uses_min_of_5h_and_weekly(self) -> None:
        st = qr.compute_pool_state(
            "codex",
            {"remainingPct": 95.0, "resetsAt": iso_in_minutes(200)},
            {"remainingPct": 20.0, "resetsAt": iso_in_minutes(3000), "durationSeconds": 604800},
            cooldown_until=None,
            logged_in=True,
        )
        self.assertEqual(st["tier"], "TIGHT")

    def test_weekly_pace_guard_caps_abundant_to_normal(self) -> None:
        # 65% weekly remaining when 95% of week time remains -> 65 + 20 = 85 < 95 -> capped at NORMAL
        st = qr.compute_pool_state(
            "codex",
            {"remainingPct": 90.0, "resetsAt": iso_in_minutes(200)},
            {"remainingPct": 65.0, "resetsAt": iso_in_minutes(6.65 * 24 * 60), "durationSeconds": 604800},
            cooldown_until=None,
            logged_in=True,
        )
        self.assertEqual(st["tier"], "NORMAL")
        self.assertIn("weekly pace guard", st["reason"])

    def test_expiring_5h_boost_promotes_to_abundant(self) -> None:
        st = qr.compute_pool_state(
            "codex",
            {"remainingPct": 20.0, "resetsAt": iso_in_minutes(30)},
            {"remainingPct": 40.0, "resetsAt": iso_in_minutes(2000), "durationSeconds": 604800},
            cooldown_until=None,
            logged_in=True,
        )
        self.assertEqual(st["tier"], "ABUNDANT")
        self.assertTrue(st["expiring_boost"])

    def test_expiring_5h_boost_blocked_when_weekly_low(self) -> None:
        st = qr.compute_pool_state(
            "codex",
            {"remainingPct": 20.0, "resetsAt": iso_in_minutes(30)},
            {"remainingPct": 25.0, "resetsAt": iso_in_minutes(2000), "durationSeconds": 604800},
            cooldown_until=None,
            logged_in=True,
        )
        self.assertNotEqual(st["tier"], "ABUNDANT")
        self.assertFalse(st["expiring_boost"])

    def test_not_logged_in_and_cooldown_block_pool(self) -> None:
        st_out = qr.compute_pool_state("claude", None, None, cooldown_until=None, logged_in=False)
        self.assertEqual(st_out["tier"], "BLOCK")

        future = qr.now_utc() + dt.timedelta(minutes=30)
        st_cd = qr.compute_pool_state(
            "antigravity:3p",
            {"remainingPct": 100.0},
            {"remainingPct": 100.0},
            cooldown_until=future,
            logged_in=True,
        )
        self.assertEqual(st_cd["tier"], "BLOCK")

        past = qr.now_utc() - dt.timedelta(minutes=5)
        st_expired = qr.compute_pool_state(
            "antigravity:3p",
            {"remainingPct": 80.0},
            {"remainingPct": 80.0},
            cooldown_until=past,
            logged_in=True,
        )
        self.assertEqual(st_expired["tier"], "ABUNDANT")

    def test_feature_routing_uses_opus_at_normal_and_abundant(self) -> None:
        pools_tight = {
            "claude": {"tier": "TIGHT", "reason": "tight"},
            "antigravity:gemini": {"tier": "NORMAL", "reason": "normal"},
            "antigravity:3p": {"tier": "NORMAL", "reason": "normal"},
            "codex": {"tier": "ABUNDANT", "reason": "abundant"},
        }
        res_tight = qr.pick_for_role("feature", pools_tight)
        self.assertEqual(res_tight["pick"]["model"], "gemini-4-neon")

        pools_normal = dict(pools_tight, claude={"tier": "NORMAL", "reason": "normal"})
        res_normal = qr.pick_for_role("feature", pools_normal)
        self.assertEqual(res_normal["pick"]["model"], "claude-opus-5-6")

        pools_abundant = dict(pools_tight, claude={"tier": "ABUNDANT", "reason": "abundant"})
        res_abundant = qr.pick_for_role("feature", pools_abundant)
        self.assertEqual(res_abundant["pick"]["model"], "claude-opus-5-6")

    def test_opus_5_6_primary_for_dev_review_and_council_without_fable(self) -> None:
        pools_healthy = {
            "claude": {"tier": "NORMAL", "reason": "normal"},
            "codex": {"tier": "ABUNDANT", "reason": "abundant"},
            "antigravity:gemini": {"tier": "ABUNDANT", "reason": "abundant"},
            "antigravity:3p": {"tier": "BLOCK", "reason": "cooldown"},
        }
        for role in ("architecture", "hard-dev", "review", "feature", "acceptance"):
            res = qr.pick_for_role(role, pools_healthy)
            self.assertEqual(res["pick"]["provider"], "claude")
            self.assertEqual(res["pick"]["model"], "claude-opus-5-6")

        council = qr.pick_for_role("council", pools_healthy)
        claude_member = [m for m in council["panel"] if m["family"] == "claude"][0]
        self.assertEqual(claude_member["model"], "claude-opus-5-6")

        for role, (_imp, chain) in qr.ROLE_CHAINS.items():
            for _p, model, *_ in chain:
                self.assertNotEqual(model, "claude-fable-5-2", f"fable unavailable on pro in {role}")
        for _family, chain in qr.COUNCIL_FAMILIES:
            for _p, model, *_ in chain:
                self.assertNotEqual(model, "claude-fable-5-2")

    def test_simple_dev_emits_escalation_fuse_hint(self) -> None:
        pools = {"antigravity:gemini": {"tier": "NORMAL", "reason": "ok"}}
        res = qr.pick_for_role("simple-dev", pools)
        self.assertEqual(res["pick"]["model"], "gemini-helium")
        line = qr.format_one_line(res)
        self.assertIn("fuse=1-round->antigravity/gemini-4-neon", line)

    def test_council_selects_distinct_families_and_degrades_cleanly(self) -> None:
        pools_all = {
            "codex": {"tier": "ABUNDANT", "reason": "ok"},
            "antigravity:gemini": {"tier": "ABUNDANT", "reason": "ok"},
            "claude": {"tier": "BLOCK", "reason": "logged out"},
            "antigravity:3p": {"tier": "TIGHT", "reason": "tight"},
        }
        res3 = qr.pick_for_role("council", pools_all)
        self.assertEqual([m["family"] for m in res3["panel"]], ["codex", "gemini", "claude"])
        self.assertEqual(res3["panel"][2]["model"], "claude-opus-5-5")

        pools_two = dict(pools_all, **{"antigravity:3p": {"tier": "BLOCK", "reason": "cooldown"}})
        res2 = qr.pick_for_role("council", pools_two)
        self.assertEqual([m["family"] for m in res2["panel"]], ["codex", "gemini"])


if __name__ == "__main__":
    unittest.main()
