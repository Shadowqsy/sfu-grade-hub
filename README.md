# SFU Grade Hub

**All your SFU marks in one place, with your real grade worked out for you.**

SFU Grade Hub collects your marks from Canvas, CourSys and Crowdmark, finds the weights in your course outlines and syllabi, and shows where you stand in each course. It runs on your own computer, and there is no account to make.

Works on macOS, Windows and Linux. Free and open source (MIT). This is an unofficial student project and is not affiliated with Simon Fraser University.

## What it does

- **Finds your weights.** Reads Canvas assignment groups, Canvas syllabi, SFU course outlines and Canvas grading scales.
- **Shows how you compare.** Exact Crowdmark score distributions and your rank, such as `#12 of 180`.
- **Drops your lowest marks.** Set `Drop lowest N` for each category.
- **Handles best-of schemes.** If a course uses the better of Scheme A and Scheme B, you see which one is ahead.
- **Answers "what if?"** Try marks in the What-If Simulator and see what you need on the final for each letter grade.
- **Tracks your CGPA** across terms, along with SFU Honour Roll standing.
- **Privacy Mode** blurs your marks when someone is looking over your shoulder (`⌘.` on macOS, `Ctrl+.` on Windows and Linux).
- **Command palette** (`⌘K` on macOS, `Ctrl+K` on Windows and Linux) jumps to courses, sync, Privacy Mode and server controls.
- **Stays on your computer.** Your marks are never uploaded anywhere.

## Quick install

You do not need `npm`, and you do not need Python. If Python 3.10 or newer is missing, the launcher offers to download a private copy into the app's own folder.

The first launch takes a few minutes because it downloads a browser for SFU sign-in. After that it starts in seconds.

### macOS

**Option 1: one line in Terminal (recommended)**

```sh
curl -fsSL https://raw.githubusercontent.com/Shadowqsy/sfu-grade-hub/main/scripts/install.sh | sh
```

This installs to `~/sfu-grade-hub` and starts the app. It also works on Linux. Set `SFU_GRADE_HUB_DIR` before running it to install in a different folder.

**Option 2: download**

