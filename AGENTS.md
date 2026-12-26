# AGENTS.md — SFU Grade Hub

Contributor and coding-agent guide for `Shadowqsy/sfu-grade-hub` (public, MIT-licensed).

## Privacy and scrub gate

This repository is public. Keep all real student data, marks, private course codes, Canvas IDs, student numbers, usernames, tokens, and personal home directory paths out of tracked files and git history.

- Use only synthetic courses in tests, fixtures, and docs: `DEMO 100`, `TEST 201`, `CMPT 120`, `MATH 151`.
- Isolate local test runs by setting `HUB_DATA_DIR` to a temporary directory.
- Keep runtime data strictly outside the repo; never commit anything under `data/`, `.scraper_data/`, `Canvas/`, `Crowdmark/`, or `dashboard/public/data/`.
- Run the personal-data check before every commit or PR:
  - macOS / Linux: `python3 scripts/scrub_check.py` (or `npm run scrub`)
  - Windows: `py scripts/scrub_check.py` (or `.venv\Scripts\python.exe scripts\scrub_check.py`)
  - Full history check: add `--git-log`.

## Repository layout

| Path | Responsibility |
|---|---|
| `run.py`, `Launch-Mac.command`, `Launch-Windows.bat` | Entrypoint launchers: `.venv` bootstrap, port selection, server startup, browser open |
| `scraper/` | Sync CLI (`run_sync.py`), Canvas/CourSys/Crowdmark clients, grading engine, local HTTP server (`server.py`, `server_auth.py`, `server_settings.py`), unit tests (`scraper/tests/`) |
| `dashboard/` | React + TypeScript + Tailwind UI (`src/`, `vite.config.ts`) and Playwright E2E suite (`tests/e2e_hub.py`) |
| `scripts/` | One-line OS installers (`install.sh`, `install.ps1`) and the privacy gate (`scrub_check.py`) |

## Cross-platform requirements (Windows, macOS, Linux)

- **Runtimes:** Node.js `22.18+` (for native TypeScript test execution via `node --test`) and Python `3.10+`.
- **Line endings (`.gitattributes`):** Keep CRLF on `*.bat` and LF on `*.sh`, `*.command`, and all source files. Release CI rejects a non-CRLF `Launch-Windows.bat`.
- **Portable paths and filenames:** Use `pathlib.Path` in Python and `node:path` in TypeScript. Pass LMS-derived filenames (such as Crowdmark PDFs) through `scraper.common.clean_title` so reserved Windows device names (`CON`, `NUL`, `COM¹`, `LPT²`, etc.), illegal characters, and UTF-8 byte limits stay safe on all three OSes.
- **Loopback proxy bypass:** Local requests to `127.0.0.1` (health checks, shutdown) must bypass system proxies (`urllib.request.ProxyHandler({})` in Python, `--noproxy '*'` in `curl`).
- **Local server security model:** Bind strictly to `127.0.0.1`. `/api`, `/data`, and `/files` enforce exact localhost `Host`, `Origin`, and `Sec-Fetch-Site` checks, and `POST`/`DELETE` routes (including `POST /api/shutdown`) require `Content-Type: application/json`.

## Verification before PR or push

Every check below must pass before opening a PR or pushing. Replace `.venv/bin/python` with `.venv\Scripts\python.exe` on Windows.

```sh
# 1. Python test dependencies (or -r requirements.txt pytest for Playwright E2E)
.venv/bin/python -m pip install -r requirements-token.txt pytest pdfplumber Pillow

# 2. Python unit and portability tests (includes scraper/tests/test_portable_sync.py)
.venv/bin/python -m pytest scraper/tests -q

# 3. Frontend unit tests and production build
npm test
npm run build

# 4. Playwright E2E against scraper.server with synthetic data (requires built dist + Chromium)
.venv/bin/python dashboard/tests/e2e_hub.py

# 5. Privacy gate (add --git-log to verify commit history)
python3 scripts/scrub_check.py
```

## Release and packaging boundaries

- `dashboard/dist/` is gitignored and built during release packaging (`.github/workflows/release.yml`).
- `dashboard/vite.config.ts` sets `publicDir: false` so unreviewed static files are never copied into `dashboard/dist/`.
- Release archives include `run.py`, `Launch-Mac.command`, `Launch-Windows.bat`, `requirements.txt`, `requirements-token.txt`, `LICENSE`, `README.md`, `scraper/` (without `__pycache__` or `scraper/tests/`), and built `dashboard/dist/`. Never bundle personal data, `.venv/`, or `dashboard/public/data/`.
