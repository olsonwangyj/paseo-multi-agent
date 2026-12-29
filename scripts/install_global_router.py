#!/usr/bin/env python3
"""Install global `quota-router` CLI into ~/.paseo/bin and optionally sync Paseo's orchestrator profile.

Zero external dependencies (Python 3 standard library only; macOS & Windows safe).
"""

import argparse
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import json
from pathlib import Path
from typing import Optional


def repo_root() -> Path:
    return Path(__file__).resolve().parent.parent


def paseo_home() -> Path:
    return Path.home() / ".paseo"


def install_router_files() -> Path:
    src = repo_root() / "scripts" / "quota_router.py"
    if not src.is_file():
        raise FileNotFoundError(f"Source router not found: {src}")

    bin_dir = paseo_home() / "bin"
    bin_dir.mkdir(parents=True, exist_ok=True)

    dst_py = bin_dir / "quota_router.py"
    shutil.copy2(src, dst_py)

    if os.name == "nt":
        py_exe = sys.executable
        cmd_path = bin_dir / "quota-router.cmd"
        cmd_content = f'@echo off\r\n"{py_exe}" "%USERPROFILE%\\.paseo\\bin\\quota_router.py" %*\r\n'
        cmd_path.write_text(cmd_content, encoding="utf-8")
        print(f"Installed Windows shim: {cmd_path}")
        ensure_windows_user_path(bin_dir)
    else:
        dst_py.chmod(dst_py.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
        sh_path = bin_dir / "quota-router"
        sh_content = '#!/usr/bin/env bash\nexec python3 "$HOME/.paseo/bin/quota_router.py" "$@"\n'
        sh_path.write_text(sh_content, encoding="utf-8")
        sh_path.chmod(0o755)
        print(f"Installed POSIX shim: {sh_path}")

        local_bin = Path.home() / ".local" / "bin"
        if local_bin.is_dir() and os.access(local_bin, os.W_OK):
            link_path = local_bin / "quota-router"
            try:
                if link_path.is_symlink() or link_path.exists():
                    link_path.unlink()
                link_path.symlink_to(sh_path)
                print(f"Linked into existing PATH dir: {link_path}")
            except OSError as exc:
                print(f"Note: could not symlink {link_path}: {exc}")

        path_entries = os.environ.get("PATH", "").split(os.pathsep)
        if str(bin_dir) not in path_entries and str(local_bin) not in path_entries:
            print(f'Add to your shell profile if needed: export PATH="$HOME/.paseo/bin:$PATH"')

    print(f"Installed router script: {dst_py}")
    return bin_dir


def ensure_windows_user_path(bin_dir: Path) -> None:
    if os.name != "nt":
        return
    try:
        import winreg
        import ctypes
    except ImportError:
        print(f"Add manually to User PATH: {bin_dir}")
        return

    target = str(bin_dir)
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment", 0, winreg.KEY_READ | winreg.KEY_WRITE) as key:
        try:
            current, reg_type = winreg.QueryValueEx(key, "Path")
        except FileNotFoundError:
            current, reg_type = "", winreg.REG_EXPAND_SZ

        parts = [p for p in current.split(";") if p]
        normalized = {os.path.normcase(os.path.normpath(p)) for p in parts}
        if os.path.normcase(os.path.normpath(target)) not in normalized:
            new_path = ";".join(parts + [target])
            winreg.SetValueEx(key, "Path", 0, reg_type, new_path)
            # Notify open shells / Explorer of environment update
            HWND_BROADCAST = 0xFFFF
            WM_SETTINGCHANGE = 0x001A
            SMTO_ABORTIFHUNG = 0x0002
            ctypes.windll.user32.SendMessageTimeoutW(
                HWND_BROADCAST, WM_SETTINGCHANGE, 0, "Environment", SMTO_ABORTIFHUNG, 5000, None
            )
            print(f"Added to Windows User PATH: {target} (new shells will resolve `quota-router` directly)")
        else:
            print(f"Already in Windows User PATH: {target}")


def resolve_paseo_cmd() -> Optional[str]:
    if os.name == "nt":
        for name in ("paseo.cmd", "paseo.exe", "paseo"):
            found = shutil.which(name)
            if found:
                return found
    return shutil.which("paseo")


def sync_orchestrator_profile(
    profile_id: str,
    reload_daemon: bool,
    prompt_file: Optional[Path] = None,
) -> None:
    prompt_path = prompt_file if prompt_file is not None else (repo_root() / "AGENTS.md")
    if not prompt_path.is_file():
        raise FileNotFoundError(f"Orchestrator prompt not found: {prompt_path}")
    prompt_text = prompt_path.read_text(encoding="utf-8").strip()

    config_path = paseo_home() / "config.json"
    if not config_path.is_file():
        raise FileNotFoundError(f"Paseo config not found: {config_path}")

    data = json.loads(config_path.read_text(encoding="utf-8"))
    profiles = data.get("daemon", {}).get("agentProfiles")
    if not isinstance(profiles, list):
        raise RuntimeError("No daemon.agentProfiles list found in ~/.paseo/config.json")

    updated = False
    for prof in profiles:
        if isinstance(prof, dict) and prof.get("id") == profile_id:
            prof["systemPrompt"] = prompt_text
            updated = True
            break

    if not updated:
        raise RuntimeError(f"Agent profile '{profile_id}' not found in daemon.agentProfiles")

    # Atomic write to avoid partial config corruption
    fd, tmp_name = tempfile.mkstemp(prefix="config.", suffix=".tmp", dir=str(config_path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(data, fh, indent=2, ensure_ascii=False)
            fh.write("\n")
        os.replace(tmp_name, config_path)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)

    print(f"Synced {prompt_path.name} -> ~/.paseo/config.json (profile: {profile_id})")

    if reload_daemon:
        paseo_bin = resolve_paseo_cmd()
        if not paseo_bin:
            print("Warning: `paseo` CLI not found on PATH; run `paseo reload` manually.")
            return
        res = subprocess.run([paseo_bin, "reload"], capture_output=True, text=True, check=False)
        if res.returncode == 0:
            print("Reloaded Paseo daemon config (`paseo reload` succeeded).")
        else:
            stderr = (res.stderr or res.stdout or "").strip()
            print(f"Warning: `paseo reload` exited with {res.returncode}: {stderr}")


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Install global `quota-router` CLI into ~/.paseo/bin and optionally sync Paseo orchestrator profile."
    )
    parser.add_argument(
        "--sync-profile",
        action="store_true",
        help="Sync AGENTS.md (or --prompt-file) into ~/.paseo/config.json and reload Paseo.",
    )
    parser.add_argument(
        "--prompt-file",
        default=None,
        help="Optional custom prompt file path when --sync-profile is set (default: repo AGENTS.md).",
    )
    parser.add_argument(
        "--profile-id",
        default="orchestrator",
        help="Target profile ID in daemon.agentProfiles when --sync-profile is set (default: orchestrator).",
    )
    parser.add_argument(
        "--no-reload",
        action="store_true",
        help="Skip running `paseo reload` after --sync-profile.",
    )
    args = parser.parse_args()

    install_router_files()
    if args.sync_profile:
        prompt_override = Path(args.prompt_file).resolve() if args.prompt_file else None
        sync_orchestrator_profile(args.profile_id, reload_daemon=not args.no_reload, prompt_file=prompt_override)
    return 0


if __name__ == "__main__":
    sys.exit(main())
