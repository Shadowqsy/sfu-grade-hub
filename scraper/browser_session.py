"""A Chromium window that uses the saved SFU sign-in.

The sign-in is one storage_state file. A persistent browser profile would crash when two runs use it.
Playwright is imported only when a browser is opened, so token mode works without it.
"""
from __future__ import annotations

import json
import re
import sys
import threading
import urllib.parse
from pathlib import Path
from typing import Any, Callable, TypeVar

from .common import load_json, session_file, write_text_atomic

T = TypeVar("T")


class BrowserSetupError(Exception):
    """Playwright or its Chromium is missing or cannot start."""


class CaptchaError(Exception):
    """A site wants to know whether a human is there."""


SETUP_HELP = "The sign-in browser is not installed. Start the app again without --token-only to install it."


def run_in_browser_thread(job: Callable[[], T]) -> T:
    """Run `job` where Playwright works.

    Its sync API refuses a thread that has an asyncio loop, and Python 3.14 on Windows can leave one on
    the main thread. Everything that touches the browser must happen inside `job`.
    """
    if sys.platform != "win32":
        return job()
    result: list[T] = []
    error: list[BaseException] = []

    def target() -> None:
        try:
            result.append(job())
        except BaseException as e:
            error.append(e)

    thread = threading.Thread(target=target, name="browser", daemon=True)
    thread.start()
    while thread.is_alive():
        thread.join(0.5)  # a join without a timeout would block Ctrl+C
    if error:
        raise error[0]
    return result[0]


def _saved_state(path: Path) -> dict[str, Any] | None:
    """None for a missing or damaged file, which Playwright would refuse to open."""
    state = load_json(path, {})
    return state if isinstance(state.get("cookies"), list) else None


class BrowserSession:
    """`with BrowserSession() as session:` gives `session.context`, signed in when a session was saved."""

    def __init__(self, headless: bool = True, storage_state: Path | None = None, timeout_ms: int = 30000) -> None:
        self.headless = headless
        self.storage_state = storage_state or session_file()
        self.timeout_ms = timeout_ms
        self.context: Any = None
        self.browser: Any = None
        self._playwright: Any = None

    def __enter__(self) -> BrowserSession:
        try:
            from playwright.sync_api import Error, sync_playwright
        except ImportError:
            raise BrowserSetupError(SETUP_HELP) from None
        try:
            self._playwright = sync_playwright().start()
            self.browser = self._playwright.chromium.launch(headless=self.headless)
            self.context = self.browser.new_context(
                storage_state=_saved_state(self.storage_state), viewport={"width": 1280, "height": 900},
                locale="en-CA", timezone_id="America/Vancouver",
            )
            self.context.set_default_timeout(self.timeout_ms)
        except Error as e:
            self._close()
            missing = "Executable doesn't exist" in str(e)
            raise BrowserSetupError(SETUP_HELP if missing else "The sign-in browser could not be started.") from e
        except BaseException:
            self._close()
            raise
        return self

    def __exit__(self, *_: object) -> None:
        self._close()

    def _close(self) -> None:
        # Each step can fail when the student already closed the window.
        for step in (
            self.context and self.context.close, self.browser and self.browser.close,
            self._playwright and self._playwright.stop,
        ):
            if step:
                try:
                    step()
                except Exception:
                    pass
        self.context = self.browser = self._playwright = None


def save_storage_state(context: Any, path: Path | None = None) -> None:
    """Save the sign-in to a file that only this user can read. Call it only while signed in."""
    write_text_atomic(path or session_file(), json.dumps(context.storage_state()), mode=0o600)


# ---------------------------------------------------------------- what a page shows

_LOGIN_HOSTS = {"cas.sfu.ca", "mfa.sfu.ca", "login.microsoftonline.com", "login.live.com"}
_LOGIN_PATH_RE = re.compile(r"^/(?:login|sign-in|signin|users/sign_in|cas|saml)(?:/|$)", re.I)
_CAPTCHA_TEXT_RE = re.compile(
    r"verify (?:that )?you are (?:a )?human|are you a robot|checking your browser|just a moment\.\.\.|"
    r"complete the security check", re.I)
# Only a visible challenge: many normal pages load an invisible reCAPTCHA.
_CAPTCHA_FRAMES = (
    "iframe[src*='challenges.cloudflare.com'], iframe[src*='recaptcha'][src*='bframe'], "
    "iframe[src*='hcaptcha.com'][src*='challenge']"
)


def is_login_url(url: str) -> bool:
    """Whether a page is a sign-in page, so the session for that site has ended."""
    try:
        parts = urllib.parse.urlsplit(url or "")
    except ValueError:
        return False
    return (parts.hostname or "").lower() in _LOGIN_HOSTS or bool(_LOGIN_PATH_RE.match(parts.path))


def detect_captcha(page: Any) -> bool:
    """Whether the page shows a challenge for humans."""
    try:
        if _CAPTCHA_TEXT_RE.search(f"{page.title()}\n{page.inner_text('body', timeout=3000)[:5000]}"):
            return True
        frames = page.locator(_CAPTCHA_FRAMES)
        return any(frames.nth(n).is_visible() for n in range(min(frames.count(), 5)))
    except Exception:  # the page is closed or still loading
        return False


def open_page(page: Any, url: str) -> None:
    """Open a page and let its scripts finish. Raises CaptchaError when it shows a challenge."""
    page.goto(url, wait_until="domcontentloaded")
    try:
        page.wait_for_load_state("networkidle", timeout=10000)
    except Exception:  # some pages never go quiet
        pass
    if detect_captcha(page):
        raise CaptchaError(urllib.parse.urlsplit(url).hostname or "")
