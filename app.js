/* Prompt Studio
 * No content filtering: users can add any entry and category names.
 * Output is HTML-escaped so special characters cannot break the layout; saved content is kept as-is.
 * UI strings live in i18n.js (window.I18N); call tr() with a translation key instead of hard-coding text.
 */
"use strict";

const $ = (id) => document.getElementById(id);

const state = {
  data: null,
  q: "",
  catId: "all",
  subId: "all",
  showArchived: false,
  selectedId: null,
  typeaheadIndex: -1,
  typeaheadItems: [],
  positive: [],
  negative: [],
  saveState: "idle",
  saveTimer: null,
  panel: null,
  settings: {},
  update: null,
  updater: null,
  lang: "zh-TW",
};

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/* ---------- i18n ---------- */
const LANGS = [
  { code: "en", name: "English", html: "en" },
  { code: "ja", name: "日本語", html: "ja" },
  { code: "zh-TW", name: "繁體中文", html: "zh-Hant-TW" },
  { code: "zh-CN", name: "简体中文", html: "zh-Hans-CN" },
  { code: "ko", name: "한국어", html: "ko" },
];
const DEFAULT_LANG = "zh-TW";
const LANG_STORAGE_KEY = "prompt_studio_lang";

function normalizeLang(code) {
  if (!code) return null;
  const c = String(code).trim().toLowerCase().replace(/_/g, "-");
  if (!c) return null;
  if (c === "zh-tw" || c === "zh-hk" || c === "zh-mo" || c.startsWith("zh-hant")) return "zh-TW";
  if (c === "zh-cn" || c === "zh-sg" || c.startsWith("zh-hans")) return "zh-CN";
  if (c === "zh") return "zh-CN";
  if (c === "ja" || c.startsWith("ja-")) return "ja";
  if (c === "ko" || c.startsWith("ko-")) return "ko";
  if (c === "en" || c.startsWith("en-")) return "en";
  return null;
}

function detectLang() {
  let stored = null;
  try { stored = localStorage.getItem(LANG_STORAGE_KEY); } catch (err) {}
  const fromStore = normalizeLang(stored);
  if (fromStore) return fromStore;
  const prefs = (navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language]).filter(Boolean);
  for (const p of prefs) {
    const n = normalizeLang(p);
    if (n) return n;
  }
  return DEFAULT_LANG;
}

function tr(key, params) {
  const all = window.I18N || {};
  let s = (all[state.lang] || {})[key];
  if (s === undefined) s = (all[DEFAULT_LANG] || {})[key];
  if (s === undefined) s = key;
  if (params) s = s.replace(/\{(\w+)\}/g, (m, k) => (params[k] !== undefined ? String(params[k]) : m));
  return s;
}

function applyStaticI18n() {
  const meta = LANGS.find((l) => l.code === state.lang) || LANGS[2];
  document.documentElement.lang = meta.html;
  document.querySelectorAll("[data-i18n]").forEach((el) => { el.textContent = tr(el.getAttribute("data-i18n")); });
  document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => { el.setAttribute("placeholder", tr(el.getAttribute("data-i18n-placeholder"))); });
  document.querySelectorAll("[data-i18n-title]").forEach((el) => { el.setAttribute("title", tr(el.getAttribute("data-i18n-title"))); });
  document.querySelectorAll("[data-i18n-aria]").forEach((el) => { el.setAttribute("aria-label", tr(el.getAttribute("data-i18n-aria"))); });
  // Branding: settings.json title/subtitle override the translated defaults.
  const s = state.settings || {};
  const title = s.title ? String(s.title) : tr("app.title");
  const subtitle = typeof s.subtitle === "string" ? s.subtitle : tr("app.subtitle");
  document.title = s.title ? title : title === "Prompt Studio" ? title : title + " · Prompt Studio";
  const h = document.querySelector(".brand h1");
  if (h) h.textContent = title;
  const brand = document.querySelector(".brand");
  if (brand) brand.setAttribute("title", subtitle);
  const sel = $("lang-select");
  if (sel) {
    if (!sel.options.length) {
      LANGS.forEach((l) => {
        const o = document.createElement("option");
        o.value = l.code;
        o.textContent = l.name;
        sel.appendChild(o);
      });
    }
    sel.value = state.lang;
    sel.title = tr("lang.label");
    sel.setAttribute("aria-label", tr("lang.label"));
  }
}

async function saveLanguageSetting(lang) {
  try {
    await apiFetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ language: lang }),
    });
  } catch (err) {}
}

function setLanguage(code, persist) {
  const lang = normalizeLang(code) || DEFAULT_LANG;
  state.lang = lang;
  try { localStorage.setItem(LANG_STORAGE_KEY, lang); } catch (err) {}
  applyStaticI18n();
  renderUpdateBtn();
  if (state.data) renderAll();
  if (persist) {
    saveLanguageSetting(lang);
    setStatus("ok", tr("status.langChanged"));
  }
}

function today() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function collationLocale() {
  return ({ en: "en", ja: "ja", "zh-TW": "zh-Hant", "zh-CN": "zh-Hans", ko: "ko" }[state.lang]) || "en";
}

function localeTag() {
  const meta = LANGS.find((l) => l.code === state.lang);
  return (meta && meta.html) || "en";
}

function formatTime(d) {
  const dt = d || new Date();
  try {
    return dt.toLocaleTimeString(localeTag(), { hour: "2-digit", minute: "2-digit", hour12: false });
  } catch (err) {
    const hh = String(dt.getHours()).padStart(2, "0");
    const mm = String(dt.getMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
  }
}

function uid(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function cats(all = false) {
  const list = (state.data.categories || []).slice();
  list.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || String(a.name).localeCompare(String(b.name), collationLocale()));
  return all ? list : list.filter((c) => state.showArchived || !c.archived);
}

function subs(categoryId, all = false) {
  const list = (state.data.subcategories || []).filter((s) => !categoryId || s.category_id === categoryId);
  list.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || String(a.name).localeCompare(String(b.name), collationLocale()));
  return all ? list : list.filter((s) => state.showArchived || !s.archived);
}

function entries(all = false) {
  const list = state.data.entries || [];
  return all ? list : list.filter((e) => state.showArchived || !e.archived);
}

function catById(id) {
  return (state.data.categories || []).find((c) => c.id === id);
}

function entryById(id) {
  return (state.data.entries || []).find((e) => e.id === id);
}

function entryByTag(tag) {
  return (state.data.entries || []).find((e) => e.tag === tag && !e.archived) ||
    (state.data.entries || []).find((e) => e.tag === tag);
}

/* ---------- colors (optional "color": "#rrggbb" on categories, subcategories and entries) ---------- */
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

function safeColor(c) {
  return typeof c === "string" && HEX_COLOR.test(c.trim()) ? c.trim().toLowerCase() : "";
}

function colorCtx() {
  const sub = new Map();
  const cat = new Map();
  (state.data.subcategories || []).forEach((s) => sub.set(s.id, safeColor(s.color)));
  (state.data.categories || []).forEach((c) => cat.set(c.id, safeColor(c.color)));
  return { sub, cat };
}

/* An entry uses its own color, else its subcategory's, else its category's. */
function effectiveColor(e, ctx) {
  if (!e) return "";
  const own = safeColor(e.color);
  if (own) return own;
  const c = ctx || colorCtx();
  return c.sub.get(e.subcategory_id) || c.cat.get(e.category_id) || "";
}

function inheritedColor(e) {
  return effectiveColor({ category_id: e.category_id, subcategory_id: e.subcategory_id });
}

function colorStyle(color) {
  const c = safeColor(color);
  if (!c) return "";
  return ` style="--c:${c}"`;
}

function colorDot(color) {
  return color ? `<span class="cdot" style="--c:${color}"></span>` : "";
}

