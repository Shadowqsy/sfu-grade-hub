#!/usr/bin/env python3
"""Fail when personal data could reach the public repository (standard library only).

  python3 scripts/scrub_check.py             files git tracks or would add
  python3 scripts/scrub_check.py --git-log   the whole commit history as well

Exit code: 0 clean, 1 something was found, 2 the check could not run.

The maintainer's own course codes, Canvas ids and username are stored here as
SHA-256 hashes, so this file does not publish what it looks for. Use CMPT 120,
MATH 151, DEMO 100 or TEST 201 in docs and tests.
"""
from __future__ import annotations

import argparse
import hashlib
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Iterable, Iterator

ROOT = Path(__file__).resolve().parent.parent

# Split literals keep these patterns from matching this file.
PATTERNS = [
    ("home folder path", re.compile(r"/" r"Users/")),
    ("home folder path", re.compile(r"[A-Za-z]:(?:\\{1,2}|/)" r"Users(?:\\{1,2}|/)", re.I)),
    ("private tool folder", re.compile(r"\.gem" r"ini")),
    # The launcher may look in the generic "Current" folder; a fixed version points at one person's computer.
    ("local Python path", re.compile(r"Frameworks/" r"Python(?!\.framework/Versions/Current/)")),
    ("Canvas token", re.compile(r"\d{1,6}~[A-Za-z0-9]{60,}")),
    ("GitHub token", re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})")),
]

PRIVATE_COURSES = {
    "219f321056ba5b97ca23fdca25735109c789149d1a896313c7d7dc553e59a724",
    "787bd607f8faec2ea5fd3881d7d6f78e0fe594fb927b14229866975ecace1e62",
    "82e32ca307e972de3f77c0036f8ff4a7987ef557913f7dfe1bebe4030910aed5",
    "ea96dd51a0e3f1e7e072956f90bf479510452bca848c79e778a1821efe074b04",
    "2d28b3a9ccc681b789a04a5b6ffb5a09c7642ebce1361de3d0452ac53cece7ed",
}
PRIVATE_IDS = {
    "242b2436696fc7a2b305099e519fbadd8c55b46c4ae62d6db5d3e26f167b8c3c",
    "9eddcb98f23bd9994f0c995eb0a2d94f535c75987c686dd5127af6b6d440ec96",
    "5bf51d9d557047465e7df540ed0bba927d10ca876cb6dea1ca203b3578e22749",
    "a25e7fc0b43d903d2b78f8150b19aacba358d9498505f14a09f1f4bd22e298a6",
    "94c80e1d55f1553fb7bcbcc0e6803875d3b2cc7b868c640563991dc5b3253836",
}
USERNAME_LENGTH = 10
PRIVATE_USERNAMES = {
    "31540cab83e709c72f8333e5cf157dd2bf8f77720f4ca1d899164cfae92e9d77",
}

COURSE = re.compile(r"(?<![A-Za-z])([A-Za-z]{3,4})(?:[\s_+-]|%20)*(\d{3})(?!\d)")
FIVE_DIGITS = re.compile(r"(?<!\d)\d{5}(?!\d)")
WORD = re.compile(r"[A-Za-z0-9._-]+")
LOCKFILE_HASH = re.compile(r"sha(?:1|256|384|512)-[A-Za-z0-9+/=]+")

FORBIDDEN_DIRS = ("data", ".scraper_data", "crowdmark", "canvas", "dashboard/dist", "dashboard/public/data")
SKIP_DIRS = {
    ".git", "node_modules", ".venv", ".uv", ".vite-cache", "__pycache__", ".pytest_cache",
    "data", ".scraper_data", "Crowdmark", "Canvas",
}

Finding = tuple[str, str]  # (where, what)


