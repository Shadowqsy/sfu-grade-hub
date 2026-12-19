"""Saves Crowdmark work as PDFs: your graded copies and the blank papers. Runs only with --copies.

Files go to copies/<CLASS>/<YEAR>/<TERM>/{graded,blank}/<title>.pdf. Crowdmark has no PDF download for
students, so a graded copy is made from pictures of the results page, with the marker's comments.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import io
import json
import re
import urllib.parse
from pathlib import Path
from typing import Any, Callable

from .common import HEALTH, TZ, clean_title, copies_dir, copies_manifest_file, emit_event, load_json, posix_rel, save_json_atomic
from .courses import CourseSpec
from .crowdmark import (
    RESULTS_API, assessment_dates, course_term, get_json, list_assessments, list_courses, master_of, match_course,
)
from .http_client import MAX_FILE_BYTES
from .keepsafe import entry_path, mark_missing, save_versioned
from .syllabus_parse import course_codes

MAX_BLANK_PAGES = 200
Json = dict[str, Any]


class PillowMissing(Exception):
    """Pillow is not installed, as in token-only mode."""


def images_to_pdf(images: list[bytes]) -> bytes:
    """One page per picture, at screen size (96 pixels are one inch)."""
    try:
        from PIL import Image
    except ImportError:
        raise PillowMissing from None
    if not images:
        raise ValueError("no pictures")
    pages = []
    for data in images:
        with Image.open(io.BytesIO(data)) as picture:
            picture = picture.convert("RGBA")  # see-through parts become white, not black
            page = Image.new("RGB", picture.size, "white")
            page.paste(picture, mask=picture.getchannel("A"))
            pages.append(page)
    out = io.BytesIO()
    pages[0].save(out, "PDF", save_all=True, append_images=pages[1:], resolution=96.0, quality=88)
    return out.getvalue()


def _without_signatures(value: Any) -> Any:
    """Drop URL query strings, because signatures in them change on every request."""
    if isinstance(value, dict):
        return {k: _without_signatures(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_without_signatures(v) for v in value]
    if isinstance(value, str) and value.startswith(("http://", "https://")):
        return value.split("?", 1)[0]
    return value


def fingerprint(data: Any) -> str:
    return hashlib.sha256(json.dumps(_without_signatures(data), sort_keys=True).encode()).hexdigest()


def load_manifest() -> Json:
    return load_json(copies_manifest_file(), {})


def graded_copies() -> dict[str, str]:
    """"crowdmark:<assessment id>" -> path inside the copies folder, for files that exist."""
    return {
        f"crowdmark:{key.partition(':')[2]}": posix_rel(path, copies_dir())
        for key, entry in load_manifest().items()
        if key.startswith("graded:") and isinstance(entry, dict) and (path := entry_path(entry, copies_dir()))
    }


# ---------------------------------------------------------------- making the files


def _graded_pdf(context: Any, uuid: str) -> bytes:
    page = context.new_page()
    try:
        page.set_viewport_size({"width": 1300, "height": 1000})
        page.goto(f"https://app.crowdmark.com/score/{urllib.parse.quote(uuid, safe='')}", wait_until="networkidle")
        page.wait_for_selector(".all-images-loaded", timeout=45000)
        page.wait_for_timeout(1500)
        shots = []
        # Title, score and the instructor's message are separate boxes above each other.
        header = page.locator(".cm-assignment__header-section")
        boxes = [b for n in range(header.count()) if (b := header.nth(n).bounding_box())]
        if boxes:
            x, y = min(b["x"] for b in boxes), min(b["y"] for b in boxes)
            right, bottom = max(b["x"] + b["width"] for b in boxes), max(b["y"] + b["height"] for b in boxes)
            shots.append(page.screenshot(full_page=True, clip={"x": x, "y": y, "width": right - x, "height": bottom - y}))
        marked = page.locator(".score-view__page-container")
        if not marked.count():
            raise RuntimeError("the results page shows no marked pages")
        shots += [marked.nth(n).screenshot() for n in range(marked.count())]
        return images_to_pdf(shots)
    finally:
        page.close()


def _blank_pdf(context: Any, urls: list[str]) -> bytes:
    images = []
    for url in urls[:MAX_BLANK_PAGES]:
        response = context.request.get(url)
        try:
            if response.status != 200:
                raise RuntimeError(f"HTTP {response.status}")
            headers = {k.lower(): v for k, v in (response.headers or {}).items()}
            length = headers.get("content-length", "").strip()
            if length.isdigit() and int(length) > MAX_FILE_BYTES:
                raise RuntimeError("image too large")
            body = response.body()
            if len(body) > MAX_FILE_BYTES:
                raise RuntimeError("image too large")
            images.append(body)
        finally:
            response.dispose()
    return images_to_pdf(images)


def _destination(manifest: Json, key: str, folder: Path, title: str) -> Path:
    """The file's earlier name, else one that no other file has, also when letter case is ignored."""
    root = copies_dir()
    known = (manifest.get(key) or {}).get("path")
    if known:
        name = str(known).replace("\\", "/")
        try:
            real_root = root.resolve()
            resolved = (root / name).resolve()
            if resolved != real_root and resolved.is_relative_to(real_root):
                return root / resolved.relative_to(real_root)
        except (OSError, ValueError):
            pass
    dest = folder / f"{clean_title(title)}.pdf"
    taken = {str(e.get("path")).lower() for k, e in manifest.items() if k != key and isinstance(e, dict)}
    if posix_rel(dest, root).lower() in taken or dest.exists():
        dest = folder / f"{clean_title(title, 60)} ({clean_title(key.partition(':')[2], 8)}).pdf"
    return dest


