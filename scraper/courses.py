"""Finds the student's courses on Canvas. No course is built in."""
from __future__ import annotations

import datetime as dt
import hashlib
import re
from dataclasses import asdict, dataclass, fields, replace
from typing import Any

from .common import (
    HEALTH, TZ, _num, _when, courses_cache_file, ignored_courses_file, load_json, save_json_atomic, write_text_atomic,
)
from .http_client import CanvasClient

ACCENT_COLORS = (
    "#6366f1", "#10b981", "#f59e0b", "#f43f5e", "#0ea5e9", "#8b5cf6",
    "#14b8a6", "#ec4899", "#84cc16", "#f97316", "#06b6d4", "#d946ef",
)


@dataclass(frozen=True)
class CourseSpec:
    slug: str  # "cmpt-120"
    code: str  # "CMPT 120"
    title: str
    canvas_id: int
    accent_color: str
    term_id: str  # "2026-fall"
    term_label: str  # "Fall 2026"
    sections: tuple[str, ...]  # the student's own, e.g. ("d100",)
    listings: tuple[str, ...]  # every code the Canvas course is shared by
    weighted: bool  # Canvas applies the assignment group weights
    grading_standard_id: int | None
    canvas_current_score: float | None  # None when the instructor hides totals
    syllabus_body: str | None
    pass_fail: bool = False


@dataclass(frozen=True)
class SkippedCourse:
    name: str
    canvas_id: int
    reason: str


# ---------------------------------------------------------------- course codes

_LISTING_RE = re.compile(r"\b([A-Z]{2,5})\s*-?\s*(\d{3}[A-Z]?)\s*(?:-?\s*([A-Z]{1,2}\d{2,3}))?\b")
_SECTION_RE = re.compile(r"\b[A-Z]{1,2}\d{2,3}\b")
# Words that look like a department in front of a number, e.g. "TERM 100" or "SFU 101".
_NOT_A_DEPT = {"FALL", "SPRING", "SUMMER", "TERM", "SEC", "SFU", "CAS", "COOP", "WEEK", "ROOM"}


def extract_listings(text: str) -> list[tuple[str, str, str | None]]:
    """Every (department, number, section) in a course name; section is None when not given."""
    found: list[tuple[str, str, str | None]] = []
    for dept, num, section in _LISTING_RE.findall(text or ""):
        row = (dept, num, section or None)
        if dept not in _NOT_A_DEPT and row not in found:
            found.append(row)
    return found


def _course_listings(course: dict) -> list[tuple[str, str, str | None]]:
    return extract_listings(str(course.get("name") or "")) or extract_listings(str(course.get("course_code") or ""))


def _section_names(course: dict) -> list[str]:
    return [str(s.get("name") or "").upper() for s in course.get("sections") or [] if isinstance(s, dict)]


def _resolve_listing(course: dict) -> tuple[str, str, tuple[str, ...], tuple[str, ...], bool]:
    """pick_listing's result, plus False when the choice was only a guess."""
    listings = _course_listings(course)
    enrolled: list[tuple[str, str, str | None]] = []
    for name in _section_names(course):
        direct = extract_listings(name)
        if direct:
            enrolled += direct
            continue
        # A bare "D400" helps only if a single course in the name has that section.
        matches = [row for row in listings if row[2] and row[2] in _SECTION_RE.findall(name)]
        if len({row[:2] for row in matches}) == 1:
            enrolled += matches
    chosen = enrolled or extract_listings(str(course.get("sis_course_id") or "").upper())
    codes = list(dict.fromkeys(f"{d} {n}" for d, n, _ in listings + chosen))
    if not codes:
        raise ValueError("no course code in this Canvas course")
    sure = bool(chosen) or len(codes) == 1
    dept, num, _ = (chosen or listings)[0]
    sections = [s for d, n, s in chosen or listings if (d, n) == (dept, num) and s]
    if not sections and len(codes) == 1:
        sections = [s for name in _section_names(course) for s in _SECTION_RE.findall(name)]
    sections = sections or [s for d, n, s in listings if (d, n) == (dept, num) and s]
    return (
        f"{dept}-{num}".lower(), f"{dept} {num}",
        tuple(dict.fromkeys(s.lower() for s in sections)), tuple(codes), sure,
    )


def pick_listing(course: dict) -> tuple[str, str, tuple[str, ...], tuple[str, ...]]:
    """(slug, code, the student's sections, all listings) for a course that may be cross-listed.

    Uses the enrolled sections, else sis_course_id, else the first code in the name.
    Raises ValueError when there is no course code at all.
    """
    return _resolve_listing(course)[:4]


_SEASON = r"(spring|summer|fall)"
_TERM_PREFIX_RE = re.compile(rf"[(\[]?\b(?:{_SEASON}\s+20\d\d|20\d\d\s+{_SEASON})\b[)\]]?", re.IGNORECASE)
_EDGES = " \t:|/-\u2013\u2014,"


