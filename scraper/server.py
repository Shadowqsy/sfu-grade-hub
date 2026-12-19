"""The local web server: the built dashboard, its data files and the /api endpoints.

  python -m scraper.server [--port 5174]

It only listens on 127.0.0.1. Requests for /api, /data and /files must also name this
server in `Host` (and `Origin`), so no other website can read or change marks.
"""
from __future__ import annotations

import argparse
import json
import os
import queue
import re
import shutil
import signal
import socketserver
import subprocess
import sys
import threading
import time
import traceback
import urllib.parse
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Iterator

from . import __version__
from .common import (
    EVENT_KINDS, EVENT_PREFIX, _num, configure_utf8_stdio, copies_dir, done_deadlines_file, load_json,
    save_json_atomic, site_dir,
)
from .server_auth import (
    SOURCES, TERM_FILE_RE, delete_token, finish_login, get_auth_status, now_iso, record_auth, save_token,
    sign_out_session,
)
from .server_settings import (
    PROJECT_ROOT, SLUG_RE, child_environment, get_course_settings, save_course_settings, unhide_course,
)

APP = "sfu-grade-hub"
HOST = "127.0.0.1"
DEFAULT_PORT = 5174
DIST = PROJECT_ROOT / "dashboard" / "dist"
WINDOWS = sys.platform == "win32"

MAX_BODY_BYTES = 1024 * 1024
MAX_EVENTS = 300
MAX_STREAMS = 32
MAX_TEXT = 2000  # characters in one event field
HEARTBEAT_SECONDS = 15
KILL_AFTER_SECONDS = 5

Json = dict[str, Any]

SYNC_MODES = ("stats", "full", "offline", "login")
STAGES = {"starting", "login", "canvas", "syllabus", "coursys", "crowdmark", "copies", "stats", "done"}
UNITS = {"assignment", "activity", "assessment", "file", "deadline"}
EVENT_SOURCES = {*SOURCES, "cache"}
AUTH_STATES = {"waiting", "connected", "skipped"}


class ApiError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


# ---------------------------------------------------------------- what a sync changed


def read_terms() -> tuple[str | None, dict[str, Json]]:
    """(current term id, every term's data)."""
    index = load_json(site_dir() / "index.json", {})
    terms: dict[str, Json] = {}
    for row in index.get("terms") or []:
        if isinstance(row, dict) and TERM_FILE_RE.fullmatch(str(row.get("file"))):
            data = load_json(site_dir() / row["file"], {})
            if data:
                terms[str(row.get("id"))] = data
    current = index.get("current")
    return current if current in terms else None, terms


def _delta(before: float | None, after: float | None) -> float | None:
    return round(after - before, 2) if before is not None and after is not None else None


def _deadline_key(row: Json) -> Any:
    return row.get("id") or (row.get("courseSlug"), row.get("title"), row.get("dueAt"))


def _exam_key(row: Json) -> Any:
    return row.get("id") or (row.get("title"), row.get("date"))


def _warning_key(row: Json) -> Any:
    return row.get("source"), row.get("courseSlug"), row.get("message")


def _title_key(row: Json) -> str:
    return " ".join(str(row.get("title") or "").split()).casefold()


def _added(old: list[Json], new: list[Json], key: Callable[[Json], Any]) -> Iterator[Json]:
    known = {key(row) for row in old}
    return (row for row in new if key(row) not in known)