const COPY_ICONS = `<svg class="icon-clipboard" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="4.5" y="3.5" width="8" height="11" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3"/><rect x="6" y="1.5" width="5" height="3" rx="0.8" fill="none" stroke="currentColor" stroke-width="1.3"/></svg><svg class="icon-check" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-6.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const ICONS = {
  plus: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="2" stroke-linecap="round" fill="none"/></svg>',
  minus: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3 8h10" stroke="currentColor" stroke-width="2" stroke-linecap="round" fill="none"/></svg>',
  edit: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3 13l.8-3.2L11 2.6l2.4 2.4-7.2 7.2L3 13z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" fill="none"/></svg>',
};

function rowBtn(act, cls, label, icon) {
  return `<button type="button" class="icon-btn ${cls}" data-act="${act}" title="${esc(label)}" aria-label="${esc(label)}">${icon}</button>`;
}

function hay(entry) {
  const cat = catById(entry.category_id);
  return [
    entry.tag, entry.zh, entry.notes, entry.fixes, entry.subcategory, entry.category,
    cat && cat.name, ...(entry.pairs_with || []),
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
}

function matches(entry, q) {
  if (!q) return true;
  return hay(entry).includes(q.trim().toLowerCase());
}

function filteredEntries() {
  return entries().filter((e) => {
    if (state.catId !== "all" && e.category_id !== state.catId) return false;
    if (state.subId !== "all" && e.subcategory_id !== state.subId) return false;
    return matches(e, state.q);
  });
}

function setStatus(kind, text) {
  const el = $("status");
  el.className = "status " + (kind || "");
  el.textContent = text;
  el.title = text || "";
}

function getDesktopListen() {
  const t = window.__TAURI__;
  if (t && t.event && typeof t.event.listen === "function") return t.event.listen.bind(t.event);
  return null;
}

function applyDownloadEvent(payload) {
  const d = payload || {};
  const u = state.updater || (state.updater = { version: "", latest: false });
  const ev = d.event;
  if (ev === "Started") {
    u.phase = "downloading";
    u.total = d.contentLength || null;
    u.received = 0;
  } else if (ev === "Progress") {
    u.phase = "downloading";
    if (d.contentLength) u.total = d.contentLength;
    if (typeof d.received === "number") u.received = d.received;
    else u.received = (u.received || 0) + (d.chunkLength || 0);
  } else if (ev === "Finished") {
    u.phase = "installing";
  } else {
    return;
  }
  renderUpdateBtn();
}


function getDesktopInvoke() {
  const t = window.__TAURI__;
  if (t && t.core && typeof t.core.invoke === "function") return t.core.invoke.bind(t.core);
  if (t && typeof t.invoke === "function") return t.invoke.bind(t);
  const intern = window.__TAURI_INTERNALS__;
  if (intern && typeof intern.invoke === "function") return intern.invoke.bind(intern);
  return null;
}

function isDesktopBridge() {
  return !!getDesktopInvoke();
}

function desktopInvoke(cmd, args) {
  const inv = getDesktopInvoke();
  if (!inv) return Promise.reject(new Error(tr("err.tauriUnavailable")));
  return inv(cmd, args || {});
}

function apiRoot() {
  if (window.__PROMPT_STUDIO_API__) return String(window.__PROMPT_STUDIO_API__).replace(/\/$/, "");
  if ((location.hostname === "127.0.0.1" || location.hostname === "localhost") && location.protocol.indexOf("http") === 0) {
    return "";
  }
  return "";
}

// The local server writes its API token into <meta name="ps-token"> when it sends index.html.
function apiToken() {
  const meta = document.querySelector('meta[name="ps-token"]');
  return (meta && meta.getAttribute("content")) || "";
}

async function apiFetch(path, options) {
  const root = apiRoot();
  const opts = Object.assign({ cache: "no-store" }, options || {});
  const token = apiToken();
  // Only to the server that served this page; another API root never gets its token.
  if (token && !root) {
    const headers = new Headers(opts.headers || {});
    headers.set("Authorization", "Bearer " + token);
    opts.headers = headers;
  }
  return fetch(root + path, opts);
}

function reportError(err) {
  window.__PS_LOAD_ERROR = String(err && err.message ? err.message : err);
  try {
    apiFetch("/api/log", {
      method: "POST",
      headers: { "Content-Type": "text/plain; charset=utf-8" },
      body: "ui: " + window.__PS_LOAD_ERROR,
    });
  } catch (e) {}
}

function normalizeData(data) {
  data.categories ||= [];
  data.subcategories ||= [];
  data.entries ||= [];
  data.templates ||= [];
  data.characters ||= [];
  data.sequences ||= [];
  data.sequences.forEach((seq) => {
    const raw = Array.isArray(seq.items) ? seq.items : [];
    seq.items = raw
      .map((it) => (typeof it === "string" ? { templateId: it } : it))
      .filter((it) => it && typeof it === "object" && it.templateId);
    const c = Number(seq.current);
    // current = index of the item last loaded into the builder; -1 = not started yet.
    seq.current = Number.isInteger(c) ? Math.min(Math.max(c, -1), seq.items.length - 1) : -1;
  });
  return data;
}

/* ---------- settings (data/settings.json) & updater ---------- */
async function loadSettings() {
  try {
    const res = await apiFetch("/api/settings");
    if (res.ok) return await res.json();
    if (res.status === 401) setStatus("err", tr("err.unauthorized"));
  } catch (err) {}
  return {};
}

function applySettings(s) {
  state.settings = s || {};
  const fromSettings = normalizeLang(state.settings.language);
  if (fromSettings && fromSettings !== state.lang) {
    state.lang = fromSettings;
    try { localStorage.setItem(LANG_STORAGE_KEY, fromSettings); } catch (err) {}
  }
  applyStaticI18n();
}

function renderUpdateBtn() {
  const btn = $("btn-update");
  const u = state.updater;
  if (!btn || !u || btn.hidden) return;
  const phase = u.phase || "idle";
  btn.classList.remove("primary", "is-downloading", "is-installing", "is-error", "is-indeterminate");
  btn.style.removeProperty("--update-pct");
  btn.removeAttribute("aria-valuenow");
  btn.removeAttribute("aria-valuemin");
  btn.removeAttribute("aria-valuemax");
  btn.removeAttribute("aria-busy");
  if (btn.getAttribute("role") === "progressbar") btn.removeAttribute("role");

  if (phase === "downloading") {
    btn.classList.add("is-downloading");
    btn.setAttribute("aria-busy", "true");
    const total = u.total;
    const rec = u.received || 0;
    if (total && total > 0) {
      const pct = Math.min(100, Math.max(0, Math.floor((rec / total) * 100)));
      btn.style.setProperty("--update-pct", pct + "%");
      const label = tr("update.progress", { percent: pct });
      btn.textContent = label;
      btn.title = tr("update.downloading") + " — " + label;
      btn.setAttribute("aria-label", label);
      btn.setAttribute("role", "progressbar");
      btn.setAttribute("aria-valuemin", "0");
      btn.setAttribute("aria-valuemax", "100");
      btn.setAttribute("aria-valuenow", String(pct));
    } else {
      btn.classList.add("is-indeterminate");
      const label = tr("update.downloading");
      btn.textContent = label;
      btn.title = label;
      btn.setAttribute("aria-label", label);
    }
    return;
  }
  if (phase === "installing") {
    btn.classList.add("is-installing");
    btn.setAttribute("aria-busy", "true");
    const label = tr("update.installing");
    btn.textContent = label;
    btn.title = label;
    btn.setAttribute("aria-label", label);
    return;
  }
  if (phase === "error") {
    btn.classList.add("is-error");
    const short = tr("update.btnError");
    btn.textContent = short;
    btn.title = u.error || short;
    btn.setAttribute("aria-label", u.error || short);
    return;
  }
  const ver = state.update ? state.update.version : u.version;
  btn.textContent = "v" + ver;
  if (state.update) {
    const label = tr("update.available", { version: state.update.version });
    btn.title = tr("update.titleInstall") + " — " + label;
    btn.setAttribute("aria-label", label);
    btn.classList.add("primary");
    return;
  }
  const tip = u.latest ? tr("update.latest", { version: u.version }) : tr("update.titleCheck");
  btn.title = tip;
  btn.setAttribute("aria-label", tip);
}

async function initUpdater() {
  const btn = $("btn-update");
  if (!btn || !isDesktopBridge()) return;
  let version = "";
  try {
    version = await desktopInvoke("app_version");
  } catch (err) {
    return; // older exe without updater commands
  }
  btn.hidden = false;
  state.updater = { version, latest: false };
  renderUpdateBtn();
  const listen = getDesktopListen();
  if (listen) {
    listen("updater-download", (ev) => applyDownloadEvent(ev && ev.payload)).catch(() => {});
  }
  const check = async (silent) => {
    if (state.updater.phase === "checking" || state.updater.phase === "downloading" || state.updater.phase === "installing") return;
    state.updater.phase = "checking";
    renderUpdateBtn();
    try {
      const r = await desktopInvoke("check_update");
      state.updater.phase = "idle";
      if (r && r.available) {
        state.update = r;
      } else {
        state.update = null;
        state.updater.latest = true;
      }
    } catch (err) {
      state.update = null;
      state.updater.latest = false;
      if (!silent) {
        state.updater.phase = "error";
        state.updater.errorKind = "check";
        state.updater.error = tr("update.checkFailed", { msg: err && err.message ? err.message : err });
      } else {
        state.updater.phase = "idle";
      }
    }
    renderUpdateBtn();
  };
  const install = async () => {
    if (!state.update) return;
    const notes = state.update.notes ? "\n\n" + String(state.update.notes).slice(0, 600) : "";
    if (!window.confirm(tr("update.confirm", { version: state.update.version }) + notes)) return;
    state.updater.phase = "downloading";
    state.updater.received = 0;
    state.updater.total = null;
    state.updater.error = "";
    renderUpdateBtn();
    try {
      await desktopInvoke("install_update");
      state.updater.phase = "installing";
      renderUpdateBtn();
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      if (msg === "already_latest") {
        state.update = null;
        state.updater.latest = true;
        state.updater.phase = "idle";
      } else {
        state.updater.phase = "error";
        state.updater.errorKind = "install";
        state.updater.error = tr("update.failed", { msg });
      }
      renderUpdateBtn();
    }
  };
  btn.addEventListener("click", async () => {
    const phase = state.updater.phase || "idle";
    if (phase === "downloading" || phase === "installing" || phase === "checking") return;
    if (phase === "error") {
      const kind = state.updater.errorKind;
      state.updater.phase = "idle";
      state.updater.error = "";
      if (kind === "install" && state.update) {
        await install();
        return;
      }
      await check(false);
      return;
    }
    if (!state.update) {
      await check(false);
      return;
    }
    await install();
  });
  if (!new URLSearchParams(location.search).has("selfcheck") && state.settings.auto_update_check !== false) {
    setTimeout(() => check(true), 3000);
  }
}

/* ---------- persistence ---------- */
async function loadData() {
  let lastErr = null;
  try {
    const res = await apiFetch("/api/dictionary");
    if (res.ok) {
      state.data = normalizeData(await res.json());
      return;
    }
    lastErr = new Error(res.status === 401 ? tr("err.unauthorized") : tr("err.loadHttp", { status: res.status }));
  } catch (err) {
    lastErr = err;
  }
  if (isDesktopBridge()) {
    state.data = normalizeData(await desktopInvoke("load_dictionary"));
    return;
  }
  throw lastErr || new Error(tr("err.loadFailed"));
}

function scheduleSave(delay) {
  state.saveState = "dirty";
  setStatus("busy", tr("status.unsaved"));
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(saveNow, Number.isFinite(delay) ? delay : 400);
}

async function saveNow() {
  if (!state.data) return;
  state.saveState = "saving";
  setStatus("busy", tr("status.saving"));
  try {
    let lastSaveErr = null;
    let out;
    let saved = false;
    try {
      const res = await apiFetch("/api/dictionary", {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(state.data),
      });
      out = await res.json();
      if (res.ok && out && out.ok) saved = true;
      else if (res.status === 401) lastSaveErr = tr("err.unauthorized");
      else lastSaveErr = (out && out.error) || ("HTTP " + res.status);
    } catch (err) {
      lastSaveErr = err.message || String(err);
    }
    if (!saved && isDesktopBridge()) {
      out = await desktopInvoke("save_dictionary", { doc: state.data });
      if (!out || !out.ok) throw new Error((out && out.error) || tr("err.save"));
      saved = true;
    }
    if (!saved) throw new Error(lastSaveErr || tr("err.save"));
    state.saveState = "saved";
    setStatus("ok", tr("status.saved", { time: formatTime(new Date()) }));
    if (out.updated && state.data.meta) state.data.meta.updated = out.updated;
  } catch (err) {
    state.saveState = "error";
    setStatus("err", tr("status.saveFailed", { msg: err.message }));
  }
}

/* ---------- render ---------- */
function sanitizeFilters() {
  if (!state.data) return;
  if (state.catId !== "all" && !cats(true).some((c) => c.id === state.catId)) {
    state.catId = "all";
    state.subId = "all";
  }
  if (state.subId !== "all" && !subs(state.catId, true).some((s) => s.id === state.subId)) {
    state.subId = "all";
  }
  if (state.selectedId && !entryById(state.selectedId)) state.selectedId = null;
}

function renderAll() {
  sanitizeFilters();
  renderCats();
  renderSubs();
  renderList();
  renderDetail();
  renderBuilder();
  renderSelects();
}

function renderCats() {
  const bar = $("catbar");
  const items = [{ id: "all", name: tr("common.all"), assistant_use: true, archived: false }, ...cats()];
  bar.innerHTML = items
    .map((c) => {
      const active = state.catId === c.id ? " active" : "";
      const skip = c.id !== "all" && !c.assistant_use ? " skip" : "";
      const flag =
        c.id === "all"
          ? ""
          : `<span class="flag">${c.assistant_use ? tr("flag.assistOn") : tr("flag.assistOff")}</span>`;
      return `<button type="button" class="pill${active}${skip}" data-cat="${esc(c.id)}">${colorDot(safeColor(c.color))}${esc(c.name)}${flag}</button>`;
    })
    .join("") +
    `<button type="button" class="pill" id="pill-add-cat">＋ ${tr("cat.add")}</button>`;
  bar.querySelectorAll("[data-cat]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.catId = btn.getAttribute("data-cat");
      state.subId = "all";
      renderAll();
    });
  });
  $("pill-add-cat").addEventListener("click", () => promptNewCategory());
  updateCatbarFade();
}

function updateCatbarFade() {
  const wrap = $("catbar-wrap");
  const bar = $("catbar");
  if (!wrap || !bar) return;
  const sl = bar.scrollLeft;
  wrap.classList.toggle("has-left", sl > 2);
  wrap.classList.toggle("has-right", sl + bar.clientWidth < bar.scrollWidth - 2);
}

function renderSubs() {
  const bar = $("subbar");
  if (state.catId === "all") {
    bar.innerHTML = "";
    return;
  }
  const list = subs(state.catId);
  const pills = [
    `<button type="button" class="chip${state.subId === "all" ? " active" : ""}" data-sub="all">${tr("common.all")}</button>`,
    ...list.map(
      (s) =>
        `<button type="button" class="chip${state.subId === s.id ? " active" : ""}" data-sub="${esc(s.id)}">${colorDot(safeColor(s.color))}${esc(s.name)}</button>`
    ),
    `<button type="button" class="chip" id="chip-add-sub">＋ ${tr("sub.addShort")}</button>`,
  ];
  bar.innerHTML = pills.join("");
  bar.querySelectorAll("[data-sub]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.subId = btn.getAttribute("data-sub");
      // Re-render the bar so the active highlight follows the selection.
      // renderList() alone updates the entries but would leave "All" highlighted.
      renderSubs();
      renderList();
    });
  });
  const add = $("chip-add-sub");
  if (add) add.addEventListener("click", () => promptNewSubcategory(state.catId));
}

function renderList() {
  const list = filteredEntries();
  const ctx = colorCtx();
  $("list-count").textContent = tr("list.count", { n: list.length });
  $("entry-list").innerHTML = list
    .map((e) => {
      const sel = e.id === state.selectedId ? " selected" : "";
      const arc = e.archived ? " archived" : "";
      const col = effectiveColor(e, ctx);
      return `<div class="entry-item${sel}${arc}${col ? " has-color" : ""}" role="button" tabindex="0" data-id="${esc(e.id)}" data-tag="${esc(e.tag)}"${col ? colorStyle(col) : ""}>
        <div class="row-main">
          <div class="tag">${esc(e.tag)}</div>
          <div class="zh">${esc(e.zh || "")}</div>
          <div class="sub">${esc(e.subcategory || e.category || "")}${e.archived ? (" · " + tr("common.archived")) : ""}</div>
        </div>
        <div class="row-btns">
          ${rowBtn("pos", "pos", tr("detail.addPos"), ICONS.plus)}
          ${rowBtn("neg", "neg", tr("detail.addNeg"), ICONS.minus)}
          ${rowBtn("edit", "", tr("common.edit"), ICONS.edit)}
        </div>
      </div>`;
    })
    .join("") || `<p class="muted empty-state">${tr("list.empty")}</p>`;
  updateRowStates();
}

/* Highlight rows whose tag is already in the positive / negative prompt and keep button tooltips in sync. */
function updateRowStates() {
  const pos = new Set(state.positive.map((x) => x.tag));
  const neg = new Set(state.negative.map((x) => x.tag));
  document.querySelectorAll("#entry-list .entry-item").forEach((row) => {
    const tag = row.getAttribute("data-tag");
    const inPos = pos.has(tag);
    const inNeg = neg.has(tag);
    row.classList.toggle("in-pos", inPos);
    row.classList.toggle("in-neg", inNeg);
    const bp = row.querySelector('[data-act="pos"]');
    const bn = row.querySelector('[data-act="neg"]');
    if (bp) {
      const label = inPos ? tr("row.removePos") : tr("detail.addPos");
      bp.setAttribute("aria-pressed", inPos ? "true" : "false");
      bp.title = label;
      bp.setAttribute("aria-label", label);
    }
    if (bn) {
      const label = inNeg ? tr("row.removeNeg") : tr("detail.addNeg");
      bn.setAttribute("aria-pressed", inNeg ? "true" : "false");
      bn.title = label;
      bn.setAttribute("aria-label", label);
    }
  });
}

function selectEntry(id) {
  state.selectedId = id;
  document.querySelectorAll("#entry-list .entry-item").forEach((row) => {
    row.classList.toggle("selected", row.getAttribute("data-id") === id);
  });
  renderDetail();
}

function toggleIn(which, entry) {
  const list = state[which];
  const i = list.findIndex((x) => x.tag === entry.tag);
  if (i >= 0) list.splice(i, 1);
  else list.push({ tag: entry.tag, weight: entry.weight_hint ?? null });
  renderBuilder();
}

function renderDetail() {
  const box = $("detail");
  const e = entryById(state.selectedId);
  if (!e) {
    box.innerHTML = `<p class="empty empty-state">${tr("detail.empty")}</p>`;
    return;
  }
  const cat = catById(e.category_id);
  const pairs = (e.pairs_with || [])
    .map((t) => `<button type="button" class="pair" data-pair="${esc(t)}">${esc(t)}</button>`)
    .join("") || `<span class="muted">${tr("common.none")}</span>`;
  const negOf = (e.negative_of || []).map((t) => `<code>${esc(t)}</code>`).join(tr("common.sep")) || tr("common.none");
  const weight = e.weight_hint ? `<span class="weight-hint">${tr("detail.weightHint")} ${esc(e.weight_hint)}</span>` : "";
  const assist = cat && !cat.assistant_use ? `<p class="muted">${tr("detail.assistSkipped")}</p>` : "";
  box.innerHTML = `
    <p class="htag">${colorDot(effectiveColor(e))}${esc(e.tag)}${weight}</p>
    <p class="hzh">${esc(e.zh || "")}</p>
    <p class="kv">${esc(e.category || "")} ／ ${esc(e.subcategory || tr("detail.noSub"))} · ${esc(e.source || "")}${e.archived ? (" · " + tr("common.archived")) : ""}</p>
    ${assist}
    <div class="box"><h3>${tr("field.notes")}</h3><div>${esc(e.notes || tr("detail.noExtra"))}</div></div>
    <div class="box"><h3>${tr("detail.pairs")}</h3><div>${pairs}</div></div>
    <div class="box"><h3>${tr("detail.fixes")}</h3><div>${esc(e.fixes || tr("common.none"))}</div></div>
    <div class="box"><h3>${tr("detail.negOf")}</h3><div>${negOf}</div></div>
    <div class="row-actions">
      <button type="button" class="btn danger" id="d-archive">${e.archived ? tr("common.unarchive") : tr("common.archive")}</button>
    </div>`;
  $("d-archive").addEventListener("click", () => toggleArchive("entries", e.id));
  box.querySelectorAll("[data-pair]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tag = btn.getAttribute("data-pair");
      const found = entryByTag(tag);
      if (found) {
        state.selectedId = found.id;
        renderList();
        renderDetail();
      } else {
        addTo("positive", { tag, weight_hint: null });
      }
    });
  });
}

function formatPrompt(list) {
  return list
    .map((item) => {
      const w = Number(item.weight);
      if (w && w !== 1) return `(${item.tag}:${w})`;
      return item.tag;
    })
    .join(", ");
}

function renderBuilder(opts) {
  const keep = (opts && opts.keepText) || "";
  renderChipRow("pos-chips", state.positive, "pos", "positive");
  renderChipRow("neg-chips", state.negative, "neg", "negative");
  if (keep !== "pos-preview") $("pos-preview").value = formatPrompt(state.positive);
  if (keep !== "neg-preview") $("neg-preview").value = formatPrompt(state.negative);
  const noPos = state.positive.length === 0;
  const noNeg = state.negative.length === 0;
  $("btn-copy-pos").disabled = noPos;
  $("btn-clear-pos").disabled = noPos;
  $("btn-copy-neg").disabled = noNeg;
  $("btn-clear-neg").disabled = noNeg;
  $("btn-copy-both").disabled = noPos && noNeg;
  $("btn-save-tpl").disabled = noPos && noNeg;
  $("btn-clear-all").disabled = noPos && noNeg;
  updateRowStates();
}

function setWeight(which, i, raw) {
  const arr = state[which];
  if (!arr[i]) return;
  const v = String(raw).trim();
  const n = Number(v);
  arr[i].weight = v === "" || !Number.isFinite(n) ? null : n;
  notePromptMutation();
  renderBuilder();
}

function focusChip(which, i, selector) {
  const el = document.querySelector(`#${which === "positive" ? "pos" : "neg"}-chips [data-i="${i}"]${selector || ""}`);
  if (el) el.focus();
}

const LONGCHIP_KEY = "prompt_studio_longchip";
const LONGCHIP_CHARS = 80;

function isLongTag(tag) {
  const s = String(tag || "");
  return s.length > LONGCHIP_CHARS || /\n/.test(s);
}

function longChipSize() {
  try {
    const sz = JSON.parse(localStorage.getItem(LONGCHIP_KEY) || "null");
    if (!sz) return null;
    const h = Number(sz.h);
    if (!Number.isFinite(h) || h < 60) return null;
    return { h: Math.round(h) };
  } catch (err) {
    return null;
  }
}

function bindLongChipResize(chip) {
  if (!window.ResizeObserver) return;
  let timer = null;
  const obs = new ResizeObserver(() => {
    if (!chip.classList.contains("is-long")) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      const r = chip.getBoundingClientRect();
      if (r.height < 60) return;
      try { localStorage.setItem(LONGCHIP_KEY, JSON.stringify({ h: Math.round(r.height) })); } catch (err) {}
    }, 200);
  });
  obs.observe(chip);
}

function renderChipRow(id, list, kind, which) {
  const el = $(id);
  const ctx = colorCtx();
  el.setAttribute("data-chips", which);
  el.setAttribute("data-empty", tr("builder.empty"));
  el.innerHTML = list
    .map((item, i) => {
      const found = entryByTag(item.tag);
      const col = found ? effectiveColor(found, ctx) : "";
      const long = isLongTag(item.tag);
      const size = long ? longChipSize() : null;
      const sizeStyle = size ? ` style="height:${size.h}px"` : "";
      const tip = long ? tr("builder.longChipTitle") : tr("builder.dragTitle");
      return `<span class="tagchip ${kind}${col ? " has-color" : ""}${long ? " is-long" : ""}" tabindex="0" data-which="${which}" data-i="${i}" title="${esc(tip)}"${col ? colorStyle(col) : ""}${sizeStyle}>
        <span class="grip" aria-hidden="true"></span>
        <span class="chip-label">${esc(item.tag)}</span>
        <input class="w" data-which="${which}" data-i="${i}" value="${esc(item.weight ?? "")}" title="${esc(tr("builder.weightTitle"))}" />
        <button type="button" data-del="${which}" data-i="${i}" title="${esc(tr("common.remove"))}" aria-label="${esc(tr("common.remove"))}">×</button>
      </span>`;
    })
    .join("");
  el.querySelectorAll("input.w").forEach((inp) => {
    const w = inp.getAttribute("data-which");
    const i = Number(inp.getAttribute("data-i"));
    inp.addEventListener("change", () => setWeight(w, i, inp.value));
    inp.addEventListener("keydown", (ev) => {
      if (ev.key !== "ArrowUp" && ev.key !== "ArrowDown") return;
      ev.preventDefault();
      const cur = Number(inp.value);
      const base = Number.isFinite(cur) && inp.value.trim() !== "" ? cur : 1;
      const next = Math.max(0, Math.round((base + (ev.key === "ArrowUp" ? 0.1 : -0.1)) * 100) / 100);
      setWeight(w, i, next === 1 ? "" : String(next));
      focusChip(w, i, "input.w");
    });
  });
  el.querySelectorAll("[data-del]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const arr = state[btn.getAttribute("data-del")];
      arr.splice(Number(btn.getAttribute("data-i")), 1);
      notePromptMutation();
      renderBuilder();
    });
  });
  el.querySelectorAll(".tagchip.is-long").forEach(bindLongChipResize);
  el.querySelectorAll(".tagchip").forEach((chip) => {
    chip.addEventListener("keydown", (ev) => {
      if (ev.target !== chip || !ev.altKey || (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight")) return;
      ev.preventDefault();
      const i = Number(chip.getAttribute("data-i"));
      const j = i + (ev.key === "ArrowLeft" ? -1 : 1);
      const arr = state[which];
      if (j < 0 || j >= arr.length) return;
      const [item] = arr.splice(i, 1);
      arr.splice(j, 0, item);
      renderBuilder();
      focusChip(which, j);
    });
  });
}

/* Drag to reorder chips (pointer events: works inside the desktop webview and in a browser).
   Chips can also be dropped into the other prompt list. */
let chipDrag = null;
let chipDragJustEnded = false;

function chipDropTarget(x, y) {
  const under = document.elementFromPoint(x, y);
  const box = under && under.closest ? under.closest("[data-chips]") : null;
  if (!box) return null;
  const which = box.getAttribute("data-chips");
  const chips = Array.from(box.querySelectorAll(".tagchip"));
  let index = chips.length;
  let before = null;
  for (let k = 0; k < chips.length; k++) {
    const r = chips[k].getBoundingClientRect();
    if (y < r.top || (y <= r.bottom && x < r.left + r.width / 2)) {
      index = k;
      before = chips[k];
      break;
    }
  }
  return { box, which, index, before };
}

function clearDropMarks() {
  document.querySelectorAll(".drop-before").forEach((n) => n.classList.remove("drop-before"));
  document.querySelectorAll(".drop-target").forEach((n) => n.classList.remove("drop-target"));
}

function endChipDrag() {
  if (!chipDrag) return;
  if (chipDrag.ghost) chipDrag.ghost.remove();
  if (chipDrag.chip) chipDrag.chip.classList.remove("dragging");
  document.body.classList.remove("chip-dragging");
  clearDropMarks();
  chipDrag = null;
}

function initChipDrag() {
  document.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0 || !ev.target.closest) return;
    const chip = ev.target.closest(".tagchip");
    if (!chip || ev.target.closest("input, button")) return;
    if (chip.classList.contains("is-long") && !ev.target.closest(".grip")) return;
    chipDrag = {
      chip,
      which: chip.getAttribute("data-which"),
      i: Number(chip.getAttribute("data-i")),
      x: ev.clientX,
      y: ev.clientY,
      active: false,
      ghost: null,
    };
  });
  document.addEventListener("pointermove", (ev) => {
    if (!chipDrag) return;
    if (!chipDrag.active) {
      if (Math.hypot(ev.clientX - chipDrag.x, ev.clientY - chipDrag.y) < 5) return;
      chipDrag.active = true;
      chipDrag.chip.classList.add("dragging");
      document.body.classList.add("chip-dragging");
      const ghost = chipDrag.chip.cloneNode(true);
      ghost.classList.add("chip-ghost");
      ghost.removeAttribute("tabindex");
      document.body.appendChild(ghost);
      chipDrag.ghost = ghost;
    }
    chipDrag.ghost.style.left = ev.clientX + "px";
    chipDrag.ghost.style.top = ev.clientY + "px";
    clearDropMarks();
    const target = chipDropTarget(ev.clientX, ev.clientY);
    if (target) {
      target.box.classList.add("drop-target");
      if (target.before) target.before.classList.add("drop-before");
    }
  });
  document.addEventListener("pointerup", (ev) => {
    if (!chipDrag) return;
    if (!chipDrag.active) {
      chipDrag = null;
      return;
    }
    const drag = chipDrag;
    const target = chipDropTarget(ev.clientX, ev.clientY);
    endChipDrag();
    chipDragJustEnded = true;
    setTimeout(() => { chipDragJustEnded = false; }, 0);
    if (!target) return;
    const src = state[drag.which];
    const dst = state[target.which];
    const item = src[drag.i];
    if (!item) return;
    if (target.which !== drag.which && dst.some((x) => x.tag === item.tag)) return;
    let idx = target.index;
    if (target.which === drag.which && idx > drag.i) idx -= 1;
    src.splice(drag.i, 1);
    dst.splice(idx, 0, item);
    renderBuilder();
  });
  document.addEventListener("pointercancel", endChipDrag);
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && chipDrag) endChipDrag();
  });
  ["pos-chips", "neg-chips"].forEach((id) => {
    $(id).addEventListener("click", (ev) => {
      if (chipDragJustEnded || !ev.target.closest) return;
      const label = ev.target.closest(".chip-label");
      if (!label) return;
      const chip = label.closest(".tagchip");
      const item = state[chip.getAttribute("data-which")][Number(chip.getAttribute("data-i"))];
      const found = item && entryByTag(item.tag);
      if (found) selectEntry(found.id);
    });
  });
}

