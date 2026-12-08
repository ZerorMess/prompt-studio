#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# Prompt Studio UI test: apply template in append / overwrite mode, undo, Ctrl+Z, persisted choice.
# MIT License (see LICENSE).
# Run through tests/run_local.py, or: python tests/ui/uitest_tpl_append.py --base http://127.0.0.1:<test port>
import json
import sys
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import harness  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

args = harness.ui_args("apply template: append / overwrite")
BASE = args.base
errs = []
res = {}

def tags(page, which="positive"):
    return page.evaluate(f"() => state.{which}.map(x => x.tag)")

with sync_playwright() as p:
    b = harness.launch_browser(p)
    ctx = b.new_context(locale="zh-TW")
    page = ctx.new_page()
    page.set_viewport_size({"width": 1400, "height": 800})
    page.on("pageerror", lambda e: errs.append(str(e)))
    harness.open_app(page, BASE + "/?lang=zh-TW")
    page.wait_for_selector("#tpl-append")
    page.evaluate("setLanguage('zh-TW', false)")
    page.wait_for_function("document.querySelectorAll('#tpl-select option').length > 1", timeout=15000)
    page.wait_for_timeout(150)

    place = page.evaluate("""() => {
      const tools = document.querySelector('#builder-col .builder-tools');
      const cb = document.getElementById('tpl-append');
      const label = cb.closest('label') ? cb.closest('label').textContent.trim() : '';
      const applyRow = document.getElementById('btn-apply-tpl').closest('.builder-tool-row');
      const optRow = cb.closest('.builder-tool-row');
      const clearRow = document.getElementById('btn-clear-all').closest('.builder-tool-row');
      return {
        inTools: tools.contains(cb) && tools.contains(document.getElementById('btn-clear-all')) && tools.contains(document.getElementById('btn-manage-tpl')),
        afterApply: applyRow.nextElementSibling === optRow,
        clearAfter: optRow.nextElementSibling === clearRow,
        label, checked: cb.checked,
      };
    }""")
    res["place"] = place
    if not (place["inTools"] and place["afterApply"] and place["clearAfter"]):
        errs.append(f"placement {place}")
    if "附加到現有內容" not in place["label"]:
        errs.append(f"label {place['label']}")
    if not place["checked"]:
        errs.append("default should be checked (append)")

    # sticky
    page.evaluate("""() => { for (let i=0;i<12;i++) addTo("positive", {tag:"filler_token_"+i}); }""")
    page.wait_for_timeout(80)
    d1 = page.evaluate("() => ({c: document.getElementById('tpl-append').getBoundingClientRect().top, x: document.getElementById('btn-clear-all').getBoundingClientRect().top, m: document.getElementById('btn-manage-tpl').getBoundingClientRect().top})")
    page.evaluate("document.querySelector('#builder-col > .col-body').scrollTop = 400")
    page.wait_for_timeout(100)
    d2 = page.evaluate("() => ({c: document.getElementById('tpl-append').getBoundingClientRect().top, x: document.getElementById('btn-clear-all').getBoundingClientRect().top, m: document.getElementById('btn-manage-tpl').getBoundingClientRect().top})")
    res["sticky"] = {k: d2[k]-d1[k] for k in d1}
    if any(abs(v)>1 for v in res["sticky"].values()):
        errs.append(f"sticky {res['sticky']}")
    page.evaluate("document.querySelector('#builder-col > .col-body').scrollTop = 0")

    # prepare: clear then add unique tags
    page.evaluate("""() => {
      state.positive = [{tag:'keep_pos', weight:null}];
      state.negative = [{tag:'keep_neg', weight:null}];
      renderBuilder();
    }""")
    opts = page.evaluate("""() => [...document.querySelectorAll('#tpl-select option')].filter(o=>o.value).map(o=>({id:o.value,name:o.textContent.trim()}))""")
    res["tpl_count"] = len(opts)
    if not opts:
        errs.append("no templates in sample")
    else:
        tid = opts[0]["id"]
        tpl = page.evaluate("""(id) => {
          const t = (state.data.templates||[]).find(x=>x.id===id);
          return {pos: t.positive||[], neg: t.negative||[], name: t.name};
        }""", tid)
        res["tpl"] = {"id": tid, "name": tpl["name"], "pos": tpl["pos"], "neg": tpl["neg"]}

        # overwrite
        page.uncheck("#tpl-append")
        page.select_option("#tpl-select", tid)
        page.click("#btn-apply-tpl")
        page.wait_for_timeout(150)
        over = {"p": tags(page,"positive"), "n": tags(page,"negative"),
                "undo": page.evaluate("() => !document.getElementById('btn-undo-clear').hidden"),
                "status": page.evaluate("() => (document.getElementById('status')||{}).textContent||''")}
        res["overwrite"] = over
        if tpl["pos"] and over["p"] != tpl["pos"]:
            # order should match template; keep_pos should be gone
            errs.append(f"overwrite pos {over['p']} vs {tpl['pos']}")
        if "keep_pos" in over["p"]:
            errs.append(f"overwrite kept old pos {over}")
        # empty template fields are skipped (not overwritten)
        if tpl["neg"]:
            if over["n"] != tpl["neg"] or "keep_neg" in over["n"]:
                errs.append(f"overwrite neg {over['n']} vs {tpl['neg']}")
        elif "keep_neg" not in over["n"]:
            errs.append(f"empty tpl neg should leave existing neg {over}")
        if not over["undo"]:
            errs.append("undo not shown after overwrite apply")

        # undo after overwrite
        page.click("#btn-undo-clear")
        page.wait_for_timeout(120)
        restored = {"p": tags(page,"positive"), "n": tags(page,"negative")}
        res["undo_overwrite"] = restored
        if restored["p"] != ["keep_pos"] or restored["n"] != ["keep_neg"]:
            errs.append(f"undo after overwrite {restored}")

        # append
        page.check("#tpl-append")
        page.click("#btn-apply-tpl")
        page.wait_for_timeout(150)
        ap = {"p": tags(page,"positive"), "n": tags(page,"negative")}
        res["append"] = ap
        if ap["p"][0] != "keep_pos":
            errs.append(f"append should keep existing first {ap}")
        for t in tpl["pos"]:
            if t.lower() != "keep_pos" and t not in ap["p"]:
                errs.append(f"append missing pos {t}")
        if "keep_neg" not in ap["n"]:
            errs.append(f"append lost keep_neg {ap}")
        # apply again: no duplicate
        page.click("#btn-apply-tpl")
        page.wait_for_timeout(100)
        ap2 = tags(page,"positive")
        res["dedupe"] = {"before": ap["p"], "after": ap2}
        # counts of each tag should not increase if already present
        if Counter(ap2) != Counter(ap["p"]) and all(t in ap["p"] for t in tpl["pos"]):
            # if second apply added nothing, lists equal
            if Counter([x.lower() for x in ap2]) != Counter([x.lower() for x in ap["p"]]):
                errs.append(f"dedupe failed {ap['p']} -> {ap2}")

        # Ctrl+Z after a fresh apply: reset, apply, ctrl+z
        page.evaluate("""() => {
          state.positive = [{tag:'keep_pos', weight:null}];
          state.negative = [{tag:'keep_neg', weight:null}];
          renderBuilder();
        }""")
        page.wait_for_timeout(80)
        page.click("#btn-apply-tpl")
        page.wait_for_timeout(120)
        page.keyboard.press("Control+z")
        page.wait_for_timeout(120)
        cz = {"p": tags(page,"positive"), "n": tags(page,"negative")}
        res["ctrl_z"] = cz
        if cz["p"] != ["keep_pos"] or cz["n"] != ["keep_neg"]:
            errs.append(f"ctrl+z after append apply {cz}")

    # persist unchecked
    page.uncheck("#tpl-append")
    page.wait_for_timeout(80)
    harness.open_app(page)
    page.wait_for_selector("#tpl-append")
    persisted = page.evaluate("() => document.getElementById('tpl-append').checked")
    res["persisted_unchecked"] = persisted
    if persisted:
        errs.append("checkbox did not persist unchecked")

    # manage icons still present
    res["icons"] = page.evaluate("() => !!document.getElementById('btn-manage-char') && !!document.getElementById('btn-manage-tpl')")
    if not res["icons"]:
        errs.append("manage icons missing")

    page.screenshot(path=str(args.shots / "tpl_append.png"))
    b.close()

print(json.dumps({"res": res, "errs": errs}, ensure_ascii=False, indent=2))
if errs:
    raise SystemExit(1)
print("ALL OK")
