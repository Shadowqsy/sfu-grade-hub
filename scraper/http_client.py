"""Read-only Canvas access with an access token or a saved browser session.

Playwright is never imported here, so token mode works without it installed.
"""
from __future__ import annotations

import json
import os
import re
import time
import urllib.parse
from dataclasses import dataclass
from typing import Any, Callable, Iterator, Literal, Mapping, Protocol, Sequence

import requests

from .common import CANVAS_BASE_URL, HEALTH, load_json, session_file, token_file

Params = Mapping[str, Any] | Sequence[tuple[str, Any]] | None

MAX_REDIRECTS = 5
MAX_ATTEMPTS = 3
MAX_PAGES = 200
MAX_JSON_BYTES = 20_000_000
MAX_FILE_BYTES = 25_000_000
RETRY_STATUSES = {429, 500, 502, 503, 504}
REDIRECT_STATUSES = {301, 302, 303, 307, 308}
TIMEOUT = (10, 30)  # seconds to connect, seconds between bytes


class AuthExpiredError(Exception):
    """Canvas no longer accepts the saved token or session."""


class CanvasUnavailableError(Exception):
    """Canvas could not be reached, so it is unknown whether the sign-in still works."""


class CanvasClient(Protocol):
    mode: Literal["token", "browser"]

    def get_json(self, path_or_url: str, params: Params = None) -> Any | None: ...
    def get_all(self, path_or_url: str, params: Params = None) -> list[Any] | None: ...
    def get_bytes(self, url: str, max_bytes: int = MAX_FILE_BYTES) -> bytes | None: ...
    def check_auth(self) -> bool: ...


# ---------------------------------------------------------------- URL helpers

_DEFAULT_PORTS = {"https": 443, "http": 80}


def _origin(url: str) -> tuple[str, str, int | None] | None:
    # URL parsers disagree about backslashes, spaces and user names, which could hide the real host.
    if re.search(r"[\\\s\x00-\x1f]", url):
        return None
    try:
        parts = urllib.parse.urlsplit(url)
        scheme, host, port = parts.scheme.lower(), (parts.hostname or "").lower(), parts.port
    except ValueError:
        return None
    if not scheme or not host or "@" in parts.netloc:
        return None
    return scheme, host, port or _DEFAULT_PORTS.get(scheme)


def is_same_origin(url_a: str, url_b: str) -> bool:
    """True when scheme, host and port all match."""
    a = _origin(url_a)
    return a is not None and a == _origin(url_b)


def parse_next_link(link_header: str) -> str | None:
    """The rel="next" URL of a Link header."""
    for url, attributes in re.findall(r"<([^>]*)>([^<]*)", link_header or ""):
        if re.search(r';\s*rel\s*=\s*(?:"(?:[^"]*\s)?next(?:\s[^"]*)?"|next\b)', attributes, re.IGNORECASE):
            return url
    return None


def strip_xssi_prefix(text: str) -> str:
    """Canvas puts `while(1);` before JSON it sends to a browser session."""
    return re.sub(r"^\s*while\s*\(1\);?", "", text.lstrip("\ufeff"), count=1)


def _build_url(path_or_url: str, params: Params) -> str:
    url = urllib.parse.urljoin(CANVAS_BASE_URL + "/", path_or_url)
    items = params.items() if isinstance(params, Mapping) else (params or ())
    query = urllib.parse.urlencode([(k, v) for k, v in items if v is not None], doseq=True)
    if not query:
        return url
    return f"{url}{'&' if urllib.parse.urlsplit(url).query else '?'}{query}"


# ---------------------------------------------------------------- shared behaviour


@dataclass(frozen=True)
class _Response:
    status: int
    headers: dict[str, str]  # lowercase names
    body: bytes | None  # None: larger than allowed
    url: str

    def json(self) -> Any:
        return json.loads(strip_xssi_prefix((self.body or b"").decode("utf-8", errors="replace")))


class _NetworkError(Exception):
    """One attempt failed before a full answer arrived."""