function libOptionGroups(kind, items, label) {
  const opt = (x) => `<option value="${esc(x.id)}">${label(x)}</option>`;
  const sorted = libSorted(kind, items);
  const favs = sorted.filter((x) => x.favorite);
  let html = favs.length ? `<optgroup label="★ ${esc(tr("lib.fav"))}">${favs.map(opt).join("")}</optgroup>` : "";
  libGroups(kind).forEach((g) => {
    const rows = sorted.filter((x) => groupOf(x) === g);
    if (rows.length) html += `<optgroup label="${esc(g)}">${rows.map(opt).join("")}</optgroup>`;
  });
  const rest = sorted.filter((x) => !groupOf(x));
  if (rest.length) html += (html ? `<optgroup label="${esc(tr("lib.uncategorized"))}">${rest.map(opt).join("")}</optgroup>` : rest.map(opt).join(""));
  return html;
}

function renderSelects() {
  const chars = (state.data.characters || []).filter((c) => state.showArchived || !c.archived);
  $("char-select").innerHTML =
    `<option value="">${tr("builder.selectChar")}</option>` +
    libOptionGroups("characters", chars, (c) => `${esc(c.name)}${tr("char.ageParen", { age: esc(c.age ?? 19) })}`);
  const tpls = (state.data.templates || []).filter((t) => state.showArchived || !t.archived);
  $("tpl-select").innerHTML =
    `<option value="">${tr("builder.selectTpl")}</option>` +
    libOptionGroups("templates", tpls, (t) => esc(t.name));
}

function addTo(which, entry, opts) {
  const list = state[which];
  if (list.some((x) => x.tag.toLowerCase() === String(entry.tag).toLowerCase())) return;
  if (!(opts && opts.silent)) notePromptMutation();
  list.push({ tag: entry.tag, weight: entry.weight_hint ?? null });
  if (!(opts && opts.silent)) renderBuilder();
}

/* ---------- typeahead ---------- */
function updateTypeahead() {
  const box = $("typeahead");
  const q = state.q.trim();
  if (!q) {
    closeTypeahead();
    state.typeaheadItems = [];
    return;
  }
  const items = entries()
    .filter((e) => matches(e, q))
    .slice(0, 40);
  state.typeaheadItems = items;
  if (!items.length) {
    box.innerHTML = `<div class="muted" style="padding:8px 12px">${tr("suggest.empty")}</div>`;
    box.hidden = false;
    box.classList.add("open");
    return;
  }
  if (state.typeaheadIndex >= items.length) state.typeaheadIndex = items.length - 1;
  box.innerHTML = items
    .map((e, i) => {
      const active = i === state.typeaheadIndex ? " active" : "";
      return `<button type="button" class="${active}" data-i="${i}">
        <span class="tag">${esc(e.tag)}</span><span class="zh">${esc(e.zh || "")}</span>
        <span class="meta">${esc(e.category || "")} ／ ${esc(e.subcategory || "")}</span>
      </button>`;
    })
    .join("");
  box.classList.add("open");
  box.hidden = false;
  box.querySelectorAll("button[data-i]").forEach((btn) => {
    btn.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      pickTypeahead(Number(btn.getAttribute("data-i")));
    });
  });
  scrollTypeaheadActive();
}

function closeTypeahead() {
  const box = $("typeahead");
  if (!box) return;
  box.classList.remove("open");
  box.hidden = true;
}

function highlightTypeahead(index) {
  const box = $("typeahead");
  if (!box || !state.typeaheadItems.length || box.hidden || !box.classList.contains("open")) {
    updateTypeahead();
  }
  const count = state.typeaheadItems.length;
  if (!count) return;
  if (index < 0) index = count - 1;
  else if (index >= count) index = 0;
  state.typeaheadIndex = index;
  box.querySelectorAll("button[data-i]").forEach((btn, i) => {
    btn.classList.toggle("active", i === state.typeaheadIndex);
  });
  scrollTypeaheadActive();
}

function scrollTypeaheadActive() {
  const box = $("typeahead");
  if (!box) return;
  const activeEl = box.querySelector("button.active") ||
    box.querySelector('button[data-i="' + state.typeaheadIndex + '"]');
  if (activeEl && typeof activeEl.scrollIntoView === "function") {
    activeEl.scrollIntoView({ block: "nearest" });
  }
}

function pickTypeahead(i) {
  const e = state.typeaheadItems[i];
  if (!e) return;
  state.selectedId = e.id;
  state.typeaheadIndex = -1;
  $("typeahead").classList.remove("open");
  $("typeahead").hidden = true;
  renderList();
  renderDetail();
}

/* ---------- categories / entries mutations ---------- */
function promptNewCategory() {
  const name = window.prompt(tr("prompt.newCat"));
  if (name === null) return;
  const trimmed = name.trim();
  if (!trimmed) return;
  const order = (state.data.categories || []).reduce((m, c) => Math.max(m, c.order || 0), 0) + 1;
  const cat = {
    id: uid("cat_user"),
    name: trimmed,
    assistant_use: false,
    source: "user",
    order,
    notes: "",
    updated: today(),
    archived: false,
  };
  state.data.categories.push(cat);
  state.catId = cat.id;
  state.subId = "all";
  scheduleSave();
  renderAll();
}

function promptNewSubcategory(categoryId) {
  if (!categoryId || categoryId === "all") return;
  const name = window.prompt(tr("prompt.newSub"));
  if (name === null) return;
  const trimmed = name.trim();
  if (!trimmed) return;
  const order = subs(categoryId, true).reduce((m, s) => Math.max(m, s.order || 0), 0) + 1;
  const sub = {
    id: uid("sub_user"),
    category_id: categoryId,
    name: trimmed,
    source: "user",
    order,
    notes: "",
    updated: today(),
    archived: false,
  };
  state.data.subcategories.push(sub);
  state.subId = sub.id;
  scheduleSave();
  renderAll();
}

function toggleArchive(collection, id) {
  const item = (state.data[collection] || []).find((x) => x.id === id);
  if (!item) return;
  item.archived = !item.archived;
  item.updated = today();
  scheduleSave();
  renderAll();
}

function syncEntryCategoryNames(entry) {
  const cat = catById(entry.category_id);
  entry.category = cat ? cat.name : entry.category || "";
  const sub = (state.data.subcategories || []).find((s) => s.id === entry.subcategory_id);
  entry.subcategory = sub ? sub.name : entry.subcategory || "";
}

function openEntryEditor(existing) {
  const isNew = !existing;
  const e = existing
    ? { ...existing, pairs_with: [...(existing.pairs_with || [])], negative_of: [...(existing.negative_of || [])] }
    : {
        id: uid("e_user"),
        tag: "",
        zh: "",
        category_id: state.catId !== "all" ? state.catId : (cats()[0] && cats()[0].id) || "",
        subcategory_id: state.subId !== "all" ? state.subId : "",
        notes: "",
        pairs_with: [],
        fixes: "",
        negative_of: [],
        weight_hint: null,
        source: "user",
        updated: today(),
        archived: false,
      };
  const catOpts = cats(true)
    .map((c) => `<option value="${esc(c.id)}" ${c.id === e.category_id ? "selected" : ""}>${esc(c.name)}</option>`)
    .join("");
  const buildSubOpts = (cid) =>
    `<option value="">${tr("common.none")}</option>` +
    subs(cid, true)
      .map((s) => `<option value="${esc(s.id)}" ${s.id === e.subcategory_id ? "selected" : ""}>${esc(s.name)}</option>`)
      .join("");
  openModal(`
    <h2>${isNew ? tr("entry.new") : tr("entry.edit")}</h2>
    <div class="form-grid">
      <label class="field"><span>${tr("entry.tag")}</span><input id="f-tag" value="${esc(e.tag)}" /></label>
      <label class="field"><span>${tr("entry.zh")}</span><input id="f-zh" value="${esc(e.zh)}" placeholder="${esc(tr("entry.zhPlaceholder"))}" /></label>
      <label class="field"><span>${tr("entry.cat")}</span>
        <select id="f-cat">${catOpts}</select>
      </label>
      <label class="field"><span>${tr("entry.sub")}</span>
        <select id="f-sub">${buildSubOpts(e.category_id)}</select>
      </label>
      <label class="field"><span>${tr("entry.weight")}</span><input id="f-weight" value="${esc(e.weight_hint ?? "")}" /></label>
      <label class="field"><span>${tr("entry.source")}</span><input value="${esc(isNew ? "user" : e.source || "")}" disabled /></label>
      <div class="field"><span>${tr("color.label")}</span>
        <div class="color-field">
          <input type="color" id="f-color" title="${esc(tr("color.pick"))}" value="${safeColor(e.color) || inheritedColor(e) || "#888888"}" />
          <span id="f-color-state" class="muted"></span>
          <button type="button" class="btn ghost" id="f-color-clear">${tr("color.clear")}</button>
        </div>
      </div>
      <label class="field"><span>${tr("field.notes")}</span><textarea id="f-notes">${esc(e.notes)}</textarea></label>
      <label class="field"><span>${tr("detail.fixes")}</span><textarea id="f-fixes">${esc(e.fixes)}</textarea></label>
      <label class="field"><span>${tr("entry.pairs")}</span><input id="f-pairs" value="${esc((e.pairs_with || []).join(", "))}" /></label>
      <label class="field"><span>${tr("entry.negOf")}</span><input id="f-negof" value="${esc((e.negative_of || []).join(", "))}" /></label>
    </div>
    <p class="helper">${tr("entry.helper")}</p>
    <div class="modal-actions">
      <button type="button" class="btn" id="f-new-cat">${tr("cat.add")}</button>
      <button type="button" class="btn" id="f-new-sub">${tr("entry.addSub")}</button>
      <button type="button" class="btn ghost" id="f-cancel">${tr("common.cancel")}</button>
      <button type="button" class="btn primary" id="f-save">${tr("common.save")}</button>
    </div>
  `);
  const refreshSubs = () => {
    $("f-sub").innerHTML = buildSubOpts($("f-cat").value);
  };
  let colorVal = safeColor(e.color);
  const refreshColorState = () => {
    $("f-color-state").textContent = colorVal ? "" : tr("color.inherit");
    $("f-color").classList.toggle("unset", !colorVal);
  };
  refreshColorState();
  $("f-color").addEventListener("input", () => {
    colorVal = safeColor($("f-color").value);
    refreshColorState();
  });
  $("f-color-clear").addEventListener("click", () => {
    colorVal = "";
    $("f-color").value = inheritedColor({ category_id: $("f-cat").value, subcategory_id: $("f-sub").value }) || "#888888";
    refreshColorState();
  });
  $("f-cat").addEventListener("change", refreshSubs);
  $("f-new-cat").addEventListener("click", () => {
    promptNewCategory();
    closeModal();
    openEntryEditor(isNew ? null : entryById(e.id));
  });
  $("f-new-sub").addEventListener("click", () => {
    const cid = $("f-cat").value;
    if (!cid) return;
    promptNewSubcategory(cid);
    closeModal();
    const latest = isNew ? { ...e, category_id: cid } : entryById(e.id);
    openEntryEditor(isNew ? latest : latest);
  });
  $("f-cancel").addEventListener("click", closeModal);
  $("f-save").addEventListener("click", () => {
    const tag = $("f-tag").value; // no trim-required filter beyond empty check
    if (!String(tag).trim()) {
      window.alert(tr("alert.needTag"));
      return;
    }
    const weightRaw = $("f-weight").value.trim();
    const split = (s) =>
      String(s)
        .split(/[,，]/)
        .map((x) => x.trim())
        .filter((x) => x.length);
    const row = isNew ? e : entryById(e.id);
    if (!row) return;
    row.tag = $("f-tag").value;
    row.zh = $("f-zh").value;
    row.category_id = $("f-cat").value;
    row.subcategory_id = $("f-sub").value || "";
    row.notes = $("f-notes").value;
    row.fixes = $("f-fixes").value;
    row.pairs_with = split($("f-pairs").value);
    row.negative_of = split($("f-negof").value);
    row.weight_hint = weightRaw === "" ? null : Number(weightRaw);
    if (colorVal) row.color = colorVal;
    else delete row.color;
    row.updated = today();
    if (isNew) {
      row.source = "user";
      state.data.entries.push(row);
    }
    syncEntryCategoryNames(row);
    state.selectedId = row.id;
    scheduleSave();
    closeModal();
    renderAll();
  });
}

function colorCtl(kind, id, color) {
  const c = safeColor(color);
  return `<span class="color-ctl"><input type="color" class="${c ? "" : "unset"}" data-color="${kind}:${esc(id)}" value="${c || "#888888"}" title="${esc(tr("color.pick"))}" /><button type="button" class="icon-btn" data-color-clear="${kind}:${esc(id)}" title="${esc(tr("color.clear"))}" aria-label="${esc(tr("color.clear"))}">×</button></span>`;
}

function colorTarget(spec) {
  const k = spec.indexOf(":");
  const kind = spec.slice(0, k);
  const id = spec.slice(k + 1);
  return kind === "cat" ? catById(id) : (state.data.subcategories || []).find((s) => s.id === id);
}

