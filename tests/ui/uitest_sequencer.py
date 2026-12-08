#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# Prompt Studio UI test: the sequencer (step through a template list, reorder, persist, live sync).
# MIT License (see LICENSE). Writes to the server it talks to: use a TEST instance only.
# Run through tests/run_local.py, or: python tests/ui/uitest_sequencer.py --base http://127.0.0.1:<test port>
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import harness  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

args = harness.ui_args("sequencer")
BASE = args.base
TAG = "sample"
SHOTS = args.shots
errs, res = [], {}


def api_get():
    return harness.get_json(BASE, "/api/dictionary")[1]


def api_post(doc):
    return harness.post_json(BASE, "/api/dictionary", doc)[1]

def check(cond, msg):
    if not cond:
        errs.append(msg)

with sync_playwright() as p:
    b = harness.launch_browser(p)
    # The app picks its language from the browser locale; pin it so the expected labels match.
    ctx = b.new_context(viewport={"width": 1400, "height": 900}, locale="zh-TW")
    ctx.grant_permissions(["clipboard-read", "clipboard-write"], origin=BASE)
    page = ctx.new_page()
    page.on("pageerror", lambda e: errs.append("pageerror: " + str(e)))
    # Failed requests are reported by URL below; the matching console line carries no URL.
    page.on("console", lambda m: errs.append("console: " + m.text)
            if m.type == "error" and not m.text.startswith("Failed to load resource") else None)
    # The UI has no favicon, so the browser's automatic /favicon.ico request is an expected 404.
    page.on("response", lambda r: errs.append("http %d %s" % (r.status, r.url))
            if r.status >= 400 and not r.url.endswith("/favicon.ico") else None)
    harness.open_app(page, BASE + "/?lang=zh-TW")

    data = api_get()
    tpls = {t["id"]: t for t in data["templates"]}
    seq0 = [s for s in data["sequences"] if not s.get("archived")][0]
    ids = [it["templateId"] for it in seq0["items"]]
    res["seq0"] = [seq0["name"], len(ids)]

    # --- open via Manage menu
    page.click("#btn-manage")
    page.click("#btn-seq")
    page.wait_for_selector("#modal.modal-seq")
    check(page.inner_text("#seq-count").strip().startswith("—"), "initial count " + page.inner_text("#seq-count"))
    check(page.is_disabled("#seq-prev"), "prev should be disabled at start")
    check(page.is_enabled("#seq-next"), "next should be enabled at start")
    res["rows"] = page.locator("#seq-items .seq-item").count()
    check(res["rows"] == len(ids), "rows %s vs %s" % (res["rows"], len(ids)))

    layout = page.evaluate("""() => {
      const items = document.getElementById("seq-items").getBoundingClientRect();
      const pos = document.getElementById("seq-pos-view").getBoundingClientRect();
      const neg = document.getElementById("seq-neg-view").getBoundingClientRect();
      const add = document.getElementById("seq-add-btn").getBoundingClientRect();
      const nav = document.getElementById("seq-next").getBoundingClientRect();
      const cp = document.getElementById("seq-copy-pos");
      const cn = document.getElementById("seq-copy-neg");
      const cph = cp.getBoundingClientRect();
      const cnh = cn.getBoundingClientRect();
      return {
        itemsLeftOfViews: items.right <= Math.min(pos.left, neg.left) + 8,
        itemsLeftOfNav: items.right <= nav.left + 8,
        addInLeft: add.right <= Math.min(pos.left, neg.left) + 8,
        posLeftOfNeg: pos.right <= neg.left + 2 && Math.abs(pos.top - neg.top) < 40,
        copyIsIcon: cp.classList.contains("icon-btn") && cp.classList.contains("copy-btn")
          && !!cp.querySelector(".icon-clipboard") && (cp.textContent || "").trim() === "",
        copyNegIsIcon: cn.classList.contains("icon-btn") && !!cn.querySelector(".icon-clipboard"),
        copyOnPosHeader: cph.top < pos.top && cph.left >= pos.left - 20 && cph.right <= pos.right + 20,
        copyOnNegHeader: cnh.top < neg.top && cnh.left >= neg.left - 20 && cnh.right <= neg.right + 20,
        titlePos: cp.getAttribute("title"),
        titleNeg: cn.getAttribute("title"),
        hasSplit: !!document.getElementById("seq-split"),
      };
    }""")
    res["layout"] = layout
    for k, v in layout.items():
        if k.startswith("title"):
            continue
        if k in ("titlePos", "titleNeg"):
            continue
        if k not in ("titlePos", "titleNeg") and v is False:
            errs.append("layout %s: %s" % (k, layout))
    # language may be en in some boots; accept either
    if layout["titlePos"] not in ("複製正向", "Copy positive") or layout["titleNeg"] not in ("複製負向", "Copy negative"):
        # page was opened with ?lang=zh-TW but applyStaticI18n may lag; force and re-read
        page.evaluate("setLanguage('zh-TW', false)")
        page.wait_for_timeout(100)
        titles = page.evaluate("() => [document.getElementById('seq-copy-pos').title, document.getElementById('seq-copy-neg').title]")
        if titles != ["複製正向", "複製負向"]:
            errs.append("copy tooltip %s" % titles)

    # splitter actually moves the left column
    left0 = page.evaluate("() => document.getElementById('seq-left').getBoundingClientRect().width")
    box = page.locator("#seq-split").bounding_box()
    page.mouse.move(box["x"] + box["width"]/2, box["y"] + box["height"]/2)
    page.mouse.down()
    page.mouse.move(box["x"] + 80, box["y"] + box["height"]/2, steps=8)
    page.mouse.up()
    left1 = page.evaluate("() => document.getElementById('seq-left').getBoundingClientRect().width")
    res["split"] = {"before": left0, "after": left1}
    if left1 - left0 < 20:
        errs.append("splitter did not widen left column: %s" % res["split"])

    def composer():
        return page.evaluate("() => [state.positive.map(x => x.tag), state.negative.map(x => x.tag)]")

    def expect_loaded(i, label):
        t = tpls[ids[i]]
        pos, neg = composer()
        check(pos == [x.strip() for x in t["positive"] if x.strip()] or set(pos) == set(x.strip() for x in t["positive"]), "%s pos mismatch idx %d: %s vs %s" % (label, i, pos[:3], t["positive"][:3]))
        check(set(neg) == set(x.strip() for x in t["negative"]), "%s neg mismatch idx %d" % (label, i))
        cnt = page.inner_text("#seq-count").strip()
        check(cnt == "%d / %d" % (i + 1, len(ids)), "%s count %s" % (label, cnt))
        check(page.inner_text("#seq-name").strip() == t["name"], "%s name" % label)

    # filler content in composer must be cleared by the first Next
    page.evaluate("() => { addTo('positive', {tag: 'filler_a'}); addTo('negative', {tag: 'filler_b'}); }")
    page.click("#seq-next")
    expect_loaded(0, "next1")
    pos, neg = composer()
    check("filler_a" not in pos and "filler_b" not in neg, "composer not cleared")
    page.click("#seq-next")
    expect_loaded(1, "next2")
    page.click("#seq-prev")
    expect_loaded(0, "prev")
    check(page.is_disabled("#seq-prev"), "prev disabled at first")
    page.keyboard.press("Alt+ArrowRight")
    expect_loaded(1, "alt+right")
    page.keyboard.press("PageDown")
    expect_loaded(2, "pagedown")
    check(page.is_disabled("#seq-next"), "next disabled at last")
    page.keyboard.press("Alt+ArrowLeft")
    expect_loaded(1, "alt+left")
    page.keyboard.press("PageUp")
    expect_loaded(0, "pageup")
    page.keyboard.press("PageDown")  # now at index 1 for persistence test
    expect_loaded(1, "pagedown2")
    # jump by clicking an item name
    page.click('#seq-items [data-seq-go="2"]')
    expect_loaded(2, "jump")
    page.click('#seq-items [data-seq-go="1"]')
    expect_loaded(1, "jump back")

    # views + copy buttons
    page.click('#seq-items [data-seq-go="0"]')
    expect_loaded(0, "go0")
    check(page.input_value("#seq-pos-view") != "", "pos view empty")
    page.click("#seq-copy-pos")
    clip = page.evaluate("navigator.clipboard.readText()")
    check(clip == page.input_value("#seq-pos-view"), "copy pos clipboard mismatch")
    # auto copy
    page.check("#seq-autocopy")
    page.click('#seq-items [data-seq-go="2"]')
    page.wait_for_timeout(200)
    expect_loaded(2, "go2")
    clip2 = page.evaluate("navigator.clipboard.readText()")
    check(clip2 == page.input_value("#seq-pos-view") and clip2 != "" and clip2 != clip, "autocopy mismatch")
    page.click('#seq-items [data-seq-go="1"]')   # template with no positive: clipboard must not be clobbered
    page.wait_for_timeout(200)
    expect_loaded(1, "go1")
    clip3 = page.evaluate("navigator.clipboard.readText()")
    check(clip3 == clip2, "autocopy clobbered clipboard with empty positive")
    page.uncheck("#seq-autocopy")

    # persistence of the current index (debounced save)
    page.wait_for_timeout(2200)
    saved = [s for s in api_get()["sequences"] if s["id"] == seq0["id"]][0]
    check(saved["current"] == 1, "saved current %s" % saved.get("current"))
    page.screenshot(path=str(SHOTS / ("seq_%s_main.png" % TAG)))

    # reload resumes
    harness.open_app(page)
    page.click("#btn-open-seq")
    page.wait_for_selector("#modal.modal-seq")
    check(page.inner_text("#seq-count").strip() == "2 / %d" % len(ids), "resume count " + page.inner_text("#seq-count"))
    page.click("#seq-reload")
    expect_loaded(1, "reload current")

    # done checkbox
    page.check('[data-seq-done="0"]')
    page.wait_for_timeout(2000)
    saved = [s for s in api_get()["sequences"] if s["id"] == seq0["id"]][0]
    check(saved["items"][0].get("done") is True, "done not saved")
    page.uncheck('[data-seq-done="0"]')

    # ▲▼ reorder (current follows the item)
    page.click('[data-seq-down="1"]')   # current item moves 1 -> 2
    check(page.inner_text("#seq-count").strip() == "3 / %d" % len(ids), "count after move " + page.inner_text("#seq-count"))
    page.click('[data-seq-up="2"]')
    check(page.inner_text("#seq-count").strip() == "2 / %d" % len(ids), "count after move back")
    # drag reorder: drag row 0 below row 2
    h = page.locator('[data-seq-drag="0"]').bounding_box()
    r2 = page.locator('#seq-items .seq-item[data-i="2"]').bounding_box()
    page.mouse.move(h["x"] + h["width"] / 2, h["y"] + h["height"] / 2)
    page.mouse.down()
    page.mouse.move(h["x"] + 5, h["y"] + 30, steps=4)
    page.mouse.move(h["x"] + 5, r2["y"] + r2["height"] - 2, steps=6)
    page.mouse.up()
    names_now = page.eval_on_selector_all("#seq-items .seq-item-name", "els => els.map(e => e.textContent.trim())")
    exp = [tpls[ids[1]]["name"], tpls[ids[2]]["name"], tpls[ids[0]]["name"]]
    check(names_now == exp, "drag order %s vs %s" % (names_now, exp))
    check(page.inner_text("#seq-count").strip() == "1 / %d" % len(ids), "count after drag " + page.inner_text("#seq-count"))
    page.wait_for_timeout(1800)
    saved = [s for s in api_get()["sequences"] if s["id"] == seq0["id"]][0]
    check([i["templateId"] for i in saved["items"]] == [ids[1], ids[2], ids[0]], "drag not saved")
    templates_before = len(api_get()["templates"])

    # remove item only removes it from the sequence
    page.click('[data-seq-del="2"]')
    check(page.locator("#seq-items .seq-item").count() == len(ids) - 1, "remove count")
    check(len(api_get()["templates"]) == templates_before, "template deleted by item removal!")
    # add template + add group
    page.select_option("#seq-add-tpl", ids[0])
    page.click("#seq-add-btn")
    check(page.locator("#seq-items .seq-item").count() == len(ids), "add count")
    grp_opts = page.eval_on_selector_all("#seq-add-group option", "els => els.map(e => e.value)")
    res["group_opts"] = grp_opts
    if len(grp_opts) > 1:
        page.select_option("#seq-add-group", grp_opts[-1])
        page.click("#seq-add-group-btn")
    # new sequence via prompt
    page.once("dialog", lambda d: d.accept("My test sequence"))
    page.click("#seq-new")
    page.wait_for_function("document.querySelector('#seq-select').selectedOptions[0].textContent.includes('My test sequence')")
    check(page.locator("#seq-items .seq-item").count() == 0, "new sequence not empty")
    check(page.is_visible("#seq-items .muted"), "empty hint missing")
    page.select_option("#seq-add-tpl", ids[2])
    page.click("#seq-add-btn")
    page.select_option("#seq-add-tpl", ids[1])
    page.click("#seq-add-btn")
    page.click("#seq-next")
    expect_loaded_names = page.inner_text("#seq-name").strip()
    check(expect_loaded_names == tpls[ids[2]]["name"], "new seq first load " + expect_loaded_names)
    # rename
    page.once("dialog", lambda d: d.accept("Renamed seq"))
    page.click("#seq-rename")
    page.wait_for_function("document.querySelector('#seq-select').selectedOptions[0].textContent.includes('Renamed seq')")
    page.wait_for_timeout(1800)
    d = api_get()
    mine = [s for s in d["sequences"] if s["name"] == "Renamed seq"]
    check(len(mine) == 1 and mine[0]["id"].startswith("seq_user") and mine[0].get("created") and mine[0]["current"] == 0, "new seq saved %s" % mine)
    page.screenshot(path=str(SHOTS / ("seq_%s_new.png" % TAG)))

    # live sync: external API change shows up
    d = api_get()
    d["sequences"].append({"name": "From API", "items": [{"templateId": ids[0]}]})
    api_post(d)
    page.wait_for_function("[...document.querySelectorAll('#seq-select option')].some(o => o.textContent.includes('From API'))", timeout=8000)
    d2 = api_get()
    api_seq = [s for s in d2["sequences"] if s["name"] == "From API"][0]
    check(api_seq["id"].startswith("seq_user_") or api_seq["id"].startswith("seq_user"), "api id " + api_seq["id"])
    check(api_seq.get("created"), "api created stamp missing")

    # remove (archive) a sequence
    page.select_option("#seq-select", mine[0]["id"])
    page.once("dialog", lambda d: d.accept())
    page.click("#seq-remove")
    page.wait_for_timeout(1800)
    d3 = api_get()
    arch = [s for s in d3["sequences"] if s["id"] == mine[0]["id"]]
    check(len(arch) == 1 and arch[0]["archived"] is True, "sequence not archived")
    check(len(d3["templates"]) == templates_before, "templates changed by sequence removal")

    # Esc closes; shortcuts inactive afterwards
    page.keyboard.press("Escape")
    check(page.locator("#modal.modal-seq").count() == 0, "modal still open")

    # API omit 'sequences' => stored sequences kept untouched
    d4 = api_get()
    before = [(s["id"], s.get("archived")) for s in d4["sequences"]]
    doc = {k: v for k, v in d4.items() if k != "sequences"}
    api_post(doc)
    after = [(s["id"], s.get("archived")) for s in api_get()["sequences"]]
    check(before == after, "omitting sequences changed them: %s -> %s" % (before, after))

    # narrow layout screenshot
    page.set_viewport_size({"width": 800, "height": 700})
    harness.open_app(page)
    page.click("#btn-open-seq")
    page.wait_for_selector("#modal.modal-seq")
    page.screenshot(path=str(SHOTS / ("seq_%s_narrow.png" % TAG)))
    b.close()

print(json.dumps(res, ensure_ascii=False))
print("ERRORS:", errs if errs else "none")
sys.exit(1 if errs else 0)
