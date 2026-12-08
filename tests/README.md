# Local tests

These tests run on your own machine. They are **not** part of CI (CI only runs the light guard in
`.github/workflows/ci.yml`).

They never touch `data/dictionary.json` in the repository: every run copies the app files and
`data/dictionary.sample.json` into a temporary folder and starts `serve.py` from there, on a free
port (never 8765 or 8766).

## Requirements

- Python 3.9 or newer.
- API tests: nothing else (standard library only).
- UI tests: Playwright for Python and a **system** Chrome or Edge.

  ```
  python -m pip install --user playwright
  ```

  Do not run `playwright install`; the tests use the browser that is already installed. If it is
  somewhere unusual, set `PROMPT_STUDIO_BROWSER` to the browser executable.

## Run

```
python tests/run_local.py              # API tests, then the five UI tests (headless)
python tests/run_local.py --api-only   # API tests only
python tests/run_local.py --ui-only    # UI tests only
```

The exit code is 0 only when everything passed. UI screenshots go to a temporary folder (printed at
the end), or to `--shots <folder>`.

### Against the desktop app

The API tests can also run against the desktop app, to check that both servers answer the same way.
They **write** to the server, so start the app on a test folder, never on your real dictionary:

```
set PROMPT_STUDIO_ROOT=C:\path\to\test-folder        (contains data\dictionary.sample.json)
"Prompt Studio.exe"
python tests/run_local.py --base http://127.0.0.1:<port from test-folder\data\port.txt> --target desktop --api-only
```

Tests that only apply to `serve.py` (for example `PUT /api/data`, which the desktop app does not
have) are skipped for `--target desktop`.

The tests read the token from the page the server sends and send it with every request, so they
pass in every `auth_mode`. The token tests follow the mode `/api/health` reports; set
`PROMPT_STUDIO_TEST_ROOT` to the test folder as well so they can compare the page with
`config.local.json` there (and, for the desktop app in `warn` or `required` mode, read `data\ui.log`).
Tests that start their own `serve.py` cover token-file creation and every mode on their own.
The UI tests run against `serve.py` with no `auth_mode` set, that is the default `required`, so they
also show that the page works when the token is required.

## What is covered

| File | Checks |
| --- | --- |
| `test_api.py` | `/api/health` fields (`ok`, `updated`, `entries`, `revision`, `port`, `auth_mode`) and revision counting; `OPTIONS` preflight; who may call the API (bad `Host` and foreign `Origin` get a JSON 403 on GET, POST and OPTIONS and nothing is written; no `Origin` works; the app's own origin gets itself back in `Access-Control-Allow-Origin`); JSON 404 for unknown paths and methods; only the UI files are served (no `data/`, backups, `serve.py`, path tricks); whole-document save rules (aliases, unknown fields kept, omitted ids archived, omitted `sequences` kept, `created` stamped); settings and export; local API token (`config.local.json` created once and never replaced, other fields kept, broken file stops start-up; `required` by default, `off` as the way out, `warn`, each with no, wrong and right token; refusals logged without the token; health without a token reports `auth_mode`; UI files and preflight need no token) |
| `test_check_public.py` | The public-repo guard refuses a tracked `config.local.json`, and `.gitignore` ignores it |
| `ui/uitest_clear_all.py` | "Clear all prompts", undo button, Ctrl+Z, labels in all five languages |
| `ui/uitest_tpl_append.py` | Apply template in append or overwrite mode, undo, persisted choice |
| `ui/uitest_builder_scroll.py` | Sticky builder tools, independent prompt scrolling, long chips, character copy button |
| `ui/uitest_sequencer.py` | Sequencer navigation, shortcuts, reorder, persistence, live sync from the API |
| `ui/uitest_auth_required.py` | With `auth_mode` `required`: load, save and export carry the page's token (no `401`); a page with a stale token shows a clear save error and writes nothing; reloading fixes it |

Page loads and API reads are retried when a local HTTP transfer stalls; some Windows machines
occasionally hold a localhost transfer for several seconds, and that is not an app bug.
