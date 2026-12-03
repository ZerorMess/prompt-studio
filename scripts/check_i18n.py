#!/usr/bin/env python3
"""Verify the UI translation table (i18n.js).

Checks:
  * all five languages exist and have exactly the same keys as the reference (zh-TW)
  * no empty values; {placeholders} match the reference in every language
  * every key used by app.js (tr("key")) and index.html (data-i18n*="key") exists
  * no key is unused
Run: python scripts/check_i18n.py   (exit code 1 on any problem)
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REF = "zh-TW"
LANGS = ["zh-TW", "en", "ja", "zh-CN", "ko"]


def load_table():
    text = (ROOT / "i18n.js").read_text(encoding="utf-8")
    m = re.search(r"window\.I18N\s*=\s*(\{.*\})\s*;\s*$", text, re.S)
    if not m:
        raise SystemExit("i18n.js: cannot find window.I18N = {...};")
    return json.loads(m.group(1))


def main() -> int:
    errors = []
    table = load_table()
    for lang in LANGS:
        if lang not in table:
            errors.append(f"missing language: {lang}")
    extra = set(table) - set(LANGS)
    if extra:
        errors.append(f"unexpected languages: {sorted(extra)}")
    if errors:
        print("\n".join(errors))
        return 1
    ref = table[REF]
    ph = lambda s: sorted(re.findall(r"\{(\w+)\}", s))
    for lang in LANGS:
        cur = table[lang]
        for k in sorted(set(ref) - set(cur)):
            errors.append(f"[{lang}] missing key: {k}")
        for k in sorted(set(cur) - set(ref)):
            errors.append(f"[{lang}] extra key not in {REF}: {k}")
        for k, v in cur.items():
            if not isinstance(v, str) or not v.strip():
                errors.append(f"[{lang}] empty value: {k}")
            elif k in ref and ph(v) != ph(ref[k]):
                errors.append(f"[{lang}] placeholders differ for {k}: {ph(v)} vs {ph(ref[k])}")

    used = set()
    app = (ROOT / "app.js").read_text(encoding="utf-8")
    html = (ROOT / "index.html").read_text(encoding="utf-8")
    used |= set(re.findall(r"\btr\(\s*\"([A-Za-z0-9_.]+)\"", app))
    used |= set(re.findall(r"data-i18n(?:-placeholder|-title|-aria)?=\"([A-Za-z0-9_.]+)\"", html))
    for k in sorted(used - set(ref)):
        errors.append(f"used but not defined: {k}")
    for k in sorted(set(ref) - used):
        errors.append(f"defined but never used: {k}")

    if errors:
        print("i18n check FAILED:")
        for e in errors:
            print("  -", e)
        return 1
    print(f"i18n check OK: {len(LANGS)} languages x {len(ref)} keys, {len(used)} keys used")
    return 0


if __name__ == "__main__":
    sys.exit(main())
