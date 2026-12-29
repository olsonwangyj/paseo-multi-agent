#!/usr/bin/env python3
"""Repository-wide executable linter enforcing policies previously kept in prose.

Zero external dependencies (Python 3 standard library only; macOS & Windows safe).

Checks enforced:
1. English-only committed filenames, text files, and (optionally) commit messages.
2. Zero UTF-8 mojibake sequences in tracked text files.
3. No committed secrets, API keys, private keys, or password-bearing relay URIs
   (outside allowlisted synthetic test fixtures).
4. Paseo plugin compilation boundaries:
   - index.client.tsx -> client/, shared/, client-safe packages only
   - index.server.ts  -> server/, shared/, server-safe packages only
   - shared/          -> pure TypeScript/Zod only (no server/, client/, tests/, node:*, react*)
   - server/          -> no client/, tests/, react, react-native
   - client/          -> no server/, tests/, node:*
   - no extra .ts/.tsx modules at plugin package root
5. Paseo plugin manifest, package allowlist, and registry compliance:
   - paseo-plugin.json schema & ID match with package.json
   - package.json `files` allowlist covers all required runtime & registry files
   - OVERVIEW.md has no em dashes, install commands, shields badges, or personal host IDs
   - plugin runtime code has no personal local paths or personal email addresses
6. Relative Markdown link integrity across tracked .md files.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Iterable, List, Sequence, Tuple

TEXT_EXTENSIONS = {
    ".md",
    ".txt",
    ".ts",
    ".tsx",
    ".js",
    ".mjs",
    ".cjs",
    ".json",
    ".py",
    ".yml",
    ".yaml",
    ".sh",
    ".cmd",
    ".ps1",
    ".toml",
}

SKIP_DIRS = {".git", "node_modules", "__pycache__", ".venv", "dist", "build"}
LOCKFILES = {"package-lock.json", "yarn.lock", "pnpm-lock.yaml"}

# CJK Unified Ideographs, Hiragana, Katakana, Hangul, CJK Compatibility/Punctuation
NON_ENGLISH_SCRIPT_RE = re.compile(
    r"[\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]"
)

# Common UTF-8 decoded-as-GBK/Windows-1252 mojibake artifacts
MOJIBAKE_PATTERNS = (
    re.compile(r"\u9225\?"),  # GBK mojibake for em-dash (U+2014)
    re.compile(r"\u920d[\u6fb0-\u9fff]"),  # GBK mojibake for box-drawing characters
    re.compile(r"\u00e2\u20ac[\u2013\u2014\u2018\u2019\u201c\u201d]"),  # cp1252 mojibake
)

SECRET_PATTERNS: Tuple[Tuple[str, re.Pattern[str]], ...] = (
    ("private-key-header", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")),
    ("age-secret-key", re.compile(r"AGE-SECRET-KEY-1[0-9A-Z]{20,}")),
    ("anthropic-api-key", re.compile(r"\bsk-ant-[A-Za-z0-9_-]{20,}\b")),
    ("openai-api-key", re.compile(r"\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b")),
    ("github-pat", re.compile(r"\b(?:ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b")),
    ("aws-access-key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("relay-uri-with-password", re.compile(r"relay://[^\s\"']+[?&]password=(?!<)[^\s\"'&]+", re.IGNORECASE)),
    (
        "hardcoded-provider-api-key-env",
        re.compile(r"\b(?:ANTHROPIC_API_KEY|OPENAI_API_KEY)\s*=\s*['\"]?[A-Za-z0-9_-]{16,}"),
    ),
)

IMPORT_RE = re.compile(
    r"""(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)"""
)

MD_LINK_RE = re.compile(r"(?<!!)\[[^\]]*\]\(([^)]+)\)")
CODE_FENCE_RE = re.compile(r"^```")

PERSONAL_PATH_RE = re.compile(r"(?:/Users/[A-Za-z0-9._-]+/|[A-Za-z]:\\\\Users\\\\[A-Za-z0-9._ -]+\\\\|[A-Za-z]:/Users/[A-Za-z0-9._ -]+/)")
EMAIL_RE = re.compile(
    r"\b(?!git@)[A-Za-z0-9._%+-]+@(?!example\.com\b|example\.org\b|localhost\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b"
)

REQUIRED_PLUGIN_FILES_ALLOWLIST = (
    "paseo-plugin.json",
    "OVERVIEW.md",
    "README.md",
    "index.client.tsx",
    "index.server.ts",
    "client/",
    "server/",
    "shared/",
)


def list_repo_files(repo_root: Path) -> List[Path]:
    """Return tracked + untracked non-ignored files via git, falling back to os.walk."""
    try:
        proc = subprocess.run(
            ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
            cwd=repo_root,
            capture_output=True,
            check=True,
        )
        raw = proc.stdout.decode("utf-8", errors="replace")
        paths = [repo_root / p for p in raw.split("\0") if p]
        return sorted(p for p in paths if p.is_file())
    except (FileNotFoundError, subprocess.CalledProcessError):
        found: List[Path] = []
        for root, dirs, files in os.walk(repo_root):
            dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
            for f in files:
                found.append(Path(root) / f)
        return sorted(found)


def rel_posix(path: Path, repo_root: Path) -> str:
    return path.relative_to(repo_root).as_posix()


def is_text_file(path: Path) -> bool:
    if path.name in LOCKFILES:
        return False
    if path.name in {"LICENSE", ".gitignore", "pre-commit", "commit-msg"}:
        return True
    return path.suffix.lower() in TEXT_EXTENSIONS


def is_synthetic_test_file(rel_path: str) -> bool:
    parts = rel_path.split("/")
    return "tests" in parts or parts[-1].startswith("test_") or parts[-1].endswith(".test.ts")


def check_english_and_mojibake(repo_root: Path, files: Sequence[Path]) -> List[str]:
    errors: List[str] = []
    for path in files:
        rel = rel_posix(path, repo_root)
        if NON_ENGLISH_SCRIPT_RE.search(rel):
            errors.append(f"[english-filename] {rel}: non-English characters in committed filename")
        if not is_text_file(path):
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as exc:
            errors.append(f"[utf8] {rel}: unreadable UTF-8 text ({exc})")
            continue
        for lineno, line in enumerate(text.splitlines(), start=1):
            if any(pat.search(line) for pat in MOJIBAKE_PATTERNS):
                errors.append(f"[mojibake] {rel}:{lineno}: UTF-8 mojibake sequence detected")
                break
            if NON_ENGLISH_SCRIPT_RE.search(line):
                # Allow explicit Unicode-range regexes/comments testing non-English detection in this linter & its tests
                if rel in {"scripts/repo_lint.py", "tests/test_repo_lint.py"}:
                    continue
                errors.append(f"[english-text] {rel}:{lineno}: non-English script detected in committed text")
                break
    return errors


def check_secrets(repo_root: Path, files: Sequence[Path]) -> List[str]:
    errors: List[str] = []
    for path in files:
        rel = rel_posix(path, repo_root)
        if not is_text_file(path) or is_synthetic_test_file(rel):
            continue
        if rel == "scripts/repo_lint.py":
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        for lineno, line in enumerate(text.splitlines(), start=1):
            for label, pattern in SECRET_PATTERNS:
                if pattern.search(line):
                    errors.append(f"[secret:{label}] {rel}:{lineno}: potential secret or credential detected")
    return errors


def extract_imports(source: str) -> List[str]:
    specs: List[str] = []
    # Strip block and line comments naively so commented-out examples don't false-positive
    no_block = re.sub(r"/\*[\s\S]*?\*/", "", source)
    for line in no_block.splitlines():
        stripped = line.lstrip()
        if stripped.startswith("//"):
            continue
        for match in IMPORT_RE.finditer(line):
            spec = match.group(1) or match.group(2) or match.group(3)
            if spec:
                specs.append(spec)
    return specs


def resolve_relative_layer(plugin_dir: Path, file_path: Path, spec: str) -> str | None:
    if not spec.startswith("."):
        return None
    resolved = (file_path.parent / spec).resolve()
    try:
        rel = resolved.relative_to(plugin_dir.resolve()).as_posix()
    except ValueError:
        return "__outside__"
    return rel.split("/")[0] if rel else ""


def check_plugin_boundaries(repo_root: Path, plugin_dir: Path) -> List[str]:
    errors: List[str] = []
    plugin_rel = rel_posix(plugin_dir, repo_root)

    # 1. No extra root-level TS/TSX modules
    for entry in sorted(plugin_dir.iterdir()):
        if entry.is_file() and entry.suffix in {".ts", ".tsx"}:
            if entry.name not in {"index.client.tsx", "index.server.ts"}:
                errors.append(
                    f"[plugin-boundary] {plugin_rel}/{entry.name}: extra root-level TypeScript module forbidden"
                )

    # 2. Import graph boundaries
    ts_files: List[Path] = []
    for sub in ("index.client.tsx", "index.server.ts"):
        p = plugin_dir / sub
        if p.is_file():
            ts_files.append(p)
    for folder in ("shared", "server", "client"):
        d = plugin_dir / folder
        if d.is_dir():
            ts_files.extend(sorted(p for p in d.rglob("*") if p.is_file() and p.suffix in {".ts", ".tsx"}))

    for ts_file in ts_files:
        rel_in_plugin = ts_file.relative_to(plugin_dir).as_posix()
        layer = (
            "index.client"
            if rel_in_plugin == "index.client.tsx"
            else "index.server"
            if rel_in_plugin == "index.server.ts"
            else rel_in_plugin.split("/")[0]
        )
        source = ts_file.read_text(encoding="utf-8")
        for spec in extract_imports(source):
            target_layer = resolve_relative_layer(plugin_dir, ts_file, spec)
            is_node_builtin = spec.startswith("node:")
            is_react = spec == "react" or spec == "react-native" or spec.startswith("react/") or spec.startswith("react-native/")

            if target_layer == "__outside__":
                errors.append(f"[plugin-boundary] {plugin_rel}/{rel_in_plugin}: escapes plugin root via '{spec}'")
            if target_layer == "tests":
                errors.append(f"[plugin-boundary] {plugin_rel}/{rel_in_plugin}: runtime code imports tests via '{spec}'")

            if layer in {"index.client", "client"}:
                if target_layer == "server":
                    errors.append(f"[plugin-boundary] {plugin_rel}/{rel_in_plugin}: client imports server via '{spec}'")
                if is_node_builtin:
                    errors.append(f"[plugin-boundary] {plugin_rel}/{rel_in_plugin}: client imports Node builtin '{spec}'")
            elif layer in {"index.server", "server"}:
                if target_layer == "client":
                    errors.append(f"[plugin-boundary] {plugin_rel}/{rel_in_plugin}: server imports client via '{spec}'")
                if is_react:
                    errors.append(f"[plugin-boundary] {plugin_rel}/{rel_in_plugin}: server imports React module '{spec}'")
            elif layer == "shared":
                if target_layer in {"server", "client"}:
                    errors.append(
                        f"[plugin-boundary] {plugin_rel}/{rel_in_plugin}: shared imports {target_layer} via '{spec}'"
                    )
                if is_node_builtin or is_react:
                    errors.append(
                        f"[plugin-boundary] {plugin_rel}/{rel_in_plugin}: shared imports runtime-specific '{spec}'"
                    )

        # 3. No personal absolute paths or emails in runtime plugin code
        if PERSONAL_PATH_RE.search(source):
            errors.append(f"[plugin-privacy] {plugin_rel}/{rel_in_plugin}: hardcoded personal path detected")
        if EMAIL_RE.search(source):
            errors.append(f"[plugin-privacy] {plugin_rel}/{rel_in_plugin}: personal email address detected")

    return errors


def check_plugin_registry_compliance(repo_root: Path, plugin_dir: Path) -> List[str]:
    errors: List[str] = []
    plugin_rel = rel_posix(plugin_dir, repo_root)

    manifest_path = plugin_dir / "paseo-plugin.json"
    pkg_path = plugin_dir / "package.json"
    overview_path = plugin_dir / "OVERVIEW.md"

    if not manifest_path.is_file():
        return [f"[plugin-manifest] {plugin_rel}: missing paseo-plugin.json"]
    if not pkg_path.is_file():
        return [f"[plugin-manifest] {plugin_rel}: missing package.json"]

    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        pkg = json.loads(pkg_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        return [f"[plugin-manifest] {plugin_rel}: invalid JSON ({exc})"]

    if manifest.get("id") != pkg.get("name"):
        errors.append(
            f"[plugin-manifest] {plugin_rel}: paseo-plugin.json id ({manifest.get('id')!r}) != package.json name ({pkg.get('name')!r})"
        )
    desc = manifest.get("description")
    if not isinstance(desc, str) or not desc.strip():
        errors.append(f"[plugin-manifest] {plugin_rel}: missing description in paseo-plugin.json")
    paseo_req = (manifest.get("requirements") or {}).get("paseo")
    if not isinstance(paseo_req, str) or not re.match(r"^(?:>=|\^|~)?\d+\.\d+\.\d+", paseo_req):
        errors.append(f"[plugin-manifest] {plugin_rel}: invalid requirements.paseo ({paseo_req!r})")

    pkg_files = pkg.get("files")
    if not isinstance(pkg_files, list):
        errors.append(f"[plugin-manifest] {plugin_rel}: package.json missing explicit 'files' allowlist")
    else:
        for req in REQUIRED_PLUGIN_FILES_ALLOWLIST:
            if req not in pkg_files:
                errors.append(f"[plugin-manifest] {plugin_rel}: package.json 'files' missing '{req}'")

    if overview_path.is_file():
        ov = overview_path.read_text(encoding="utf-8")
        if "\u2014" in ov:
            errors.append(f"[plugin-overview] {plugin_rel}/OVERVIEW.md: contains forbidden em dash")
        if re.search(r"\b(?:paseo plugin (?:add|install)|npm install)\b", ov):
            errors.append(f"[plugin-overview] {plugin_rel}/OVERVIEW.md: contains installation command")
        if "img.shields.io" in ov:
            errors.append(f"[plugin-overview] {plugin_rel}/OVERVIEW.md: contains badge URL")
        if re.search(r"\b(?:mac|rog)\b", ov):
            errors.append(f"[plugin-overview] {plugin_rel}/OVERVIEW.md: contains hardcoded personal host ID ('mac'/'rog')")
    else:
        errors.append(f"[plugin-overview] {plugin_rel}: missing OVERVIEW.md")

    return errors


def check_markdown_links(repo_root: Path, files: Sequence[Path]) -> List[str]:
    errors: List[str] = []
    for path in files:
        if path.suffix.lower() != ".md":
            continue
        rel = rel_posix(path, repo_root)
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except (OSError, UnicodeDecodeError):
            continue
        in_fence = False
        for lineno, line in enumerate(lines, start=1):
            if CODE_FENCE_RE.match(line.strip()):
                in_fence = not in_fence
                continue
            if in_fence:
                continue
            for match in MD_LINK_RE.finditer(line):
                target = match.group(1).strip()
                if (
                    not target
                    or target.startswith("#")
                    or target.startswith("http://")
                    or target.startswith("https://")
                    or target.startswith("mailto:")
                ):
                    continue
                clean_target = target.split("#", 1)[0].split("?", 1)[0]
                if not clean_target:
                    continue
                resolved = (path.parent / clean_target).resolve()
                if not resolved.exists():
                    errors.append(f"[md-link] {rel}:{lineno}: broken relative link '{target}'")
    return errors


def check_commit_message(msg_path: Path) -> List[str]:
    text = msg_path.read_text(encoding="utf-8")
    lines = [ln for ln in text.splitlines() if not ln.lstrip().startswith("#")]
    body = "\n".join(lines).strip()
    errors: List[str] = []
    if not body:
        errors.append("[commit-msg] commit message is empty")
        return errors
    if NON_ENGLISH_SCRIPT_RE.search(body):
        errors.append("[commit-msg] commit message must be written in English")
    for label, pattern in SECRET_PATTERNS:
        if pattern.search(body):
            errors.append(f"[commit-msg] potential secret ({label}) in commit message")
    return errors


def lint_repo(repo_root: Path, selected_paths: Sequence[str] | None = None) -> List[str]:
    all_files = list_repo_files(repo_root)
    if selected_paths:
        norm_selected = {Path(p).as_posix().lstrip("./") for p in selected_paths}
        files = [
            f
            for f in all_files
            if rel_posix(f, repo_root) in norm_selected
            or any(rel_posix(f, repo_root).startswith(sel.rstrip("/") + "/") for sel in norm_selected)
        ]
    else:
        files = all_files

    errors: List[str] = []
    errors.extend(check_english_and_mojibake(repo_root, files))
    errors.extend(check_secrets(repo_root, files))
    errors.extend(check_markdown_links(repo_root, files))

    plugins_root = repo_root / "plugins"
    if plugins_root.is_dir():
        for plugin_dir in sorted(p for p in plugins_root.iterdir() if p.is_dir()):
            if selected_paths:
                plugin_rel = rel_posix(plugin_dir, repo_root)
                if not any(
                    sel == plugin_rel
                    or sel.startswith(plugin_rel + "/")
                    or plugin_rel.startswith(sel.rstrip("/") + "/")
                    for sel in (Path(p).as_posix().lstrip("./") for p in selected_paths)
                ):
                    continue
            errors.extend(check_plugin_boundaries(repo_root, plugin_dir))
            errors.extend(check_plugin_registry_compliance(repo_root, plugin_dir))

    return errors


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Executable repository policy and boundary linter.")
    parser.add_argument("--root", default=".", help="Repository root directory (default: current directory).")
    parser.add_argument(
        "--paths",
        nargs="*",
        help="Optional repo-relative paths/directories to scope checks (default: entire repo).",
    )
    parser.add_argument(
        "--commit-msg",
        help="Validate a Git commit message file (used by .githooks/commit-msg).",
    )
    args = parser.parse_args(argv)

    if args.commit_msg:
        errors = check_commit_message(Path(args.commit_msg))
    else:
        errors = lint_repo(Path(args.root).resolve(), args.paths)

    if errors:
        for err in errors:
            print(err, file=sys.stderr)
        print(f"\nrepo_lint failed with {len(errors)} violation(s).", file=sys.stderr)
        return 1

    print("repo_lint passed (0 violations).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
