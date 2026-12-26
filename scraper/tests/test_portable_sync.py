"""Offline checks using synthetic names and the native launcher."""
import json
import os
from pathlib import Path
import re
import subprocess

import pytest

from scraper.common import clean_title

ROOT = Path(__file__).resolve().parents[2]


@pytest.mark.parametrize("title", ["COM¹", "lpt².txt", "NUL .pdf", "aux", "con.notes"])
def test_device_names(title):
    assert clean_title(title).startswith("_")


def test_long_unicode_title(tmp_path):
    title = clean_title("📘" * 80)
    assert title and set(title) == {"📘"}
    path = tmp_path / f"{title} (12345678) 2.pdf"
    assert len(path.name.encode("utf-8")) <= 255
    path.write_bytes(b"fixture")
    assert path.read_bytes() == b"fixture"


def test_native_launcher_help(tmp_path):
    cmd = (["cmd.exe", "/d", "/c", r".\Launch-Windows.bat", "--help"]
           if os.name == "nt" else ["bash", "Launch-Mac.command", "--help"])
    result = subprocess.run(cmd, cwd=ROOT, stdin=subprocess.DEVNULL, capture_output=True,
                            text=True, timeout=45, env={**os.environ, "HUB_DATA_DIR": str(tmp_path)})
    assert result.returncode == 0, result.stderr
    assert "--no-open" in result.stdout


def test_package_json_engines_and_scrub():
    pkg = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    node_range = pkg["engines"]["node"]
    match = re.fullmatch(r">=(\d+)\.(\d+)\.(\d+)", node_range)
    assert match, f"unexpected engines.node format: {node_range!r}"
    version = tuple(int(part) for part in match.groups())
    assert version >= (22, 18, 0), f"engines.node {node_range!r} must require >=22.18.0"
    assert not pkg["scripts"]["scrub"].startswith("python3 ")


def test_windows_launcher_invariants():
    raw = (ROOT / "Launch-Windows.bat").read_bytes()
    assert not raw.startswith(b"\xef\xbb\xbf"), "Launch-Windows.bat must not have a BOM"
    assert all(b < 128 for b in raw), "Launch-Windows.bat must be pure ASCII"
    assert b"\r\n" in raw, "Launch-Windows.bat must use CRLF line endings"
    without_crlf = raw.replace(b"\r\n", b"")
    assert b"\n" not in without_crlf and b"\r" not in without_crlf, "Launch-Windows.bat must use CRLF consistently"

    text = raw.decode("ascii")
    assert 'if not "%STATUS%"=="0" if not "%STATUS%"=="130" pause' in text
    lines = [line.strip() for line in text.splitlines()]
    assert '%PY% "run.py" %*' in lines
    assert "if defined PY_IS_BATCH goto run_batch" in lines


def test_mac_launcher_invariants():
    raw = (ROOT / "Launch-Mac.command").read_bytes()
    assert b"\r" not in raw, "Launch-Mac.command must use LF line endings"
    text = raw.decode("utf-8")
    for candidate in (
        "/opt/homebrew/bin/python3.13",
        "/usr/local/bin/python3.13",
        "python3.15",
        "python3.14",
        "python3.13",
        "python3.12",
        "python3.11",
        "python3.10",
    ):
        assert candidate in text, f"missing Python candidate {candidate}"


def test_installers_support_custom_port():
    ps1 = (ROOT / "scripts" / "install.ps1").read_text(encoding="utf-8")
    assert "SFU_GRADE_HUB_PORT" in ps1
    assert "65535" in ps1
    assert "http://127.0.0.1:$port" in ps1

    sh_raw = (ROOT / "scripts" / "install.sh").read_bytes()
    assert b"\r" not in sh_raw, "scripts/install.sh must use LF line endings"
    sh = sh_raw.decode("utf-8")
    assert "SFU_GRADE_HUB_PORT" in sh
    assert "65535" in sh
    assert "http://127.0.0.1:$PORT" in sh