def _clean_course_title(name: str, code: str) -> str:
    """"(Fall 2026) CMPT120 D100 Intro / CMPT125 D100 Other" -> "Intro" for CMPT 120."""
    name = _TERM_PREFIX_RE.sub(" ", name)
    titles: list[tuple[bool, str]] = []
    for part in re.split(r"/(?=\s*[A-Z]{2,5}\s*-?\s*\d{3})", name):
        mine = any(f"{d} {n}" == code for d, n, _ in extract_listings(part))
        title = " ".join(_LISTING_RE.sub(" ", part).split()).strip(_EDGES)
        title = re.sub(r"^\(\s*\)|\(\s*\)$", "", title).strip(_EDGES)
        if title:
            titles.append((mine, title))
    own = [t for mine, t in titles if mine]
    return own[0] if own else titles[-1][1] if titles else code


# ---------------------------------------------------------------- terms


def _season(day: dt.date) -> tuple[str, str]:
    name = "Spring" if day.month <= 4 else "Summer" if day.month <= 8 else "Fall"
    return f"{day.year}-{name.lower()}", f"{name} {day.year}"


def term_of(course: dict, fallback_date: dt.date | None = None) -> tuple[str, str]:
    """(id, label), e.g. ("2026-fall", "Fall 2026"): Canvas term name, else start date, else fallback_date."""
    term = course.get("term") if isinstance(course.get("term"), dict) else {}
    name = str(term.get("name") or "")
    season = re.search(rf"\b{_SEASON}\b", name, re.IGNORECASE)
    year = re.search(r"\b20\d\d\b", name)
    if season and year:
        return f"{year[0]}-{season[1].lower()}", f"{season[1].capitalize()} {year[0]}"
    start = _when(course.get("start_at")) or _when(term.get("start_at"))
    if start:
        # Courses often open up to two weeks before the term does.
        return _season(start.astimezone(TZ).date() + dt.timedelta(days=14))
    return _season(fallback_date or dt.datetime.now(TZ).date())


# ---------------------------------------------------------------- what to leave out

_NOT_A_COURSE_RE = re.compile(
    r"\b(?:orientation|onboarding|sandbox|academic\s+integrity|sfu\s*101|canvas\s+(?:basics|101)|"
    r"library\s+(?:\w+\s+)?(?:tutorial|module|workshop|skills|research)|"
    r"introduction\s+to\s+(?:sfu|canvas)|student\s+(?:success|services|resources)|advising)\b",
    re.IGNORECASE,
)
# Clear even when the name also has a course code and section.
_ALWAYS_SKIP_RE = re.compile(
    r"\b(?:(?:academic\s+integrity|library)\s+(?:\w+\s+)?(?:tutorial|module|quiz|training|workshop)|"
    r"(?:student|canvas|lab|course)\s+orientation)\b",
    re.IGNORECASE,
)


def _key(text: Any) -> str:
    """Comparison key under which "CMPT 120", "cmpt-120" and "CMPT120" are equal."""
    return re.sub(r"[\s_-]+", "", str(text or "")).casefold()


def course_skip_reason(course: dict, ignored: set[str]) -> str | None:
    """Why this Canvas course is left out, or None to keep it.

    `ignored` can hold slugs, course codes, full Canvas names or Canvas ids.
    """
    if not isinstance(course.get("id"), int):
        return "no Canvas id"
    name, raw_code = str(course.get("name") or ""), str(course.get("course_code") or "")
    names = {_key(course["id"]), _key(name), _key(raw_code)}
    listings = _course_listings(course) + [row for s in _section_names(course) for row in extract_listings(s)]
    if listings:
        names.add(_key(pick_listing(course)[0]))
    if (names - {""}) & {_key(i) for i in ignored}:
        return "hidden by you"
    if course.get("blueprint"):
        return "Canvas template, not a course"
    if course.get("access_restricted_by_date"):
        return "not open on Canvas right now"
    text = f"{name} | {raw_code}"
    # "Academic integrity" or "orientation" can be in a real title, but a real course has a section.
    if _ALWAYS_SKIP_RE.search(text) or (_NOT_A_COURSE_RE.search(text) and not any(s for _, _, s in listings)):
        return "not a graded course (orientation, tutorial or similar)"
    if not listings:
        return "no course code like CMPT 120"
    return None


def load_ignored_courses() -> set[str]:
    """One slug, code, name or Canvas id per line; # starts a comment."""
    return {rule for line in _ignored_lines() if (rule := line.split("#", 1)[0].strip())}


def _ignored_lines() -> list[str]:
    try:
        return ignored_courses_file().read_text(encoding="utf-8-sig").splitlines()
    except FileNotFoundError:
        return []


def set_course_hidden(slug: str, hidden: bool) -> None:
    """Hide or show a course in later syncs. Comments and other lines in the file are kept."""
    slug = slug.strip()
    if not re.fullmatch(r"[A-Za-z0-9-]+", slug):
        raise ValueError("not a course slug")
    lines = [line for line in _ignored_lines() if _key(line.split("#", 1)[0]) != _key(slug)]
    if hidden:
        lines.append(slug)
    write_text_atomic(ignored_courses_file(), "".join(f"{line}\n" for line in lines))


# ---------------------------------------------------------------- discovery