1. Download the zip from the [latest release](https://github.com/Shadowqsy/sfu-grade-hub/releases/latest) and unzip it.
2. Right-click `Launch-Mac.command` and choose **Open**, then **Open** again.
3. If macOS still blocks it, open **System Settings → Privacy & Security**, scroll down and click **Open Anyway**. Recent macOS versions need this step the first time.

### Windows

**Option 1: one line in PowerShell (recommended)**

```powershell
irm https://raw.githubusercontent.com/Shadowqsy/sfu-grade-hub/main/scripts/install.ps1 | iex
```

This installs to `sfu-grade-hub` in your user folder and starts the app. Set `$env:SFU_GRADE_HUB_DIR` before running it to install in a different folder.

**Option 2: download**

1. Download the zip from the [latest release](https://github.com/Shadowqsy/sfu-grade-hub/releases/latest).
2. Right-click it and choose **Extract All**. The app cannot run from inside the zip.
3. Double-click `Launch-Windows.bat`. If SmartScreen appears, choose **More info → Run anyway**.

### Starting it again

Open `Launch-Mac.command` or `Launch-Windows.bat`. If the app is already running, this just opens it in your browser.

## How to sign in

| | SFU browser login | Canvas API token |
|---|---|---|
| Canvas marks, deadlines and syllabi | Yes | Yes |
| CourSys marks | Yes | No |
| Crowdmark marks and distributions | Yes | No |
| Extra browser download | Yes | Not needed |

### SFU browser login (recommended)

1. Choose **Sign in with SFU**. A browser window opens.
2. Sign in as usual, including multi-factor authentication.
3. The app connects to Canvas, CourSys and Crowdmark, then closes the window.

No CourSys or Crowdmark courses? Press **Continue** as soon as Canvas is connected.

You type your password on SFU's own page. The app saves only the signed-in session, on your computer.

### Canvas API token

1. In Canvas, go to **Account → Settings → New Access Token**. If the button is missing, use browser login instead.
2. Copy the token and paste it into the app.

Treat the token like a password. You can delete it in Canvas at any time.

To skip the browser download completely, add `--token-only` each time you start the app:

```sh
./Launch-Mac.command --token-only     # macOS and Linux
.\Launch-Windows.bat --token-only     # Windows
```

## Check your weights

Weights are detected automatically, but outlines can be out of date and syllabi are written in many ways. **Compare them with your syllabus once at the start of term.** A **Review** banner appears when sources disagree or something looks wrong.

Open a course's settings to change:

- **Source:** switch between the schemes that were found, such as the syllabus or the SFU outline.
- **Categories:** names, weights and which assessments belong in each.
- **Drop lowest N:** for "best 8 of 10 quizzes", enter 2.
- **Best-of schemes:** add a Scheme B with different weights. The higher grade is used.
- **Letter cutoffs:** marked as estimates until your instructor's real scale is found or entered.
- **Pass/Fail:** leaves the course out of your GPA.
- **Hide course:** removes it from your dashboard. You can bring it back later.

A sync never overwrites weights you have edited.

Grades here are estimates. Your official grades are the ones in goSFU.

## Privacy, storage and updates

Your marks, settings and sign-in are stored in your user folder, separate from the app:

| System | Folder |
|---|---|
| macOS | `~/Library/Application Support/sfu-grade-hub` |
| Windows | `%LOCALAPPDATA%\sfu-grade-hub` |
| Linux | `$XDG_DATA_HOME/sfu-grade-hub` (defaults to `~/.local/share/sfu-grade-hub`) |

Set `HUB_DATA_DIR` to store your data in a different folder.

If you use **SFU browser login**, Playwright also downloads Chromium into your system browser cache (`~/Library/Caches/ms-playwright` on macOS, `%LOCALAPPDATA%\ms-playwright` on Windows, `~/.cache/ms-playwright` on Linux; override with `PLAYWRIGHT_BROWSERS_PATH`).

- The app contacts Canvas, CourSys, Crowdmark and SFU's public course outlines. It has no analytics.
- The dashboard is served only to your own computer, at `127.0.0.1`. Requests to `/api`, `/data` and `/files` must match exact localhost `Host`, `Origin` and `Sec-Fetch-Site` checks, and `POST`/`DELETE` endpoints (including `POST /api/shutdown`) require `Content-Type: application/json`.
- On a shared computer, other user accounts logged in at the same time can reach `127.0.0.1` while the server is running, so press **Stop server** when you are done.
- Anyone who can open your user account can read these files, so do not share the folder.

**To update:** run the install line again. The one-line updater automatically stops a copy running on default port `5174` (or `SFU_GRADE_HUB_PORT` if set); if you started it on another port, press **Stop server** first before updating. You can also press **Stop server**, download the new zip and start that copy. Past terms and settings carry over either way.

**To stop the app:** press **Stop server** in the dashboard, or press `Ctrl+C` in the launcher window. Closing the browser tab does not stop it.

**To remove everything:** stop the app, then delete the app folder, the data folder in the table above, and (if you want the sign-in browser removed too) the `ms-playwright` cache folder.

## Troubleshooting

<details>
<summary><b>It says Python was not found</b></summary>

Press `Y` to let the launcher download a private copy. To install Python yourself, use [python.org](https://www.python.org/downloads/), `brew install python@3.12` or `winget install Python.Python.3.12`, then start the app again.
</details>

<details>
<summary><b>Installing packages fails</b></summary>

Check your connection first. If you have a very new Python version, some packages may not support it yet: install Python 3.12, delete the `.venv` folder inside the app folder and start again. Deleting `.venv` is always safe.
</details>

<details>
<summary><b>The address is not 127.0.0.1:5174</b></summary>

Another program is using port 5174, so the app picked the next free one. To choose a port yourself, add `--port 5200`.
</details>

<details>
<summary><b>Sign-in expired</b></summary>

SFU ends sessions after a while. Sign in again; your saved marks stay.
</details>

<details>
<summary><b>A course is missing, or has no grade</b></summary>

Only courses you are actively enrolled in on Canvas appear. If one has no grade, its weights may not have been found: open its settings and enter them from your syllabus.
</details>

<details>
<summary><b>CourSys or Crowdmark says "Not connected"</b></summary>

A Canvas token covers Canvas only. Use SFU browser login to add the other two.
</details>

<details>
<summary><b>The Sync orb is not animated</b></summary>

The Sync screen automatically falls back to a still orb when reduced motion, Windows High Contrast (forced colours), software rendering, or a slow GPU is detected. Syncing still works normally.
</details>

<details>
<summary><b>"The dashboard has not been built"</b></summary>

You have the source code rather than the ready-to-run zip. Download the zip from the [latest release](https://github.com/Shadowqsy/sfu-grade-hub/releases/latest), or build it as shown below.
</details>

Still stuck? [Open an issue](https://github.com/Shadowqsy/sfu-grade-hub/issues). Please leave out your marks, your token and your student number.

## Developer guide

You need Node.js 22.18 or newer and Python 3.10 or newer.

```sh
git clone https://github.com/Shadowqsy/sfu-grade-hub.git
cd sfu-grade-hub
npm install
npm run build
python3 run.py            # on Windows: py run.py
```

`run.py` accepts `--port N`, `--no-open`, `--token-only` and `--setup-only`.

You can also run a sync directly from the command line:

```sh
.venv/bin/python -m scraper.run_sync <quick|stats|full|offline|login> [--copies] [--no-syllabus] [--term YYYY-season]
```

Exit codes: `0` ok, `1` failed, `2` CAPTCHA, `3` not signed in, `4` setup incomplete, `5` another sync is already running. Saved Crowdmark PDF filenames are sanitized across Windows, macOS and Linux via `clean_title` (handling reserved device names and UTF-8 byte limits).

For live reload, keep the Python server running on port `5174` and start Vite in a second terminal. `npm run dev` serves Vite on `http://127.0.0.1:5173` and forwards `/api`, `/data` and `/files` to `http://127.0.0.1:5174` (matching `dashboard/vite.config.ts`).

```sh
npm run dev
```

Run the checks before opening a pull request. Replace `.venv/bin/python` with `.venv\Scripts\python.exe` on Windows.

```sh
.venv/bin/python -m pip install -r requirements-token.txt pytest pdfplumber Pillow   # or: -r requirements.txt pytest
.venv/bin/python -m pytest scraper/tests -q
npm test
npm run build
.venv/bin/python dashboard/tests/e2e_hub.py                                         # requires built dist + Playwright Chromium
python3 scripts/scrub_check.py                                                      # Windows: py scripts/scrub_check.py (or npm run scrub); add --git-log for past commits
```

- `pytest scraper/tests -q` includes `scraper/tests/test_portable_sync.py`, which checks cross-platform filename sanitization (`clean_title`) and smoke-tests the native launcher (`Launch-Windows.bat` / `Launch-Mac.command`).
- `dashboard/tests/e2e_hub.py` runs Playwright end-to-end tests against the real `scraper.server` using synthetic data in a temporary `HUB_DATA_DIR`.

| Path | Contents |
|---|---|
| `run.py`, `Launch-*` | Launchers |
| `scraper/` | Python: sync, grading and the local server |
| `dashboard/` | React and Tailwind interface |
| `scripts/` | Installers and the personal data check |

**Never commit real marks or course data.** `scrub_check.py` runs in CI and fails if it finds any. Use invented courses such as `DEMO 100` and `TEST 201` in tests, and set `HUB_DATA_DIR` to a temporary folder to keep test data away from your own.

Pushing a tag such as `v0.1.0` builds the dashboard and publishes the zip to GitHub Releases.

## License

[MIT](LICENSE) © 2026 Shadowqsy
