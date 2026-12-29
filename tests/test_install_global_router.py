"""Unit tests for scripts/install_global_router.py."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "scripts"))

import install_global_router as igr  # noqa: E402


class InstallGlobalRouterTests(unittest.TestCase):
    def test_install_router_files_copies_script_and_shim(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fake_paseo = Path(tmp) / ".paseo"
            with mock.patch.object(igr, "paseo_home", return_value=fake_paseo), mock.patch.object(
                igr, "ensure_windows_user_path"
            ) as mock_path:
                bin_dir = igr.install_router_files()

            self.assertEqual(bin_dir, fake_paseo / "bin")
            self.assertTrue((bin_dir / "quota_router.py").is_file())
            if os.name == "nt":
                self.assertTrue((bin_dir / "quota-router.cmd").is_file())
                mock_path.assert_called_once_with(bin_dir)
            else:
                self.assertTrue((bin_dir / "quota-router").is_file())

    def test_sync_orchestrator_profile_defaults_to_agents_md(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fake_paseo = Path(tmp) / ".paseo"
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
            fake_repo.mkdir(parents=True)
            (fake_repo / "AGENTS.md").write_text("minimal root instructions\n", encoding="utf-8")

            with mock.patch.object(igr, "repo_root", return_value=fake_repo), mock.patch.object(
                igr, "paseo_home", return_value=fake_paseo
            ):
                igr.sync_orchestrator_profile("orchestrator", reload_daemon=False)

            updated = json.loads(cfg_path.read_text(encoding="utf-8"))
            profiles = {p["id"]: p["systemPrompt"] for p in updated["daemon"]["agentProfiles"]}
            self.assertEqual(profiles["orchestrator"], "minimal root instructions")
            self.assertEqual(profiles["other"], "keep")

    def test_sync_orchestrator_profile_supports_custom_prompt_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fake_paseo = Path(tmp) / ".paseo"
            fake_paseo.mkdir(parents=True)
            cfg_path = fake_paseo / "config.json"
            cfg_path.write_text(
                json.dumps({"daemon": {"agentProfiles": [{"id": "orchestrator", "systemPrompt": "old"}]}}),
                encoding="utf-8",
            )
            custom_prompt = Path(tmp) / "custom.txt"
            custom_prompt.write_text("custom prompt\n", encoding="utf-8")

            with mock.patch.object(igr, "paseo_home", return_value=fake_paseo):
                igr.sync_orchestrator_profile("orchestrator", reload_daemon=False, prompt_file=custom_prompt)

            updated = json.loads(cfg_path.read_text(encoding="utf-8"))
            self.assertEqual(updated["daemon"]["agentProfiles"][0]["systemPrompt"], "custom prompt")

    def test_sync_orchestrator_profile_rejects_unknown_profile(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fake_paseo = Path(tmp) / ".paseo"
            fake_paseo.mkdir(parents=True)
            (fake_paseo / "config.json").write_text(
                json.dumps({"daemon": {"agentProfiles": [{"id": "other"}]}}),
                encoding="utf-8",
            )
            fake_repo = Path(tmp) / "repo"
            fake_repo.mkdir(parents=True)
            (fake_repo / "AGENTS.md").write_text("prompt\n", encoding="utf-8")

            with mock.patch.object(igr, "repo_root", return_value=fake_repo), mock.patch.object(
                igr, "paseo_home", return_value=fake_paseo
            ):
                with self.assertRaises(RuntimeError):
                    igr.sync_orchestrator_profile("missing", reload_daemon=False)


if __name__ == "__main__":
    unittest.main()
