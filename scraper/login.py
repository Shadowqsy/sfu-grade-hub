"""SFU sign-in in a visible browser window. It notices by itself when each site is connected.

Nothing is read from the terminal, so it works the same when the local server starts it.
"""
from __future__ import annotations

import json
import sys
import time
from typing import Any, Callable

from .browser_session import (
    BrowserSession, BrowserSetupError, detect_captcha, is_login_url, run_in_browser_thread, save_storage_state,
)
from .common import CANVAS_BASE_URL, emit_event, login_finish_file
from .coursys import HOME as COURSYS_HOME
from .crowdmark import SIGN_IN as CROWDMARK_SIGN_IN
from .crowdmark import crowdmark_ok, launch_from_canvas, launch_urls
from .http_client import AuthExpiredError, BrowserClient, strip_xssi_prefix

OK, CAPTCHA, NOT_SIGNED_IN, SETUP_INCOMPLETE = 0, 2, 3, 4
POLL_MS = 1500
OPTIONAL_TIMEOUT_S = 60


def canvas_ok(context: Any) -> bool:
    """Whether Canvas accepts the sign-in. A network problem counts as "not yet"."""
    try:
        response = context.request.get(f"{CANVAS_BASE_URL}/api/v1/users/self", timeout=10000, max_redirects=0)
        try:
            if response.status != 200:
                return False
            data = json.loads(strip_xssi_prefix(response.text()))
        finally:
            response.dispose()
    except Exception:
        return False
    return isinstance(data, dict) and bool(data.get("id"))


def coursys_ok(context: Any) -> bool:
    """Whether CourSys accepts the sign-in. Signed out, its home page redirects to the sign-in page."""
    try:
        response = context.request.get(COURSYS_HOME, timeout=10000, max_redirects=0)
        try:
            return response.status == 200 and not is_login_url(response.url)
        finally:
            response.dispose()
    except Exception:
        return False


class _Window:
    """The open pages. The student can close any of them, or all."""

    def __init__(self, session: BrowserSession) -> None:
        self.context = session.context
        self._browser = session.browser

    @property
    def open(self) -> bool:
        return self._browser.is_connected() and any(not p.is_closed() for p in self.context.pages)

    def wait(self, ms: int) -> bool:
        """Wait while the browser keeps working (time.sleep would freeze it). False when it was closed."""
        page = next((p for p in self.context.pages if not p.is_closed()), None)
        if page is None or not self._browser.is_connected():
            return False
        try:
            page.wait_for_timeout(ms)
        except Exception:  # this page was closed while waiting
            pass
        return self.open

    def show(self, url: str) -> Any | None:
        try:
            page = self.context.new_page()
        except Exception:
            return None
        try:
            page.goto(url, wait_until="commit", timeout=8000)
        except Exception:  # slow or offline: the page stays open and can be reloaded
            pass
        return page

    def captcha(self) -> bool:
        return any(detect_captcha(p) for p in self.context.pages if not p.is_closed())


def _save(context: Any) -> bool:
    try:
        save_storage_state(context)
        return True
    except Exception as e:  # for example the window was just closed
        print(f"The sign-in could not be saved ({type(e).__name__}).", file=sys.stderr)
        return False


def run_login(timeout_s: int = 300, sso_wait_s: int = 8) -> int:
    """Returns 0 when Canvas is connected, 2 for a CAPTCHA, 3 when not signed in, 4 when setup is incomplete.

    An earlier sign-in is replaced only after Canvas accepted the new one.
    """
    login_finish_file().unlink(missing_ok=True)
    emit_event("stage", stage="login", label="SFU sign-in")
    for source in ("canvas", "coursys", "crowdmark"):
        emit_event("auth", source=source, authState="waiting")

    def job() -> int:
        with BrowserSession(headless=False) as session:
            return _sign_in(_Window(session), timeout_s, sso_wait_s)

    try:
        return run_in_browser_thread(job)
    except BrowserSetupError as e:
        print(e, file=sys.stderr)
        return SETUP_INCOMPLETE
    finally:
        login_finish_file().unlink(missing_ok=True)


def _sign_in(window: _Window, timeout_s: int, sso_wait_s: int) -> int:
    window.show(CANVAS_BASE_URL)
    deadline = time.monotonic() + timeout_s
    captcha = False
    # A CAPTCHA does not end the wait: here a person can solve it. It only explains a failure.
    while not canvas_ok(window.context):
        captcha = window.captcha()
        if time.monotonic() > deadline or not window.wait(POLL_MS):
            return CAPTCHA if captcha else NOT_SIGNED_IN
    # Saved at once, so closing or cancelling after this point loses nothing.
    if not _save(window.context):
        return NOT_SIGNED_IN
    emit_event("auth", source="canvas", authState="connected")
    _connect_optional(window, sso_wait_s)
    return OK


def _connect_optional(window: _Window, sso_wait_s: int) -> None:
    checks: dict[str, Callable[[Any], bool]] = {"coursys": coursys_ok, "crowdmark": crowdmark_ok}

    def check() -> None:
        for source in [s for s, ok in checks.items() if ok(window.context)]:
            del checks[source]
            _save(window.context)
            emit_event("auth", source=source, authState="connected")

    def stopped() -> bool:
        return not checks or login_finish_file().exists() or not window.open

    started = time.monotonic()
    check()
    if "coursys" in checks and not stopped():
        window.show(f"{COURSYS_HOME}login/?next=/")  # the SFU sign-in from Canvas usually carries over
        check()
    if "crowdmark" in checks and not stopped():
        for url in _crowdmark_links(window.context)[:3]:
            if stopped() or time.monotonic() - started > sso_wait_s:
                break
            launch_from_canvas(window.context, url, wait_ms=3000)
            check()
            if "crowdmark" not in checks:
                break
    while not stopped() and time.monotonic() - started < sso_wait_s:
        window.wait(1000)
        check()

    # Not connected by itself: the student can sign in, press Continue or close the window.
    if "crowdmark" in checks and not stopped():
        window.show(CROWDMARK_SIGN_IN)
    deadline = time.monotonic() + OPTIONAL_TIMEOUT_S
    while not stopped() and time.monotonic() < deadline:
        window.wait(1000)
        check()
    for source in checks:
        emit_event("auth", source=source, authState="skipped")
    if window.open:
        _save(window.context)


def _crowdmark_links(context: Any) -> list[str]:
    """Canvas links to Crowdmark in the active courses. Few requests, because the student is waiting."""
    client = BrowserClient(context, sleep=lambda _: None)
    try:
        rows = client.get_all("/api/v1/courses?enrollment_type=student&enrollment_state=active&per_page=50") or []
        ids = [c["id"] for c in rows if isinstance(c, dict) and isinstance(c.get("id"), int)]
        return launch_urls(client, ids[:8])
    except AuthExpiredError:
        return []
