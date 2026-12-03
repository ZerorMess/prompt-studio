# 提示詞工作室 / Prompt Studio

本機執行的 AI 繪圖／動畫提示詞推薦與組詞工具（Local prompt builder）。在瀏覽器或桌面視窗裡搜尋標籤、管理分類，並組成可複製的正向／負向提示詞。詞庫存在你自己的電腦上，啟動後不會對外開放。

A local prompt dictionary and builder for still-image and animation models. Search tags, organize categories, and copy positive/negative prompts. The server binds to `127.0.0.1` only.

## 怎麼啟動

**瀏覽器（不需要額外相依套件）**

1. 雙擊 `start.bat`，或在這個資料夾執行 `py -3 serve.py`
2. 用瀏覽器開啟 http://127.0.0.1:8765
3. 結束時在啟動視窗按 `Ctrl+C`

也可用 `py -3 serve.py --port 8976` 或環境變數 `PROMPT_STUDIO_PORT` 改埠，避免和已在跑的執行個體衝突。

請不要直接雙擊 `index.html`：用檔案方式開啟時，無法把修改寫回資料檔。

**桌面版（Tauri v2，可選）**

桌面版需要 Windows 的 WebView2 執行階段（Windows 11 通常已內建）。在 `desktop\` 安裝相依套件後編譯：

```bat
cd desktop
npm install
npm run build
```

開發模式：`npm run dev`。請用專案內的 `npx tauri`，不必做全域安裝。捷徑的工作目錄必須是這個資料夾，資料才會讀寫 `data\`。

## 安裝版與自動更新（Windows）

到 [Releases](https://github.com/ZerorMess/prompt-studio/releases) 下載 `Prompt Studio_x.y.z_x64-setup.exe`（只裝給目前使用者）。
安裝版啟動後會檢查新版，右上角版本按鈕會變成「更新到 vX.Y.Z」，按下去才會下載（有簽章驗證）並重新開啟。

- 詞庫在程式之外：預設 `%APPDATA%\PromptStudio\data\`；要沿用其他資料夾，執行 `scripts\set-data-root.ps1 -Path "資料夾"`。更新不會動到資料。
- 個人副標等外觀放在 `data\settings.json`（`title`、`subtitle`、`auto_update_check`），不必改程式。
- 發版與維護流程見 [docs/RELEASING.md](docs/RELEASING.md)；把既有程式換成安裝版見 [docs/MIGRATE-PRIVATE.md](docs/MIGRATE-PRIVATE.md)。

## 資料放在哪

- 範例詞庫：`data/dictionary.sample.json`（一般繪圖／動畫用的起始條目，不含成人內容，會進版本庫）
- 你的本機詞庫：`data/dictionary.json`（若存在就優先使用；第一次在介面裡儲存時會自動建立。此檔已列入 `.gitignore`）
- 每次儲存前會把舊的 `dictionary.json` 複製到 `data/_old/dictionary_年月日_時分秒.json`，不會刪除

程式**不會**對你新增的條目或分類名稱做內容過濾。請自行保管本機詞庫，不要把含有平台禁止內容的 `dictionary.json` 推上公開儲存庫。

## 資料結構

根物件包含 `meta`、`categories`、`subcategories`、`entries`、`templates`、`characters`。

**分類 `categories[]`**

| 欄位 | 說明 |
| --- | --- |
| id | 穩定編號 |
| name | 頂層分類名稱，可自由新增、重新命名 |
| assistant_use | `true`／`false`。關閉時，協助整理提示詞的程式或助手應跳過這個分類。使用者新建的分類預設為 `false`，可在介面切換 |
| source | `seed`／`user`／`assistant` |
| order | 顯示順序 |
| notes | 備註 |
| updated | 日期 |
| archived | 軟刪除旗標，永不硬刪 |

**子分類 `subcategories[]`**：`id`、`category_id`、`name`、`source`、`order`、`notes`、`updated`、`archived`。

**條目 `entries[]`**

| 欄位 | 說明 |
| --- | --- |
| id | 穩定編號 |
| tag | 英文標籤，或給動畫／影片模型用的句子 |
| zh | 中文說明 |
| category／category_id | 所屬頂層分類 |
| subcategory／subcategory_id | 所屬子分類 |
| notes | 使用說明 |
| pairs_with | 建議搭配的 tag 陣列 |
| fixes | 常見跑掉時怎麼修 |
| negative_of | 這個詞常作為哪些正向詞的負向 |
| weight_hint | 建議權重，例如 `1.2`，沒有則為 `null` |
| source | `seed`／`user`／`assistant` |
| updated | 日期 |
| archived | 軟刪除 |

介面上新增的條目，`source` 會標成 `user`。

**模板 `templates[]`**：`id`、`name`、`positive[]`、`negative[]`、`notes`、`source`、`updated`、`archived`。

**角色卡 `characters[]`**：`id`、`name`、`age`（預設 19）、`lora_trigger`、`traits[]`、`notes`、`source`、`updated`、`archived`。

## 使用注意

- 權重可在標籤旁直接改，複製時會寫成 `(tag:1.2)`。
- 部分動畫／影片模型沒有負向提示詞：不要把負向詞庫貼進這類模型，否則可能被當成正向條件。
- 建議用完整句子寫動作，一句一個動作，並用 `then` / `a moment later` / `slowly` / `holds` 排列時間。

## 開發

- 前端：根目錄的 `index.html`、`app.js`、`styles.css`。桌面版會用 `desktop/copy-web.js` 複製到 `desktop/web/`。
- 本機 API：`serve.py`（標準函式庫）與桌面版內建的同等 API（`desktop/src-tauri`）。
- 授權：MIT，見 [LICENSE](LICENSE)。
