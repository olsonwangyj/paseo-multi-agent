"""Tests for scripts/repo_lint.py enforcing English-only, secret, boundary, and link rules."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "scripts"))

import repo_lint  # noqa: E402


def write(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")


def scaffold_valid_plugin(root: Path, name: str = "demo-plugin") -> Path:
    plugin = root / "plugins" / name
    write(
        plugin / "paseo-plugin.json",
        json.dumps(
            {
                "id": name,
                "name": "Demo Plugin",
                "description": "One-sentence description.",
                "requirements": {"paseo": ">=0.22.4"},
            }
        ),
    )
    write(
        plugin / "package.json",
        json.dumps(
            {
                "name": name,
                "files": [
                    "paseo-plugin.json",
                    "OVERVIEW.md",
                    "README.md",
                    "index.client.tsx",
                    "index.server.ts",
                    "client/",
                    "server/",
                    "shared/",
                ],
            }
        ),
    )
    write(plugin / "OVERVIEW.md", "Clean public overview without forbidden markers.\n")
    write(plugin / "README.md", "# Demo Plugin\n")
    write(plugin / "shared" / "types.ts", "export type Id = string;\n")
    write(plugin / "server" / "runtime.ts", "import type { Id } from '../shared/types';\nexport const ok: Id = 'a';\n")
    write(plugin / "client" / "view.tsx", "import type { Id } from '../shared/types';\nexport const v: Id = 'b';\n")
    write(plugin / "index.server.ts", "export { ok } from './server/runtime';\n")
    write(plugin / "index.client.tsx", "export { v } from './client/view';\n")
    return plugin


class RepoLintTests(unittest.TestCase):
    def test_clean_repo_passes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            scaffold_valid_plugin(root)
            write(root / "README.md", "# Root\nSee [Demo](plugins/demo-plugin/README.md).\n")
            errors = repo_lint.lint_repo(root)
            self.assertEqual(errors, [])

    def test_catches_non_english_text_and_filename(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root / "notes.md", "Hello \u4e16\u754c\n")
            write(root / "\u6d4b\u8bd5.txt", "ascii body\n")
            errors = repo_lint.lint_repo(root)
            self.assertTrue(any("[english-text]" in e for e in errors), errors)
            self.assertTrue(any("[english-filename]" in e for e in errors), errors)

    def test_catches_mojibake(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root / "bad.md", "Title \u9225? broken em-dash\n")
            errors = repo_lint.lint_repo(root)
            self.assertTrue(any("[mojibake]" in e for e in errors), errors)

    def test_catches_secrets_outside_tests(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fake_key = "AGE-SECRET-KEY-1" + "A" * 40
            write(root / "config.txt", f"key={fake_key}\n")
            # Synthetic test fixtures under tests/ are exempt
            write(root / "tests" / "fixture.ts", f"const k = '{fake_key}';\n")
            errors = repo_lint.lint_repo(root)
            self.assertEqual(len(errors), 1, errors)
            self.assertIn("config.txt", errors[0])

    def test_catches_plugin_boundary_violations(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            plugin = scaffold_valid_plugin(root)
            write(plugin / "client" / "bad.tsx", "import fs from 'node:fs';\nimport '../server/runtime';\n")
            write(plugin / "shared" / "bad.ts", "import path from 'node:path';\n")
            write(plugin / "server" / "bad.ts", "import React from 'react';\n")
            write(plugin / "extra.ts", "export const x = 1;\n")
            errors = repo_lint.lint_repo(root)
            self.assertTrue(any("client imports Node builtin" in e for e in errors), errors)
            self.assertTrue(any("client imports server" in e for e in errors), errors)
            self.assertTrue(any("shared imports runtime-specific" in e for e in errors), errors)
            self.assertTrue(any("server imports React" in e for e in errors), errors)
            self.assertTrue(any("extra root-level TypeScript module" in e for e in errors), errors)

    def test_catches_broken_markdown_link(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root / "README.md", "See [missing](docs/does-not-exist.md).\n")
            errors = repo_lint.lint_repo(root)
            self.assertTrue(any("[md-link]" in e for e in errors), errors)

    def test_catches_personal_email_but_allows_git_ssh(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            plugin = scaffold_valid_plugin(root)
            write(plugin / "server" / "ssh.ts", "// git@github.com:org/repo.git\nexport const ok = true;\n")
            self.assertEqual(repo_lint.lint_repo(root), [])
            write(plugin / "server" / "leak.ts", "// owner: alice@personal.org\nexport const x = 1;\n")
            errors = repo_lint.lint_repo(root)
            self.assertTrue(any("[plugin-privacy]" in e and "email" in e for e in errors), errors)

    def test_commit_msg_enforces_english_and_no_secrets(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            msg_ok = Path(tmp) / "ok.txt"
            write(msg_ok, "feat: enforce boundary lints\n")
            self.assertEqual(repo_lint.check_commit_message(msg_ok), [])

            msg_cjk = Path(tmp) / "cjk.txt"
            write(msg_cjk, "fix: \u4fee\u590d bug\n")
            self.assertTrue(any("English" in e for e in repo_lint.check_commit_message(msg_cjk)))


if __name__ == "__main__":
    unittest.main()
