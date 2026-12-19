#!/usr/bin/env python3
"""SFU Grade Hub launcher for Windows, macOS and Linux (standard library only).

Creates .venv, installs the Python packages once, starts the local server and
opens the browser. Most people start it through Launch-Mac.command or
Launch-Windows.bat.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.request
import webbrowser
from pathlib import Path

APP = "sfu-grade-hub"
HOST = "127.0.0.1"
DEFAULT_PORT = 5174
PORT_TRIES = 15
MIN_PYTHON = (3, 10)
RELEASES_URL = "https://github.com/Shadowqsy/sfu-grade-hub/releases/latest"

ROOT = Path(__file__).resolve().parent
WINDOWS = os.name == "nt"
VENV = ROOT / ".venv"
VENV_PYTHON = VENV / ("Scripts/python.exe" if WINDOWS else "bin/python")
MARKER = VENV / ".hub_installed"
REQUIREMENTS = {"full": ROOT / "requirements.txt", "token": ROOT / "requirements-token.txt"}

# Local checks must never go through a system proxy.
_LOCAL = urllib.request.build_opener(urllib.request.ProxyHandler({}))


class SetupError(Exception):
    """A problem the user can act on; printed without a traceback."""


def child_env() -> dict[str, str]:
    return {**os.environ, "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8", "PYTHONUNBUFFERED": "1"}


def run(*args: str | Path) -> bool:
    return subprocess.run([str(a) for a in args], cwd=ROOT, env=child_env()).returncode == 0


# ---------------------------------------------------------------- setup


def venv_works() -> bool:
    """False when .venv is missing, too old, or its base Python was moved or removed."""
    if not VENV_PYTHON.exists():
        return False
    check = f"import sys; raise SystemExit(0 if sys.version_info >= {MIN_PYTHON!r} else 1)"
    try:
        return subprocess.run([str(VENV_PYTHON), "-c", check], capture_output=True, timeout=60).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def has_pip() -> bool:
    return subprocess.run([str(VENV_PYTHON), "-m", "pip", "--version"], capture_output=True).returncode == 0


def ensure_venv() -> None:
    if not venv_works():
        print("Creating a private Python environment in .venv ...")
        if not run(sys.executable, "-m", "venv", "--clear", VENV):
            raise SetupError(
                "Could not create .venv.\n"
                "On Debian or Ubuntu, run: sudo apt install python3-venv\n"
                "Otherwise, check that this folder is writable and try again."
            )


def read_marker() -> dict[str, str]:
    try:
        data = json.loads(MARKER.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def ensure_packages(token_only: bool) -> None:
    """Install once per mode, and again only when that requirements file changes."""
    mode = "token" if token_only else "full"
    wanted = {m: hashlib.sha256(p.read_text(encoding="utf-8").encode()).hexdigest() for m, p in REQUIREMENTS.items()}
    installed = read_marker()
    if installed.get(mode) == wanted[mode]:
        return

    if not has_pip() and not run(VENV_PYTHON, "-m", "ensurepip", "--upgrade"):
        raise SetupError("pip is missing from .venv. Delete the .venv folder and start again.")
    print("Installing Python packages (first launch only, this can take a few minutes) ...")
    if not run(VENV_PYTHON, "-m", "pip", "install", "--disable-pip-version-check", "-q", "-r", REQUIREMENTS[mode]):
        raise SetupError(
            "Could not install the Python packages. Check your internet connection and start again.\n"
            "If it keeps failing on a very new Python version, install Python 3.12 and delete the .venv folder."
        )
    if token_only:
        installed["token"] = wanted["token"]
    else:
        print("Downloading the browser used for SFU sign-in ...")
        if not run(VENV_PYTHON, "-m", "playwright", "install", "chromium"):
            # Not recorded as installed, so the next launch tries again.
            print(
                "Warning: the sign-in browser could not be installed, so only a Canvas token will work for now.\n"
                "It will be tried again next time you start the app."
            )
            return
        installed.update(wanted)  # the full set includes the token set
    MARKER.write_text(json.dumps(installed), encoding="utf-8")


# ---------------------------------------------------------------- server


def hub_is_running(port: int) -> bool:
    try:
        with _LOCAL.open(f"http://{HOST}:{port}/api/health", timeout=1.5) as res:
            body = json.loads(res.read(65536))
        return isinstance(body, dict) and body.get("app") == APP
    except (OSError, ValueError):
        return False
    except Exception:  # another program answered with something that is not HTTP
        return False


def port_is_free(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.5)
        if s.connect_ex((HOST, port)) == 0:
            return False
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        if not WINDOWS:
            # Ignore TIME_WAIT from a server that just stopped. On Windows this
            # option would instead let us bind a port that is in use.
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind((HOST, port))
        except OSError:
            return False
    return True


def choose_port(first: int) -> tuple[int, bool]:
    """Return (port, already_running)."""
    last = min(first + PORT_TRIES, 65535)
    for port in range(first, last + 1):
        if port_is_free(port):
            return port, False
        if hub_is_running(port):
            return port, True
        print(f"Port {port} is used by another program.")
    raise SetupError(f"Ports {first} to {last} are all in use. Choose another one with --port.")


def open_when_ready(url: str, port: int, server: subprocess.Popen) -> None:
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline and server.poll() is None:
        if hub_is_running(port):
            webbrowser.open(url)
            return
        time.sleep(0.25)


def _stop_requested(signum, _frame) -> None:
    raise SystemExit(128 + signum)


def serve(port: int, open_browser: bool) -> int:
    url = f"http://{HOST}:{port}/"
    server = subprocess.Popen(
        [str(VENV_PYTHON), "-m", "scraper.server", "--port", str(port)], cwd=ROOT, env=child_env()
    )
    try:
        for name in ("SIGTERM", "SIGHUP"):
            if hasattr(signal, name):
                signal.signal(getattr(signal, name), _stop_requested)
        print(f"SFU Grade Hub: {url}  (press Ctrl+C to stop)")
        if open_browser:
            threading.Thread(target=open_when_ready, args=(url, port, server), daemon=True).start()
        return server.wait()
    except KeyboardInterrupt:
        # Ctrl+C reaches the server too; give it time to finish cleanly.
        print("\nStopping ...")
        try:
            server.wait(timeout=10)
        except (subprocess.TimeoutExpired, KeyboardInterrupt):
            pass
        return 0
    finally:
        if server.poll() is None:
            server.terminate()
            try:
                server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server.kill()


# ---------------------------------------------------------------- entry point


def port_number(text: str) -> int:
    port = int(text)
    if not 1 <= port <= 65535:
        raise argparse.ArgumentTypeError("must be between 1 and 65535")
    return port


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(prog="run.py", description="Start SFU Grade Hub on this computer.")
    p.add_argument("--no-open", action="store_true", help="do not open the browser")
    p.add_argument("--port", type=port_number, default=DEFAULT_PORT, metavar="N", help="port to use (default: %(default)s)")
    p.add_argument("--token-only", action="store_true", help="Canvas token mode: skip the sign-in browser download")
    p.add_argument("--setup-only", action="store_true", help="install everything, then exit")
    return p.parse_args()


def check_files() -> None:
    if not (ROOT / "dashboard" / "dist" / "index.html").is_file():
        raise SetupError(
            "The dashboard has not been built (dashboard/dist/index.html is missing).\n"
            f"Download the ready-to-run zip: {RELEASES_URL}\n"
            "Or, if you are working on the source: npm install && npm run build"
        )
    if not (ROOT / "scraper" / "server.py").is_file():
        raise SetupError(f"scraper/server.py is missing. Download the zip again: {RELEASES_URL}")


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
    if sys.version_info < MIN_PYTHON:
        print("SFU Grade Hub needs Python 3.10 or newer: https://www.python.org/downloads/")
        return 1

    args = parse_args()
    try:
        if not args.setup_only:
            port, running = choose_port(args.port)
            if running:
                url = f"http://{HOST}:{port}/"
                print(f"SFU Grade Hub is already running at {url}")
                if not args.no_open:
                    webbrowser.open(url)
                return 0
            check_files()
        ensure_venv()
        ensure_packages(args.token_only)
        if args.setup_only:
            print("Setup complete.")
            return 0
        # Setup can take minutes, so the port may have been taken since.
        if not port_is_free(port):
            port, running = choose_port(port)
            if running:
                print(f"SFU Grade Hub is already running at http://{HOST}:{port}/")
                return 0
        return serve(port, open_browser=not args.no_open)
    except SetupError as e:
        print(f"\n{e}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("\nCancelled.")
        return 130


if __name__ == "__main__":
    sys.exit(main())
