# 發版流程（開發環境 → 自動更新到日常使用的程式）

開發一律在這個資料夾（`prompt_studio_public`）。日常用的獨立程式是「安裝版」，它每次啟動後會去
GitHub Releases 看有沒有新版，**你按一下才會更新**。詞庫資料在程式之外，更新不會碰到。

## 一次性設定（只做一次）

1. 簽章金鑰已產生，**私鑰與密碼在本機，不進版本庫**：
   - `<金鑰資料夾>\prompt-studio-updater.key`（私鑰；放在版本庫之外的私人資料夾）
   - `<金鑰資料夾>\prompt-studio-updater.password.txt`（私鑰密碼）
   - 公鑰已寫在 `desktop/src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`
   - **私鑰或密碼遺失，就無法再發出已安裝版本能接受的更新。請另外備份。**
2. 在 GitHub `ZerorMess/prompt-studio` → Settings → Secrets and variables → Actions，新增兩個 repository secret：
   - `TAURI_SIGNING_PRIVATE_KEY`：貼上私鑰檔的**全部內容**
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`：貼上密碼檔內容
   （需要儲存庫擁有者或管理員權限。）
3. Settings → Actions → General → Workflow permissions 選 **Read and write permissions**（讓工作流程能建立 Release）。

## 每次要發新功能

```powershell
cd <本專案資料夾>
git checkout -b feature/xxx        # 開發、測試（py -3 serve.py --port 8976，或 cd desktop; npm run dev）
py -3 scripts\check_public.py      # 確認沒有成人內容／個人資料進到公開庫
git commit -am "..."; git push -u origin feature/xxx   # 開 PR、合併進 main

git checkout main; git pull
cd desktop; npm run bump -- 1.2.0  # 同步改 package.json / tauri.conf.json / Cargo.toml / Cargo.lock
cd ..; git commit -am "Release v1.2.0"; git tag v1.2.0; git push; git push origin v1.2.0
```

推上 tag 後，GitHub Actions（`.github/workflows/release.yml`）會在 Windows 上編譯、用私鑰簽章，
並把 `Prompt Studio_1.2.0_x64-setup.exe`、`.sig` 與 `latest.json` 放進 Release。
已安裝的程式下次啟動（或按右上角版本按鈕）就會看到「更新到 v1.2.0」。

## 資料會不會被動到？

不會。資料夾位置依序為：環境變數 `PROMPT_STUDIO_ROOT` → `%APPDATA%\PromptStudio\config.json` 的 `data_root`
→（開發用）工作目錄往上找到的 `data\` → 預設 `%APPDATA%\PromptStudio\data\`。
安裝目錄（`%LOCALAPPDATA%\Prompt Studio`）只放程式，介面檔案已內嵌在 exe 裡，更新只會換掉程式。
`data\dictionary.json`、`data\_old\`、`data\port.txt`、`data\settings.json` 都不在版本庫（見 `.gitignore`），
`scripts/check_public.py` 也會擋掉 `data/` 底下除範例詞庫以外的檔案。

## 個人化外觀（不需要改程式）

在資料夾的 `data\settings.json` 放：

```json
{ "title": "提示詞工作室", "subtitle": "你想顯示的副標", "auto_update_check": true }
```

只有 `title`、`subtitle`、`auto_update_check` 會被讀取。
