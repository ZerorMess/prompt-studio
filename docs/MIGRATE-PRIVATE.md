# 把目前日常使用的獨立程式換成可自動更新的安裝版

目標：保留原本的 `data\`（詞庫、_old、port.txt、自建分類），只換程式。**第一次換版需要手動做一次**，
之後都用程式內的更新按鈕。

1. 先發出第一個安裝版：依 `docs/RELEASING.md` 完成一次性設定，然後 `npm run bump -- 1.1.0`（已是 1.1.0 則略過）、打 tag `v1.1.0`。
2. 下載 Release 裡的 `Prompt Studio_1.1.0_x64-setup.exe`，**先關閉舊的 PromptStudio.exe**，再執行安裝檔（只裝給目前使用者，不需系統管理員）。
3. 讓安裝版沿用原本的資料夾（只寫一個設定檔，不搬、不複製、不刪除資料）：
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\set-data-root.ps1 -Path "<原本放 data 資料夾的那一層>"
   ```
4. （可選）把原本的個人外觀放進 `<原資料夾>\data\settings.json`（見 `docs/RELEASING.md`）。
5. 啟動新安裝的 Prompt Studio，確認詞庫條目數與分類都在，再把桌面捷徑改指向新程式。舊的 `PromptStudio.exe` 與舊資料夾都保留不刪。
6. 之後新功能：在 `prompt_studio_public` 開發 → 發版 → 程式內按「更新到 vX.Y.Z」。
