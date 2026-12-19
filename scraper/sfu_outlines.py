"""SFU's public course outlines: weights, credits, final exam time and grading notes.

Needs no sign-in. Uses requests, which brings its own certificates; urllib fails on some Macs.
"""
from __future__ import annotations

import datetime as dt
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import requests

from .common import HEALTH, TZ, _num, _when, cache_dir, load_json, save_json_atomic
from .courses import CourseSpec
from .syllabus_parse import Category, _entry, extract_drop_lowest, html_to_text, split_bundle, tidy

API = "https://www.sfu.ca/bin/wcm/course-outlines"
CACHE_HOURS = 24
TIMEOUT = (5, 15)
_HEADERS = {"Accept": "application/json", "User-Agent": "sfu-grade-hub"}


class OutlineUnavailable(Exception):
    """The outline site did not answer, so it is unknown whether there is an outline."""


@dataclass
class Outline:
    section: str  # "d100"
    url: str
    categories: list[Category] = field(default_factory=list)
    credits: int | float | None = None
    exams: list[dict[str, Any]] = field(default_factory=list)  # date, startTime, endTime, location
    grading_notes: str = ""
    department_notes: str = ""

    @property
    def text(self) -> str:
        return "\n\n".join(t for t in (self.grading_notes, self.department_notes) if t)


# ---------------------------------------------------------------- reading an outline


def parse_grades(rows: Any) -> list[Category]:
    """`grades` of an outline. A row that bundles exams is split; 0% rows are left out."""
    out: list[Category] = []
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict):
            continue
        name = " ".join(html_to_text(row.get("description")).split())
        weight = _num(str(row.get("weight") or "").strip().rstrip("%"))
        if not name or not weight or weight <= 0:
            continue
        bundle = split_bundle(name, weight)
        if bundle:
            out += bundle
            continue
        drop, rest = extract_drop_lowest(name)
        # The site marks this as a graded part, so a name that looks odd in running text is kept.
        entry = _entry(rest, weight, drop) or {"name": name[:60].strip(), "weight": tidy(weight), "dropLowest": 0}
        taken = {c["name"].lower() for c in out}
        base, n = entry["name"], 2
        while entry["name"].lower() in taken:
            entry["name"] = f"{base} {n}"
            n += 1
        out.append(entry)
    return out


_MONTHS = {m: n for n, m in enumerate("jan feb mar apr may jun jul aug sep oct nov dec".split(), 1)}


def parse_outline_date(text: Any) -> str | None:
    """"Wed Dec 09 00:00:00 PST 2026" -> "2026-12-09". strptime's %Z differs between systems."""
    m = re.search(r"\b([A-Z][a-z]{2})\s+(\d{1,2})\s+\d{1,2}:\d{2}(?::\d{2})?\s+(?:[A-Z]{2,5}\s+)?(\d{4})\b", str(text or ""))
    if not m or m[1].lower() not in _MONTHS:
        return None
    try:
        return dt.date(int(m[3]), _MONTHS[m[1].lower()], int(m[2])).isoformat()
    except ValueError:
        return None


def _clock(text: Any) -> str | None:
    m = re.fullmatch(r"\s*(\d{1,2}):(\d{2})\s*", str(text or ""))
    return f"{int(m[1]):02d}:{m[2]}" if m and int(m[1]) < 24 and int(m[2]) < 60 else None


def parse_exam_schedule(rows: Any) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict) or row.get("isExam") is False:
            continue
        date = parse_outline_date(row.get("startDate"))
        if not date:
            continue
        place = [str(row.get(k) or "").strip() for k in ("buildingCode", "roomNumber", "campus")]
        exam = {
            "date": date, "startTime": _clock(row.get("startTime")), "endTime": _clock(row.get("endTime")),
            "location": " ".join(p for p in place if p) or None,
        }
        exam = {k: v for k, v in exam.items() if v}
        if exam not in out:
            out.append(exam)
    return sorted(out, key=lambda e: (e["date"], e.get("startTime", "")))


