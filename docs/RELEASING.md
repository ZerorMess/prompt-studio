# Release process (development tree → auto-update on installed copies)

All feature work happens in this repository. Day-to-day use is the **installed** Windows build, which checks GitHub Releases on startup. **Nothing is installed until the user clicks the update button.** User data lives outside the install directory and is never overwritten by an update.

## One-time setup

1. A signing keypair already exists on the maintainer's machine. **The private key and its password stay out of the repository:**
   - `<key folder>\prompt-studio-updater.key` (private key; keep this in a private folder outside the repo)
   - `<key folder>\prompt-studio-updater.password.txt` (private-key password)
   - The public key is in `desktop/src-tauri/tauri.conf.json` under `plugins.updater.pubkey`
   - **If the private key or password is lost, already-installed copies will not accept new updates.** Keep a separate backup.
2. In GitHub, open `ZerorMess/prompt-studio` → Settings → Secrets and variables → Actions, and add two repository secrets:
   - `TAURI_SIGNING_PRIVATE_KEY`: the **full contents** of the private key file
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: the password file contents
   (Repository owner or admin access is required.)
3. Settings → Actions → General → Workflow permissions: select **Read and write permissions** so the workflow can create a Release.

## Each release

```powershell
cd <this project folder>
git checkout -b feature/xxx        # develop and test (py -3 serve.py --port 8976, or cd desktop; npm run dev)
py -3 scripts\check_public.py      # reject adult content or personal data in the public repo
py -3 scripts\check_i18n.py        # every language has the same UI keys as zh-TW
git commit -am "..."; git push -u origin feature/xxx   # open a PR and merge to main

git checkout main; git pull
cd desktop; npm run bump -- 1.2.0  # sync package.json / tauri.conf.json / Cargo.toml / Cargo.lock
cd ..; git commit -am "Release v1.2.0"; git tag v1.2.0; git push; git push origin v1.2.0
```

Pushing the tag runs GitHub Actions (`.github/workflows/release.yml`) on Windows: it builds, signs with the private key, and attaches `Prompt Studio_1.2.0_x64-setup.exe`, the `.sig` file, and `latest.json` to the Release. Installed copies will then offer **更新到 v1.2.0** on the next launch (or when the user clicks the version button).

## Does an update touch user data?

No. The data folder is resolved in this order: the `PROMPT_STUDIO_ROOT` environment variable; then `data_root` in `%APPDATA%\PromptStudio\config.json`; then (for development) a `data\` folder found by walking up from the working directory; then the default `%APPDATA%\PromptStudio\data\`.

The install directory (`%LOCALAPPDATA%\Prompt Studio`) holds only the program. The UI is embedded in the executable, so an update replaces the program only. `data\dictionary.json`, `data\_old\`, `data\port.txt`, and `data\settings.json` are not tracked (see `.gitignore`). `scripts/check_public.py` also rejects any tracked file under `data/` other than the sample dictionary.

## Per-install branding (no code changes)

Create `data\settings.json` in the data folder:

```json
{ "title": "Prompt Studio", "subtitle": "Your subtitle", "auto_update_check": true, "language": "en" }
```

Only `title`, `subtitle`, `auto_update_check`, and `language` (`en`, `ja`, `zh-TW`, `zh-CN`, `ko`) are read. `title` and `subtitle` override the translated defaults. The app writes only the `language` key (when you change it in the header) and keeps the other keys as they are.

## Actions usage

GitHub-hosted standard runners are free for this public repository, but it is still worth keeping Actions light.

- Pull requests and pushes to `main` only run the short `guard` job (content check + `py_compile`, typically under a minute on `ubuntu-latest`). They do **not** compile Rust or build the installer.
- Compile and test the desktop app on your machine: `cd desktop && npm run dev` or `npm run build`, and `cargo check` in `desktop/src-tauri` (create `desktop/web` first with `node copy-web.js` if you just cloned; a `.gitkeep` is in the repo so `cargo check` can run even before that copy).
- A tagged release (`release.yml` on `windows-latest`) is the only CI build. Expect roughly 10–20 minutes the first time (Rust toolchain, npm, NSIS) and often around 8–15 minutes later if the cache is warm.
- Keep releases infrequent. Do not use Actions to trial-compile or test every change.
- Before a pull request, run the local tests: `python tests/run_local.py` (see `tests/README.md`).
