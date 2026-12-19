"""Saves files without ever losing an earlier copy.

An unchanged file is not written again. When it changed, the old copy moves to the archive folder as
"<name> (<date it was saved>).pdf". Nothing is overwritten or removed, also when a site no longer has it.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import os
import tempfile
from pathlib import Path
from typing import Any

from .common import _replace, posix_rel

Json = dict[str, Any]


def free_path(path: Path) -> Path:
    """The path itself, or "name 2.pdf", "name 3.pdf", ... when it is taken."""
    candidate, n = path, 2
    while candidate.exists():
        candidate, n = path.with_name(f"{path.stem} {n}{path.suffix}"), n + 1
    return candidate


def entry_path(entry: Json, root: Path) -> Path | None:
    """The saved file of a manifest entry, when it still exists."""
    if not entry.get("path"):
        return None
    # Manifests from older Windows versions can have backslashes.
    name = str(entry["path"]).replace("\\", "/")
    try:
        real_root = root.resolve()
        resolved = (root / name).resolve()
        if resolved == real_root or not resolved.is_relative_to(real_root) or not resolved.is_file():
            return None
        return root / resolved.relative_to(real_root)
    except (OSError, ValueError):
        return None


def save_versioned(
    entry: Json, dest: Path, data: bytes, fingerprint: str, *, now: dt.datetime, root: Path, archive_dir: Path
) -> str:
    """Save `data` and update `entry` (its manifest entry). Returns "new", "updated" or "unchanged".

    Paths in the entry are relative to `root`, with forward slashes on every system.
    """
    digest = hashlib.sha256(data).hexdigest()
    old = entry_path(entry, root)
    if old is not None and (entry.get("fingerprint") == fingerprint or entry.get("sha256") == digest):
        entry["fingerprint"] = fingerprint
        return "unchanged"
    dest.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=dest.parent, prefix=".saving-", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        if old is not None:
            archive_dir.mkdir(parents=True, exist_ok=True)
            saved_on = str(entry.get("savedAt") or now.isoformat())[:10]
            kept = free_path(archive_dir / f"{old.stem} ({saved_on}){old.suffix}")
            _replace(str(old), kept)
            entry.setdefault("archived", []).append(posix_rel(kept, root))
        target = free_path(dest)
        _replace(tmp, target)
    finally:
        Path(tmp).unlink(missing_ok=True)
    entry.update({
        "path": posix_rel(target, root), "sha256": digest, "fingerprint": fingerprint, "savedAt": now.isoformat(),
    })
    entry.setdefault("firstSavedAt", now.isoformat())
    return "new" if old is None else "updated"


def mark_missing(manifest: Json, course_id: str, seen: set[str], now: dt.datetime) -> None:
    """Note which files of a course the site no longer lists. They stay on disk."""
    for key, entry in manifest.items():
        if not isinstance(entry, dict) or entry.get("courseId") != course_id:
            continue
        if key in seen:
            entry["online"] = True
            entry.pop("goneSince", None)
        elif entry.get("online", True):
            entry["online"] = False
            entry["goneSince"] = now.isoformat()
