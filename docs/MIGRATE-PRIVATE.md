# Switch an existing standalone copy to the auto-updating installer

Goal: keep your existing `data\` folder (dictionary, `_old`, `port.txt`, custom categories) and replace only the program. **The first switch is a manual one-time step.** After that, use the in-app update button.

1. Publish the first installer: follow the one-time setup in `docs/RELEASING.md`, then run `npm run bump -- 1.1.0` (skip if the version is already 1.1.0) and tag `v1.1.0`.
2. Download `Prompt Studio_1.1.0_x64-setup.exe` from the Release. **Quit the old PromptStudio.exe first**, then run the installer (current-user install; no administrator rights required).
3. Point the installed app at your existing folder (this only writes a config file; it does not move, copy, or delete data):

   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\set-data-root.ps1 -Path "<folder that contains the data directory>"
   ```

4. (Optional) Put your previous branding in `<original folder>\data\settings.json` (see `docs/RELEASING.md`).
5. Launch the newly installed Prompt Studio, confirm the entry count and categories are intact, then point the desktop shortcut at the new program. Keep the old `PromptStudio.exe` and the old folder; do not delete them.
6. After that: develop in this repository → cut a release → click **更新到 vX.Y.Z** in the app.