_COURSES_PATH = (
    "/api/v1/courses?enrollment_type=student&enrollment_state=active&state[]=available"
    "&include[]=term&include[]=total_scores&include[]=syllabus_body&include[]=sections&per_page=100"
)


def _accent_color(slug: str, used: set[str]) -> str:
    """Always the same color for a slug, moving to the next free one when two slugs collide."""
    start = int(hashlib.sha256(slug.encode()).hexdigest(), 16) % len(ACCENT_COLORS)
    order = ACCENT_COLORS[start:] + ACCENT_COLORS[:start]
    return next((c for c in order if c not in used), order[0])


def _current_score(course: dict) -> float | None:
    for enrollment in course.get("enrollments") or []:
        if isinstance(enrollment, dict) and enrollment.get("type") in ("student", "StudentEnrollment"):
            score = _num(enrollment.get("computed_current_score"))
            if score is not None:
                return score
    return None


def _usefulness(spec: CourseSpec) -> tuple[bool, bool, bool, int]:
    return spec.canvas_current_score is not None, spec.weighted, bool(spec.syllabus_body), -spec.canvas_id


def discover_courses(
    client: CanvasClient, ignored: set[str] | None = None, now: dt.datetime | None = None
) -> tuple[list[CourseSpec], list[SkippedCourse]]:
    """Active courses, sorted by term and code, and the Canvas courses that were left out.

    Saves the list for offline use. When Canvas cannot list the courses, warns and returns the saved list.
    """
    rows = client.get_all(_COURSES_PATH)
    if rows is None:
        HEALTH.warn("canvas", "Could not list your Canvas courses, so the last known list was used.")
        return load_courses_cache(), []
    if ignored is None:
        ignored = load_ignored_courses()
    now = now or dt.datetime.now(TZ)
    today = (now.astimezone(TZ) if now.tzinfo else now).date()

    skipped: list[SkippedCourse] = []
    best: dict[tuple[str, str], CourseSpec] = {}
    raw_names: dict[int, str] = {}
    guessed: set[int] = set()
    for course in rows:
        if not isinstance(course, dict):
            continue
        canvas_id = course["id"] if isinstance(course.get("id"), int) else 0
        name = str(course.get("name") or course.get("course_code") or f"Canvas course {canvas_id}")
        reason = course_skip_reason(course, ignored)
        if reason:
            skipped.append(SkippedCourse(name, canvas_id, reason))
            continue
        slug, code, sections, listings, sure = _resolve_listing(course)
        term_id, term_label = term_of(course, today)
        standard = course.get("grading_standard_id")
        spec = CourseSpec(
            slug=slug, code=code, title=_clean_course_title(name, code), canvas_id=canvas_id, accent_color="",
            term_id=term_id, term_label=term_label, sections=sections, listings=listings,
            weighted=bool(course.get("apply_assignment_group_weights")),
            grading_standard_id=standard if isinstance(standard, int) else None,
            canvas_current_score=_current_score(course), syllabus_body=course.get("syllabus_body") or None,
        )
        raw_names[canvas_id] = name
        if not sure:
            guessed.add(canvas_id)
        other = best.get((term_id, slug))
        if other is None or other.canvas_id == canvas_id:
            best[(term_id, slug)] = spec
            continue
        # For example a separate lab site. Only one can feed the course page.
        keep, drop = sorted((spec, other), key=_usefulness, reverse=True)
        best[(term_id, slug)] = keep
        skipped.append(SkippedCourse(raw_names[drop.canvas_id], drop.canvas_id, f"second Canvas site for {code}"))
        HEALTH.warn(
            "canvas", f'{code} has two Canvas sites. Marks on "{raw_names[drop.canvas_id]}" are not included.', slug
        )

    specs: list[CourseSpec] = []
    used: dict[str, set[str]] = {}
    for spec in sorted(best.values(), key=lambda s: (s.term_id, s.code)):
        colors = used.setdefault(spec.term_id, set())
        color = _accent_color(spec.slug, colors)
        colors.add(color)
        specs.append(replace(spec, accent_color=color))
        if spec.canvas_id in guessed:
            HEALTH.warn(
                "canvas",
                f"This Canvas site is shared by {' and '.join(spec.listings)}. {spec.code} was assumed; check its weights.",
                spec.slug,
            )
    if specs:
        save_courses_cache(specs)
    return specs, skipped


# ---------------------------------------------------------------- offline cache


def save_courses_cache(specs: list[CourseSpec]) -> None:
    save_json_atomic(
        courses_cache_file(),
        {"generatedAt": dt.datetime.now(TZ).isoformat(timespec="seconds"), "courses": [asdict(s) for s in specs]},
    )


def load_courses_cache() -> list[CourseSpec]:
    """The courses of the last sync; empty when there was none or the file is from another version."""
    names = {f.name for f in fields(CourseSpec)}
    specs = []
    rows = load_json(courses_cache_file(), {}).get("courses")
    for row in rows if isinstance(rows, list) else []:
        try:
            values = {k: v for k, v in row.items() if k in names}
            values["sections"], values["listings"] = tuple(values["sections"]), tuple(values["listings"])
            specs.append(CourseSpec(**values))
        except (AttributeError, KeyError, TypeError):
            continue
    return specs
