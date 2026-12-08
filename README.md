# Prompt Studio

A local prompt dictionary and builder for still-image and animation models. Search tags, organize categories, and copy positive and negative prompts from a desktop window or a browser. The dictionary stays on your computer. The server binds to `127.0.0.1` only and is not exposed to the network.

## Getting started

**Browser (no extra dependencies)**

1. Double-click `start.bat`, or run `py -3 serve.py` in this folder.
2. Open http://127.0.0.1:8765 in a browser.
3. Stop the server with `Ctrl+C` in the terminal window.

To use a different port (for example if 8765 is already taken): `py -3 serve.py --port 8976`, or set the `PROMPT_STUDIO_PORT` environment variable.

Do not open `index.html` as a file. In that mode the app cannot write changes back to the dictionary.

**Desktop app (optional, Tauri v2)**

The desktop app needs the Windows WebView2 runtime (usually already installed on Windows 11). From `desktop\`:

```bat
cd desktop
npm install
npm run build
```

For development: `npm run dev`. Use the project-local `npx tauri`; a global install is not required. The shortcut's working directory must be this project folder so data is read from and written to `data\`.

## Windows installer and auto-update

Download `Prompt Studio_x.y.z_x64-setup.exe` from [Releases](https://github.com/ZerorMess/prompt-studio/releases). It installs for the current user only.

After launch, the installed app checks for a new version. The version button in the top-right becomes highlighted when a signed update is ready. Click it to confirm; the same button then shows a fill bar and a `↓ 42%` label while the file downloads, or an indeterminate stripe if the size is unknown, then **Installing…**. If something goes wrong, the button shows a short error (full message in the tooltip) and a click retries. Nothing is installed until you confirm.

- Your dictionary lives outside the install directory (default: `%APPDATA%\PromptStudio\data\`). To keep using an existing folder, run `scripts\set-data-root.ps1 -Path "your folder"`. Updates never touch that data.
- Optional branding goes in `data\settings.json` (`title`, `subtitle`, `auto_update_check`). You do not need to change the program.
- The UI language can be switched from the header: English, 日本語, 繁體中文, 简体中文, 한국어. The first run follows your system/browser language (fallback: 繁體中文); the choice is saved as `language` in `data\settings.json`. Dictionary content (tags, notes, category names) is never translated. UI strings live in `i18n.js`; run `python scripts/check_i18n.py` after editing them.
- Release process: [docs/RELEASING.md](docs/RELEASING.md). Switching an existing copy to the installable build: [docs/MIGRATE-PRIVATE.md](docs/MIGRATE-PRIVATE.md).

## Using the app

- **Header.** The brand sits on the left (the subtitle is in a tooltip). Search is the wide field in the middle — press `Ctrl+K` or `/` to focus it. **Manage** holds Categories, Characters and Templates; **Data** holds Import/Export JSON; language lives under the settings gear, and the version button stays compact (`v1.6.0`). The header does not wrap or overflow from 800px up.
- **Entry rows (left panel).** Click a row to open its details in the middle panel (archive/unarchive lives there). Icon buttons on the row, with tooltips: add to / remove from the positive prompt, add to / remove from the negative prompt, and edit. Icon clicks do not also select the row. Rows already in the positive prompt get a green tint; rows in the negative prompt get a red tint; a row in both shows both. Arrow Up/Down moves between rows.
- **Narrow windows.** Below 1024px the three panels stack as separate cards with sticky section headers. The entries list keeps a usable height and scrolls on its own, so it does not shrink to a couple of rows.
- **Colors.** Categories, subcategories, and entries can each have a color. Set it in *Categories* (color swatch next to each name) or in the entry editor (*Color*). An entry without its own color uses its subcategory's color, then its category's. Colors show as a dot on the category bar, and as a full rounded outline (about 2px) on list rows and on prompt-builder chips. A chip's positive or negative fill is unchanged. The color is stored as an optional `"color": "#rrggbb"` field on the item in `dictionary.json`; the sample dictionary has none, and older versions simply ignore the field.
- **Editor panel.** The entry editor (and the other dialogs) is a centered, rounded panel with a short margin from the window edges. The form is two columns, the body scrolls, and the buttons stay at the bottom. A dialog closes on a backdrop click only when the press and the release both happened on the dimmed area, so drag-selecting text does not close it.
- **Prompt builder.** The positive and negative prompts are shown both as chips and as editable text boxes, kept in sync both ways. Drag chips to reorder them, or drop one into the other list. `Alt+Left/Right` moves a focused chip, `Up/Down` in a weight box changes it by 0.1, and clicking a chip's label opens its entry. Typing in a text box updates the chips as you type. A long tag (for example a full animation prompt from a template) is shown as a rectangular, modestly rounded box you can resize from the corner, with scrolling inside and the remove button at the top-right — not as a large pill or circle.
- **Character and template rows.** In the prompt builder, the character select and Insert button sit on one full-width row, and the template select and Apply button sit on the next, so the labels are not truncated.
- **Template and character library.** *Manage → Templates* and *Manage → Characters* open a wide library window: a search box (name, description, group; for characters also LoRA trigger and traits), a sort menu (**Newest first** by default, Recently updated, Name, **Custom**), and a **Favorites first** switch (not applied in Custom mode). The left sidebar filters by **All**, **Recently added** (the 20 newest), **★ Favorites**, each group, and **Uncategorized**; counts are shown beside each. Click ☆ on a card to favorite it. Change a card's group from the small group menu on the card (or pick *+ New group…*), or in the edit dialog. Hover a group and click ✎ to rename it (all cards in it move along). Long descriptions are clamped to three lines with *Show more*. Cards show when they were added and last updated, and items added in the last two days get a **New** badge. In **Custom** order, drag the ☰ handle or use the up/down buttons to rearrange cards in the current group (or All). The last sort mode is remembered. New items with no `order` appear at the top so they stay easy to find; dragging then writes `order` only for the items in that view, so other groups keep their place. The library window has a draggable splitter between the group sidebar and the card list (the ratio is remembered). Category names in the sidebar can be dragged to reorder; the order is saved in `meta.template_groups` / `meta.character_groups`. The sort menu sits on the card list (the right column). The builder's character and template menus follow the current sort (and, in Custom, the sidebar group order and each item's `order`). Filters and sort are remembered per window in the browser storage, not in the dictionary.
- **Insert character / Apply template.** Both append to the end of what you already have (case-insensitive duplicates are skipped). A character card may also carry an optional `negative` list (array or comma-separated text), which is appended to the negative prompt. In the character library, a clipboard button next to *Insert into builder* copies that same positive feature string (LoRA trigger, age tag, and traits, comma-separated) without changing the builder.
- **Sequencer.** *Manage → Sequencer* (or the **Sequencer** button under the builder's Clear button) opens a window where you line up templates in a named sequence and step through it with **Previous / Next**. Each step clears the builder and applies that template exactly like *Apply template* in overwrite mode, so the merged positive and negative prompts are ready to paste into your generator. The sequence list sits in a left sidebar (drag ☰ or use ▲ ▼ to reorder, click a row to jump, tick done, ✕ removes the row from the sequence only). Add templates one by one, or add a whole category at once (in the Templates window's current sort order; templates already in the sequence are skipped). The sidebar width can be dragged, like the Templates window. The right side holds the sequence picker, `n / total`, the template name and its notes, Previous / Next, and two side-by-side previews (positive on the left, negative on the right), each with the same clipboard icon button as the builder; an optional *Auto-copy positive on switch* switch copies the positive prompt after every step. Shortcuts while the window is open: `Alt+Left` / `Alt+Right`, or `PageUp` / `PageDown` when you are not typing in a field. The position of each sequence is saved, so it resumes after a restart.

## Where data lives

- Sample dictionary: `data/dictionary.sample.json` (a general still-image / animation starter set with no adult entries; this file is tracked in git).
- Your local dictionary: `data/dictionary.json` (used when it exists; created automatically the first time you save in the UI. Listed in `.gitignore`).
- Before each save, the previous `dictionary.json` is copied to `data/_old/dictionary_YYYYMMDD_HHMMSS.json`. Nothing is hard-deleted.

The program does **not** filter the text of entries or category names you add. Keep your local dictionary private, and do not push a `dictionary.json` that contains content forbidden by the hosting platform.

## Data model

The root object contains `meta`, `categories`, `subcategories`, `entries`, `templates`, `characters`, and (since v1.7.0) `sequences`.

**Categories `categories[]`**

| Field | Meaning |
| --- | --- |
| id | Stable identifier |
| name | Top-level category name; you can add and rename freely |
| assistant_use | `true` / `false`. When false, helpers that assemble prompts should skip this category. Categories you create default to `false`; you can toggle this in the UI |
| source | `seed` / `user` / `assistant` |
| order | Display order |
| notes | Notes |
| updated | Date |
| archived | Soft-delete flag; entries are never hard-deleted |

**Subcategories `subcategories[]`**: `id`, `category_id`, `name`, `source`, `order`, `notes`, `updated`, `archived`.

**Entries `entries[]`**

| Field | Meaning |
| --- | --- |
| id | Stable identifier |
| tag | English tag, or a sentence for animation / video models |
| zh | A short note in any language (the field name is historical; the UI label is “Note”) |
| category / category_id | Parent category |
| subcategory / subcategory_id | Parent subcategory |
| notes | Usage notes |
| pairs_with | Suggested companion tags |
| fixes | How to correct common artefacts |
| negative_of | Positive tags this entry is often used as a negative for |
| weight_hint | Suggested weight such as `1.2`, or `null` |
| source | `seed` / `user` / `assistant` |
| updated | Date |
| archived | Soft-delete flag |

Entries added in the UI get `source` set to `user`.

**Templates `templates[]`**: `id`, `name`, `positive[]`, `negative[]`, `notes`, `source`, `updated`, `archived`, plus the optional library fields below.

**Sequences `sequences[]` (since v1.7.0, optional)**: `id`, `name`, `items[]` (each `{ "templateId": "…", "done": true }`, `done` optional), `current` (0-based index of the item last loaded into the builder; omit it or use `-1` for "not started"), `created`, `updated`, `source`, `archived`. A document without `sequences` loads fine, and a save that omits the key leaves the stored sequences untouched. Removing a sequence only sets `archived: true`. Items that point at a missing template are shown greyed out and skipped by Previous / Next.

**Character cards `characters[]`**: `id`, `name`, `age` (default 19), `lora_trigger`, `traits[]`, optional `negative`, `notes`, `source`, `updated`, `archived`, plus the optional library fields below.

**Library fields (templates and character cards, since v1.5.0, all optional)**

| Field | Meaning |
| --- | --- |
| group | Group name shown in the library sidebar. Missing or `""` means Uncategorized. Any text; a new name creates the group |
| favorite | `true` to star the item. Missing means `false` |
| created | When the item was added (`YYYY-MM-DD` or ISO time such as `2026-12-06T20:15:24+0800`). If missing, the server fills it on the next save: an existing item gets its old `updated`, a brand-new id gets the current time. Used by *Newest first* and *Recently added* |
| order | Optional number used only by *Custom* sort. Lower comes first. Missing or non-numeric means “unranked”: those items are listed first (newest `created` first among them) so a template the bot just added stays easy to find. The server does not invent an `order` on save. Reordering in the UI writes `order` only for the items in the current view, reusing that view’s existing numbers so other groups are not reshuffled |

`meta.template_groups` and `meta.character_groups` (optional string arrays) keep the sidebar order and remember groups that are still empty. Groups used by items but not listed are appended in name order. Older versions ignore all of these fields and keep them when saving.

Helpers adding templates through the local API can set these fields directly. `POST /api/data` takes the whole document (ids that are left out are archived, never deleted), so read it first, append, and post it back:

The local API requires a token by default (see [Local API authentication](#local-api-authentication)); `api()` below adds it:

```python
import json, os, urllib.request
root = os.path.join(os.environ["APPDATA"], "PromptStudio")  # or your moved data folder
token = json.load(open(os.path.join(root, "config.local.json"), encoding="utf-8-sig"))["token"]
base = "http://127.0.0.1:8765/api/data"  # the port is on the first line of data\port.txt
def api(data=None):
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    return json.load(urllib.request.urlopen(urllib.request.Request(base, data, headers)))
doc = api()
doc["templates"].append({"id": "t_example_new", "name": "Example", "positive": ["tag a"], "negative": [],
                         "notes": "", "source": "assistant", "group": "My project", "favorite": False})