function openCategoryManager() {
  const rows = cats(true)
    .map((c) => {
      const subList = subs(c.id, true)
        .map(
          (s) => `<div class="muted" style="margin:4px 0 0 8px">
            <code>${esc(s.name)}</code>
            ${colorCtl("sub", s.id, s.color)}
            ${s.archived ? tr("common.archivedParen") : ""}
            <button type="button" class="btn ghost" data-ren-sub="${esc(s.id)}">${tr("common.rename")}</button>
            <button type="button" class="btn ghost" data-arc-sub="${esc(s.id)}">${s.archived ? tr("common.unarchive") : tr("common.archive")}</button>
          </div>`
        )
        .join("");
      return `<div class="cat-row ${c.archived ? "archived" : ""}">
        <header>
          <strong>${esc(c.name)}</strong>
          ${colorCtl("cat", c.id, c.color)}
          <span class="muted">${esc(c.source || "")}${c.archived ? (" · " + tr("common.archived")) : ""}</span>
          <label class="check">
            <input type="checkbox" data-assist="${esc(c.id)}" ${c.assistant_use ? "checked" : ""} />
            ${tr("catmgr.assistUse")}
          </label>
          <button type="button" class="btn" data-ren-cat="${esc(c.id)}">${tr("common.rename")}</button>
          <button type="button" class="btn" data-add-sub="${esc(c.id)}">＋ ${tr("sub.addShort")}</button>
          <button type="button" class="btn danger" data-arc-cat="${esc(c.id)}">${c.archived ? tr("common.unarchive") : tr("common.archive")}</button>
        </header>
        ${subList || `<p class="muted">${tr("catmgr.noSubs")}</p>`}
      </div>`;
    })
    .join("");
  openModal(`
    <h2>${tr("btn.cats")}</h2>
    <p class="helper">${tr("catmgr.helper")}</p>
    <p class="helper">${tr("color.helper")}</p>
    ${rows || `<p class="muted">${tr("catmgr.none")}</p>`}
    <div class="modal-actions">
      <button type="button" class="btn primary" id="cm-add">${tr("catmgr.addTop")}</button>
      <button type="button" class="btn" id="cm-close">${tr("common.close")}</button>
    </div>
  `);
  $("modal").querySelectorAll("input[data-color]").forEach((inp) => {
    inp.addEventListener("change", () => {
      const item = colorTarget(inp.getAttribute("data-color"));
      if (!item) return;
      item.color = safeColor(inp.value);
      item.updated = today();
      inp.classList.remove("unset");
      scheduleSave();
      renderAll();
    });
  });
  $("modal").querySelectorAll("[data-color-clear]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const item = colorTarget(btn.getAttribute("data-color-clear"));
      if (!item) return;
      delete item.color;
      item.updated = today();
      scheduleSave();
      openCategoryManager();
      renderAll();
    });
  });
  $("modal").querySelectorAll("[data-assist]").forEach((inp) => {
    inp.addEventListener("change", () => {
      const c = catById(inp.getAttribute("data-assist"));
      if (!c) return;
      c.assistant_use = inp.checked;
      c.updated = today();
      scheduleSave();
      renderCats();
    });
  });
  $("modal").querySelectorAll("[data-ren-cat]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const c = catById(btn.getAttribute("data-ren-cat"));
      if (!c) return;
      const name = window.prompt(tr("prompt.renameCat"), c.name);
      if (name === null) return;
      c.name = name;
      c.updated = today();
      (state.data.entries || []).forEach((e) => {
        if (e.category_id === c.id) e.category = c.name;
      });
      scheduleSave();
      openCategoryManager();
      renderAll();
    });
  });
  $("modal").querySelectorAll("[data-arc-cat]").forEach((btn) => {
    btn.addEventListener("click", () => {
      toggleArchive("categories", btn.getAttribute("data-arc-cat"));
      openCategoryManager();
    });
  });
  $("modal").querySelectorAll("[data-add-sub]").forEach((btn) => {
    btn.addEventListener("click", () => {
      promptNewSubcategory(btn.getAttribute("data-add-sub"));
      openCategoryManager();
    });
  });
  $("modal").querySelectorAll("[data-ren-sub]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const s = (state.data.subcategories || []).find((x) => x.id === btn.getAttribute("data-ren-sub"));
      if (!s) return;
      const name = window.prompt(tr("prompt.renameSub"), s.name);
      if (name === null) return;
      s.name = name;
      s.updated = today();
      (state.data.entries || []).forEach((e) => {
        if (e.subcategory_id === s.id) e.subcategory = s.name;
      });
      scheduleSave();
      openCategoryManager();
      renderAll();
    });
  });
  $("modal").querySelectorAll("[data-arc-sub]").forEach((btn) => {
    btn.addEventListener("click", () => {
      toggleArchive("subcategories", btn.getAttribute("data-arc-sub"));
      openCategoryManager();
    });
  });
  $("cm-add").addEventListener("click", () => {
    promptNewCategory();
    openCategoryManager();
  });
  $("cm-close").addEventListener("click", closeModal);
}

/* ---------- template / character library (groups, favorites, search, sort) ---------- */
// Item fields (all optional, older dictionaries simply lack them):
//   group: string ("" or missing = uncategorized), favorite: boolean, created: date or ISO time.
// Empty groups are remembered in meta.template_groups / meta.character_groups (ordered name lists).
const LIB = {
  templates: { metaKey: "template_groups" },
  characters: { metaKey: "character_groups" },
};
const LIB_ALL = "__all";
const LIB_FAV = "__fav";
const LIB_RECENT = "__recent";
const LIB_NONE = "__none";
const LIB_NEW_OPT = "__new";
const LIB_RECENT_N = 20;
const LIB_PREFS_KEY = "prompt_studio_library";

function nowIso() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const a = Math.abs(off);
  return `${today()}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${sign}${p(Math.floor(a / 60))}${p(a % 60)}`;
}

function libPrefs(kind) {
  if (!state.libPrefs) {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(LIB_PREFS_KEY) || "{}") || {}; } catch (err) { saved = {}; }
    state.libPrefs = {};
    Object.keys(LIB).forEach((k) => {
      const row = saved[k] || {};
      state.libPrefs[k] = {
        group: typeof row.group === "string" ? row.group : LIB_ALL,
        sort: ["new", "updated", "name", "custom"].includes(row.sort) ? row.sort : "new",
        favFirst: row.favFirst !== false,
        q: "",
      };
    });
    const split = Number(saved.split);
    state.libPrefs.split = Number.isFinite(split) ? split : 0.22;
  }
  return state.libPrefs[kind];
}

function saveLibPrefs() {
  try {
    const out = {};
    Object.keys(LIB).forEach((k) => {
      const p = (state.libPrefs || {})[k];
      if (!p) return;
      out[k] = { group: p.group, sort: p.sort, favFirst: p.favFirst };
    });
    if (state.libPrefs && Number.isFinite(Number(state.libPrefs.split))) out.split = Number(state.libPrefs.split);
    localStorage.setItem(LIB_PREFS_KEY, JSON.stringify(out));
  } catch (err) {}
}

const LIB_SPLIT_MIN_LEFT = 140;
const LIB_SPLIT_MIN_RIGHT = 260;
const LIB_SPLIT_MIN_TOP = 80;
const LIB_SPLIT_MIN_BOTTOM = 160;

function libSplitRatio() {
  libPrefs("templates");
  const r = Number(state.libPrefs.split);
  return Number.isFinite(r) ? Math.min(0.55, Math.max(0.14, r)) : 0.22;
}

function libMainStacked(main) {
  return main && getComputedStyle(main).flexDirection === "column";
}

function applyLibSplit() {
  const main = document.querySelector(".lib-main");
  const left = $("lib-groups");
  const split = $("lib-split");
  if (!main || !left || !split) return;
  const stacked = libMainStacked(main);
  const ratio = libSplitRatio();
  if (stacked) {
    const total = main.clientHeight;
    const raw = Math.round(total * ratio);
    const size = Math.max(LIB_SPLIT_MIN_TOP, Math.min(raw, Math.max(LIB_SPLIT_MIN_TOP, total - LIB_SPLIT_MIN_BOTTOM)));
    left.style.flexBasis = size + "px";
    left.style.width = "";
    left.style.height = size + "px";
    split.setAttribute("aria-orientation", "horizontal");
    split.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
  } else {
    const total = main.clientWidth;
    const raw = Math.round(total * ratio);
    const size = Math.max(LIB_SPLIT_MIN_LEFT, Math.min(raw, Math.max(LIB_SPLIT_MIN_LEFT, total - LIB_SPLIT_MIN_RIGHT)));
    left.style.flexBasis = size + "px";
    left.style.width = size + "px";
    left.style.height = "";
    split.setAttribute("aria-orientation", "vertical");
    split.setAttribute("aria-valuenow", String(Math.round((size / Math.max(total, 1)) * 100)));
  }
  split.setAttribute("aria-valuemin", "14");
  split.setAttribute("aria-valuemax", "55");
}

function initLibSplit() {
  const split = $("lib-split");
  const main = document.querySelector(".lib-main");
  if (!split || !main) return;
  applyLibSplit();
  const onMove = (ev) => {
    const pt = ev.touches && ev.touches[0] ? ev.touches[0] : ev;
    const r = main.getBoundingClientRect();
    const stacked = libMainStacked(main);
    const ratio = stacked
      ? (pt.clientY - r.top) / Math.max(r.height, 1)
      : (pt.clientX - r.left) / Math.max(r.width, 1);
    state.libPrefs.split = Math.min(0.55, Math.max(0.14, ratio));
    applyLibSplit();
  };
  const onUp = () => {
    document.body.classList.remove("lib-splitting");
    document.removeEventListener("pointermove", onMove, true);
    document.removeEventListener("pointerup", onUp, true);
    document.removeEventListener("pointercancel", onUp, true);
    saveLibPrefs();
  };
  split.addEventListener("pointerdown", (ev) => {
    if (ev.button != null && ev.button !== 0) return;
    ev.preventDefault();
    libPrefs("templates");
    document.body.classList.add("lib-splitting");
    document.addEventListener("pointermove", onMove, true);
    document.addEventListener("pointerup", onUp, true);
    document.addEventListener("pointercancel", onUp, true);
  });
  split.addEventListener("keydown", (ev) => {
    const step = ev.shiftKey ? 0.05 : 0.02;
    let r = libSplitRatio();
    if (ev.key === "ArrowLeft" || ev.key === "ArrowUp") r -= step;
    else if (ev.key === "ArrowRight" || ev.key === "ArrowDown") r += step;
    else if (ev.key === "Home") r = 0.14;
    else if (ev.key === "End") r = 0.55;
    else return;
    ev.preventDefault();
    state.libPrefs.split = Math.min(0.55, Math.max(0.14, r));
    applyLibSplit();
    saveLibPrefs();
  });
  if (!window.__psLibSplitResize) {
    window.__psLibSplitResize = true;
    window.addEventListener("resize", () => {
      if (document.querySelector(".lib-main")) applyLibSplit();
    });
  }
}

function groupOf(item) {
  return typeof item.group === "string" ? item.group.trim() : "";
}

function createdKey(item) {
  return String(item.created || item.updated || "");
}

function parseStamp(s) {
  const str = String(s || "").trim();
  if (!str) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const [y, m, d] = str.split("-").map(Number);
    return new Date(y, m - 1, d);
  }
  const t = Date.parse(str.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isNaN(t) ? null : new Date(t);
}

function shortDate(s) {
  return String(s || "").slice(0, 10);
}

function isRecentItem(item) {
  const d = parseStamp(item.created);
  if (!d) return false;
  return Date.now() - d.getTime() < 2 * 24 * 3600 * 1000;
}

function libItems(kind) {
  return (state.data && state.data[kind]) || [];
}

function libVisible(kind) {
  return libItems(kind).filter((x) => state.showArchived || !x.archived);
}

function libGroups(kind) {
  const meta = (state.data && state.data.meta) || {};
  const listed = Array.isArray(meta[LIB[kind].metaKey]) ? meta[LIB[kind].metaKey] : [];
  const out = [];
  const seen = new Set();
  listed.forEach((g) => {
    const name = String(g || "").trim();
    if (name && !seen.has(name)) { seen.add(name); out.push(name); }
  });
  const extra = [];
  libItems(kind).forEach((x) => {
    const g = groupOf(x);
    if (g && !seen.has(g)) { seen.add(g); extra.push(g); }
  });
  extra.sort((a, b) => a.localeCompare(b, collationLocale(), { numeric: true }));
  return out.concat(extra);
}

function rememberGroup(kind, name) {
  const g = String(name || "").trim();
  if (!g) return;
  state.data.meta ||= {};
  const key = LIB[kind].metaKey;
  const list = Array.isArray(state.data.meta[key]) ? state.data.meta[key] : [];
  if (!list.includes(g)) list.push(g);
  state.data.meta[key] = list;
}

function setItemGroup(item, name) {
  const g = String(name || "").trim();
  if (g) item.group = g;
  else delete item.group;
}

function orderValue(item) {
  const n = Number(item && item.order);
  return Number.isFinite(n) ? n : null;
}

function libSorted(kind, items) {
  const prefs = libPrefs(kind);
  const index = new Map(libItems(kind).map((x, i) => [x, i]));
  const byIndexDesc = (a, b) => (index.get(b) ?? 0) - (index.get(a) ?? 0);
  let cmp;
  if (prefs.sort === "custom") {
    cmp = (a, b) => {
      const oa = orderValue(a);
      const ob = orderValue(b);
      const aRanked = oa !== null;
      const bRanked = ob !== null;
      if (aRanked !== bRanked) return aRanked ? 1 : -1;
      if (!aRanked && !bRanked) return createdKey(b).localeCompare(createdKey(a)) || byIndexDesc(a, b);
      if (oa !== ob) return oa - ob;
      return createdKey(b).localeCompare(createdKey(a)) || byIndexDesc(a, b);
    };
  } else if (prefs.sort === "name") {
    cmp = (a, b) => String(a.name || "").localeCompare(String(b.name || ""), collationLocale(), { numeric: true });
  } else if (prefs.sort === "updated") {
    cmp = (a, b) => String(b.updated || "").localeCompare(String(a.updated || "")) || byIndexDesc(a, b);
  } else {
    cmp = (a, b) => createdKey(b).localeCompare(createdKey(a)) || byIndexDesc(a, b);
  }
  const list = items.slice().sort(cmp);
  // Favorites-first is skipped in custom mode so the saved order is shown as-is.
  if (prefs.sort !== "custom" && prefs.favFirst) {
    return list.filter((x) => x.favorite).concat(list.filter((x) => !x.favorite));
  }
  return list;
}

function canReorderItems(kind) {
  const prefs = libPrefs(kind);
  return prefs.sort === "custom" && !String(prefs.q || "").trim() && prefs.group !== LIB_RECENT;
}

function applyCustomOrder(kind, ids) {
  const items = ids.map((id) => libItems(kind).find((x) => x.id === id)).filter(Boolean);
  if (items.length < 2) return;
  const existing = items.map(orderValue).filter((n) => n !== null).sort((a, b) => a - b);
  const missing = items.length - existing.length;
  const slots = [];
  if (existing.length) {
    for (let i = 0; i < missing; i++) slots.push(existing[0] - missing + i);
    existing.forEach((n) => slots.push(n));
  } else {
    const all = libItems(kind).map(orderValue).filter((n) => n !== null);
    const min = all.length ? Math.min.apply(null, all) : 0;
    for (let i = 0; i < items.length; i++) slots.push(min - items.length + i);
  }
  items.forEach((item, i) => { item.order = slots[i]; });
  scheduleSave();
  renderLibrary(kind);
  renderSelects();
}

function moveLibraryItem(kind, id, dir) {
  if (!canReorderItems(kind)) return;
  const ids = libFiltered(kind).map((x) => x.id);
  const i = ids.indexOf(id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= ids.length) return;
  const tmp = ids[i];
  ids[i] = ids[j];
  ids[j] = tmp;
  applyCustomOrder(kind, ids);
}

function moveLibraryGroup(kind, name, dir) {
  const list = libGroups(kind).slice();
  const i = list.indexOf(name);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= list.length) return;
  const tmp = list[i];
  list[i] = list[j];
  list[j] = tmp;
  state.data.meta ||= {};
  state.data.meta[LIB[kind].metaKey] = list;
  scheduleSave();
  renderLibrary(kind);
  renderSelects();
}

function applyGroupOrder(kind, names) {
  state.data.meta ||= {};
  state.data.meta[LIB[kind].metaKey] = names.slice();
  scheduleSave();
  renderLibrary(kind);
  renderSelects();
}