def sync_copies(context: Any, specs: list[CourseSpec], now: dt.datetime | None = None) -> dict[str, int]:
    """Save new and changed files of these courses. Needs a Crowdmark sign-in. Never deletes anything."""
    now = now or dt.datetime.now(TZ)
    counts = {"new": 0, "updated": 0, "unchanged": 0, "failed": 0}
    try:
        import PIL  # noqa: F401
    except ImportError:
        HEALTH.warn("crowdmark", "Crowdmark PDFs were not saved, because Pillow is not installed in token-only mode.")
        return counts
    if copies_manifest_file().exists() and load_json(copies_manifest_file(), None) is None:
        HEALTH.warn("crowdmark", "The list of saved PDFs is damaged, so no PDFs were saved. Remove copies/manifest.json to start a new one.")
        return counts
    manifest = load_manifest()
    courses = list_courses(context)
    if courses is None:
        HEALTH.warn("crowdmark", "Crowdmark did not list your courses, so no PDFs were saved.")
        return counts
    codes = {code for s in specs for code in (s.code, *s.listings)}
    for course in courses:
        name, course_id = str((course.get("attributes") or {}).get("name") or ""), str(course["id"])
        if not codes & set(course_codes(name.upper())):
            continue
        listed = list_assessments(context, course_id)
        if listed is None:
            HEALTH.warn("crowdmark", f"The PDFs of {name} could not be checked.")
            continue
        spec = match_course(name, course_term(name, assessment_dates(*listed)), specs)
        if spec is None:
            continue
        year, _, season = spec.term_id.partition("-")
        folder = copies_dir() / spec.code / year / season.capitalize()
        before = counts["new"] + counts["updated"] + counts["unchanged"]
        seen: set[str] = set()
        for row in listed[0]:
            _save_assessment(context, row, listed[1], manifest, folder, course_id, spec, seen, counts, now)
            save_json_atomic(copies_manifest_file(), manifest)  # after each one, so a cancelled run loses nothing
        mark_missing(manifest, course_id, seen, now)
        save_json_atomic(copies_manifest_file(), manifest)
        emit_event(
            "item", stage="copies", source="crowdmark", label=spec.code, unit="file",
            count=counts["new"] + counts["updated"] + counts["unchanged"] - before,
        )
    return counts


def _save_assessment(
    context: Any, row: Json, masters: dict[str, Json], manifest: Json, folder: Path, course_id: str, spec: CourseSpec,
    seen: set[str], counts: dict[str, int], now: dt.datetime,
) -> None:
    found = row.get("attributes") or {}
    master_id, master = master_of(row, masters)
    title = " ".join(str(master.get("title") or "").split()) or "Assessment"
    uuid = str(found.get("score-uuid") or "")

    def graded() -> tuple[str, Callable[[], bytes]] | None:
        if not uuid or not found.get("marks-sent-at"):
            return None
        results = get_json(context, f"{RESULTS_API}/{urllib.parse.quote(uuid, safe='')}")
        if results is None:
            raise RuntimeError("results unavailable")
        # The class's scores can change without this copy changing.
        own = [x for x in results.get("included") or [] if isinstance(x, dict) and x.get("type") != "exam-masters"]
        if not any(x.get("type") == "exam-pages" for x in own):
            return None  # nothing was handed in
        return fingerprint([results.get("data"), own]), lambda: _graded_pdf(context, uuid)

    def blank() -> tuple[str, Callable[[], bytes]] | None:
        urls = [u for u in master.get("preview-image-urls") or [] if isinstance(u, str) and re.match(r"https://", u)]
        return (fingerprint(urls), lambda: _blank_pdf(context, urls)) if urls else None

    for kind, item_id, job in (("graded", str(row.get("id") or ""), graded), ("blank", master_id, blank)):
        if not item_id:
            continue
        key = f"{kind}:{item_id}"
        try:
            work = job()
            if work is None:
                continue
            seen.add(key)
            mark, make = work
            entry = dict(manifest.get(key) or {}) | {
                "kind": kind, "title": title, "class": spec.code, "termId": spec.term_id, "courseId": course_id,
                "online": True, "lastSeenAt": now.isoformat(),
            }
            if entry_path(entry, copies_dir()) and entry.get("fingerprint") == mark:
                manifest[key] = entry
                counts["unchanged"] += 1
                continue
            dest = _destination(manifest, key, folder / kind, title)
            status = save_versioned(
                entry, dest, make(), mark, now=now, root=copies_dir(), archive_dir=folder / "archive")
            manifest[key] = entry
            counts[status] += 1
        except Exception as e:
            seen.add(key)  # a failed download does not mean that it is gone
            counts["failed"] += 1
            HEALTH.warn("crowdmark", f"The PDF of {title} could not be saved ({type(e).__name__}). Any earlier copy was kept.", spec.slug)