def digest(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def line_problems(line: str, seen: dict[str, bool]) -> Iterator[str]:
    """Names of the rules this line breaks. The matched text is never printed."""
    line = LOCKFILE_HASH.sub("", line)
    for name, rx in PATTERNS:
        if rx.search(line):
            yield name
    if any(digest((d + n).upper()) in PRIVATE_COURSES for d, n in COURSE.findall(line)):
        yield "private course code"
    if any(digest(n) in PRIVATE_IDS for n in FIVE_DIGITS.findall(line)):
        yield "private Canvas id"
    for word in WORD.findall(line):
        # Dots and dashes are ignored, so an email form of the name is found too.
        word = re.sub(r"[._-]", "", word).lower()
        if len(word) < USERNAME_LENGTH:
            continue
        if word not in seen:
            windows = (word[i:i + USERNAME_LENGTH] for i in range(len(word) - USERNAME_LENGTH + 1))
            seen[word] = any(digest(w) in PRIVATE_USERNAMES for w in windows)
        if seen[word]:
            yield "private username"
            break


def path_problems(path: str, seen: dict[str, bool]) -> Iterator[str]:
    lowered = path.lower()
    if any(lowered.startswith(d + "/") for d in FORBIDDEN_DIRS) or "/.scraper_data/" in lowered:
        yield "file in a folder that must never be committed"
    for problem in line_problems(path, seen):
        yield f"{problem} in the file name"


def git(*args: str) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(["git", "-C", str(ROOT), *args], capture_output=True)


def is_git_repo() -> bool:
    try:
        top = git("rev-parse", "--show-toplevel")
    except OSError:
        return False
    # An unrelated repository in a parent folder does not count.
    return top.returncode == 0 and Path(os.fsdecode(top.stdout).strip()).resolve() == ROOT


def list_files(use_git: bool) -> list[str]:
    if use_git:
        # Untracked files that are not ignored are included: "git add ." would commit them.
        out = git("ls-files", "-z", "--cached", "--others", "--exclude-standard")
        if out.returncode != 0:
            raise RuntimeError(os.fsdecode(out.stderr).strip())
        return sorted({os.fsdecode(p) for p in out.stdout.split(b"\0") if p})
    found = []
    for folder, dirs, files in os.walk(ROOT):
        here = Path(folder).relative_to(ROOT)
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS and (here / d).as_posix() != "dashboard/dist"]
        found += [(here / f).as_posix() for f in files if f != ".DS_Store" and not f.endswith((".log", ".pyc"))]
    return sorted(found)


def read_text(path: Path) -> str | None:
    """None when the file was deleted but not yet removed from git."""
    if path.is_symlink():
        return os.readlink(path)
    if not path.is_file():
        return None
    raw = path.read_bytes()
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        return raw.decode("utf-16", errors="replace")
    return raw.decode("utf-8", errors="replace")


def check_tree(files: Iterable[str]) -> Iterator[Finding]:
    seen: dict[str, bool] = {}
    for name in files:
        for problem in path_problems(name, seen):
            yield name, problem
        text = read_text(ROOT / name)
        for number, line in enumerate((text or "").splitlines(), 1):
            for problem in line_problems(line, seen):
                yield f"{name}:{number}", problem


def check_history() -> Iterator[Finding]:
    if git("rev-parse", "--verify", "-q", "HEAD").returncode != 0:
        print("No commits yet, so there is no history to check.")
        return
    # "fuller" prints author and committer, so a private email address is found too.
    log = subprocess.Popen(
        ["git", "-C", str(ROOT), "log", "--all", "-p", "-m", "--no-color", "--no-ext-diff", "--format=fuller"],
        stdout=subprocess.PIPE,
    )
    assert log.stdout is not None
    seen: dict[str, bool] = {}
    commit, name = "?", "message"
    for raw in log.stdout:
        line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
        if line.startswith("commit "):
            commit, name = line.split()[1][:10], "message"
            continue
        if line.startswith("index "):
            continue
        if line.startswith("diff --git "):
            name = line.rpartition(" b/")[2].strip('"')
            for problem in path_problems(name, seen):
                yield f"commit {commit} {name}", problem
            continue
        for problem in line_problems(line, seen):
            yield f"commit {commit} {name}", problem
    if log.wait() != 0:
        raise RuntimeError("git log failed")


def main() -> int:
    parser = argparse.ArgumentParser(description="Check the repository for personal data.")
    parser.add_argument("--git-log", action="store_true", help="also check every commit")
    args = parser.parse_args()

    use_git = is_git_repo()
    if args.git_log and not use_git:
        print("--git-log needs a git repository.", file=sys.stderr)
        return 2
    try:
        files = list_files(use_git)
        if not files:
            print("No files were found to check.", file=sys.stderr)
            return 2
        findings = list(check_tree(files))
        if args.git_log:
            findings += check_history()
    except (OSError, RuntimeError) as e:
        print(f"The check could not run: {e}", file=sys.stderr)
        return 2

    unique = list(dict.fromkeys(findings))
    for where, what in unique:
        print(f"{where}: {what}")
    if unique:
        print(f"\nFAILED: {len(unique)} problem(s) in {len(files)} files. Remove them before committing.")
        return 1
    print(f"OK: no personal data found in {len(files)} files{' and the commit history' if args.git_log else ''}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