function updateLibOrderHint(kind) {
  const el = $("lib-order-hint");
  if (!el) return;
  const prefs = libPrefs(kind);
  if (prefs.sort !== "custom") {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  el.hidden = false;
  if (String(prefs.q || "").trim()) el.textContent = tr("lib.customSearchLock");
  else if (prefs.group === LIB_RECENT) el.textContent = tr("lib.customRecentLock");
  else el.textContent = tr("lib.customHint");
}

function newestFirst(kind, items) {
  const index = new Map(libItems(kind).map((x, i) => [x, i]));
  return items.slice().sort((a, b) => createdKey(b).localeCompare(createdKey(a)) || (index.get(b) ?? 0) - (index.get(a) ?? 0));
}

function libHay(kind, x) {
  const parts = [x.name, x.notes, groupOf(x)];
  if (kind === "characters") parts.push(x.lora_trigger, (x.traits || []).join(" "));
  return parts.map((s) => String(s || "")).join("\n").toLowerCase();
}

function libFiltered(kind) {
  const prefs = libPrefs(kind);
  let items = libVisible(kind);
  if (prefs.group === LIB_RECENT) {
    items = newestFirst(kind, items).slice(0, LIB_RECENT_N);
  } else if (prefs.group === LIB_FAV) {
    items = items.filter((x) => x.favorite);
  } else if (prefs.group === LIB_NONE) {
    items = items.filter((x) => !groupOf(x));
  } else if (prefs.group !== LIB_ALL) {
    items = items.filter((x) => groupOf(x) === prefs.group);
  }
  const words = String(prefs.q || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length) items = items.filter((x) => { const h = libHay(kind, x); return words.every((w) => h.includes(w)); });
  return prefs.group === LIB_RECENT ? items : libSorted(kind, items);
}

function libCounts(kind) {
  const vis = libVisible(kind);
  const counts = { [LIB_ALL]: vis.length, [LIB_FAV]: 0, [LIB_NONE]: 0, [LIB_RECENT]: Math.min(LIB_RECENT_N, vis.length) };
  vis.forEach((x) => {
    if (x.favorite) counts[LIB_FAV] += 1;
    const g = groupOf(x);
    if (!g) counts[LIB_NONE] += 1;
    else counts[g] = (counts[g] || 0) + 1;
  });
  return counts;
}

function libOpenKind() {
  const m = $("modal");
  return m && m.classList.contains("modal-lib") && !$("modal-back").classList.contains("hidden") ? m.getAttribute("data-lib") : null;
}

let libDrag = null;
let libDragJustEnded = false;

function libDragPoint(ev) {
  const t = ev.touches && ev.touches[0] ? ev.touches[0] : ev;
  return { x: t.clientX, y: t.clientY };
}

function clearLibDropMarks() {
  document.querySelectorAll(".lib-card.drop-before, .lib-card.drop-after, .lib-group.drop-before, .lib-group.drop-after").forEach((el) => {
    el.classList.remove("drop-before", "drop-after");
  });
}

function libDropIndex(y, selector) {
  const nodes = Array.from(document.querySelectorAll(selector));
  for (let i = 0; i < nodes.length; i++) {
    const r = nodes[i].getBoundingClientRect();
    if (y < r.top + r.height / 2) return i;
  }
  return nodes.length;
}

function markLibDrop(selector, index) {
  clearLibDropMarks();
  const nodes = document.querySelectorAll(selector);
  if (!nodes.length) return;
  if (index >= nodes.length) nodes[nodes.length - 1].classList.add("drop-after");
  else nodes[index].classList.add("drop-before");
}

function endLibDrag(apply) {
  if (!libDrag) return;
  const drag = libDrag;
  libDrag = null;
  clearLibDropMarks();
  document.body.classList.remove("lib-dragging");
  if (drag.source) drag.source.classList.remove("is-dragging");
  if (!apply || drag.index == null || drag.from === drag.index) return;
  libDragJustEnded = true;
  setTimeout(() => { libDragJustEnded = false; }, 200);
  if (drag.type === "item") {
    const ids = libFiltered(drag.kind).map((x) => x.id);
    const from = ids.indexOf(drag.id);
    if (from < 0) return;
    ids.splice(from, 1);
    let to = drag.index;
    if (to > from) to -= 1;
    if (to < 0) to = 0;
    if (to > ids.length) to = ids.length;
    ids.splice(to, 0, drag.id);
    applyCustomOrder(drag.kind, ids);
  } else if (drag.type === "group") {
    const names = libGroups(drag.kind).slice();
    const from = names.indexOf(drag.id);
    if (from < 0) return;
    names.splice(from, 1);
    let to = drag.index;
    if (to > from) to -= 1;
    if (to < 0) to = 0;
    if (to > names.length) to = names.length;
    names.splice(to, 0, drag.id);
    applyGroupOrder(drag.kind, names);
  }
}

function onLibDragMove(ev) {
  if (!libDrag) return;
  const pt = libDragPoint(ev);
  if (!libDrag.moved && Math.abs(pt.y - libDrag.startY) < 4 && Math.abs(pt.x - libDrag.startX) < 4) return;
  if (!libDrag.moved) {
    libDrag.moved = true;
    document.body.classList.add("lib-dragging");
    if (libDrag.source) libDrag.source.classList.add("is-dragging");
  }
  ev.preventDefault();
  if (libDrag.type === "item") {
    libDrag.index = libDropIndex(pt.y, "#lib-list .lib-card");
    markLibDrop("#lib-list .lib-card", libDrag.index);
  } else {
    libDrag.index = libDropIndex(pt.y, "#lib-groups .lib-group.is-movable");
    markLibDrop("#lib-groups .lib-group.is-movable", libDrag.index);
  }
}

function onLibDragUp(ev) {
  document.removeEventListener("pointermove", onLibDragMove, true);
  document.removeEventListener("pointerup", onLibDragUp, true);
  document.removeEventListener("pointercancel", onLibDragUp, true);
  endLibDrag(libDrag && libDrag.moved);
}

function initLibraryDrag(kind) {
  const start = (type, ev) => {
    if (ev.button != null && ev.button !== 0) return;
    const handle = ev.target.closest(type === "item" ? "[data-drag-item]" : "[data-drag-group]");
    if (!handle) return;
    if (type === "item" && !canReorderItems(kind)) return;
    ev.preventDefault();
    ev.stopPropagation();
    const pt = libDragPoint(ev);
    const id = type === "item" ? handle.getAttribute("data-drag-item") : handle.getAttribute("data-drag-group");
    libDrag = {
      kind, type, id, startX: pt.x, startY: pt.y, moved: false, index: null,
      source: ev.target.closest(type === "item" ? ".lib-card" : ".lib-group"),
    };
    document.addEventListener("pointermove", onLibDragMove, true);
    document.addEventListener("pointerup", onLibDragUp, true);
    document.addEventListener("pointercancel", onLibDragUp, true);
  };
  $("lib-list").addEventListener("pointerdown", (ev) => start("item", ev));
  $("lib-groups").addEventListener("pointerdown", (ev) => start("group", ev));
}


function cssEscape(value) {
  const s = String(value ?? "");
  if (window.CSS && typeof CSS.escape === "function") return CSS.escape(s);
    return s.replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
}

function focusLibraryItem(kind, id) {
  if (!id || !$("lib-list")) return;
  const item = libItems(kind).find((x) => x.id === id);
  if (!item) return;
  const prefs = libPrefs(kind);
  prefs.q = "";
  if ($("lib-q")) $("lib-q").value = "";
  const g = groupOf(item);
  prefs.group = g || LIB_NONE;
  saveLibPrefs();
  renderLibrary(kind);
  let card = document.querySelector(`#lib-list .lib-card[data-id="${cssEscape(id)}"]`);
  if (!card) {
    prefs.group = LIB_ALL;
    saveLibPrefs();
    renderLibrary(kind);
    card = document.querySelector(`#lib-list .lib-card[data-id="${cssEscape(id)}"]`);
  }
  if (!card) return;
  card.classList.add("is-focused");
  try { card.scrollIntoView({ block: "center", inline: "nearest" }); } catch (err) { card.scrollIntoView(); }
}

function openTemplateManager(focusId) { openLibrary("templates", focusId); }

function openLibrary(kind, focusId) {
  const prefs = libPrefs(kind);
  const isTpl = kind === "templates";
  openModal(`
    <h2>${isTpl ? tr("btn.tpls") : tr("btn.chars")}</h2>
    <p class="helper">${isTpl ? tr("tpl.helper") : tr("char.helper")}</p>
    <div class="lib-toolbar">
      <input type="search" id="lib-q" class="lib-search" placeholder="${esc(tr("lib.search"))}" aria-label="${esc(tr("lib.search"))}" value="${esc(prefs.q)}" />
    </div>
    <div class="lib-main">
      <nav class="lib-groups" id="lib-groups" aria-label="${esc(tr("lib.groups"))}"></nav>
      <div class="lib-split" id="lib-split" role="separator" aria-orientation="vertical" aria-label="${esc(tr("lib.split"))}" tabindex="0"></div>
      <div class="lib-right">
        <div class="lib-right-bar">
          <label class="lib-sort"><span>${tr("lib.sortLabel")}</span>
            <select id="lib-sort">
              <option value="new">${tr("lib.sortNew")}</option>
              <option value="updated">${tr("lib.sortUpdated")}</option>
              <option value="name">${tr("lib.sortName")}</option>
              <option value="custom">${tr("lib.sortCustom")}</option>
            </select>
          </label>
          <label class="toggle"><input type="checkbox" id="lib-favfirst" ${prefs.favFirst ? "checked" : ""} /> ${tr("lib.favFirst")}</label>
          <span class="muted lib-count" id="lib-count"></span>
        </div>
        <p class="helper lib-order-hint" id="lib-order-hint" hidden></p>
        <div class="lib-list" id="lib-list"></div>
      </div>
    </div>
    <div class="modal-actions">
      <button type="button" class="btn primary" id="lib-new">${isTpl ? tr("tpl.fromBuilder") : tr("char.new")}</button>
      <button type="button" class="btn" id="lib-close">${tr("common.close")}</button>
    </div>
  `);
  const modal = $("modal");
  modal.classList.add("modal-lib");
  modal.setAttribute("data-lib", kind);
  $("lib-sort").value = prefs.sort;
  $("lib-q").addEventListener("input", () => { prefs.q = $("lib-q").value; renderLibrary(kind); });
  $("lib-sort").addEventListener("change", () => { prefs.sort = $("lib-sort").value; saveLibPrefs(); renderLibrary(kind); });
  $("lib-favfirst").addEventListener("change", () => { prefs.favFirst = $("lib-favfirst").checked; saveLibPrefs(); renderLibrary(kind); });
  $("lib-groups").addEventListener("click", (ev) => onLibGroupsClick(kind, ev));
  $("lib-list").addEventListener("click", (ev) => onLibListClick(kind, ev));
  $("lib-list").addEventListener("change", (ev) => onLibListChange(kind, ev));
  initLibraryDrag(kind);
  initLibSplit();
  $("lib-new").addEventListener("click", () => {
    const g = realGroup(prefs.group);
    if (isTpl) saveCurrentAsTemplate(g, true);
    else editCharacter(newCharacter(g));
  });
  $("lib-close").addEventListener("click", closeModal);
  renderLibrary(kind);
  if (focusId) focusLibraryItem(kind, focusId);
  else try { $("lib-q").focus(); } catch (err) {}
}

function realGroup(g) {
  return g && !String(g).startsWith("__") ? g : "";
}

function renderLibrary(kind) {
  if (!$("lib-list")) return;
  const prefs = libPrefs(kind);
  const groups = libGroups(kind);
  if (!groups.includes(prefs.group) && ![LIB_ALL, LIB_FAV, LIB_RECENT, LIB_NONE].includes(prefs.group)) prefs.group = LIB_ALL;
  const counts = libCounts(kind);
  const row = (key, label, extraCls, editable) => `
    <div class="lib-group${prefs.group === key ? " active" : ""}${extraCls ? " " + extraCls : ""}${editable ? " is-movable" : ""}"${editable ? ` data-group-row="${esc(key)}"` : ""}>
      ${editable ? `<button type="button" class="icon-btn lib-drag" data-drag-group="${esc(key)}" title="${esc(tr("lib.dragGroup"))}" aria-label="${esc(tr("lib.dragGroup"))}">☰</button>` : ""}
      <button type="button" class="lib-group-btn" data-group="${esc(key)}" aria-pressed="${prefs.group === key}">
        <span class="lib-group-name">${label}</span><span class="lib-group-count">${counts[key] || 0}</span>
      </button>
      ${editable ? `<button type="button" class="icon-btn lib-rename" data-rename="${esc(key)}" title="${esc(tr("lib.renameGroup"))}" aria-label="${esc(tr("lib.renameGroup"))}">✎</button>` : ""}
    </div>`;
  $("lib-groups").innerHTML =
    row(LIB_ALL, esc(tr("common.all")), "", false) +
    row(LIB_RECENT, esc(tr("lib.recent")), "", false) +
    row(LIB_FAV, "★ " + esc(tr("lib.fav")), "fav", false) +
    `<div class="lib-group-sep"></div>` +
    groups.map((g) => row(g, esc(g), "", true)).join("") +
    row(LIB_NONE, esc(tr("lib.uncategorized")), "none", false) +
    `<button type="button" class="btn ghost lib-add-group" id="lib-add-group">${tr("lib.newGroup")}</button>`;

  const items = libFiltered(kind);
  const total = libVisible(kind).length;
  $("lib-count").textContent = tr("lib.count", { shown: items.length, total });
  const groupOpts = (cur) =>
    `<option value="">${esc(tr("lib.uncategorized"))}</option>` +
    groups.map((g) => `<option value="${esc(g)}"${g === cur ? " selected" : ""}>${esc(g)}</option>`).join("") +
    `<option value="${LIB_NEW_OPT}">${esc(tr("lib.newGroupOpt"))}</option>`;
  const isTpl = kind === "templates";
  const reorder = canReorderItems(kind);
  const favFirstCtl = $("lib-favfirst");
  if (favFirstCtl) {
    favFirstCtl.disabled = prefs.sort === "custom";
    favFirstCtl.parentElement.classList.toggle("is-disabled", prefs.sort === "custom");
    favFirstCtl.parentElement.title = prefs.sort === "custom" ? tr("lib.favFirstCustom") : "";
  }
  updateLibOrderHint(kind);
  $("lib-list").classList.toggle("is-reorder", reorder);
  $("lib-list").innerHTML = items.length
    ? items.map((x, i) => {
        const g = groupOf(x);
        const metaBits = [];
        if (x.created) metaBits.push(esc(tr("lib.created", { date: shortDate(x.created) })));
        if (x.updated && shortDate(x.updated) !== shortDate(x.created)) metaBits.push(esc(tr("lib.updated", { date: shortDate(x.updated) })));
        if (isTpl) metaBits.push(esc(tr("tpl.counts", { pos: (x.positive || []).length, neg: (x.negative || []).length })));
        else metaBits.push(esc(tr("char.age")) + " " + esc(x.age ?? 19));
        if (x.source) metaBits.push(esc(x.source));
        if (x.archived) metaBits.push(esc(tr("common.archived")));
        const extra = isTpl ? "" : `
          <p class="muted lib-sub">${tr("char.loraLabel")}${esc(x.lora_trigger || tr("common.none"))}</p>
          <p class="muted lib-sub">${tr("char.traitsLabel")}${esc((x.traits || []).join(", ") || tr("common.none"))}</p>`;
        const notes = String(x.notes || "");
        const favLabel = x.favorite ? tr("lib.favOff") : tr("lib.favOn");
        return `<article class="lib-card${x.favorite ? " is-fav" : ""}${x.archived ? " is-archived" : ""}" data-id="${esc(x.id)}">
          <header>
            ${reorder ? `<button type="button" class="icon-btn lib-drag" data-drag-item="${esc(x.id)}" title="${esc(tr("lib.dragItem"))}" aria-label="${esc(tr("lib.dragItem"))}">☰</button>` : ""}
            <button type="button" class="icon-btn star-btn${x.favorite ? " on" : ""}" data-fav="${esc(x.id)}" aria-pressed="${!!x.favorite}" title="${esc(favLabel)}" aria-label="${esc(favLabel)}">${x.favorite ? "★" : "☆"}</button>
            <strong class="lib-name">${esc(x.name)}</strong>
            ${isRecentItem(x) ? `<span class="lib-badge-new">${tr("lib.newBadge")}</span>` : ""}
            <span class="lib-actions">
              ${reorder ? `<button type="button" class="icon-btn lib-move" data-move-item="${esc(x.id)}" data-dir="-1" ${i === 0 ? "disabled" : ""} title="${esc(tr("lib.moveUp"))}" aria-label="${esc(tr("lib.moveUp"))}">▲</button>
              <button type="button" class="icon-btn lib-move" data-move-item="${esc(x.id)}" data-dir="1" ${i === items.length - 1 ? "disabled" : ""} title="${esc(tr("lib.moveDown"))}" aria-label="${esc(tr("lib.moveDown"))}">▼</button>` : ""}
              ${isTpl ? "" : `<button type="button" class="icon-btn copy-btn" data-copy-char="${esc(x.id)}" title="${esc(tr("char.copyTraits"))}" aria-label="${esc(tr("char.copyTraits"))}">${COPY_ICONS}</button>`}
              <button type="button" class="btn" data-${isTpl ? "apply" : "ins"}="${esc(x.id)}">${isTpl ? tr("common.apply") : tr("char.insert")}</button>
              <button type="button" class="btn" data-edit="${esc(x.id)}">${tr("common.edit")}</button>
              <button type="button" class="btn danger" data-arc="${esc(x.id)}">${x.archived ? tr("common.unarchive") : tr("common.archive")}</button>
            </span>
          </header>
          <div class="lib-meta">
            <select class="lib-group-sel${g ? "" : " none"}" data-group-for="${esc(x.id)}" aria-label="${esc(tr("field.group"))}" title="${esc(tr("field.group"))}">${groupOpts(g)}</select>
            <span class="muted">${metaBits.join(" · ")}</span>
          </div>
          ${extra}
          ${notes ? `<p class="lib-desc">${esc(notes)}</p><button type="button" class="lib-more" data-more hidden>${tr("lib.more")}</button>` : ""}
        </article>`;
      }).join("")
    : `<p class="muted lib-empty">${esc(libVisible(kind).length ? tr("lib.empty") : (isTpl ? tr("tpl.none") : tr("char.none")))}</p>`;
  // show the expand toggle only on descriptions that are actually clamped
  requestAnimationFrame(() => {
    document.querySelectorAll("#lib-list .lib-desc").forEach((p) => {
      const more = p.nextElementSibling;
      if (more && more.hasAttribute("data-more")) more.hidden = !(p.scrollHeight > p.clientHeight + 2);
    });
  });
}

function onLibGroupsClick(kind, ev) {
  const prefs = libPrefs(kind);
  const move = ev.target.closest("[data-move-group]");
  if (move) {
    ev.preventDefault();
    moveLibraryGroup(kind, move.getAttribute("data-move-group"), Number(move.getAttribute("data-dir")));
    return;
  }
  if (ev.target.closest("[data-drag-group]")) return;
  const rename = ev.target.closest("[data-rename]");
  if (rename) {
    renameGroup(kind, rename.getAttribute("data-rename"));
    return;
  }
  if (ev.target.closest("#lib-add-group")) {
    const name = askGroupName(kind);
    if (name) { prefs.group = name; saveLibPrefs(); renderLibrary(kind); }
    return;
  }
  const btn = ev.target.closest("[data-group]");
  if (!btn) return;
  prefs.group = btn.getAttribute("data-group");
  saveLibPrefs();
  renderLibrary(kind);
  const list = $("lib-list");
  if (list) list.scrollTop = 0;
}

function askGroupName(kind) {
  const name = window.prompt(tr("lib.promptGroup"));
  if (name === null) return "";
  const g = name.trim();
  if (!g || g.startsWith("__")) return "";
  rememberGroup(kind, g);
  scheduleSave();
  return g;
}

function renameGroup(kind, from) {
  const name = window.prompt(tr("lib.promptRename", { name: from }), from);
  if (name === null) return;
  const to = name.trim();
  if (!to || to === from || to.startsWith("__")) return;
  libItems(kind).forEach((x) => { if (groupOf(x) === from) setItemGroup(x, to); });
  const key = LIB[kind].metaKey;
  state.data.meta ||= {};
  const list = (Array.isArray(state.data.meta[key]) ? state.data.meta[key] : []).map((g) => (g === from ? to : g));
  state.data.meta[key] = list.filter((g, i) => list.indexOf(g) === i);
  rememberGroup(kind, to);
  const prefs = libPrefs(kind);
  if (prefs.group === from) prefs.group = to;
  saveLibPrefs();
  scheduleSave();
  renderLibrary(kind);
  renderSelects();
}

function onLibListClick(kind, ev) {
  const find = (attr) => {
    const el = ev.target.closest(`[${attr}]`);
    return el ? libItems(kind).find((x) => x.id === el.getAttribute(attr)) : null;
  };
  const move = ev.target.closest("[data-move-item]");
  if (move) {
    ev.preventDefault();
    moveLibraryItem(kind, move.getAttribute("data-move-item"), Number(move.getAttribute("data-dir")));
    return;
  }
  const more = ev.target.closest("[data-more]");
  if (more) {
    const p = more.previousElementSibling;
    const open = p.classList.toggle("open");
    more.textContent = open ? tr("lib.less") : tr("lib.more");
    return;
  }
  let item;
  if ((item = find("data-fav"))) {
    if (item.favorite) delete item.favorite;
    else item.favorite = true;
    scheduleSave();
    renderLibrary(kind);
    renderSelects();
    return;
  }
  if ((item = find("data-apply"))) { applyTemplate(item.id); closeModal(); return; }
  if (ev.target.closest("[data-copy-char]")) {
    const btn = ev.target.closest("[data-copy-char]");
    const card = libItems(kind).find((x) => x.id === btn.getAttribute("data-copy-char"));
    if (card) copyCharacterTraits(card, btn);
    return;
  }
  if ((item = find("data-ins"))) { insertCharacter(item.id); closeModal(); return; }
  if ((item = find("data-edit"))) { if (kind === "templates") editTemplate(item); else editCharacter(item); return; }
  if ((item = find("data-arc"))) {
    toggleArchive(kind, item.id);
    renderLibrary(kind);
  }
}

function onLibListChange(kind, ev) {
  const sel = ev.target.closest("[data-group-for]");
  if (!sel) return;
  const item = libItems(kind).find((x) => x.id === sel.getAttribute("data-group-for"));
  if (!item) return;
  let g = sel.value;
  if (g === LIB_NEW_OPT) {
    g = askGroupName(kind);
    if (!g) { renderLibrary(kind); return; }
  }
  setItemGroup(item, g);
  if (g) rememberGroup(kind, g);
  scheduleSave();
  renderLibrary(kind);
  renderSelects();
}

function groupField(kind, item) {
  const groups = libGroups(kind);
  return `
    <label class="field"><span>${tr("field.group")}</span><input id="f-group" list="f-group-list" value="${esc(groupOf(item))}" placeholder="${esc(tr("lib.uncategorized"))}" />
      <datalist id="f-group-list">${groups.map((g) => `<option value="${esc(g)}"></option>`).join("")}</datalist></label>
    <label class="check field-fav"><input type="checkbox" id="f-fav" ${item.favorite ? "checked" : ""} /> ★ ${tr("field.favorite")}</label>`;
}

function readGroupField(kind, item) {
  const g = $("f-group") ? $("f-group").value.trim() : groupOf(item);
  setItemGroup(item, g.startsWith("__") ? "" : g);
  if (groupOf(item)) rememberGroup(kind, groupOf(item));
  if ($("f-fav") && $("f-fav").checked) item.favorite = true;
  else delete item.favorite;
}

function editTemplate(t) {
  openModal(`
    <h2>${tr("tpl.edit")}</h2>
    <div class="form-grid">
      <label class="field full"><span>${tr("field.name")}</span><input id="t-name" value="${esc(t.name)}" /></label>
      ${groupField("templates", t)}
      <label class="field full"><span>${tr("field.notes")}</span><textarea id="t-notes">${esc(t.notes || "")}</textarea></label>
      <label class="field full"><span>${tr("tpl.pos")}</span><textarea id="t-pos">${esc((t.positive || []).join(", "))}</textarea></label>
      <label class="field full"><span>${tr("tpl.neg")}</span><textarea id="t-neg">${esc((t.negative || []).join(", "))}</textarea></label>
    </div>
    <div class="modal-actions">
      <button type="button" class="btn ghost" id="t-cancel">${tr("common.cancel")}</button>
      <button type="button" class="btn primary" id="t-save">${tr("common.save")}</button>
    </div>
  `);
  $("t-cancel").addEventListener("click", () => openTemplateManager());
  $("t-save").addEventListener("click", () => {
    const split = (s) =>
      String(s)
        .split(/[,，]/)
        .map((x) => x.trim())
        .filter((x) => x.length);
    t.name = $("t-name").value;
    t.notes = $("t-notes").value;
    t.positive = split($("t-pos").value);
    t.negative = split($("t-neg").value);
    readGroupField("templates", t);
    t.updated = today();
    scheduleSave();
    openTemplateManager();
    renderSelects();
  });
}

function saveCurrentAsTemplate(group, fromLibrary) {
  const name = window.prompt(tr("prompt.tplName"));
  if (name === null) return;
  const trimmed = name.trim();
  if (!trimmed) return;
  const row = {
    id: uid("t_user"),
    name: trimmed,
    positive: state.positive.map((x) => x.tag),
    negative: state.negative.map((x) => x.tag),
    notes: "",
    source: "user",
    created: nowIso(),
    updated: today(),
    archived: false,
  };
  if (typeof group === "string" && group) { row.group = group; rememberGroup("templates", group); }
  state.data.templates.push(row);
  scheduleSave();
  renderSelects();
  window.alert(tr("alert.tplSaved"));
  if (fromLibrary === true) openTemplateManager();
}

function applyTemplate(id) {
  const t = (state.data.templates || []).find((x) => x.id === id);
  if (!t) return;
  const pos = (t.positive || []).map((tag) => String(tag || "").trim()).filter(Boolean);
  const neg = (t.negative || []).map((tag) => String(tag || "").trim()).filter(Boolean);
  if (!pos.length && !neg.length) return;
  const snap = {
    positive: clonePromptList(state.positive),
    negative: clonePromptList(state.negative),
  };
  const append = isTplAppend();
  beginPromptUndoHold();
  try {
    if (!append) {
      if (pos.length) state.positive = [];
      if (neg.length) state.negative = [];
    }
    pos.forEach((tag) => {
      const found = entryByTag(tag);
      addTo("positive", found || { tag, weight_hint: null }, { silent: true });
    });
    neg.forEach((tag) => {
      const found = entryByTag(tag);
      addTo("negative", found || { tag, weight_hint: null }, { silent: true });
    });
  } finally {
    endPromptUndoHold();
  }
  renderBuilder();
  const changed = JSON.stringify(clonePromptList(state.positive)) !== JSON.stringify(snap.positive)
    || JSON.stringify(clonePromptList(state.negative)) !== JSON.stringify(snap.negative);
  if (changed) armPromptUndo(snap, tr("status.appliedTpl"));
}

/* ---------- sequencer ---------- */
const SEQ_KEY = "prompt_studio_sequencer";
const SEQ_SAVE_DELAY = 1200;
let seqDrag = null;

function seqPrefs() {
  if (!state.seqPrefs) {
    let raw = {};
    try { raw = JSON.parse(localStorage.getItem(SEQ_KEY) || "{}") || {}; } catch (err) { raw = {}; }
    const split = Number(raw.split);
    state.seqPrefs = {
      lastId: typeof raw.lastId === "string" ? raw.lastId : "",
      autoCopy: !!raw.autoCopy,
      split: Number.isFinite(split) ? split : 0.34,
    };
  }
  return state.seqPrefs;
}

function saveSeqPrefs() {
  try { localStorage.setItem(SEQ_KEY, JSON.stringify(seqPrefs())); } catch (err) {}
}

function seqAll() {
  return ((state.data && state.data.sequences) || []).filter((s) => !s.archived);
}

function seqActive() {
  const list = seqAll();
  const id = seqPrefs().lastId;
  return list.find((s) => s.id === id) || list[0] || null;
}

function seqTemplateOf(item) {
  return (state.data.templates || []).find((t) => t.id === item.templateId) || null;
}

function seqOpen() {
  const m = $("modal");
  return !!m && m.classList.contains("modal-seq") && !$("modal-back").classList.contains("hidden");
}

/* Same result as Apply template in overwrite mode, but both lists are always cleared first. */
function loadTemplateIntoComposer(t) {
  const pos = (t.positive || []).map((tag) => String(tag || "").trim()).filter(Boolean);
  const neg = (t.negative || []).map((tag) => String(tag || "").trim()).filter(Boolean);
  const snap = {
    positive: clonePromptList(state.positive),
    negative: clonePromptList(state.negative),
  };
  beginPromptUndoHold();
  try {
    state.positive = [];
    state.negative = [];
    pos.forEach((tag) => {
      addTo("positive", entryByTag(tag) || { tag, weight_hint: null }, { silent: true });
    });
    neg.forEach((tag) => {
      addTo("negative", entryByTag(tag) || { tag, weight_hint: null }, { silent: true });
    });
  } finally {
    endPromptUndoHold();
  }
  renderBuilder();
  const same = JSON.stringify(clonePromptList(state.positive)) === JSON.stringify(snap.positive)
    && JSON.stringify(clonePromptList(state.negative)) === JSON.stringify(snap.negative);
  if (!same && (snap.positive.length || snap.negative.length)) armPromptUndo(snap, "");
}

function seqTarget(seq, dir) {
  if (!seq || !seq.items.length) return -1;
  if (seq.current < 0 && dir < 0) return -1;
  let next = seq.current + dir;
  while (next >= 0 && next < seq.items.length && !seqTemplateOf(seq.items[next])) next += dir;
  return next >= 0 && next < seq.items.length ? next : -1;
}

function seqStep(dir) {
  const seq = seqActive();
  const next = seqTarget(seq, dir);
  if (next >= 0) seqGo(seq, next);
}

function seqGo(seq, index) {
  const item = seq.items[index];
  const t = item && seqTemplateOf(item);
  if (!t) return;
  seq.current = index;
  loadTemplateIntoComposer(t);
  scheduleSave(SEQ_SAVE_DELAY);
  setStatus("ok", tr("status.seqAt", { n: index + 1, total: seq.items.length, name: t.name }));
  renderSequencer();
  if (seqPrefs().autoCopy && state.positive.length) copyText(formatPrompt(state.positive), $("seq-copy-pos"));
}

function seqMove(from, to, focusSel) {
  const seq = seqActive();
  if (!seq || from === to || to < 0 || to >= seq.items.length || from < 0 || from >= seq.items.length) return;
  const cur = seq.items[seq.current];
  const [it] = seq.items.splice(from, 1);
  seq.items.splice(to, 0, it);
  seq.current = cur ? seq.items.indexOf(cur) : -1;
  scheduleSave();
  renderSequencer();
  if (focusSel) {
    const el = document.querySelector(focusSel.replace("%i", String(to)));
    if (el) el.focus();
  }
}

function seqRemoveAt(i) {
  const seq = seqActive();
  if (!seq || i < 0 || i >= seq.items.length) return;
  const cur = seq.items[seq.current];
  const removed = seq.items[i];
  seq.items.splice(i, 1);
  // Removing the current item keeps the position just before it, so Next lands on what took its place.
  seq.current = cur === removed ? i - 1 : (cur ? seq.items.indexOf(cur) : -1);
  scheduleSave();
  renderSequencer();
}

function seqAddTemplate(templateId) {
  const seq = seqActive();
  if (!seq || !templateId) return;
  seq.items.push({ templateId });
  scheduleSave();
  renderSequencer();
  const box = $("seq-items");
  if (box) box.scrollTop = box.scrollHeight;
}

function seqAddGroup(groupKey) {
  const seq = seqActive();
  if (!seq || !groupKey) return;
  const all = (state.data.templates || []).filter((t) => !t.archived);
  const rows = groupKey === LIB_NONE ? all.filter((t) => !groupOf(t)) : all.filter((t) => groupOf(t) === groupKey);
  const have = new Set(seq.items.map((it) => it.templateId));
  const add = libSorted("templates", rows).filter((t) => !have.has(t.id));
  if (!add.length) {
    setStatus("ok", tr("status.seqAddedNone"));
    return;
  }
  add.forEach((t) => seq.items.push({ templateId: t.id }));
  scheduleSave();
  renderSequencer();
  setStatus("ok", tr("status.seqAdded", { n: add.length }));
}

function seqDefaultName() {
  return tr("seq.defaultName", { n: ((state.data && state.data.sequences) || []).length + 1 });
}

function seqClearDropMarks() {
  document.querySelectorAll(".seq-item.drop-before, .seq-item.drop-after").forEach((el) => {
    el.classList.remove("drop-before", "drop-after");
  });
}

function seqDropIndex(y) {
  const rows = Array.from(document.querySelectorAll("#seq-items .seq-item"));
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i].getBoundingClientRect();
    if (y < r.top + r.height / 2) return i;
  }
  return rows.length;
}