def diff_terms(before: Json | None, after: Json | None) -> Json | None:
    """`SyncDiff` in syncTypes.ts; None when there is no data on either side."""
    if not before and not after:
        return None
    old, new = before or {}, after or {}
    gpa_before, gpa_after = _num(old.get("gpa")), _num(new.get("gpa"))
    diff: Json = {
        "termId": new.get("termId") or old.get("termId"),
        "gpaBefore": gpa_before, "gpaAfter": gpa_after, "gpaDelta": _delta(gpa_before, gpa_after),
        "newMarks": [], "updatedMarks": [], "courseDeltas": [], "newDeadlines": [], "newExams": [], "warnings": [],
    }
    old_courses = {c["slug"]: c for c in old.get("courses") or []}
    new_courses = {c["slug"]: c for c in new.get("courses") or []}
    for slug, course in {**old_courses, **new_courses}.items():
        was, now = old_courses.get(slug, {}), new_courses.get(slug, {})
        code = str(course.get("code") or slug.upper())
        _diff_marks(diff, slug, code, was.get("assessments") or [], now.get("assessments") or [])
        percents = _num(was.get("currentPercent")), _num(now.get("currentPercent"))
        letters = was.get("letter"), now.get("letter")
        if percents[0] != percents[1] or letters[0] != letters[1]:
            diff["courseDeltas"].append({
                "slug": slug, "code": code, "before": percents[0], "after": percents[1], "delta": _delta(*percents),
                "letterBefore": letters[0], "letterAfter": letters[1],
            })
        for exam in _added(was.get("exams") or [], now.get("exams") or [], _exam_key):
            diff["newExams"].append(
                {"courseCode": code, "title": str(exam.get("title") or ""), "date": str(exam.get("date") or "")}
            )
    for row in _added(old.get("deadlines") or [], new.get("deadlines") or [], _deadline_key):
        diff["newDeadlines"].append({
            "courseCode": str(row.get("courseCode") or ""), "title": str(row.get("title") or ""),
            "dueDisplay": str(row.get("dueDisplay") or row.get("dueAt") or ""),
        })
    for row in _added(old.get("warnings") or [], new.get("warnings") or [], _warning_key):
        warning = {"source": str(row.get("source") or ""), "message": str(row.get("message") or "")}
        if row.get("courseSlug"):
            warning["courseSlug"] = row["courseSlug"]
        diff["warnings"].append(warning)
    return diff


def _diff_marks(diff: Json, slug: str, code: str, before: list[Json], after: list[Json]) -> None:
    by_id = {row["id"]: row for row in before if row.get("id")}
    by_title = {_title_key(row): row for row in before}
    for row in after:
        score = _num(row.get("score"))
        if score is None:
            continue
        old_score = _num((by_id.get(row.get("id")) or by_title.get(_title_key(row)) or {}).get("score"))
        out_of = _num(row.get("outOf")) or 0
        mark = {"courseSlug": slug, "courseCode": code, "title": str(row.get("title") or "")}
        if old_score is None:
            percent = _num(row.get("percent"))
            if percent is None and out_of:
                percent = round(score / out_of * 100, 1)
            diff["newMarks"].append({**mark, "score": score, "outOf": out_of, "percent": percent})
        elif abs(old_score - score) > 1e-9:
            diff["updatedMarks"].append({**mark, "oldScore": old_score, "newScore": score, "outOf": out_of})


# ---------------------------------------------------------------- reading the sync's output

_ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
_FIELD_VALUES = {"stage": STAGES, "unit": UNITS, "source": EVENT_SOURCES, "authState": AUTH_STATES}


def parse_line(line: str, stream: str) -> Json | None:
    """One line of output as an event without id and time. None for a blank line."""
    text = _ANSI_RE.sub("", line).strip()
    if not text:
        return None
    if stream == "stdout" and text.startswith(EVENT_PREFIX):
        event = _structured_event(text[len(EVENT_PREFIX):])
        if event is not None:
            return event
    return {"kind": "log", "detail": text[:MAX_TEXT], "stream": stream}


