#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# Prompt Studio UI test: builder layout. Sticky character/template rows, independent prompt
# scrolling, full-width long chips, copy button in the character library. MIT License (see LICENSE).
# Seeds one placeholder character through the API, so use a TEST instance only.
# Run through tests/run_local.py, or: python tests/ui/uitest_builder_scroll.py --base http://127.0.0.1:<test port>
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import harness  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

args = harness.ui_args("builder layout")
BASE = args.base
SHOT = args.shots

LONG = ("masterpiece, best quality, " + ", ".join([f"detail token {i}" for i in range(80)]) +
        ", a very long cinematic paragraph about lighting and composition that easily exceeds eighty characters.")


def seed_character():
    """The sample dictionary has no characters; add one so the library has a card with a copy button."""
    _, doc = harness.get_json(BASE, "/api/data")
    if not any(not c.get("archived") for c in doc.get("characters", [])):
        doc.setdefault("characters", []).append({
            "id": "c_test_placeholder", "name": "Test character", "age": 19,
            "traits": ["short hair", "blue jacket"], "lora_trigger": "", "notes": "", "source": "assistant",
        })
        status, r = harness.post_json(BASE, "/api/data", doc)
        if status != 200:
            raise SystemExit(f"could not seed a character: {status} {r}")


def js_metrics():
    return """() => {
      const col = document.getElementById('builder-col');
      const tools = col.querySelector('.builder-tools');
      const body = col.querySelector('.col-body');
      const charSel = document.getElementById('char-select');
      const tplSel = document.getElementById('tpl-select');
      const chips = document.getElementById('pos-chips');
      const long = chips && chips.querySelector('.tagchip.is-long');
      const cr = col.getBoundingClientRect();
      const tr = tools.getBoundingClientRect();
      const br = body.getBoundingClientRect();
      const cs = getComputedStyle(body);
      const out = {
        vw: window.innerWidth, vh: window.innerHeight,
        col: {t:cr.top,b:cr.bottom,h:cr.height,w:cr.width},
        tools: {t:tr.top,b:tr.bottom,h:tr.height, visible: tr.height>0 && tr.bottom>tr.top},
        body: {t:br.top,b:br.bottom,h:br.height, scrollH: body.scrollHeight, scrollTop: body.scrollTop,
               overflow: cs.overflow, overflowY: cs.overflowY, canScroll: body.scrollHeight > body.clientHeight + 2},
        charVisible: charSel.getBoundingClientRect().height > 0,
        tplVisible: tplSel.getBoundingClientRect().height > 0,
        toolsInCol: tools.parentElement === col,
        toolsBeforeBody: tools.nextElementSibling === body || (tools.nextElementSibling && tools.nextElementSibling.classList.contains('col-body')),
      };
      const chipInfo = (chipsEl) => {
        if (!chipsEl) return null;
        const longEl = chipsEl.querySelector('.tagchip.is-long');
        if (!longEl) return null;
        const lr = longEl.getBoundingClientRect();
        const pr = chipsEl.getBoundingClientRect();
        const lcs = getComputedStyle(longEl);
        return {
          w: lr.width, chipsW: pr.width, clientW: longEl.clientWidth, chipsClientW: chipsEl.clientWidth,
          left: lr.left, right: lr.right, chipsLeft: pr.left, chipsRight: pr.right,
          gapRight: pr.right - lr.right, gapLeft: lr.left - pr.left,
          resize: lcs.resize, boxSizing: lcs.boxSizing,
          overflowY: lcs.overflowY, h: lr.height, clientH: longEl.clientHeight, scrollH: longEl.scrollHeight,
        };
      };
      out.chip = chipInfo(chips);
      out.negChip = chipInfo(document.getElementById('neg-chips'));
      return out;
    }"""

def run(page, label, w, h):
    page.set_viewport_size({"width": w, "height": h})
    page.wait_for_timeout(250)
    # inject a long chip if none
    page.evaluate("""(text) => {
      if (typeof addTo === 'function') {
        addTo("positive", { tag: text });
        addTo("negative", { tag: text });
        // extra filler so the pane must scroll
        for (let i = 0; i < 8; i++) addTo("positive", { tag: "filler_token_" + i });
      } else if (window.state) {
        state.positive.push({ tag: text, weight: null });
        state.negative.push({ tag: text, weight: null });
        renderBuilder();
      }
    }""", LONG)
    page.wait_for_timeout(200)
    before = page.evaluate(js_metrics())
    page.screenshot(path=str(SHOT / f"builder_{label}_top.png"))
    tools_top = before["tools"]["t"]
    page.evaluate("document.querySelector('#builder-col > .col-body').scrollTop = 400")
    page.wait_for_timeout(150)
    after = page.evaluate(js_metrics())
    page.screenshot(path=str(SHOT / f"builder_{label}.png"))
    return before, after, tools_top