function onSeqDragMove(ev) {
  if (!seqDrag) return;
  if (!seqDrag.moved) {
    if (Math.abs(ev.clientY - seqDrag.startY) < 4) return;
    seqDrag.moved = true;
    document.body.classList.add("lib-dragging");
    const src = document.querySelector(`#seq-items .seq-item[data-i="${seqDrag.from}"]`);
    if (src) src.classList.add("is-dragging");
  }
  ev.preventDefault();
  const rows = Array.from(document.querySelectorAll("#seq-items .seq-item"));
  if (!rows.length) return;
  const idx = seqDropIndex(ev.clientY);
  seqDrag.to = idx;
  seqClearDropMarks();
  if (idx < rows.length) rows[idx].classList.add("drop-before");
  else rows[rows.length - 1].classList.add("drop-after");
}

function onSeqDragUp() {
  document.removeEventListener("pointermove", onSeqDragMove, true);
  document.removeEventListener("pointerup", onSeqDragUp, true);
  document.removeEventListener("pointercancel", onSeqDragUp, true);
  document.body.classList.remove("lib-dragging");
  seqClearDropMarks();
  const d = seqDrag;
  seqDrag = null;
  document.querySelectorAll(".seq-item.is-dragging").forEach((el) => el.classList.remove("is-dragging"));
  if (!d || !d.moved || d.to == null) return;
  let to = d.to;
  if (to > d.from) to -= 1;
  seqMove(d.from, to);
}

function renderSequencer() {
  if (!seqOpen()) return;
  const list = seqAll();
  const seq = seqActive();
  if (seq) seqPrefs().lastId = seq.id;
  $("seq-select").innerHTML = list
    .map((s, i) => `<option value="${esc(s.id)}"${seq && s.id === seq.id ? " selected" : ""}>${esc(s.name || tr("seq.defaultName", { n: i + 1 }))} (${s.items.length})</option>`)
    .join("");
  $("seq-select").disabled = !list.length;
  $("seq-rename").disabled = !seq;
  $("seq-remove").disabled = !seq;
  $("seq-none").hidden = !!seq;
  $("seq-main").hidden = !seq;
  ["seq-add-tpl", "seq-add-btn", "seq-add-group", "seq-add-group-btn"].forEach((id) => {
    if ($(id)) $(id).disabled = !seq;
  });
  if (!seq) {
    $("seq-items").innerHTML = "";
    applySeqSplit();
    return;
  }

  const total = seq.items.length;
  const cur = seq.current;
  const curItem = cur >= 0 ? seq.items[cur] : null;
  const tpl = curItem ? seqTemplateOf(curItem) : null;
  $("seq-count").textContent = cur >= 0 ? tr("seq.count", { n: cur + 1, total }) : tr("seq.countNone", { total });
  $("seq-name").textContent = curItem ? (tpl ? tpl.name : tr("seq.missing")) : "";
  $("seq-notes").textContent = tpl && tpl.notes ? tpl.notes : "";
  $("seq-notes").hidden = !(tpl && tpl.notes);
  $("seq-prev").disabled = seqTarget(seq, -1) < 0;
  $("seq-next").disabled = seqTarget(seq, 1) < 0;
  $("seq-reload").disabled = !tpl;
  $("seq-pos-view").value = formatPrompt(state.positive);
  $("seq-neg-view").value = formatPrompt(state.negative);
  $("seq-copy-pos").disabled = !state.positive.length;
  $("seq-copy-neg").disabled = !state.negative.length;
  $("seq-autocopy").checked = !!seqPrefs().autoCopy;

  const tplSel = $("seq-add-tpl");
  const keepTpl = tplSel.value;
  const tpls = (state.data.templates || []).filter((x) => !x.archived);
  tplSel.innerHTML = `<option value="">${tr("builder.selectTpl")}</option>` + libOptionGroups("templates", tpls, (x) => esc(x.name));
  tplSel.value = keepTpl;
  if (tplSel.value !== keepTpl) tplSel.value = "";

  const grpSel = $("seq-add-group");
  const keepGrp = grpSel.value;
  const groups = libGroups("templates").filter((g) => tpls.some((x) => groupOf(x) === g));
  grpSel.innerHTML = `<option value="">${tr("seq.groupPlaceholder")}</option>`
    + groups.map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join("")
    + (tpls.some((x) => !groupOf(x)) ? `<option value="${LIB_NONE}">${esc(tr("lib.uncategorized"))}</option>` : "");
  grpSel.value = keepGrp;
  if (grpSel.value !== keepGrp) grpSel.value = "";

  const box = $("seq-items");
  box.innerHTML = total
    ? seq.items.map((it, i) => {
      const t = seqTemplateOf(it);
      const cls = ["seq-item", i === cur ? "is-current" : "", it.done ? "is-done" : "", t ? "" : "is-missing"].filter(Boolean).join(" ");
      const grp = t ? groupOf(t) : "";
      return `<div class="${cls}" data-i="${i}">
        <button type="button" class="icon-btn lib-drag" data-seq-drag="${i}" title="${esc(tr("lib.dragItem"))}" aria-label="${esc(tr("lib.dragItem"))}">☰</button>
        <input type="checkbox" class="seq-done" data-seq-done="${i}"${it.done ? " checked" : ""} title="${esc(tr("seq.done"))}" aria-label="${esc(tr("seq.done"))}" />
        <span class="seq-idx">${i + 1}</span>
        <div class="seq-item-main">
          <button type="button" class="seq-item-name" data-seq-go="${i}" title="${esc(tr("seq.jump"))}">${esc(t ? t.name : tr("seq.missing"))}</button>
          ${grp ? `<span class="seq-item-group">${esc(grp)}</span>` : ""}
        </div>
        <button type="button" class="icon-btn lib-move" data-seq-up="${i}" title="${esc(tr("lib.moveUp"))}" aria-label="${esc(tr("lib.moveUp"))}"${i === 0 ? " disabled" : ""}>▲</button>
        <button type="button" class="icon-btn lib-move" data-seq-down="${i}" title="${esc(tr("lib.moveDown"))}" aria-label="${esc(tr("lib.moveDown"))}"${i === total - 1 ? " disabled" : ""}>▼</button>
        <button type="button" class="icon-btn" data-seq-del="${i}" title="${esc(tr("seq.removeItem"))}" aria-label="${esc(tr("seq.removeItem"))}">✕</button>
      </div>`;
    }).join("")
    : `<p class="muted">${esc(tr("seq.empty"))}</p>`;
  const curRow = box.querySelector(".seq-item.is-current");
  if (curRow) {
    const br = box.getBoundingClientRect();
    const rr = curRow.getBoundingClientRect();
    if (rr.top < br.top || rr.bottom > br.bottom) curRow.scrollIntoView({ block: "nearest" });
  }
  applySeqSplit();
}

