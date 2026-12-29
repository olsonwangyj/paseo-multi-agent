"""Unit tests for scripts/install_global_router.py."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "scripts"))

import install_global_router as igr  # noqa: E402


class InstallGlobalRouterTests(unittest.TestCase):
    def test_sync_orchestrator_profile_updates_atomically(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fake_home = Path(tmp) / "home"
            fake_paseo = fake_home / ".paseo"
            fake_paseo.mkdir(parents=True)
            cfg_path = fake_paseo / "config.json"
            cfg_path.write_text(
                json.dumps(
                    {
                        "daemon": {
                            "agentProfiles": [
                                {"id": "orchestrator", "systemPrompt": "old"},
                                {"id": "other", "systemPrompt": "keep"},
                            ]
                        }
                    }
                ),
                encoding="utf-8",
            )

            fake_repo = Path(tmp) / "repo"
            prompt_file = fake_repo / "prompts" / "orchestrator-system-prompt.txt"
            prompt_file.parent.mkdir(parents=True)
            prompt_file.write_text("new concise prompt\n", encoding="utf-8")

            with mock.patch.object(igr, "repo_root", return_value=fake_repo), mock.patch.object(
                igr, "paseo_home", return_value=fake_paseo
            ):
                igr.sync_orchestrator_profile("orchestrator", reload_daemon=False)

            updated = json.loads(cfg_path.read_text(encoding="utf-8"))
            profiles = {p["id"]: p["systemPrompt"] for p in updated["daemon"]["agentProfiles"]}
            self.assertEqual(profiles["orchestrator"], "new concise prompt")
            self.assertEqual(profiles["other"], "keep")

    def test_sync_orchestrator_profile_rejects_unknown_profile(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fake_paseo = Path(tmp) / ".paseo"
            fake_paseo.mkdir(parents=True)
            (fake_paseo / "config.json").write_text(
                json.dumps({"daemon": {"agentProfiles": [{"id": "other"}]}}),
                encoding="utf-8",
            )
            fake_repo = Path(tmp) / "repo"
            prompt_file = fake_repo / "prompts" / "orchestrator-system-prompt.txt"
            prompt_file.parent.mkdir(parents=True)
            prompt_file.write_text("prompt\n", encoding="utf-8")

            with mock.patch.object(igr, "repo_root", return_value=fake_repo), mock.patch.object(
                igr, "paseo_home", return_value=fake_paseo
            ):
                with self.assertRaises(RuntimeError):
                    igr.sync_orchestrator_profile("missing", reload_daemon=False)


if __name__ == "__main__":
    unittest.main()