def main():
    seed_character()
    results = {}
    with sync_playwright() as p:
        browser = harness.launch_browser(p)
        ctx = browser.new_context()
        page = ctx.new_page()
        harness.open_app(page, BASE)
        page.wait_for_selector("#builder-col")
        page.wait_for_timeout(400)

        for label, w, h in [("wide", 1400, 800), ("narrow", 700, 700), ("shortwide", 1100, 620)]:
            before, after, tools_top = run(page, label, w, h)
            issues = []
            if not before["toolsInCol"] or not before["toolsBeforeBody"]:
                issues.append("tools not a sibling header above col-body")
            if not before["body"]["canScroll"]:
                issues.append(f"col-body cannot scroll (scrollH={before['body']['scrollH']} h={before['body']['h']})")
            if before["body"]["overflowY"] in ("visible", "hidden"):
                issues.append(f"overflow-y is {before['body']['overflowY']}")
            if abs(after["tools"]["t"] - before["tools"]["t"]) > 1:
                issues.append(f"tools moved on scroll: {before['tools']['t']} -> {after['tools']['t']}")
            if not after["charVisible"] or not after["tplVisible"]:
                issues.append("selects not visible after scroll")
            if after["body"]["scrollTop"] < 50:
                issues.append(f"scroll did not take (scrollTop={after['body']['scrollTop']})")
            chip = before.get("chip")
            if not chip:
                issues.append("no long chip")
            else:
                # chip should fill chips content box (clientWidth includes padding? clientWidth is inside padding)
                # getBoundingClientRect width of chip vs chips:
                # chips has 8px padding each side; chip should be ~ clientWidth of chips
                gap_right = chip["chipsRight"] - chip["right"]
                gap_left = chip["left"] - chip["chipsLeft"]
                # allow padding (~8px) on each side, but not a 1/3 gap
                if gap_right > 20:
                    issues.append(f"chip scrollbar not at far right: gap_right={gap_right:.1f} chipW={chip['w']:.1f} chipsW={chip['chipsW']:.1f}")
                if chip["w"] < chip["chipsW"] * 0.9:
                    issues.append(f"chip only {chip['w']:.1f}/{chip['chipsW']:.1f} of chips")
                if chip["resize"] != "vertical":
                    issues.append(f"resize is {chip['resize']}, want vertical")
                if chip["boxSizing"] != "border-box":
                    issues.append(f"box-sizing {chip['boxSizing']}")
            results[label] = {"before": before, "after_scrollTop": after["body"]["scrollTop"],
                              "tools_delta": after["tools"]["t"] - before["tools"]["t"], "issues": issues}

        # also scroll main in narrow and confirm tools stay if builder is in view
        page.set_viewport_size({"width": 700, "height": 700})
        page.wait_for_timeout(200)
        # reset inner scroll
        page.evaluate("document.querySelector('#builder-col > .col-body').scrollTop = 0")
        # scroll builder into view
        page.evaluate("document.getElementById('builder-col').scrollIntoView({block:'start'})")
        page.wait_for_timeout(200)
        t1 = page.evaluate("document.querySelector('#builder-col .builder-tools').getBoundingClientRect().top")
        page.evaluate("document.querySelector('#builder-col > .col-body').scrollTop = 500")
        page.wait_for_timeout(150)
        t2 = page.evaluate("document.querySelector('#builder-col .builder-tools').getBoundingClientRect().top")
        results["narrow_after_into_view"] = {"t1": t1, "t2": t2, "delta": t2-t1}
        page.screenshot(path=str(SHOT / "builder_narrow_scrolled.png"))

        # copy button still present when opening character library
        page.evaluate("openCharacterManager()")
        page.wait_for_selector("#lib-list .lib-card")
        page.wait_for_timeout(300)
        n = page.locator("#lib-list [data-copy-char]").count()
        results["copy_buttons"] = n
        page.screenshot(path=str(SHOT / "builder_lib_copybtn.png"))
        page.keyboard.press("Escape")

    out = SHOT / "builder_scroll_results.json"
    out.write_text(json.dumps(results, indent=2, ensure_ascii=False), encoding="utf-8")
    print(json.dumps(results, indent=2, ensure_ascii=False))
    bad = []
    for k,v in results.items():
        if isinstance(v, dict) and v.get("issues"):
            bad.extend([f"{k}: {i}" for i in v["issues"]])
        if k == "narrow_after_into_view" and abs(v["delta"]) > 1:
            bad.append(f"narrow into view tools moved {v['delta']}")
        if k == "copy_buttons" and v < 1:
            bad.append("copy button missing")
    if bad:
        print("FAIL:")
        for b in bad:
            print(" -", b)
        raise SystemExit(1)
    print("ALL OK")

if __name__ == "__main__":
    main()