class _BaseClient:
    """Retries, paging and error handling. Subclasses only implement `_send`."""

    mode: Literal["token", "browser"]
    _sleep: Callable[[float], None]

    def _send(self, url: str, max_bytes: int | None) -> _Response:
        raise NotImplementedError

    def _fetch(self, url: str, max_bytes: int | None = MAX_JSON_BYTES) -> _Response | None:
        """The answer, or None when Canvas stayed unreachable or kept failing."""
        for attempt in range(1, MAX_ATTEMPTS + 1):
            wait = 0.5 * 2 ** (attempt - 1)
            try:
                response = self._send(url, max_bytes)
            except _NetworkError:
                pass
            else:
                # Canvas can also report throttling as a 403.
                throttled = response.status == 403 and b"rate limit exceeded" in (response.body or b"").lower()
                if response.status not in RETRY_STATUSES and not throttled:
                    self._check_signed_in(response)
                    return response
                retry_after = response.headers.get("retry-after", "").strip()
                if re.fullmatch(r"[0-9]{1,6}", retry_after):
                    wait = min(int(retry_after), 10)
            if attempt < MAX_ATTEMPTS:
                self._sleep(wait)
        return None

    def _check_signed_in(self, response: _Response) -> None:
        if response.status == 401 and is_same_origin(response.url, CANVAS_BASE_URL):
            # Canvas also uses 401 for one page the student may not see; its status is then
            # "unauthorized" instead of "unauthenticated" and the sign-in itself is fine.
            try:
                data = response.json()
            except ValueError:
                data = None
            if not (isinstance(data, dict) and data.get("status") == "unauthorized"):
                raise AuthExpiredError(self._expired_message())
        if self.mode == "browser" and _is_login_page(response.url):
            raise AuthExpiredError(self._expired_message())

    def _expired_message(self) -> str:
        if self.mode == "token":
            return "Canvas rejected the access token. Create a new one in Canvas > Account > Settings."
        return "The SFU sign-in has expired. Sign in again."

    def _read_json(self, url: str) -> tuple[Any | None, _Response | None]:
        if not is_same_origin(url, CANVAS_BASE_URL):
            raise ValueError("Canvas API requests must stay on canvas.sfu.ca")
        response = self._fetch(url, max_bytes=MAX_JSON_BYTES)
        where = urllib.parse.urlsplit(url).path
        if response is None:
            HEALTH.warn("canvas", f"Canvas did not answer for {where}.")
            return None, None
        if response.status != 200:
            if response.status not in (401, 403, 404):
                HEALTH.warn("canvas", f"Canvas answered {response.status} for {where}.")
            return None, response
        if response.body is None:
            HEALTH.warn("canvas", f"Canvas sent an answer that was too large for {where}.")
            return None, response
        try:
            return response.json(), response
        except ValueError:
            HEALTH.warn("canvas", f"Canvas sent an unreadable answer for {where}.")
            return None, response

    # ---- public interface

    def get_json(self, path_or_url: str, params: Params = None) -> Any | None:
        """Parsed JSON, or None when it is missing, not allowed or unavailable."""
        return self._read_json(_build_url(path_or_url, params))[0]

    def get_all(self, path_or_url: str, params: Params = None) -> list[Any] | None:
        """Every page of a list. None, never a partial list, when any page fails."""
        url: str | None = _build_url(path_or_url, params)
        rows: list[Any] = []
        seen: set[str] = set()
        while url:
            if url in seen or len(seen) >= MAX_PAGES:
                HEALTH.warn("canvas", f"Canvas paging did not end for {urllib.parse.urlsplit(url).path}.")
                return None
            seen.add(url)
            data, response = self._read_json(url)
            if not isinstance(data, list) or response is None:
                return None
            rows += data
            following = parse_next_link(response.headers.get("link", ""))
            url = urllib.parse.urljoin(url, following) if following else None
            if url and not is_same_origin(url, CANVAS_BASE_URL):
                HEALTH.warn("canvas", "Canvas paging pointed to another site, so it was stopped.")
                return None
        return rows

    def get_bytes(self, url: str, max_bytes: int = MAX_FILE_BYTES) -> bytes | None:
        """A file, or None when it is missing, not allowed, unavailable or too large."""
        response = self._fetch(_build_url(url, None), max_bytes)
        return response.body if response is not None and response.status == 200 else None

    def check_auth(self) -> bool:
        """Whether Canvas accepts this sign-in. Raises CanvasUnavailableError when it cannot tell."""
        try:
            response = self._fetch(_build_url("/api/v1/users/self", None), max_bytes=MAX_JSON_BYTES)
        except AuthExpiredError:
            return False
        if response is None:
            raise CanvasUnavailableError("Canvas could not be reached. Check your internet connection.")
        if response.status != 200:
            return False
        try:
            data = response.json()
        except ValueError:
            return False
        return isinstance(data, dict) and bool(data.get("id"))


def _is_login_page(url: str) -> bool:
    parts = urllib.parse.urlsplit(url)
    host = (parts.hostname or "").lower()
    return host == "cas.sfu.ca" or (is_same_origin(url, CANVAS_BASE_URL) and parts.path.startswith("/login"))