def _structured_event(text: str) -> Json | None:
    """None when it is not a valid event; the line is then shown in the raw log."""
    try:
        raw = json.loads(text)
    except (ValueError, RecursionError):
        return None
    if not isinstance(raw, dict) or not isinstance(raw.get("kind"), str) or raw["kind"] not in EVENT_KINDS:
        return None
    if raw.get("stage") is not None and raw["stage"] not in list(STAGES):
        return None
    event: Json = {"kind": raw["kind"]}
    for field, allowed in _FIELD_VALUES.items():
        if isinstance(raw.get(field), str) and raw[field] in allowed:
            event[field] = raw[field]
    for field in ("label", "detail"):
        if isinstance(raw.get(field), (str, int, float)) and not isinstance(raw[field], bool):
            event[field] = str(raw[field])[:MAX_TEXT]
    if "detail" not in event and isinstance(raw.get("message"), str):
        event["detail"] = raw["message"][:MAX_TEXT]
    if isinstance(raw.get("count"), int) and not isinstance(raw["count"], bool):
        event["count"] = raw["count"]
    for field in ("sensitive", "sessionExpired", "captchaBlocked"):
        if isinstance(raw.get(field), bool):
            event[field] = raw[field]
    return event


# ---------------------------------------------------------------- running a sync


def kill_tree(process: subprocess.Popen, force: bool = False) -> None:
    """Stop the process and everything it started, such as the sign-in browser."""
    try:
        if WINDOWS:
            subprocess.run(
                ["taskkill", "/PID", str(process.pid), "/T", "/F"], stdin=subprocess.DEVNULL, capture_output=True,
                timeout=10, creationflags=subprocess.CREATE_NO_WINDOW,
            )
        else:  # it leads its own process group
            os.killpg(process.pid, signal.SIGKILL if force else signal.SIGTERM)
    except (OSError, subprocess.TimeoutExpired):
        if process.poll() is None:
            process.kill()


def sync_command(mode: str, copies: bool, syllabus: bool) -> list[str]:
    command = [sys.executable, "-m", "scraper.run_sync", mode]
    if mode in ("full", "login"):
        command += ["--copies"] * copies + ["--no-syllabus"] * (not syllabus)
    return command


