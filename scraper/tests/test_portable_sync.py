"""Offline checks using synthetic names and the native launcher."""
import os
from pathlib import Path
import subprocess

import pytest

from scraper.common import clean_title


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
    root = Path(__file__).resolve().parents[2]
    cmd = (["cmd.exe", "/d", "/c", r".\Launch-Windows.bat", "--help"]
           if os.name == "nt" else ["bash", "Launch-Mac.command", "--help"])
    result = subprocess.run(cmd, cwd=root, stdin=subprocess.DEVNULL, capture_output=True,
                            text=True, timeout=45, env={**os.environ, "HUB_DATA_DIR": str(tmp_path)})
    assert result.returncode == 0, result.stderr
    assert "--no-open" in result.stdout