const SEQ_SPLIT_MIN = 220;
const SEQ_SPLIT_MIN_RIGHT = 360;

function seqSplitRatio() {
  const r = Number(seqPrefs().split);
  return Number.isFinite(r) ? Math.min(0.55, Math.max(0.18, r)) : 0.34;
}

function applySeqSplit() {
  const main = $("seq-layout");
  const left = $("seq-left");
  const split = $("seq-split");
  if (!main || !left || !split) return;
  const total = main.clientWidth;
  const raw = Math.round(total * seqSplitRatio());
  const size = Math.max(SEQ_SPLIT_MIN, Math.min(raw, Math.max(SEQ_SPLIT_MIN, total - SEQ_SPLIT_MIN_RIGHT)));
  left.style.flexBasis = size + "px";
  left.style.width = size + "px";
  split.setAttribute("aria-valuenow", String(Math.round((size / Math.max(total, 1)) * 100)));
  split.setAttribute("aria-valuemin", "18");
  split.setAttribute("aria-valuemax", "55");
}

function initSeqSplit() {
  const split = $("seq-split");
  const main = $("seq-layout");
  if (!split || !main) return;
  applySeqSplit();
  const onMove = (ev) => {
    const pt = ev.touches && ev.touches[0] ? ev.touches[0] : ev;
    const r = main.getBoundingClientRect();
    seqPrefs().split = Math.min(0.55, Math.max(0.18, (pt.clientX - r.left) / Math.max(r.width, 1)));
    applySeqSplit();
  };
  const onUp = () => {
    document.body.classList.remove("seq-splitting");
    document.removeEventListener("pointermove", onMove, true);
    document.removeEventListener("pointerup", onUp, true);
    document.removeEventListener("pointercancel", onUp, true);
    saveSeqPrefs();
  };
  split.addEventListener("pointerdown", (ev) => {
    if (ev.button != null && ev.button !== 0) return;
    ev.preventDefault();
    document.body.classList.add("seq-splitting");
    document.addEventListener("pointermove", onMove, true);
    document.addEventListener("pointerup", onUp, true);
    document.addEventListener("pointercancel", onUp, true);
  });
  split.addEventListener("keydown", (ev) => {
    const step = ev.shiftKey ? 0.05 : 0.02;
    let r = seqSplitRatio();
    if (ev.key === "ArrowLeft" || ev.key === "ArrowUp") r -= step;
    else if (ev.key === "ArrowRight" || ev.key === "ArrowDown") r += step;
    else return;
    ev.preventDefault();
    seqPrefs().split = Math.min(0.55, Math.max(0.18, r));
    applySeqSplit();
    saveSeqPrefs();
  });
}

function seqCopyIcon(id, kind, labelKey) {
  const cls = kind === "neg" ? "icon-btn neg copy-btn" : "icon-btn pos copy-btn";
  return `<button type="button" class="${cls}" id="${id}" title="${esc(tr(labelKey))}" aria-label="${esc(tr(labelKey))}">
    <svg class="icon-clipboard" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="4.5" y="3.5" width="8" height="11" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3"/><rect x="6" y="1.5" width="5" height="3" rx="0.8" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>
    <svg class="icon-check" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-6.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
  </button>`;
}

function openSequencer() {
  if (!state.data) return;
  openModal(`
    <h2>${tr("btn.seq")}</h2>
    <p class="helper seq-helper">${tr("seq.helper")} ${tr("seq.shortcuts")}</p>
    <div class="seq-layout" id="seq-layout">
      <div class="seq-left" id="seq-left">
        <div class="seq-add">
          <select id="seq-add-tpl" aria-label="${esc(tr("seq.addTpl"))}"></select>
          <button type="button" class="btn" id="seq-add-btn">${tr("seq.addTpl")}</button>
        </div>
        <div class="seq-add">
          <select id="seq-add-group" aria-label="${esc(tr("seq.addGroup"))}"></select>
          <button type="button" class="btn" id="seq-add-group-btn">${tr("seq.addGroup")}</button>
        </div>
        <div class="seq-items" id="seq-items"></div>
      </div>
      <div class="lib-split seq-split" id="seq-split" role="separator" aria-orientation="vertical" aria-label="${esc(tr("lib.split"))}" tabindex="0"></div>
      <div class="seq-right" id="seq-right">
        <div class="seq-top">
          <select id="seq-select" aria-label="${esc(tr("btn.seq"))}"></select>
          <button type="button" class="btn" id="seq-new">${tr("seq.new")}</button>
          <button type="button" class="btn" id="seq-rename">${tr("common.rename")}</button>
          <button type="button" class="btn danger" id="seq-remove">${tr("seq.remove")}</button>
        </div>
        <p class="muted seq-none" id="seq-none" hidden>${tr("seq.none")}</p>
        <div class="seq-main" id="seq-main">
          <div class="seq-player">
            <div class="seq-nav">
              <button type="button" class="btn" id="seq-prev">◀ ${tr("seq.prev")}</button>
              <div class="seq-pos">
                <span class="seq-count" id="seq-count"></span>
                <strong class="seq-name" id="seq-name"></strong>
              </div>
              <button type="button" class="btn primary" id="seq-next">${tr("seq.next")} ▶</button>
            </div>
            <p class="seq-notes" id="seq-notes" hidden></p>
            <div class="seq-tools">
              <button type="button" class="btn ghost" id="seq-reload">${tr("seq.reload")}</button>
              <label class="toggle"><input type="checkbox" id="seq-autocopy" /> ${tr("seq.autoCopy")}</label>
            </div>
            <div class="seq-views">
              <div class="seq-view seq-view-pos">
                <header>
                  <h3 style="color: var(--pos)">${tr("builder.pos")}</h3>
                  ${seqCopyIcon("seq-copy-pos", "pos", "btn.copyPos")}
                </header>
                <textarea id="seq-pos-view" readonly aria-label="${esc(tr("builder.posPreview"))}" title="${esc(tr("builder.posPreview"))}"></textarea>
              </div>
              <div class="seq-view seq-view-neg">
                <header>
                  <h3 style="color: var(--neg)">${tr("builder.neg")}</h3>
                  ${seqCopyIcon("seq-copy-neg", "neg", "btn.copyNeg")}
                </header>
                <textarea id="seq-neg-view" readonly aria-label="${esc(tr("builder.negPreview"))}" title="${esc(tr("builder.negPreview"))}"></textarea>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
    <div class="modal-actions">
      <button type="button" class="btn primary" id="seq-close">${tr("common.close")}</button>
    </div>
  `);
  $("modal").classList.add("modal-seq");

  $("seq-select").addEventListener("change", () => {
    seqPrefs().lastId = $("seq-select").value;
    saveSeqPrefs();
    renderSequencer();
  });
  $("seq-new").addEventListener("click", () => {
    const name = window.prompt(tr("seq.promptName"), seqDefaultName());
    if (name === null) return;
    const row = {
      id: uid("seq_user"),
      name: name.trim() || seqDefaultName(),
      items: [],
      created: nowIso(),
      updated: today(),
      source: "user",
      archived: false,
    };
    state.data.sequences.push(row);
    seqPrefs().lastId = row.id;
    saveSeqPrefs();
    scheduleSave();
    renderSequencer();
  });
  $("seq-rename").addEventListener("click", () => {
    const seq = seqActive();
    if (!seq) return;
    const name = window.prompt(tr("seq.promptName"), seq.name || "");
    if (name === null || !name.trim()) return;
    seq.name = name.trim();
    seq.updated = today();
    scheduleSave();
    renderSequencer();
  });
  $("seq-remove").addEventListener("click", () => {
    const seq = seqActive();
    if (!seq) return;
    if (!window.confirm(tr("seq.removeConfirm", { name: seq.name || "" }))) return;
    seq.archived = true;
    seq.updated = today();
    if (seqPrefs().lastId === seq.id) seqPrefs().lastId = "";
    saveSeqPrefs();
    scheduleSave();
    renderSequencer();
  });
  $("seq-prev").addEventListener("click", () => seqStep(-1));
  $("seq-next").addEventListener("click", () => seqStep(1));
  $("seq-reload").addEventListener("click", () => {
    const seq = seqActive();
    if (seq && seq.current >= 0) seqGo(seq, seq.current);
  });
  $("seq-copy-pos").addEventListener("click", () => copyText(formatPrompt(state.positive), $("seq-copy-pos")));
  $("seq-copy-neg").addEventListener("click", () => copyText(formatPrompt(state.negative), $("seq-copy-neg")));
  $("seq-autocopy").addEventListener("change", () => {
    seqPrefs().autoCopy = $("seq-autocopy").checked;
    saveSeqPrefs();
  });
  $("seq-add-btn").addEventListener("click", () => {
    const id = $("seq-add-tpl").value;
    if (!id) return;
    seqAddTemplate(id);
  });
  $("seq-add-group-btn").addEventListener("click", () => seqAddGroup($("seq-add-group").value));
  $("seq-close").addEventListener("click", closeModal);
  const box = $("seq-items");
  box.addEventListener("click", (ev) => {
    const hit = ev.target.closest("[data-seq-go],[data-seq-up],[data-seq-down],[data-seq-del]");
    if (!hit) return;
    const seq = seqActive();
    if (!seq) return;
    if (hit.hasAttribute("data-seq-go")) seqGo(seq, Number(hit.getAttribute("data-seq-go")));
    else if (hit.hasAttribute("data-seq-up")) {
      const i = Number(hit.getAttribute("data-seq-up"));
      seqMove(i, i - 1, '#seq-items [data-seq-up="%i"]');
    } else if (hit.hasAttribute("data-seq-down")) {
      const i = Number(hit.getAttribute("data-seq-down"));
      seqMove(i, i + 1, '#seq-items [data-seq-down="%i"]');
    } else if (hit.hasAttribute("data-seq-del")) seqRemoveAt(Number(hit.getAttribute("data-seq-del")));
  });
  box.addEventListener("change", (ev) => {
    const cb = ev.target.closest("[data-seq-done]");
    const seq = seqActive();
    if (!cb || !seq) return;
    const it = seq.items[Number(cb.getAttribute("data-seq-done"))];
    if (!it) return;
    if (cb.checked) it.done = true;
    else delete it.done;
    scheduleSave(SEQ_SAVE_DELAY);
    renderSequencer();
  });
  box.addEventListener("pointerdown", (ev) => {
    if (ev.button != null && ev.button !== 0) return;
    const handle = ev.target.closest("[data-seq-drag]");
    if (!handle) return;
    ev.preventDefault();
    seqDrag = { from: Number(handle.getAttribute("data-seq-drag")), startY: ev.clientY, moved: false, to: null };
    document.addEventListener("pointermove", onSeqDragMove, true);
    document.addEventListener("pointerup", onSeqDragUp, true);
    document.addEventListener("pointercancel", onSeqDragUp, true);
  });
  initSeqSplit();
  renderSequencer();
  const next = $("seq-next");
  if (next && !next.disabled) next.focus();
}

function openCharacterManager(focusId) { openLibrary("characters", focusId); }

function newCharacter(group) {
  const c = {
    id: uid("c_user"),
    name: "",
    age: 19,
    lora_trigger: "",
    traits: ["19-year-old adult woman", "mature body", "adult proportions"],
    notes: "",
    source: "user",
    updated: today(),
    archived: false,
    _new: true,
  };
  if (group) c.group = group;
  return c;
}

function editCharacter(c) {
  openModal(`
    <h2>${c._new ? tr("char.new") : tr("char.edit")}</h2>
    <div class="form-grid">
      <label class="field"><span>${tr("field.name")}</span><input id="c-name" value="${esc(c.name)}" /></label>
      <label class="field"><span>${tr("char.age")}</span><input id="c-age" type="number" value="${esc(c.age ?? 19)}" /></label>
      ${groupField("characters", c)}
      <label class="field full"><span>${tr("char.lora")}</span><input id="c-lora" value="${esc(c.lora_trigger || "")}" /></label>
      <label class="field full"><span>${tr("char.traits")}</span><textarea id="c-traits">${esc((c.traits || []).join(", "))}</textarea></label>
      <label class="field full"><span>${tr("field.remarks")}</span><textarea id="c-notes">${esc(c.notes || "")}</textarea></label>
    </div>
    <div class="modal-actions">
      <button type="button" class="btn ghost" id="c-cancel">${tr("common.cancel")}</button>
      <button type="button" class="btn primary" id="c-save">${tr("common.save")}</button>
    </div>
  `);
  $("c-cancel").addEventListener("click", openCharacterManager);
  $("c-save").addEventListener("click", () => {
    const split = (s) =>
      String(s)
        .split(/[,，]/)
        .map((x) => x.trim())
        .filter((x) => x.length);
    const row = c._new ? { ...c } : (state.data.characters || []).find((x) => x.id === c.id);
    if (!row) return;
    row.name = $("c-name").value;
    const age = Number($("c-age").value);
    row.age = Number.isFinite(age) ? age : 19;
    row.lora_trigger = $("c-lora").value;
    row.traits = split($("c-traits").value);
    row.notes = $("c-notes").value;
    readGroupField("characters", row);
    row.updated = today();
    delete row._new;
    if (c._new) {
      row.source = "user";
      row.created = nowIso();
      state.data.characters.push(row);
    }
    scheduleSave();
    openCharacterManager();
    renderSelects();
  });
}

function characterFeatureTags(c) {
  if (!c) return [];
  const pos = [];
  if (c.lora_trigger && String(c.lora_trigger).trim()) pos.push(String(c.lora_trigger).trim());
  const age = c.age ?? 19;
  const ageTag = `${age}-year-old adult woman`;
  pos.push(ageTag);
  (c.traits || []).forEach((t) => {
    const tag = String(t || "").trim();
    if (tag && tag !== ageTag) pos.push(tag);
  });
  return pos;
}

function characterFeatureText(c) {
  return characterFeatureTags(c).join(", ");
}

function copyCharacterTraits(c, btn) {
  copyText(characterFeatureText(c), btn);
}

function insertCharacter(id) {
  const c = (state.data.characters || []).find((x) => x.id === id);
  if (!c) return;
  const pos = characterFeatureTags(c);
  // optional negative tags on the card (array or comma-separated text)
  const rawNeg = c.negative;
  const neg = (Array.isArray(rawNeg) ? rawNeg : String(rawNeg || "").split(/[,，]/))
    .map((s) => String(s).trim())
    .filter(Boolean);
  // append after the existing prompt, skipping tags that are already present
  const appendUnique = (which, tags) => {
    const list = state[which];
    const seen = new Set(list.map((x) => x.tag.toLowerCase()));
    tags.forEach((tag) => {
      const k = tag.toLowerCase();
      if (!tag || seen.has(k)) return;
      seen.add(k);
      const found = entryByTag(tag);
      list.push({ tag, weight: found ? (found.weight_hint ?? null) : null });
    });
  };
  appendUnique("positive", pos);
  appendUnique("negative", neg);
  renderBuilder();
}

/* ---------- modal / clipboard / import-export ---------- */
let modalPrevFocus = null;

function openModal(html) {
  hideMenus();
  modalPrevFocus = document.activeElement;
  $("modal").classList.remove("modal-lib");
  $("modal").classList.remove("modal-seq");
  $("modal").removeAttribute("data-lib");
  $("modal").innerHTML = html;
  const modal = $("modal");
  const heading = modal.querySelector("h2");
  const actions = modal.querySelector(".modal-actions");
  const body = document.createElement("div");
  body.className = "modal-body";
  Array.from(modal.childNodes).forEach((n) => {
    if (n !== heading && n !== actions) body.appendChild(n);
  });
  if (heading) modal.insertBefore(body, heading.nextSibling);
  else modal.insertBefore(body, modal.firstChild);
  if (actions) modal.appendChild(actions);
  $("modal-back").classList.remove("hidden");
  if (heading) {
    heading.id = "modal-title";
    $("modal-back").setAttribute("aria-labelledby", "modal-title");
  }
  const focusable = $("modal").querySelector("input:not([disabled]), select, textarea, button, [tabindex]:not([tabindex='-1'])");
  if (focusable) {
    try { focusable.focus(); } catch (err) {}
  }
}

function closeModal() {
  $("modal-back").classList.add("hidden");
  $("modal").classList.remove("modal-lib");
  $("modal").classList.remove("modal-seq");
  $("modal").removeAttribute("data-lib");
  $("modal").innerHTML = "";
  const prev = modalPrevFocus;
  modalPrevFocus = null;
  if (prev && typeof prev.focus === "function") {
    try { prev.focus(); } catch (err) {}
  }
}

function modalFocusables() {
  return Array.from($("modal").querySelectorAll("a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex='-1'])"))
    .filter((el) => el.offsetParent !== null);
}

const copyFlashTimers = new WeakMap();

function flashCopied(btn) {
  if (!btn) return;
  const prev = copyFlashTimers.get(btn);
  if (prev) clearTimeout(prev);
  btn.classList.add("is-copied");
  const timer = setTimeout(() => {
    btn.classList.remove("is-copied");
    copyFlashTimers.delete(btn);
  }, 1500);
  copyFlashTimers.set(btn, timer);
}

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text || "");
    setStatus("ok", tr("status.copied"));
    flashCopied(btn);
  } catch {
    window.prompt(tr("copy.manual"), text || "");
  }
}