class SyncRunner:
    """Runs one sync at a time and tells every open page about it."""

    def __init__(self, command: Callable[[str, bool, bool], list[str]] = sync_command) -> None:
        self._command = command
        self._lock = threading.RLock()
        self._idle = threading.Condition(self._lock)
        self._clients: set[queue.SimpleQueue] = set()
        self._events: deque[Json] = deque(maxlen=MAX_EVENTS)
        self._next_id = 1
        self._process: subprocess.Popen | None = None
        self._flags: set[str] = set()  # reported by the sync itself
        self._auth: dict[str, str] = {}
        self._used_cache = False
        self._cancelled = False
        self._saving = False
        self._closing = False
        self.running = False
        self.mode: str | None = None
        self._stage: str | None = None
        self._started_at: str | None = None
        self._last_result: Json | None = None

    # ---- what pages see

    def status(self) -> Json:
        with self._lock:
            return {
                "running": self.running, "mode": self.mode, "stage": self._stage, "startedAt": self._started_at,
                "events": list(self._events), "lastResult": self._last_result,
            }

    def subscribe(self) -> tuple[queue.SimpleQueue, Json]:
        """A queue of later events and the state up to now, with no event missed or sent twice."""
        with self._lock:
            if len(self._clients) >= MAX_STREAMS:
                raise ApiError(503, "Too many open pages.")
            client: queue.SimpleQueue = queue.SimpleQueue()
            self._clients.add(client)
            if self._closing:
                client.put(None)
            return client, self.status()

    def unsubscribe(self, client: queue.SimpleQueue) -> None:
        with self._lock:
            self._clients.discard(client)

    def _emit(self, event: Json) -> None:
        with self._lock:
            event = {"id": self._next_id, "ts": now_iso(), **event}
            self._next_id += 1
            if event["kind"] in ("stage", "complete") and event.get("stage"):
                self._stage = event["stage"]
            self._events.append(event)
            for client in self._clients:
                client.put(event)

    # ---- start and stop

    def start(self, mode: str, copies: bool, syllabus: bool) -> Json:
        with self._lock:
            if self._closing:
                raise ApiError(409, "SFU Grade Hub is shutting down.")
            if self.running:
                raise ApiError(409, "A sync is already running.")
            if self._saving:
                raise ApiError(409, "Course settings are being saved. Try again in a moment.")
            before = read_terms()[1]
            options: Json = (
                {"creationflags": subprocess.CREATE_NO_WINDOW} if WINDOWS else {"start_new_session": True}
            )
            started, started_at = time.monotonic(), now_iso()
            try:
                process = subprocess.Popen(
                    self._command(mode, copies, syllabus), cwd=PROJECT_ROOT, env=child_environment(),
                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    encoding="utf-8", errors="replace", **options,
                )
            except OSError as e:
                raise ApiError(500, f"The sync could not be started: {e.strerror or type(e).__name__}") from None
            self._process = process
            self._events.clear()
            self._flags, self._auth, self._used_cache, self._cancelled = set(), {}, False, False
            self.running, self.mode, self._stage, self._started_at = True, mode, "starting", started_at
            threading.Thread(target=self._follow, args=(process, mode, before, started), daemon=True).start()
            return {"ok": True, "mode": mode, "startedAt": started_at}

    def cancel(self) -> bool:
        with self._lock:
            process = self._process
            if process is None or self._cancelled or process.poll() is not None:
                return self._cancelled and self.running
            self._cancelled = True
            self._emit({"kind": "log", "detail": "Cancelled by you."})
        kill_tree(process)
        return True

    def _follow(self, process: subprocess.Popen, mode: str, before: dict[str, Json], started: float) -> None:
        readers = [
            threading.Thread(target=self._read, args=(process, pipe, name), daemon=True)
            for pipe, name in ((process.stdout, "stdout"), (process.stderr, "stderr"))
        ]
        for reader in readers:
            reader.start()
        while True:
            try:
                code = process.wait(timeout=0.5 if not self._cancelled else KILL_AFTER_SECONDS)
                break
            except subprocess.TimeoutExpired:
                if self._cancelled:
                    kill_tree(process, force=True)
        if self._cancelled and not WINDOWS:
            kill_tree(process, force=True)  # anything it left behind
        for reader in readers:
            reader.join(timeout=3)  # a program it left open can keep the pipe open
        try:
            current, after = read_terms()
            diff = diff_terms(before.get(current or ""), after.get(current or ""))
        except Exception:  # the sync itself is finished, whatever its data looks like
            traceback.print_exc()
            diff = None
        self._finish(mode, code, round((time.monotonic() - started) * 1000), diff)

    def _read(self, process: subprocess.Popen, pipe: Any, stream: str) -> None:
        with pipe:
            for line in pipe:
                event = parse_line(line, stream)
                if event is not None:
                    self._take(process, event)

    def _take(self, process: subprocess.Popen, event: Json) -> None:
        with self._lock:
            if process is not self._process:
                return  # printed after that sync was already reported as finished
            self._flags |= {f for f in ("sessionExpired", "captchaBlocked") if event.get(f)}
            source = event.get("source")
            if event["kind"] == "auth" and source in SOURCES and event.get("authState") in ("connected", "skipped"):
                self._auth[source] = "connected" if event["authState"] == "connected" else "missing"
            elif event["kind"] == "item" and source in SOURCES and "count" in event:
                self._auth[source] = "connected"
            elif event["kind"] == "warning" and source == "cache":
                self._used_cache = True
            # Only the server knows the exit code and the changes, so it sends "complete" itself.
            if event["kind"] != "complete":
                self._emit(event)

    def _finish(self, mode: str, code: int, duration: int, diff: Json | None) -> None:
        with self._lock:
            expired = code == 3 or "sessionExpired" in self._flags
            result = {
                "exitCode": code, "durationMs": duration, "sessionExpired": expired,
                "captchaBlocked": code == 2 or "captchaBlocked" in self._flags, "diff": diff,
            }
            if mode != "offline":
                self._record_auth(mode, code, expired)
            self._last_result = {"mode": mode, **result, "finishedAt": now_iso()}
            self._process = None
            self.running = False
            label = "Sync finished" if code == 0 else f"Sync ended with exit code {code}"
            self._emit({"kind": "complete", "stage": "done", "label": label, **result})
            self._idle.notify_all()

    def _record_auth(self, mode: str, code: int, expired: bool) -> None:
        states = dict(self._auth)
        if code == 0 and not self._used_cache:
            states["canvas"] = "connected"
        elif expired and mode != "login":  # closing the sign-in window says nothing about the saved one
            states["canvas"] = "expired"
        try:
            record_auth(states)
        except OSError as e:
            print(f"Could not save the sign-in status: {type(e).__name__}", file=sys.stderr)

    # ---- settings and shutdown

    def while_saving(self, save: Callable[[], Any]) -> Any:
        """Run `save` with no sync or other save at the same time."""
        with self._lock:
            if self._closing:
                raise ApiError(409, "SFU Grade Hub is shutting down.")
            if self.running:
                raise ApiError(409, "A sync is running. Try again when it finishes.")
            if self._saving:
                raise ApiError(409, "Another save is still running. Try again in a moment.")
            self._saving = True
        try:
            return save()
        finally:
            with self._lock:
                self._saving = False
                self._idle.notify_all()

    def begin_close(self) -> None:
        """Refuse new work and stop a running sync."""
        with self._lock:
            self._closing = True
        self.cancel()

    def close(self) -> None:
        """Wait for the sync to stop, or for a save to finish or be rolled back, then end the open streams."""
        self.begin_close()
        with self._lock:
            self._idle.wait_for(lambda: not self.running and not self._saving, timeout=KILL_AFTER_SECONDS + 3)
            for client in self._clients:
                client.put(None)