# omit `order` so the new item appears at the top of Custom sort
print(api(json.dumps(doc).encode("utf-8")))
```

Who may call the local API: requests must be addressed to `127.0.0.1:<port>` or `localhost:<port>` (the `Host` header), and a request that carries an `Origin` header must come from that same address. Scripts and `curl` send no `Origin` and are not affected by this check. Other web pages open in your browser get `403` and cannot read or change the dictionary.

## Local API authentication

The local API requires a token, so that other programs on your computer cannot read or change the dictionary without it. **This is the default**: a script that does not send the token gets `401`. Update your scripts first (see below); if you need more time, switch the check off for now with `"auth_mode": "off"`.

- **Header.** Send `Authorization: Bearer <token>` with every `/api/` request. `/api/health` never needs it.
- **Where the token is.** The `"token"` field of `config.local.json` in the data folder: `%APPDATA%\PromptStudio\config.local.json` for the desktop app (or the folder `PROMPT_STUDIO_ROOT` / `scripts\set-data-root.ps1` points to), and the folder that holds `serve.py` for the browser version. In every case it sits next to the `data` folder. The file is UTF-8 JSON without BOM. Treat the token as an opaque string. If the file or the token is missing, the app creates one at start (32 random bytes, base64url) and keeps every other field. An existing token is never replaced; to change it, edit the file and restart. `config.local.json` is listed in `.gitignore`: never commit or share it.
- **Modes.** The optional `"auth_mode"` field in the same file:
  - `required` (default when the field is missing): requests without the right token get `401` with `{"ok":false,"error":"unauthorized"}`. Each refusal is logged with the time, method, path, and whether the token was missing or wrong (never the token itself): the desktop app writes at most one such line every 10 seconds to `data\ui.log`; `serve.py` prints every one to its console.
  - `warn`: requests without the right token still work, and each one is logged with the time, method, path, and whether the token was missing or wrong (never the token itself). The desktop app logs to `data\ui.log` in the data folder; `serve.py` prints to its console.
  - `off`: no token is checked. This is the way out while your scripts do not send the token yet.

  Any other value is treated as `required`, so a typo never turns the check off. The token and mode are read once at start: **restart the app after changing them** (close the desktop app and start it again; stop `serve.py` with Ctrl+C and start it again). `GET /api/health` shows which mode is running.
- **Going back to `off` or `warn` for now.** Open `config.local.json` in a text editor that saves UTF-8 (Notepad does), add the field next to the token, save, and restart the app:

  ```json
  {
    "token": "keep the value that is already there",
    "auth_mode": "off"
  }
  ```

  Use `"warn"` instead of `"off"` to keep everything working while you find the scripts that still lack the token: they show up as `auth warn` lines in the log. Remove the field (or set `"required"`) and restart once they are fixed.
- **Health.** `GET /api/health` answers without a token and reports the current mode in `auth_mode`.
- **Port.** The desktop app writes its port on the first line of `data\port.txt` in the data folder (it tries 8765 first). `serve.py` listens on `--port` (default 8765) and does not write `port.txt`.
- **The UI** gets the token from the page the server sends it and adds the header itself; nothing to set up.

[docs/api-token-example.ps1](docs/api-token-example.ps1) is a Windows PowerShell 5.1 example that reads both files and sends the token. In Python, add the header to the example above:

```python
import json, os, urllib.request
root = os.path.join(os.environ["APPDATA"], "PromptStudio")  # or your moved data folder
token = json.load(open(os.path.join(root, "config.local.json"), encoding="utf-8-sig"))["token"]
port = open(os.path.join(root, "data", "port.txt"), encoding="utf-8").readline().strip()
req = urllib.request.Request(f"http://127.0.0.1:{port}/api/data", headers={"Authorization": f"Bearer {token}"})
doc = json.load(urllib.request.urlopen(req))
```

## Usage notes

- You can edit a tag's weight beside the chip. Copied text is written as `(tag:1.2)`.
- Some animation / video models have no negative prompt field. Do not paste the negative dictionary into those models; the words may be treated as positive conditions.
- Prefer full sentences for motion, one action per sentence, and time words such as `then` / `a moment later` / `slowly` / `holds`.

## Development

- Front end: `index.html`, `app.js`, and `styles.css` in the project root. The desktop app copies them to `desktop/web/` with `desktop/copy-web.js`.
- Local API: `serve.py` (Python standard library) and the equivalent built into the desktop app (`desktop/src-tauri`).
- License: MIT, see [LICENSE](LICENSE).

---

## 繁體中文（簡要）

本機提示詞字典與組詞工具，只綁在 `127.0.0.1`，詞庫留在你的電腦上。本機 API 只接受送到 `127.0.0.1:<port>`／`localhost:<port>` 的請求；帶 `Origin` 的請求必須來自同一位址，瀏覽器裡的其他網頁會收到 403。腳本和 `curl` 不帶 `Origin`，照常可用。

本機 API 驗證：資料夾裡的 `config.local.json` 有 `"token"`（沒有就在啟動時自動產生，已有的不會換掉），腳本送 `Authorization: Bearer <token>`。**預設強制**：沒有 `"auth_mode"` 就是 `required`（沒帶對的 token 回 401，並記錄在 `data\ui.log` 或 `serve.py` 主控台，不記 token）。腳本還沒改好的話，可以暫時在 `config.local.json` 加 `"auth_mode": "off"`（不檢查）或 `"warn"`（照常放行但記錄），存檔後**重開程式**才生效。其他值一律當 `required`。`/api/health` 不需要 token，並回報 `auth_mode`。詳見上方英文「Local API authentication」。`config.local.json` 不要提交或分享。

- 瀏覽器：執行 `start.bat` 或 `py -3 serve.py`，再開 http://127.0.0.1:8765。不要直接雙擊 `index.html`。
- 桌面版：在 `desktop\` 執行 `npm install` 後 `npm run build` 或 `npm run dev`。
- 安裝與自動更新：從 [Releases](https://github.com/ZerorMess/prompt-studio/releases) 下載安裝檔。程式會檢查新版，右上角按「更新到 vX.Y.Z」才會安裝。詞庫預設在 `%APPDATA%\PromptStudio\data\`，也可用 `scripts\set-data-root.ps1` 指向既有資料夾。更新不會動到資料。
- 模板與角色卡視窗（v1.5.0 起）：左側分類欄（全部、最近新增、★ 我的最愛、各分類、未分類；分類用 ☰ 拖曳調整順序，左欄與右欄中間有可拖曳的分隔線可改占比）、搜尋、排序（預設最新加入；v1.6.0 起可選「自訂排序」，用 ☰ 或上／下按鈕排列，沒有 `order` 的新項目會排在最上面）、我的最愛置頂、長說明折成三行。資料欄位 `group`、`favorite`、`created`、`order`（自訂順序，選填）舊詞庫可直接讀；助手透過 `/api/data` 新增模板時可以直接帶這些欄位，不要給 `order` 就能讓新模板出現在自訂排序最上面。 角色卡清單在「插入組詞區」旁有複製鈕，會把該卡的特徵詞（LoRA 觸發詞、年齡標籤與固定特徵，逗號分隔）複製到剪貼簿。
- 序列器（v1.7.0 起）：「管理 → 序列器」（或組詞區「清空全部提示詞」旁的「序列器」按鈕）可以把模板排成一個具名序列，用「上一個／下一個」依序切換；每次都會清空組詞區再套用該模板，左欄是序列清單（可拖曳分隔線改寬度）：可新增模板或整個分類、拖曳 ☰ 或用 ▲▼ 排序、點列跳到該項、勾選完成、✕ 只從序列移除（不會刪模板）。右欄是序列選擇、上一個／下一個、以及左右並排的正向與負向預覽，複製按鈕與組詞區一樣是剪貼簿圖示。可選「切換時自動複製正向」。視窗開啟時快捷鍵為 Alt+←／Alt+→，或不在輸入框時的 PageUp／PageDown。各序列的目前位置會存進詞庫（`sequences[]`），重開後接續。
- 本機詞庫是 `data/dictionary.json`（不進版本庫）；公開庫只帶 `data/dictionary.sample.json`。詳細發版與搬家步驟見 [docs/RELEASING.md](docs/RELEASING.md) 與 [docs/MIGRATE-PRIVATE.md](docs/MIGRATE-PRIVATE.md)。