# ---------------------------------------------------------------- token


def _keep_headers(request: requests.PreparedRequest) -> requests.PreparedRequest:
    """Passed as `auth`, so requests does not replace our header with one from a .netrc file."""
    return request


class TokenClient(_BaseClient):
    mode: Literal["token", "browser"] = "token"

    def __init__(
        self, token: str, *, session: requests.Session | None = None, sleep: Callable[[float], None] = time.sleep
    ) -> None:
        token = token.strip()
        # Checked here because requests would print an invalid header value in its error.
        if not re.fullmatch(r"[\x21-\x7e]+", token):
            raise AuthExpiredError("That is not a valid Canvas access token.")
        self._token = token
        self._session = session or requests.Session()
        self._sleep = sleep

    def __repr__(self) -> str:
        return "TokenClient(token=***)"

    def _send(self, url: str, max_bytes: int | None) -> _Response:
        # Redirects are followed by hand: a Canvas file redirects to a CDN that must never see the token.
        trusted = True
        for _hop in range(MAX_REDIRECTS + 1):
            origin = _origin(url)
            if origin is None or origin[0] != "https":
                raise _NetworkError("unsafe address")
            trusted = trusted and is_same_origin(url, CANVAS_BASE_URL)
            headers = {"Accept": "application/json, */*"}
            if trusted:
                headers["Authorization"] = f"Bearer {self._token}"
            try:
                with self._session.get(
                    url, headers=headers, auth=_keep_headers, allow_redirects=False, stream=True, timeout=TIMEOUT
                ) as response:
                    location = response.headers.get("Location")
                    if response.status_code in REDIRECT_STATUSES and location:
                        url = urllib.parse.urljoin(url, location)
                        continue
                    return _Response(
                        response.status_code,
                        {k.lower(): v for k, v in response.headers.items()},
                        _read_limited(response.iter_content(65536), response.headers.get("Content-Length"), max_bytes),
                        url,
                    )
            except (requests.RequestException, OSError) as e:
                # Only the type: the message can contain a signed URL.
                raise _NetworkError(type(e).__name__) from None
        raise _NetworkError("too many redirects")


def _read_limited(chunks: Iterator[bytes], length: str | None, max_bytes: int | None) -> bytes | None:
    if max_bytes is not None and length and length.isdigit() and int(length) > max_bytes:
        return None
    body = bytearray()
    for chunk in chunks:
        body += chunk
        if max_bytes is not None and len(body) > max_bytes:
            return None
    return bytes(body)


# ---------------------------------------------------------------- browser session


class BrowserClient(_BaseClient):
    """Uses the cookies of a Playwright BrowserContext, which sends each one only to its own site."""

    mode: Literal["token", "browser"] = "browser"

    def __init__(self, context: Any, *, sleep: Callable[[float], None] = time.sleep) -> None:
        self._context = context
        self._sleep = sleep

    def _send(self, url: str, max_bytes: int | None) -> _Response:
        for _hop in range(MAX_REDIRECTS + 1):
            origin = _origin(url)
            if origin is None or origin[0] != "https":
                raise _NetworkError("unsafe address")
            try:
                response = self._context.request.get(url, timeout=TIMEOUT[1] * 1000, max_redirects=0)
                try:
                    headers = {k.lower(): v for k, v in (response.headers or {}).items()}
                    location = headers.get("location")
                    if response.status in REDIRECT_STATUSES and location:
                        url = urllib.parse.urljoin(url, location)
                        continue
                    length = headers.get("content-length", "")
                    too_big = max_bytes is not None and length.isdigit() and int(length) > max_bytes
                    body = None if too_big else response.body()
                    if max_bytes is not None and body is not None and len(body) > max_bytes:
                        body = None
                    return _Response(response.status, headers, body, response.url or url)
                finally:
                    response.dispose()
            except Exception as e:  # Playwright's error classes cannot be named without importing it
                raise _NetworkError(type(e).__name__) from None
        raise _NetworkError("too many redirects")


# ---------------------------------------------------------------- saved sign-in


def read_saved_token() -> str | None:
    """CANVAS_API_TOKEN, else private/auth.json, which holds {"token": "..."}."""
    token = os.environ.get("CANVAS_API_TOKEN", "").strip()
    if not token:
        saved = load_json(token_file(), {}).get("token")
        token = saved.strip() if isinstance(saved, str) else ""
    return token or None


def has_saved_session() -> bool:
    return session_file().is_file()