async function importJsonFile(file) {
  const text = await file.text();
  let incoming;
  try {
    incoming = JSON.parse(text);
  } catch (err) {
    window.alert(tr("import.invalidJson", { msg: err.message }));
    return;
  }
  if (!window.confirm(tr("import.confirm"))) return;
  try {
    let out;
    if (isDesktopBridge()) {
      out = await desktopInvoke("import_dictionary", { doc: incoming });
      if (!out || !out.ok) throw new Error((out && out.error) || tr("import.failed"));
    } else {
      const res = await apiFetch("/api/import", {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(incoming),
      });
      if (res.status === 401) throw new Error(tr("err.unauthorized"));
      out = await res.json();
      if (!res.ok || !out.ok) throw new Error(out.error || tr("import.failed"));
    }
    await loadData();
    state.selectedId = null;
    renderAll();
    setStatus("ok", tr("import.done"));
  } catch (err) {
    window.alert(tr("import.failedMsg", { msg: err.message }));
  }
}

/* ---------- header menus ---------- */
function hideMenus(except) {
  document.querySelectorAll(".menu-pop").forEach((pop) => {
    if (pop === except) return;
    pop.hidden = true;
    const menu = pop.closest(".menu");
    if (menu) menu.classList.remove("open");
    const btn = menu && menu.querySelector("[aria-expanded]");
    if (btn) btn.setAttribute("aria-expanded", "false");
  });
}

function toggleMenu(btn, pop) {
  const open = pop.hidden;
  hideMenus(open ? pop : null);
  if (open) {
    pop.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    if (btn.parentElement) btn.parentElement.classList.add("open");
  }
}

function bindMenu(btnId, popId) {
  const btn = $(btnId);
  const pop = $(popId);
  if (!btn || !pop) return;
  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    ev.preventDefault();
    toggleMenu(btn, pop);
  });
  pop.addEventListener("click", (ev) => ev.stopPropagation());
}

function isTypingTarget(el) {
  if (!el) return false;
  const tag = (el.tagName || "").toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  return !!el.isContentEditable;
}

/* ---------- events ---------- */

const PROMPT_CLEAR_UNDO_MS = 8000;
const TPL_APPEND_KEY = "prompt_studio_tpl_append";
let promptClearUndo = null;
let promptUndoHold = false;

function clonePromptList(list) {
  return (list || []).map((item) => ({ tag: item.tag, weight: item.weight ?? null }));
}

function beginPromptUndoHold() { promptUndoHold = true; }
function endPromptUndoHold() { promptUndoHold = false; }

function notePromptMutation() {
  if (promptUndoHold) return;
  dismissPromptClearUndo();
}

function loadTplAppendPref() {
  try {
    const v = localStorage.getItem(TPL_APPEND_KEY);
    if (v === "0" || v === "false") return false;
    if (v === "1" || v === "true") return true;
  } catch (err) {}
  return true;
}

function saveTplAppendPref(on) {
  try { localStorage.setItem(TPL_APPEND_KEY, on ? "1" : "0"); } catch (err) {}
}

function isTplAppend() {
  const el = $("tpl-append");
  return el ? !!el.checked : loadTplAppendPref();
}

function initTplAppendPref() {
  const el = $("tpl-append");
  if (!el) return;
  el.checked = loadTplAppendPref();
  el.addEventListener("change", () => saveTplAppendPref(el.checked));
}

function dismissPromptClearUndo() {
  if (promptClearUndo && promptClearUndo.timer) clearTimeout(promptClearUndo.timer);
  promptClearUndo = null;
  const btn = $("btn-undo-clear");
  if (btn) btn.hidden = true;
}

function armPromptUndo(snap, statusText) {
  dismissPromptClearUndo();
  const undoBtn = $("btn-undo-clear");
  if (undoBtn) undoBtn.hidden = false;
  if (statusText) setStatus("ok", statusText);
  const timer = setTimeout(() => {
    if (promptClearUndo && promptClearUndo.timer === timer) dismissPromptClearUndo();
  }, PROMPT_CLEAR_UNDO_MS);
  promptClearUndo = { positive: snap.positive, negative: snap.negative, timer };
}

function clearAllPrompts() {
  if (state.positive.length === 0 && state.negative.length === 0) return;
  const snap = {
    positive: clonePromptList(state.positive),
    negative: clonePromptList(state.negative),
  };
  beginPromptUndoHold();
  try {
    state.positive = [];
    state.negative = [];
    renderBuilder();
  } finally {
    endPromptUndoHold();
  }
  armPromptUndo(snap, tr("status.clearedAll"));
}

function undoClearAllPrompts() {
  if (!promptClearUndo) return;
  const positive = promptClearUndo.positive;
  const negative = promptClearUndo.negative;
  dismissPromptClearUndo();
  state.positive = positive;
  state.negative = negative;
  renderBuilder();
  setStatus("ok", tr("status.undoCleared"));
}

function bindEvents() {
  const search = $("search");
  search.addEventListener("input", () => {
    state.q = search.value;
    state.typeaheadIndex = 0;
    updateTypeahead();
    renderList();
  });
  search.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      if (!state.typeaheadItems.length) updateTypeahead();
      const cur = state.typeaheadIndex < 0 ? -1 : state.typeaheadIndex;
      highlightTypeahead(cur + 1);
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      if (!state.typeaheadItems.length) updateTypeahead();
      const cur = state.typeaheadIndex < 0 ? 0 : state.typeaheadIndex;
      highlightTypeahead(cur - 1);
    } else if (ev.key === "Home" && state.typeaheadItems.length) {
      ev.preventDefault();
      highlightTypeahead(0);
    } else if (ev.key === "End" && state.typeaheadItems.length) {
      ev.preventDefault();
      highlightTypeahead(state.typeaheadItems.length - 1);
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      if (state.typeaheadItems.length) {
        const i = state.typeaheadIndex < 0 ? 0 : state.typeaheadIndex;
        const e = state.typeaheadItems[i];
        pickTypeahead(i);
        if (ev.shiftKey) addTo("negative", e);
        else addTo("positive", e);
      }
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      closeTypeahead();
      state.typeaheadIndex = -1;
    }
  });
  search.addEventListener("blur", () => {
    setTimeout(() => {
      closeTypeahead();
    }, 150);
  });
  bindMenu("btn-manage", "pop-manage");
  bindMenu("btn-data", "pop-data");
  bindMenu("btn-settings", "pop-settings");
  document.addEventListener("click", () => hideMenus());
  const catbar = $("catbar");
  if (catbar) catbar.addEventListener("scroll", updateCatbarFade, { passive: true });
  window.addEventListener("resize", updateCatbarFade);

  $("show-archived").addEventListener("change", (ev) => {
    state.showArchived = ev.target.checked;
    renderAll();
  });
  $("btn-add-entry").addEventListener("click", () => openEntryEditor(null));
  $("btn-cats").addEventListener("click", () => { hideMenus(); openCategoryManager(); });
  $("btn-chars").addEventListener("click", () => { hideMenus(); openCharacterManager(); });
  $("btn-tpls").addEventListener("click", () => { hideMenus(); openTemplateManager(); });
  $("btn-seq").addEventListener("click", () => { hideMenus(); openSequencer(); });
  $("btn-manage-char").addEventListener("click", () => openCharacterManager($("char-select").value));
  $("btn-manage-tpl").addEventListener("click", () => openTemplateManager($("tpl-select").value));
  $("btn-export").addEventListener("click", async () => {
    hideMenus();
    if (isDesktopBridge()) {
      try {
        const text = await desktopInvoke("export_dictionary_text");
        const blob = new Blob([text], { type: "application/json; charset=utf-8" });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = "dictionary_export.json";
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
        setStatus("ok", tr("export.done"));
      } catch (err) {
        window.alert(tr("export.failed", { msg: err }));
      }
      return;
    }
    // fetch, not a plain link: a navigation cannot carry the Authorization header.
    try {
      const res = await apiFetch("/api/export");
      if (res.status === 401) throw new Error(tr("err.unauthorized"));
      if (!res.ok) throw new Error("HTTP " + res.status);
      const blob = await res.blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "dictionary_export.json";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      setStatus("ok", tr("export.done"));
    } catch (err) {
      window.alert(tr("export.failed", { msg: err.message || err }));
    }
  });
  $("btn-import").addEventListener("click", () => { hideMenus(); $("import-file").click(); });
  $("import-file").addEventListener("change", (ev) => {
    const file = ev.target.files && ev.target.files[0];
    ev.target.value = "";
    if (file) importJsonFile(file);
  });
  $("btn-insert-char").addEventListener("click", () => {
    const id = $("char-select").value;
    if (id) insertCharacter(id);
  });
  $("btn-apply-tpl").addEventListener("click", () => {
    const id = $("tpl-select").value;
    if (id) applyTemplate(id);
  });
  $("btn-copy-pos").addEventListener("click", () => copyText(formatPrompt(state.positive), $("btn-copy-pos")));
  $("btn-copy-neg").addEventListener("click", () => copyText(formatPrompt(state.negative), $("btn-copy-neg")));
  $("btn-copy-both").addEventListener("click", () => {
    const pos = formatPrompt(state.positive);
    const neg = formatPrompt(state.negative);
    copyText(`${tr("copy.posLabel")}\n${pos}\n\n${tr("copy.negLabel")}\n${neg}`, $("btn-copy-both"));
  });
  $("btn-clear-pos").addEventListener("click", () => {
    state.positive = [];
    notePromptMutation();
    renderBuilder();
  });
  $("btn-clear-neg").addEventListener("click", () => {
    state.negative = [];
    notePromptMutation();
    renderBuilder();
  });
  $("btn-clear-all").addEventListener("click", clearAllPrompts);
  $("btn-undo-clear").addEventListener("click", undoClearAllPrompts);
  window.addEventListener("keydown", (ev) => {
    const z = ev.key === "z" || ev.key === "Z";
    if (!z || !(ev.ctrlKey || ev.metaKey) || ev.shiftKey || ev.altKey) return;
    if (!promptClearUndo) return;
    ev.preventDefault();
    undoClearAllPrompts();
  });
  $("btn-save-tpl").addEventListener("click", saveCurrentAsTemplate);
  $("btn-open-seq").addEventListener("click", () => openSequencer());

  // Text boxes and chips stay in two-way sync: typing updates the chips live, chip edits rewrite the text.
  const syncTimers = {};
  [["pos-preview", "positive"], ["neg-preview", "negative"]].forEach(([id, which]) => {
    const ta = $(id);
    ta.addEventListener("input", () => {
      clearTimeout(syncTimers[id]);
      syncTimers[id] = setTimeout(() => {
        state[which] = parsePreview(ta.value);
        notePromptMutation();
        renderBuilder({ keepText: id });
      }, 150);
    });
    ta.addEventListener("change", () => {
      clearTimeout(syncTimers[id]);
      state[which] = parsePreview(ta.value);
      notePromptMutation();
      renderBuilder();
    });
  });
  $("entry-list").addEventListener("click", (ev) => {
    const row = ev.target.closest ? ev.target.closest(".entry-item") : null;
    if (!row) return;
    const e = entryById(row.getAttribute("data-id"));
    if (!e) return;
    const btn = ev.target.closest("button[data-act]");
    if (!btn) {
      selectEntry(e.id);
      return;
    }
    ev.stopPropagation();
    const act = btn.getAttribute("data-act");
    if (act === "pos") toggleIn("positive", e);
    else if (act === "neg") toggleIn("negative", e);
    else if (act === "edit") openEntryEditor(e);
  });
  $("entry-list").addEventListener("keydown", (ev) => {
    const row = ev.target.classList && ev.target.classList.contains("entry-item") ? ev.target : null;
    if (!row) return;
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      selectEntry(row.getAttribute("data-id"));
      return;
    }
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      const rows = Array.from(document.querySelectorAll("#entry-list .entry-item"));
      const i = rows.indexOf(row);
      const next = rows[i + (ev.key === "ArrowDown" ? 1 : -1)];
      if (next) next.focus();
    }
  });
  initChipDrag();

  let modalDownOnBack = false;
  $("modal-back").addEventListener("pointerdown", (ev) => {
    modalDownOnBack = ev.target === $("modal-back");
  });
  $("modal-back").addEventListener("click", (ev) => {
    const ok = modalDownOnBack && ev.target === $("modal-back");
    modalDownOnBack = false;
    if (ok) closeModal();
  });
  document.addEventListener("keydown", (ev) => {
    const modalOpen = $("modal-back") && !$("modal-back").classList.contains("hidden");
    if (seqOpen() && !ev.ctrlKey && !ev.metaKey) {
      // Sequencer: Alt+Left / Alt+Right anywhere, PageUp / PageDown when not typing in a field.
      let dir = 0;
      if (ev.altKey && !ev.shiftKey && ev.key === "ArrowRight") dir = 1;
      else if (ev.altKey && !ev.shiftKey && ev.key === "ArrowLeft") dir = -1;
      else if (!ev.altKey && !ev.shiftKey && !isTypingTarget(ev.target) && ev.key === "PageDown") dir = 1;
      else if (!ev.altKey && !ev.shiftKey && !isTypingTarget(ev.target) && ev.key === "PageUp") dir = -1;
      if (dir) {
        ev.preventDefault();
        if (!ev.repeat) seqStep(dir);
        return;
      }
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "k") {
      ev.preventDefault();
      hideMenus();
      const s = $("search");
      if (s) { s.focus(); s.select(); }
      return;
    }
    if (ev.key === "/" && !ev.ctrlKey && !ev.altKey && !ev.metaKey && !isTypingTarget(ev.target)) {
      ev.preventDefault();
      hideMenus();
      const s = $("search");
      if (s) s.focus();
      return;
    }
    if (ev.key === "Escape") {
      if (document.querySelector(".menu-pop:not([hidden])")) {
        ev.preventDefault();
        hideMenus();
        return;
      }
      const box = $("typeahead");
      if (box && !box.hidden) {
        ev.preventDefault();
        closeTypeahead();
        return;
      }
      if (modalOpen) {
        ev.preventDefault();
        closeModal();
      }
      return;
    }
    if (ev.key === "Tab" && modalOpen) {
      const list = modalFocusables();
      if (!list.length) return;
      const first = list[0];
      const last = list[list.length - 1];
      if (ev.shiftKey && document.activeElement === first) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && document.activeElement === last) {
        ev.preventDefault();
        first.focus();
      }
    }
  });
}

function parsePreview(text) {
  return String(text)
    .split(/[,，\n]/)
    .map((raw) => raw.trim())
    .filter(Boolean)
    .map((tok) => {
      const m = tok.match(/^\((.+):([0-9.]+)\)$/);
      if (m) return { tag: m[1].trim(), weight: Number(m[2]) };
      return { tag: tok, weight: null };
    });
}

async function boot() {
  state.lang = detectLang();
  applyStaticI18n();
  setStatus("", tr("status.loading"));
  bindEvents();
  initTplAppendPref();
  const langSel = $("lang-select");
  if (langSel) langSel.addEventListener("change", () => setLanguage(langSel.value, true));
  window.addEventListener("error", (ev) => reportError(ev.error || ev.message));
  window.addEventListener("unhandledrejection", (ev) => reportError(ev.reason));
  try {
    await loadData();
    applySettings(await loadSettings());
    setStatus("ok", tr("status.loaded"));
    renderAll();
    startLiveReload();
    initUpdater();
    if (new URLSearchParams(location.search).has("selfcheck")) {
      await runSelfCheck();
    }
  } catch (err) {
    reportError(err);
    setStatus("err", tr("status.loadFailed", { msg: err && err.message ? err.message : err }));
    $("list-col").insertAdjacentHTML(
      "beforeend",
      `<p class="muted">${esc(tr("err.loadHint"))}</p>`
    );
    if (new URLSearchParams(location.search).has("selfcheck")) {
      await runSelfCheck();
    }
  }
}

async function startLiveReload() {
  if (state._reloadTimer) return;
  state._lastRevision = null;
  const tick = async () => {
    if (state.saveState === "dirty" || state.saveState === "saving") return;
    try {
      const res = await apiFetch("/api/health");
      if (!res.ok) return;
      const health = await res.json();
      const rev = String(health.revision ?? "") + ":" + String(health.updated ?? "");
      if (state._lastRevision && rev !== state._lastRevision) {
        try {
          await loadData();
        } catch (err) {
          // A refused token will not fix itself: say so once, and do not retry this revision every second.
          state._lastRevision = rev;
          setStatus("err", tr("status.loadFailed", { msg: err.message || err }));
          return;
        }
        renderAll();
        const libKind = libOpenKind();
        if (libKind) renderLibrary(libKind);
        if (seqOpen()) renderSequencer();
        setStatus("ok", tr("status.synced"));
      }
      state._lastRevision = rev;
    } catch (err) {}
  };
  await tick();
  state._reloadTimer = setInterval(tick, 1000);
}

async function runSelfCheck() {
  const report = {
    ok: false,
    query: "rope",
    entries: (state.data && state.data.entries) ? state.data.entries.length : 0,
    suggestions: 0,
    tags: [],
    isDesktopBridge: isDesktopBridge(),
    href: location.href,
    loadError: window.__PS_LOAD_ERROR || null,
  };
  try {
    const q = "rope";
    state.q = q;
    if ($("search")) $("search").value = q;
    updateTypeahead();
    renderList();
    report.suggestions = (state.typeaheadItems || []).length;
    report.tags = (state.typeaheadItems || []).map((e) => e.tag);
    report.typeaheadOpen = !!( $("typeahead") && $("typeahead").classList.contains("open") );
    report.typeaheadHidden = !!( $("typeahead") && $("typeahead").hidden );
    report.listCount = filteredEntries().length;
    report.ok = report.entries > 0 && report.suggestions > 0;
  } catch (err) {
    report.error = String(err && err.message ? err.message : err);
  }
  try {
    await apiFetch("/api/self-check-report", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(report),
    });
  } catch (err) {
    report.postError = String(err);
  }
}


boot();
