"""Paths, safe file writes, parsing helpers and the event format shared by the backend."""
from __future__ import annotations

import contextlib
import datetime as dt
import json
import math
import os
import re
import sys
import tempfile
import time
import urllib.parse
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

CANVAS_BASE_URL = "https://canvas.sfu.ca"
TZ = ZoneInfo("America/Vancouver")  # Windows gets its time zones from the tzdata package
POSIX = os.name == "posix"

# ---------------------------------------------------------------- paths
# Everything personal lives in the user's app-data folder, so replacing the program
# folder with a newer release keeps it and the repository never contains it.


def data_dir() -> Path:
    """The app-data folder. Read on every call, so HUB_DATA_DIR can change at any time."""
    override = os.environ.get("HUB_DATA_DIR")
    if override:
        return Path(override).expanduser().resolve()
    if sys.platform == "win32":
        base = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData/Local")
    elif sys.platform == "darwin":
        base = Path.home() / "Library/Application Support"
    else:
        base = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
    return base / "sfu-grade-hub"


def _folder(name: str = "") -> Path:
    path = data_dir() / name
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if POSIX:
        with contextlib.suppress(OSError):
            os.chmod(path, 0o700)
    return path


def config_dir() -> Path:
    """Settings the student can edit."""
    return _folder("config")


def cache_dir() -> Path:
    """Data a sync can collect again."""
    return _folder("cache")


def site_dir() -> Path:
    """JSON files served to the dashboard."""
    return _folder("site")


def copies_dir() -> Path:
    """Saved Crowdmark PDFs."""
    return _folder("copies")


def private_dir() -> Path:
    """Sign-in secrets. Only the current user can open it."""
    path = data_dir() / "private"
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if POSIX:
        os.chmod(path, 0o700)
    return path


def schemes_file() -> Path:
    return config_dir() / "grading_schemes.json"


def stats_config_file() -> Path:
    return config_dir() / "stats_config.json"


def ignored_courses_file() -> Path:
    return config_dir() / "ignored_courses.txt"


def done_deadlines_file() -> Path:
    return config_dir() / "done_deadlines.json"


def courses_cache_file() -> Path:
    return cache_dir() / "courses.json"


def raw_cache_file() -> Path:
    return cache_dir() / "raw.json"


def class_stats_file() -> Path:
    return cache_dir() / "class_stats.json"


def history_file() -> Path:
    return _folder() / "history.json"  # not in cache/: it cannot be collected again


def copies_manifest_file() -> Path:
    return copies_dir() / "manifest.json"


def sync_lock_file() -> Path:
    return cache_dir() / "sync.lock"


def login_finish_file() -> Path:
    return cache_dir() / "login_finish"


def session_file() -> Path:
    return private_dir() / "session.json"


def token_file() -> Path:
    return private_dir() / "auth.json"


def posix_rel(path: Path, root: Path) -> str:
    """Relative path with forward slashes on every system."""
    return path.relative_to(root).as_posix()


# ---------------------------------------------------------------- files


def configure_utf8_stdio() -> None:
    """Windows consoles default to a legacy code page that cannot print every title."""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")


_REPLACE_TRIES = 5


def _replace(source: str, target: Path) -> None:
    """os.replace, retried: on Windows it fails while a virus scanner or reader has the file open."""
    for attempt in range(1, _REPLACE_TRIES + 1):
        try:
            os.replace(source, target)
            return
        except OSError:
            if attempt == _REPLACE_TRIES:
                raise
            time.sleep(0.1)


def write_text_atomic(path: Path, text: str, *, mode: int | None = None) -> None:
    """Write through a temporary file, so a reader or a crash never sees half a file."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    # mkstemp creates the file as 0600, so a secret is never readable by others, even briefly.
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
        if mode is not None and POSIX:
            os.chmod(tmp, mode)
        _replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def load_json(path: Path, default: Any) -> Any:
    """`default` when the file is missing, broken, or holds another type than `default`."""
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return default
    return data if default is None or isinstance(data, type(default)) else default


def save_json_atomic(path: Path, data: Any, *, mode: int | None = None) -> None:
    # NaN and Infinity are refused, because browsers cannot parse them.
    write_text_atomic(path, json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False) + "\n", mode=mode)


_INVALID_FILENAME = re.compile(r'[<>:"/\\|?*\x00-\x1f\x7f]+')
_RESERVED_FILENAME = re.compile(r"(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\..*)?", re.IGNORECASE)


def clean_title(title: str, max_len: int = 80) -> str:
    """A file name that works on Windows, macOS and Linux."""
    name = " ".join(_INVALID_FILENAME.sub(" ", str(title)).split())
    name = name[:max_len].strip(" .") or "untitled"
    # Leave room for the collision suffix and extension on byte-limited volumes.
    name = name.encode("utf-8")[:224].decode("utf-8", errors="ignore").rstrip(" .")
    if _RESERVED_FILENAME.fullmatch(name.partition(".")[0].rstrip()):
        name = f"_{name}"[:max_len].rstrip(" .")
    return name


# ---------------------------------------------------------------- parsing


def _num(value: Any) -> float | None:
    """A finite number, or None."""
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return number if math.isfinite(number) else None


def _when(iso: Any) -> dt.datetime | None:
    """ISO timestamp as an aware datetime; one without an offset is taken as Vancouver time."""
    if not iso:
        return None
    try:
        when = dt.datetime.fromisoformat(str(iso).strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    return when if when.tzinfo else when.replace(tzinfo=TZ)


def _date(iso: Any) -> str | None:
    """ISO timestamp as a Vancouver date, YYYY-MM-DD."""
    when = _when(iso)
    return when.astimezone(TZ).date().isoformat() if when else None


_SECRET_PARAM = re.compile(
    r"(?:.*token|.*verifier|.*signature|.*credential|.*password|passwd|userpass|.*secret|api_?key|sig|sid|ticket)",
    re.IGNORECASE,
)


def sanitize_url_tokens(url: str) -> str:
    """The URL without sign-in details, so it can be logged or saved."""
    if not url:
        return ""
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError:
        return ""

    def keep(text: str) -> str:
        pairs = text.split("&")
        return "&".join(p for p in pairs if not _SECRET_PARAM.fullmatch(urllib.parse.unquote_plus(p.split("=", 1)[0])))

    return urllib.parse.urlunsplit(
        (parts.scheme, parts.netloc.rpartition("@")[2], parts.path, keep(parts.query), keep(parts.fragment))
    )


# ---------------------------------------------------------------- problems and progress


class ScrapeHealth:
    """Collects problems that do not stop a sync, so a partial one never looks complete."""

    def __init__(self) -> None:
        self.warnings: list[dict[str, str]] = []

    def warn(self, source: str, message: str, course_slug: str | None = None) -> None:
        entry = {"source": source, "message": message}
        if course_slug:
            entry["courseSlug"] = course_slug
        if entry not in self.warnings:
            self.warnings.append(entry)

    def reset(self) -> None:
        self.warnings.clear()


HEALTH = ScrapeHealth()

EVENT_PREFIX = "@@hub "
EVENT_KINDS = frozenset({"stage", "item", "warning", "log", "complete", "auth"})


def emit_event(kind: str, **fields: Any) -> None:
    """Print one progress event for the server. The fields are those of SyncEvent in syncTypes.ts."""
    if kind not in EVENT_KINDS:
        raise ValueError(f"unknown event kind: {kind!r}")
    payload = {"kind": kind, **fields}
    print(f"{EVENT_PREFIX}{json.dumps(payload, ensure_ascii=False)}", flush=True)