# ---------------------------------------------------------------- checked-off deadlines

_done_lock = threading.Lock()


def read_done(term_id: Any) -> Json:
    """`exists` is False when this term was never saved."""
    if not isinstance(term_id, str) or not SLUG_RE.fullmatch(term_id):
        raise ApiError(400, "Invalid or missing termId.")
    saved = load_json(done_deadlines_file(), {})
    ids = saved.get(term_id)
    return {
        "termId": term_id, "ids": [i for i in ids if isinstance(i, str)] if isinstance(ids, list) else [],
        "exists": term_id in saved,
    }


def save_done(body: Json) -> Json:
    term_id, ids = body.get("termId"), body.get("ids")
    if not isinstance(term_id, str) or not SLUG_RE.fullmatch(term_id):
        raise ApiError(400, "Invalid or missing termId.")
    if not isinstance(ids, list) or len(ids) > 1000:
        raise ApiError(400, "ids must be a list of at most 1000 deadline ids.")
    if not all(isinstance(i, str) and i.strip() and len(i) <= 200 for i in ids):
        raise ApiError(400, "Every id must be text of 1 to 200 characters.")
    ids = list(dict.fromkeys(ids))
    with _done_lock:
        save_json_atomic(done_deadlines_file(), {**load_json(done_deadlines_file(), {}), term_id: ids})
    return {"ok": True, "termId": term_id, "ids": ids}


# ---------------------------------------------------------------- HTTP

# Fixed here, because Python's own table follows the Windows registry, which is often wrong for .js.
MIME_TYPES = {
    ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8", ".map": "application/json; charset=utf-8",
    ".txt": "text/plain; charset=utf-8", ".webmanifest": "application/manifest+json",
    ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf",
    ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".webp": "image/webp", ".gif": "image/gif", ".ico": "image/x-icon", ".pdf": "application/pdf",
}
# Saved copies that may open in the browser. Anything else, such as HTML, could run as part of this app.
INLINE_COPIES = {".pdf", ".png", ".jpg", ".jpeg", ".webp", ".gif"}
GUARDED = ("/api", "/data", "/files")
HTML_CSP = (
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; "
    "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'"
)


