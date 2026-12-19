"""Sign-in state and the saved Canvas token, for the local server.

Only `save_token` uses the network. A token is never returned, printed or put in an error.
"""
from __future__ import annotations

import datetime as dt
import importlib.util
import os
import re
import sys
from pathlib import Path
from typing import Any, Iterable

from .common import (
    _when, cache_dir, load_json, login_finish_file, save_json_atomic, session_file, site_dir, token_file,
    write_text_atomic,
)
from .http_client import AuthExpiredError, CanvasUnavailableError, TokenClient, has_saved_session, read_saved_token

SOURCES = ("canvas", "coursys", "crowdmark")
TERM_FILE_RE = re.compile(r"[A-Za-z0-9-]+\.json")

TOKEN_REJECTED = "Canvas rejected this token. Check that it is active and copied completely."
CANVAS_UNREACHABLE = "Could not reach canvas.sfu.ca. Check your internet connection."


def now_iso() -> str:
    """UTC in the same form as JavaScript's toISOString()."""
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


# ---------------------------------------------------------------- what is installed


def _browsers_folder(package: Path) -> Path:
    custom = os.environ.get("PLAYWRIGHT_BROWSERS_PATH")
    if custom == "0":
        return package / ".local-browsers"
    if custom:
        return Path(custom).expanduser()
    if sys.platform == "win32":
        return Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData/Local") / "ms-playwright"
    if sys.platform == "darwin":
        return Path.home() / "Library/Caches/ms-playwright"
    return Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache") / "ms-playwright"


_CHROMIUM_PROGRAMS = ("chrome-mac*/*.app/Contents/MacOS/*", "chrome-linux*/chrome", "chrome-win*/chrome.exe")


def chromium_installed() -> bool:
    """Whether the Chromium this Playwright version needs is on disk. Starting Playwright to ask it is slow."""
    try:
        spec = importlib.util.find_spec("playwright")
    except (ImportError, ValueError):
        return False
    if spec is None or not spec.origin:
        return False
    package = Path(spec.origin).parent / "driver" / "package"
    browsers = load_json(package / "browsers.json", {}).get("browsers") or []
    chromium = next((b for b in browsers if isinstance(b, dict) and b.get("name") == "chromium"), None)
    if chromium is None:
        return False
    # Older operating systems get an older build.
    revisions = {str(chromium.get("revision")), *map(str, (chromium.get("revisionOverrides") or {}).values())}
    folder = _browsers_folder(package)
    return any(
        next((folder / f"chromium-{revision}").glob(pattern), None) is not None
        for revision in revisions for pattern in _CHROMIUM_PROGRAMS
    )


# ---------------------------------------------------------------- last known state per site
# cache/auth_state.json: {"canvas": {"state": "connected", "checkedAt": "..."}, ...}


def _state_file() -> Path:
    return cache_dir() / "auth_state.json"


def record_auth(states: dict[str, str]) -> None:
    """Remember what a sync or a token check found out, e.g. {"canvas": "connected"}."""
    if states:
        found = {name: {"state": state, "checkedAt": now_iso()} for name, state in states.items()}
        save_json_atomic(_state_file(), {**load_json(_state_file(), {}), **found})


def _forget(names: Iterable[str]) -> None:
    saved = load_json(_state_file(), {})
    kept = {name: row for name, row in saved.items() if name not in set(names)}
    if kept != saved:
        save_json_atomic(_state_file(), kept)


def _changed_since(path: Path, when: dt.datetime) -> bool:
    try:
        return path.stat().st_mtime > when.timestamp()
    except OSError:
        return False


def _source_auth(name: str, has_session: bool, has_token: bool, saved: dict[str, Any]) -> dict[str, Any]:
    if not has_session and not (has_token and name == "canvas"):
        return {"state": "missing", "checkedAt": None}
    row = saved.get(name)
    state, checked_at = (row.get("state"), row.get("checkedAt")) if isinstance(row, dict) else (None, None)
    when = _when(checked_at)
    if state not in ("connected", "expired", "missing") or when is None:
        return {"state": "unchecked", "checkedAt": None}
    # Signing in again from a terminal replaces a sign-in that had expired.
    if state != "connected" and any(_changed_since(path, when) for path in (session_file(), token_file())):
        return {"state": "unchecked", "checkedAt": None}
    return {"state": state, "checkedAt": checked_at}


def _has_data() -> bool:
    terms = load_json(site_dir() / "index.json", {}).get("terms")
    for term in terms if isinstance(terms, list) else []:
        name = term.get("file") if isinstance(term, dict) else None
        if not isinstance(name, str) or not TERM_FILE_RE.fullmatch(name):
            continue
        courses = load_json(site_dir() / name, {}).get("courses")
        if any(isinstance(c, dict) and not c.get("hidden") for c in courses or []):
            return True
    return False


def get_auth_status() -> dict[str, Any]:
    """`AuthStatus` in syncTypes.ts, from local files only."""
    has_session, has_token = has_saved_session(), read_saved_token() is not None
    saved = load_json(_state_file(), {})
    return {
        "setup": {"python": True, "chromium": chromium_installed()},
        "method": "both" if has_session and has_token else "browser" if has_session else "token" if has_token else None,
        **{name: _source_auth(name, has_session, has_token, saved) for name in SOURCES},
        "hasData": _has_data(),
    }


# ---------------------------------------------------------------- changes


def save_token(raw_token: str) -> tuple[int, dict[str, Any]]:
    """Check the token with Canvas, then keep it in a file only this user can read."""
    token = raw_token.strip() if isinstance(raw_token, str) else ""
    if not 20 <= len(token) <= 200 or re.search(r"\s", token):
        return 400, {"error": "That does not look like a Canvas token. Copy the whole token, with no spaces."}
    try:
        accepted = TokenClient(token).check_auth()
    except AuthExpiredError:  # characters that no token has
        accepted = False
    except CanvasUnavailableError:
        return 502, {"error": CANVAS_UNREACHABLE}
    if not accepted:
        return 400, {"error": TOKEN_REJECTED}
    save_json_atomic(token_file(), {"token": token}, mode=0o600)
    record_auth({"canvas": "connected"})
    return 200, get_auth_status()


def delete_token() -> dict[str, Any]:
    token_file().unlink(missing_ok=True)
    _forget(["canvas"])  # it may have been the token that was checked
    return get_auth_status()


def sign_out_session() -> dict[str, Any]:
    """Remove the SFU browser session. A Canvas token is kept."""
    session_file().unlink(missing_ok=True)
    _forget(SOURCES)
    return get_auth_status()


def finish_login(sync_running: bool, sync_mode: str | None) -> tuple[int, dict[str, Any]]:
    """"Continue" during sign-in: login.py stops waiting for CourSys and Crowdmark when it sees this file."""
    if not sync_running or sync_mode != "login":
        return 409, {"error": "No SFU sign-in is currently running."}
    write_text_atomic(login_finish_file(), "")
    return 200, {"ok": True}
