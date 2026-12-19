"""Command line entry of the sync. The local server starts it and reads its "@@hub" lines.

    python -m scraper.run_sync <quick|stats|full|offline|login> [--copies] [--no-syllabus] [--recompute-grades] [--term <termId>]

quick and stats read marks; full also reads the weights of every course again; offline rebuilds the
dashboard from saved data; login opens the SFU sign-in and then runs a full sync.
"""
from __future__ import annotations

import argparse
import contextlib
import json
import os
import re
import signal
import sys
import time
from pathlib import Path
from typing import Iterator, NoReturn

from .browser_session import BrowserSetupError, CaptchaError
from .common import HEALTH, _replace, configure_utf8_stdio, emit_event, sync_lock_file
from .http_client import AuthExpiredError, CanvasUnavailableError
from .login import run_login
from .stats_sync import NoSavedData, NotSignedIn, sync_all

OK, FAILED, CAPTCHA, NOT_SIGNED_IN, SETUP_INCOMPLETE, BUSY = range(6)
MAX_LOCK_HOURS = 6  # longer than any sync; after that the process id may belong to another program


# ---------------------------------------------------------------- one sync at a time


class AlreadyRunning(Exception):
    pass


def pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if sys.platform == "win32":
        # os.kill(pid, 0) would end the process on Windows.
        import ctypes
        from ctypes import wintypes

        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
        kernel.GetExitCodeProcess.argtypes = (wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD))
        kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
        handle = kernel.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return ctypes.get_last_error() == 5  # access denied: it exists
        try:
            code = wintypes.DWORD()
            return bool(kernel.GetExitCodeProcess(handle, ctypes.byref(code))) and code.value == 259  # STILL_ACTIVE
        finally:
            kernel.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except (PermissionError, OverflowError):
        return True
    return True


def _is_stale(path: Path, text: str) -> bool:
    try:
        age = time.time() - path.stat().st_mtime
    except OSError:
        return True
    try:
        pid = int(json.loads(text)["pid"])
    except (ValueError, KeyError, TypeError):
        return age > 10  # otherwise another sync may be writing it right now
    return not pid_alive(pid) or age > MAX_LOCK_HOURS * 3600


def _read(path: Path) -> str | None:
    try:
        return path.read_text(encoding="utf-8")
    except OSError:
        return None


@contextlib.contextmanager
def sync_lock() -> Iterator[None]:
    """Raises AlreadyRunning while another sync runs. A lock left by a crash is taken over."""
    path = sync_lock_file()
    mine = json.dumps({"pid": os.getpid(), "startedAt": time.time()})
    for _ in range(3):
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except (FileExistsError, PermissionError):  # Windows can report the second while a file is being deleted
            text = _read(path)
            if text is None:
                time.sleep(0.1)
                continue
            if not _is_stale(path, text):
                raise AlreadyRunning from None
            _remove_stale(path, text)
            continue
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(mine)
        break
    else:
        raise AlreadyRunning
    try:
        yield
    finally:
        if _read(path) == mine:
            path.unlink(missing_ok=True)


def _remove_stale(path: Path, text: str) -> None:
    """Move the old lock away, so that of two syncs that see it only one can remove it."""
    aside = path.with_name(f"{path.name}.{os.getpid()}")
    try:
        _replace(str(path), aside)
    except OSError:
        return
    if _read(aside) != text:  # another sync replaced it in between: give it back
        with contextlib.suppress(OSError):
            os.link(aside, path)
    aside.unlink(missing_ok=True)


# ---------------------------------------------------------------- running


def _report_warnings() -> None:
    for warning in HEALTH.warnings:
        source = {"source": warning["source"]} if warning["source"] in ("canvas", "coursys", "crowdmark", "cache") else {}
        emit_event("warning", detail=warning["message"], **source)


def run(mode: str, *, copies: bool = False, syllabus: bool = True, term_id: str | None = None) -> int:
    """Run one mode. Returns the exit code; what went wrong is the last line on stderr."""
    emit_event("stage", stage="starting", label="Starting")
    if mode == "login":
        code = run_login()
        if code != OK:
            message = {
                CAPTCHA: "The sign-in was stopped by a CAPTCHA.", NOT_SIGNED_IN: "The sign-in did not finish.",
            }.get(code)
            if message:  # a setup problem was already explained
                print(message, file=sys.stderr)
            return code
        mode = "full"
    try:
        sync_all(mode, copies=copies, syllabus=syllabus, term_id=term_id)
    except (NotSignedIn, AuthExpiredError) as e:
        return _failed(e, NOT_SIGNED_IN)
    except CaptchaError as e:
        return _failed(e, CAPTCHA)
    except BrowserSetupError as e:
        return _failed(e, SETUP_INCOMPLETE)
    except (CanvasUnavailableError, NoSavedData) as e:
        return _failed(e, FAILED)
    _report_warnings()
    emit_event("stage", stage="done", label="Done")
    return OK


def _failed(error: Exception, code: int) -> int:
    _report_warnings()
    print(error, file=sys.stderr, flush=True)
    return code


def _stop(*_: object) -> None:
    raise SystemExit(FAILED)  # runs the cleanup, so the browser closes and the lock goes away


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:  # argparse would exit with 2, which means CAPTCHA here
        self.print_usage(sys.stderr)
        self.exit(FAILED, f"{message}\n")


def main(argv: list[str] | None = None) -> int:
    configure_utf8_stdio()
    parser = _Parser(prog="python -m scraper.run_sync", description="Update the SFU Grade Hub data.")
    parser.add_argument("mode", choices=("quick", "stats", "full", "offline", "login"))
    parser.add_argument("--copies", action="store_true", help="also save Crowdmark PDFs")
    parser.add_argument("--no-syllabus", action="store_true", help="do not look for grading weights")
    parser.add_argument("--recompute-grades", action="store_true", help="work out every grade again (always done)")
    parser.add_argument("--term", metavar="ID", help="with offline: rebuild only this term, such as 2030-spring")
    args = parser.parse_args(argv)
    if args.term and not re.fullmatch(r"\d{4}-(?:spring|summer|fall)", args.term):
        parser.error("--term must look like 2030-spring")
    signal.signal(signal.SIGTERM, _stop)
    try:
        with sync_lock():
            return run(args.mode, copies=args.copies, syllabus=not args.no_syllabus, term_id=args.term)
    except AlreadyRunning:
        print("Another sync is already running.", file=sys.stderr)
        return BUSY
    except KeyboardInterrupt:
        print("Stopped.", file=sys.stderr)
        return FAILED
    except Exception as e:
        # The message could hold a URL or a path, so only the kind of error is printed.
        place = e.__traceback__
        while place and place.tb_next:
            place = place.tb_next
        where = f" in {Path(place.tb_frame.f_code.co_filename).name}:{place.tb_lineno}" if place else ""
        print(f"The sync failed ({type(e).__name__}{where}).", file=sys.stderr)
        return FAILED


if __name__ == "__main__":
    sys.exit(main())