def file_inside(root: Path, relative: str) -> Path | None:
    """The existing file at `relative` inside `root`, else None. Links that lead outside are refused."""
    parts = relative.split("/")
    # ":" is a drive letter or an alternate data stream on Windows.
    if re.search(r"[\\:\x00-\x1f]", relative) or any(part in ("", ".", "..") for part in parts):
        return None
    try:
        real_root = root.resolve()
        path = real_root.joinpath(*parts).resolve()
        return path if path.is_relative_to(real_root) and path.is_file() else None
    except (OSError, ValueError):
        return None


class HubServer(ThreadingHTTPServer):
    daemon_threads = True
    # On Windows this option would let two programs use the same port.
    allow_reuse_address = not WINDOWS

    def __init__(self, port: int, runner: SyncRunner | None = None) -> None:
        self.runner = runner or SyncRunner()
        super().__init__((HOST, port), Handler)

    def server_bind(self) -> None:
        # HTTPServer.server_bind also looks up this computer's name, which can take seconds.
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = HOST, self.server_address[1]

    def handle_error(self, request: Any, client_address: Any) -> None:
        if not isinstance(sys.exc_info()[1], (ConnectionError, TimeoutError)):
            super().handle_error(request, client_address)


class Handler(BaseHTTPRequestHandler):
    server: HubServer
    protocol_version = "HTTP/1.1"
    server_version = f"SFUGradeHub/{__version__}"
    sys_version = ""
    timeout = 60  # seconds a page may keep an idle connection

    def log_message(self, format: str, *args: Any) -> None:
        pass  # addresses contain course names

    def do_GET(self) -> None:
        self._handle()

    do_HEAD = do_POST = do_DELETE = do_GET

    # ---- answers

    def _start(self, status: int, content_type: str, length: int | None, headers: dict[str, str]) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        if length is not None:
            self.send_header("Content-Length", str(length))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Referrer-Policy", "no-referrer")
        if self.close_connection:
            self.send_header("Connection", "close")
        for name, value in headers.items():
            self.send_header(name, value)
        self.end_headers()

    def _json(self, status: int, body: Any) -> None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8", errors="replace")
        self._start(status, MIME_TYPES[".json"], len(data), {"Cache-Control": "no-store"})
        if self.command != "HEAD":
            self.wfile.write(data)

    def _file(self, path: Path, content_type: str, headers: dict[str, str]) -> None:
        try:
            file = path.open("rb")
        except OSError:
            return self._json(404, {"error": "Not found"})
        with file:
            size = os.fstat(file.fileno()).st_size
            self._start(200, content_type, size, headers)
            if self.command != "HEAD":
                shutil.copyfileobj(file, self.wfile)

    # ---- request

    def _handle(self) -> None:
        self._answered = False
        try:
            self._route()
        except ApiError as e:
            self._json(e.status, {"ok": False, "error": str(e)})
        except (ConnectionError, TimeoutError):
            self.close_connection = True
        except Exception:
            traceback.print_exc()
            self.close_connection = True
            if not self._answered:
                self._json(500, {"ok": False, "error": "Something went wrong in SFU Grade Hub. Its window has the details."})

    def send_response(self, code: int, message: str | None = None) -> None:
        self._answered = True
        super().send_response(code, message)

    def _read_body(self) -> bytes:
        """Always read, also before a refusal: what is left would be taken for the next request."""
        length = self.headers.get("Content-Length", "0").strip()
        if "Transfer-Encoding" in self.headers or not re.fullmatch(r"[0-9]{1,15}", length):
            self.close_connection = True
            raise ApiError(400, "The request has no valid Content-Length.")
        if int(length) > MAX_BODY_BYTES:
            self.close_connection = True
            raise ApiError(413, "The request is too large.")
        return self.rfile.read(int(length))

    def _is_local(self) -> bool:
        """Sent to this server by name and, when the browser says so, from its own pages."""
        port = self.server.server_port
        hosts, origins = self.headers.get_all("Host") or [], self.headers.get_all("Origin") or []
        if len(hosts) != 1 or hosts[0].strip().lower() not in (f"127.0.0.1:{port}", f"localhost:{port}"):
            return False
        if any(origin.strip().lower() != f"http://{hosts[0].strip().lower()}" for origin in origins):
            return False
        sites = self.headers.get_all("Sec-Fetch-Site") or []
        if any(site.strip().lower() in ("cross-site", "same-site") for site in sites):
            return False
        if self.command in ("POST", "DELETE"):
            content_type = self.headers.get("Content-Type", "").split(";")[0].strip().lower()
            return content_type == "application/json"
        return True

    def _route(self) -> None:
        body = self._read_body()
        raw_path, _, query = self.path.partition("?")
        try:
            path = urllib.parse.unquote(raw_path, errors="strict")
        except UnicodeDecodeError:
            raise ApiError(400, "Invalid address.") from None
        # The decoded path is checked and used from here on, so an encoded one cannot pass the guard.
        area = next((name for name in GUARDED if path == name or path.startswith(f"{name}/")), None)
        if area and not self._is_local():
            raise ApiError(403, "Forbidden origin")
        if area == "/api":
            return self._api(path, urllib.parse.parse_qs(query), body)
        if self.command not in ("GET", "HEAD"):
            raise ApiError(405, "Method not allowed.")
        if area == "/data":
            return self._data(path)
        if area == "/files":
            return self._copy(path)
        self._static(path)

    # ---- files

    def _data(self, path: str) -> None:
        name = path.removeprefix("/data/")
        found = file_inside(site_dir(), name) if TERM_FILE_RE.fullmatch(name) else None
        if found is None:
            return self._json(404, {"error": "Not found"})
        self._file(found, MIME_TYPES[".json"], {"Cache-Control": "no-store"})

    def _copy(self, path: str) -> None:
        found = file_inside(copies_dir(), path.removeprefix("/files/"))
        if found is None:
            return self._json(404, {"error": "Not found"})
        kind = found.suffix.lower()
        inline = kind in INLINE_COPIES
        name = urllib.parse.quote(found.name, safe="")
        self._file(found, MIME_TYPES[kind] if inline else "application/octet-stream", {
            "Cache-Control": "no-store",
            "Content-Disposition": f"{'inline' if inline else 'attachment'}; filename*=UTF-8''{name}",
        })

    def _static(self, path: str) -> None:
        found = file_inside(DIST, path.strip("/"))
        if found is None and "." in path.rpartition("/")[2] and path != "/index.html":
            # A missing script must not be answered with a page.
            return self._json(404, {"error": "Not found"})
        page = found or DIST / "index.html"  # the dashboard itself handles addresses like /course/...
        if not page.is_file():
            raise ApiError(503, "The dashboard has not been built. Run: npm install && npm run build")
        hashed = path.startswith("/assets/")  # Vite puts a hash in these names
        headers = {
            "Cache-Control": "public, max-age=31536000, immutable" if hashed and found else "no-cache",
        }
        if page.suffix.lower() == ".html":
            headers["Content-Security-Policy"] = HTML_CSP
        self._file(page, MIME_TYPES.get(page.suffix.lower(), "application/octet-stream"), headers)

    # ---- API

    def _api(self, path: str, query: dict[str, list[str]], body: bytes) -> None:
        runner = self.server.runner
        term_id = query.get("termId", [None])[0]
        routes: dict[str, dict[str, Callable[[], Any]]] = {
            "/api/health": {"GET": lambda: {"app": APP, "version": __version__, "port": self.server.server_port}},
            "/api/shutdown": {"POST": self._shutdown},
            "/api/sync/status": {"GET": runner.status},
            "/api/sync/stream": {"GET": self._stream},
            "/api/sync/start": {"POST": lambda: self._start_sync(self._object(body))},
            "/api/sync/cancel": {"POST": lambda: {"ok": True, "cancelled": runner.cancel()}},
            "/api/auth/status": {"GET": get_auth_status},
            "/api/auth/token": {
                "POST": lambda: save_token(self._object(body).get("token")), "DELETE": delete_token,
            },
            "/api/auth/session": {"DELETE": lambda: runner.while_saving(sign_out_session)},
            "/api/auth/login/finish": {"POST": lambda: finish_login(runner.running, runner.mode)},
            "/api/done-deadlines": {"GET": lambda: read_done(term_id), "POST": lambda: save_done(self._object(body))},
        }
        methods = routes.get(path)
        course = re.fullmatch(r"/api/course-settings/([^/]*)(/unhide)?", path)
        if course:
            slug = course[1]
            if course[2]:
                methods = {"POST": lambda: runner.while_saving(lambda: unhide_course(slug, term_id))}
            else:
                methods = {
                    "GET": lambda: get_course_settings(slug, term_id),
                    "POST": lambda: runner.while_saving(
                        lambda: save_course_settings(slug, self._object(body), term_id)
                    ),
                }
        if methods is None:
            raise ApiError(404, "Not found")
        action = methods.get(self.command)
        if action is None:
            raise ApiError(405, "Method not allowed.")
        answer = action()
        if isinstance(answer, tuple):
            self._json(*answer)
        elif answer is not None:
            self._json(200, answer)

    @staticmethod
    def _object(body: bytes) -> Json:
        try:
            data = json.loads(body) if body.strip() else {}
        except (ValueError, RecursionError):
            raise ApiError(400, "The request is not valid JSON.") from None
        if not isinstance(data, dict):
            raise ApiError(400, "The request must be a JSON object.")
        return data

    def _start_sync(self, body: Json) -> Json:
        mode = body.get("mode", "stats")
        if not isinstance(mode, str) or mode not in SYNC_MODES:
            raise ApiError(400, f"mode must be one of {', '.join(SYNC_MODES)}.")
        for flag in ("copies", "syllabus"):
            if not isinstance(body.get(flag, False), bool):
                raise ApiError(400, f"{flag} must be true or false.")
        return self.server.runner.start(mode, body.get("copies", False), body.get("syllabus", True))

    def _shutdown(self) -> None:
        self.server.runner.begin_close()
        self.close_connection = True
        self._json(200, {"ok": True})

        def stop() -> None:
            time.sleep(0.15)  # let the answer reach the page
            self.server.shutdown()

        threading.Thread(target=stop, daemon=True).start()

    def _stream(self) -> None:
        self.close_connection = True
        client, status = self.server.runner.subscribe()
        try:
            self._start(200, "text/event-stream; charset=utf-8", None, {
                "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no",
            })
            self._send_text(f"event: status\ndata: {json.dumps(status)}\n\n")
            while True:
                try:
                    event = client.get(timeout=HEARTBEAT_SECONDS)
                except queue.Empty:
                    self._send_text(": keepalive\n\n")
                    continue
                if event is None:
                    return
                self._send_text(f"data: {json.dumps(event)}\n\n")
        finally:
            self.server.runner.unsubscribe(client)

    def _send_text(self, text: str) -> None:
        self.wfile.write(text.encode())
        self.wfile.flush()


# ---------------------------------------------------------------- entry point


def _stop_requested(signum: int, _frame: Any) -> None:
    raise KeyboardInterrupt


def main(argv: list[str] | None = None) -> int:
    configure_utf8_stdio()
    parser = argparse.ArgumentParser(prog="scraper.server", description="Local server for SFU Grade Hub.")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--host", default=HOST, choices=[HOST], help="only this computer can connect")
    args = parser.parse_args(argv)

    try:
        server = HubServer(args.port)
    except (OSError, OverflowError) as e:
        print(f"Could not use port {args.port}: {e}", file=sys.stderr)
        return 1
    for name in ("SIGTERM", "SIGHUP"):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), _stop_requested)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.runner.close()
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
