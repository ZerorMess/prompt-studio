#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# Prompt Studio UI test: "Clear all prompts" button, undo button and Ctrl+Z. MIT License (see LICENSE).
# Run through tests/run_local.py, or: python tests/ui/uitest_clear_all.py --base http://127.0.0.1:<test port>
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import harness  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

args = harness.ui_args(__doc__ or "clear all")
BASE = args.base
errs = []
res = {}


def add_tags(page):
    page.evaluate("""() => {
      state.positive = [];
      state.negative = [];
      addTo("positive", { tag: "masterpiece" });
      addTo("positive", { tag: "best quality" });
      addTo("negative", { tag: "lowres" });
      addTo("negative", { tag: "worst quality" });
    }""")
    page.wait_for_timeout(150)


with sync_playwright() as p:
    b = harness.launch_browser(p)
    page = b.new_page(locale="zh-TW")
    page.on("pageerror", lambda e: errs.append(str(e)))
    harness.open_app(page, BASE + "/?lang=zh-TW")
    page.wait_for_selector("#btn-clear-all")
    page.evaluate("setLanguage('zh-TW', false)")
    page.wait_for_timeout(200)

    # placement: inside the sticky tools, right after the apply-template row
    place = page.evaluate("""() => {
      const tools = document.querySelector('#builder-col .builder-tools');
      const clear = document.getElementById('btn-clear-all');
      const undo = document.getElementById('btn-undo-clear');
      const apply = document.getElementById('btn-apply-tpl');
      const applyRow = apply.closest('.builder-tool-row');
      const clearRow = clear.closest('.builder-tool-row');
      const next = applyRow && applyRow.nextElementSibling;
      return {
        inTools: tools && tools.contains(clear) && tools.contains(undo),
        afterApply: !!applyRow && (next === clearRow || (next && next.nextElementSibling === clearRow)),
        label: clear.textContent.trim(),
        danger: clear.classList.contains('danger'),
        undoHidden: undo.hidden,
      };
    }""")
    res["place"] = place
    if not place["inTools"] or not place["afterApply"]:
        errs.append(f"placement {place}")

    add_tags(page)
    res["before"] = page.evaluate("() => ({p: state.positive.length, n: state.negative.length, disabled: document.getElementById('btn-clear-all').disabled})")

    # sticky: scrolling the builder body must not move the tools (clear button)
    page.set_viewport_size({"width": 1400, "height": 800})
    page.wait_for_timeout(150)
    page.evaluate("""() => { for (let i = 0; i < 12; i++) addTo("positive", { tag: "filler_token_" + i }); }""")
    t1 = page.evaluate("document.getElementById('btn-clear-all').getBoundingClientRect().top")
    page.evaluate("document.querySelector('#builder-col > .col-body').scrollTop = 400")
    page.wait_for_timeout(120)
    t2 = page.evaluate("document.getElementById('btn-clear-all').getBoundingClientRect().top")
    res["sticky_delta"] = t2 - t1
    if abs(t2 - t1) > 1:
        errs.append(f"clear button moved on scroll: {t2 - t1}")
    page.evaluate("document.querySelector('#builder-col > .col-body').scrollTop = 0")

    # narrow layout
    page.set_viewport_size({"width": 700, "height": 700})
    page.wait_for_timeout(200)
    page.evaluate("document.getElementById('builder-col').scrollIntoView({block:'start'})")
    n1 = page.evaluate("document.getElementById('btn-clear-all').getBoundingClientRect().top")
    page.evaluate("document.querySelector('#builder-col > .col-body').scrollTop = 300")
    page.wait_for_timeout(120)
    n2 = page.evaluate("document.getElementById('btn-clear-all').getBoundingClientRect().top")
    res["narrow_sticky_delta"] = n2 - n1
    if abs(n2 - n1) > 1:
        errs.append(f"clear button moved on scroll (narrow): {n2 - n1}")
    page.set_viewport_size({"width": 1400, "height": 800})
    page.wait_for_timeout(150)

    # clear
    add_tags(page)
    page.click("#btn-clear-all")
    page.wait_for_timeout(150)
    after = page.evaluate("""() => ({
      p: state.positive.length, n: state.negative.length,
      posText: document.getElementById('pos-preview').value,
      negText: document.getElementById('neg-preview').value,
      undoHidden: document.getElementById('btn-undo-clear').hidden,
      undoLabel: document.getElementById('btn-undo-clear').textContent.trim(),
      status: (document.getElementById('status') || {textContent:''}).textContent.trim(),
      clearDisabled: document.getElementById('btn-clear-all').disabled,
    })""")
    res["after_clear"] = after
    if after["p"] or after["n"] or after["posText"] or after["negText"]:
        errs.append(f"not cleared {after}")
    if after["undoHidden"]:
        errs.append("undo not shown")
    if after["status"] and "清空" not in after["status"]:
        errs.append(f"status {after['status']}")

    # undo button
    page.click("#btn-undo-clear")
    page.wait_for_timeout(150)
    restored = page.evaluate("""() => ({
      p: state.positive.map(x => x.tag),
      n: state.negative.map(x => x.tag),
      undoHidden: document.getElementById('btn-undo-clear').hidden,
    })""")
    res["after_undo"] = restored
    if restored["p"] != ["masterpiece", "best quality"] or restored["n"] != ["lowres", "worst quality"]:
        errs.append(f"undo mismatch {restored}")
    if not restored["undoHidden"]:
        errs.append("undo still visible")

    # Ctrl+Z
    page.click("#btn-clear-all")
    page.wait_for_timeout(100)
    page.keyboard.press("Control+z")
    page.wait_for_timeout(150)
    cz = page.evaluate("() => ({p: state.positive.map(x=>x.tag), n: state.negative.map(x=>x.tag)})")
    res["ctrl_z"] = cz
    if cz["p"] != ["masterpiece", "best quality"] or cz["n"] != ["lowres", "worst quality"]:
        errs.append(f"ctrl+z failed {cz}")

    # editing after a clear dismisses the undo button
    page.click("#btn-clear-all")
    page.wait_for_timeout(100)
    page.evaluate("addTo('positive', {tag: 'newtag'})")
    page.wait_for_timeout(100)
    dismissed = page.evaluate("() => document.getElementById('btn-undo-clear').hidden")
    res["dismiss_on_edit"] = dismissed
    if not dismissed:
        errs.append("undo not dismissed after edit")

    # labels in all five UI languages
    langs = {}
    for lang, expect in [
        ("en", "Clear all prompts"),
        ("ja", "プロンプトをすべてクリア"),
        ("zh-CN", "清空全部提示词"),
        ("ko", "프롬프트 모두 비우기"),
        ("zh-TW", "清空全部提示詞"),
    ]:
        page.evaluate(f"setLanguage('{lang}', false)")
        page.wait_for_timeout(80)
        langs[lang] = page.evaluate("document.getElementById('btn-clear-all').textContent.trim()")
        if langs[lang] != expect:
            errs.append(f"i18n {lang}: {langs[lang]!r} != {expect!r}")
    res["i18n"] = langs

    page.screenshot(path=str(args.shots / "clear_all_zh.png"))
    b.close()

print(json.dumps({"res": res, "errs": errs}, ensure_ascii=False, indent=2))
if errs:
    raise SystemExit(1)
print("ALL OK")
