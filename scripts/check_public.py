#!/usr/bin/env python3
"""Guard for the PUBLIC repo: keep personal data and adult content out.

Checks (run locally or in CI):
  1. Only allowed files are tracked under data/, and no config.local.json (local API token).
  2. data/dictionary.sample.json is valid, all categories assistant_use=true, no user categories.
  3. Tracked text files contain no obvious adult terms or personal paths.
Exit code 1 on any problem.
"""
from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ALLOWED_DATA = {"data/dictionary.sample.json"}
BANNED = re.compile(
    r"nude|naked|nsfw|porn|pussy|penis|cock\b|vagina|cum\b|semen|orgasm|ahegao|bdsm|shibari|"
    r"nipple|creampie|masturb|fellatio|handjob|doggystyle|"
    r"精液|射精|高潮|裸體|乳頭|性器|性交|口交|自慰|綁縛|非合意|凌辱",
    re.I,
)
PERSONAL = re.compile(r"[A-Za-z]:\\Users\\|zeromess-grok|\\secrets\\|gh[pous]_[A-Za-z0-9]{20,}|BEGIN [A-Z ]*PRIVATE KEY", re.I)
SKIP_SUFFIX = {".png", ".ico", ".lock"}
SKIP_NAMES = {"package-lock.json", "check_public.py"}  # this file lists the banned words


def tracked() -> list[str]:
    out = subprocess.run(["git", "ls-files"], cwd=ROOT, capture_output=True, text=True, check=True).stdout
    return [l for l in out.splitlines() if l]


def path_problems(files: list[str]) -> list[str]:
    """Problems from tracked paths alone."""
    problems: list[str] = []
    for f in files:
        if f.startswith("data/") and f not in ALLOWED_DATA:
            problems.append(f"disallowed tracked data file: {f}")
        name = f.rsplit("/", 1)[-1].lower()
        if name == "config.local.json" or name.startswith("config.local.json."):
            problems.append(f"config.local.json holds the local API token and must not be tracked: {f}")
    return problems


def main() -> int:
    files = tracked()
    problems = path_problems(files)
    sample = ROOT / "data" / "dictionary.sample.json"
    try:
        doc = json.loads(sample.read_text(encoding="utf-8"))
        for c in doc.get("categories", []):
            if c.get("source") == "user" or c.get("assistant_use") is False:
                problems.append(f"sample dictionary must not contain user categories or assistant_use=false: {c.get('name')}")
    except Exception as exc:  # noqa: BLE001
        problems.append(f"could not read sample dictionary: {exc}")
    for f in files:
        p = ROOT / f
        if p.suffix.lower() in SKIP_SUFFIX or p.name in SKIP_NAMES or not p.is_file():
            continue
        try:
            text = p.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue
        for i, line in enumerate(text.splitlines(), 1):
            if BANNED.search(line):
                problems.append(f"{f}:{i} contains a banned term: {line.strip()[:80]}")
            if PERSONAL.search(line):
                problems.append(f"{f}:{i} looks like a personal path or secret: {line.strip()[:80]}")
    if problems:
        print("check_public failed:")
        for p in problems:
            print(" -", p)
        return 1
    print(f"check_public OK ({len(files)} tracked files)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