def parse_outline(data: dict[str, Any], section: str, path: str) -> Outline:
    info = data.get("info") if isinstance(data.get("info"), dict) else {}
    units = _num(info.get("units"))
    return Outline(
        section=section, url=f"https://www.sfu.ca/outlines.html?{path}",
        categories=parse_grades(data.get("grades")),
        credits=tidy(units) if units is not None and 0 <= units <= 12 else None,
        exams=parse_exam_schedule(data.get("examSchedule")),
        grading_notes=html_to_text(info.get("gradingNotes") or data.get("gradingNotes")),
        department_notes=html_to_text(info.get("departmentalUgradNotes") or data.get("departmentalUgradNotes")),
    )


def pick_section(rows: Any, sections: tuple[str, ...]) -> str | None:
    """The student's lecture; for a lab or tutorial, the lecture it belongs to; else the first lecture."""
    rows = [r for r in rows if isinstance(r, dict) and r.get("value")] if isinstance(rows, list) else []
    lectures = [r for r in rows if r.get("classType") == "e"]
    mine = [r for wanted in sections for r in rows if str(r["value"]).lower() == wanted.lower()]
    linked = {r.get("associatedClass") for r in mine if r.get("associatedClass")}
    chosen = (
        [r for r in mine if r.get("classType") == "e"]
        or [r for r in lectures if r.get("associatedClass") in linked]
        or lectures or rows
    )
    return str(chosen[0]["value"]).lower() if chosen else None


# ---------------------------------------------------------------- downloading


def _cache_path(path: str) -> Path:
    return cache_dir() / "outlines" / f"{path.replace('/', '-')}.json"


def _get(path: str, session: requests.Session, now: dt.datetime) -> Any | None:
    """The JSON of an outline path, at most a day old. None when SFU has no such outline."""
    file = _cache_path(path)
    saved = load_json(file, {})
    fetched = _when(saved.get("fetchedAt"))
    if fetched and dt.timedelta(0) <= now - fetched < dt.timedelta(hours=CACHE_HOURS):
        return saved.get("data")
    try:
        # The path is the whole query string, so it must not become a parameter.
        response = session.get(f"{API}?{path}", headers=_HEADERS, timeout=TIMEOUT)
        data = None if response.status_code == 404 else response.json()
        if response.status_code not in (200, 404):
            raise ValueError(f"HTTP {response.status_code}")
    except (requests.RequestException, ValueError):
        if "data" in saved:
            return saved["data"]
        raise OutlineUnavailable from None
    if isinstance(data, dict) and data.get("errorMessage"):
        data = None
    save_json_atomic(file, {"fetchedAt": now.isoformat(), "data": data})
    return data


def fetch_outline(spec: CourseSpec, *, session: requests.Session | None = None, now: dt.datetime | None = None) -> Outline | None:
    """The outline of the student's section, or None when SFU has none. Raises OutlineUnavailable."""
    m = re.fullmatch(r"([A-Z]{2,5}) (\d{3}[A-Z]?)", spec.code)
    year, _, season = spec.term_id.partition("-")
    if not m or not year.isdecimal() or season not in ("spring", "summer", "fall"):
        return None
    base = f"{year}/{season}/{m[1]}/{m[2]}".lower()
    now = now or dt.datetime.now(TZ)
    own = session or requests.Session()
    try:
        section = pick_section(_get(base, own, now), spec.sections)
        if not section or not re.fullmatch(r"[a-z0-9]+", section):
            return None
        data = _get(f"{base}/{section}", own, now)
    except OutlineUnavailable:
        HEALTH.warn("syllabus", "SFU's course outlines could not be reached.", spec.slug)
        raise
    finally:
        if session is None:
            own.close()
    return parse_outline(data, section, f"{base}/{section}") if isinstance(data, dict) else None


def cached_outline(spec: CourseSpec) -> Outline | None:
    """The outline from an earlier sync, however old. Never uses the network."""
    prefix = f"{spec.term_id.replace('-', '/')}/{spec.code.replace(' ', '/')}".lower()
    section = pick_section(load_json(_cache_path(prefix), {}).get("data"), spec.sections)
    data = load_json(_cache_path(f"{prefix}/{section}"), {}).get("data") if section else None
    return parse_outline(data, section, f"{prefix}/{section}") if isinstance(data, dict) else None
