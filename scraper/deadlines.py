"""Due dates and exams of one course, from the marks data of the last sync and the SFU outline."""
from __future__ import annotations

import datetime as dt
import re
from typing import Any

from .common import TZ, _when
from .courses import CourseSpec
from .grading import _key
from .syllabus_parse import _number_of, kinds_of

Json = dict[str, Any]

# "Midterm 1" is an exam. "Practice Midterm" and "Midterm Sign-up" are not.
_NOT_AN_EXAM_RE = re.compile(
    r"\b(?:practi[cs]e|sample|mock|review|prep\w*|study|solutions?|sign[\s-]?up|regist\w+|reflections?|wrappers?|"
    r"corrections?|survey|feedback|conflicts?|accommodat\w+|project|paper|essay|report|presentation|assignment|"
    r"homework|quiz(?:zes)?|lab|proposal|draft|bonus|regrade|online\s+test|test\s+(?:quiz|submission|upload))\b", re.I)
_LAST_MONTHS = {"spring": (4,), "summer": (8,), "fall": (12,)}


def _clock(when: dt.time) -> str:
    return f"{when.hour % 12 or 12}:{when.minute:02d} {'AM' if when.hour < 12 else 'PM'}"


def due_display(when: dt.datetime) -> str:
    """"Fri, Sep 20, 11:59 PM". strftime has no portable way to leave out leading zeros."""
    local = when.astimezone(TZ)
    return f"{local:%a}, {local:%b} {local.day}, {_clock(local.time())}"


def is_exam_title(title: str) -> bool:
    return bool({"midterm", "final", "exam"} & set(kinds_of(title))) and not _NOT_AN_EXAM_RE.search(title)


# ---------------------------------------------------------------- deadlines


def _canvas_state(row: Json) -> str:
    if row.get("submitted") or row.get("score") is not None and not row.get("missing"):
        return "submitted"
    if row.get("missing"):
        return "missing"
    types = set(row.get("submissionTypes") or [])
    if types & {"online_upload", "online_text_entry", "online_url", "online_quiz", "discussion_topic", "media_recording", "student_annotation"}:
        return "pending"
    # Canvas cannot see what is handed in on paper or on another site.
    return "in_person" if "on_paper" in types else "untracked"


def _crowdmark_state(row: Json, due: dt.datetime, now: dt.datetime) -> str:
    if row.get("submitted") or row.get("score") is not None:
        return "submitted"
    if row.get("inPerson"):
        return "in_person"
    return "missing" if due < now else "pending"


def _series(title: str) -> str:
    return " ".join(re.sub(r"\d+", " ", _key(title)).split())


def _never_submitted_series(rows: list[Json], now: dt.datetime) -> set[str]:
    """Series such as "Reading 1..9" that were due three times or more without one hand-in.

    They are handed in elsewhere, so calling them missing would be wrong.
    """
    past: dict[str, list[bool]] = {}
    for row in rows:
        due = _when(row.get("dueAt"))
        if due and due < now:
            past.setdefault(_series(row["title"]), []).append(_canvas_state(row) == "submitted")
    return {name for name, done in past.items() if len(done) >= 3 and not any(done)}


def build_deadlines(spec: CourseSpec, raw: Json, categories: dict[str, str], now: dt.datetime) -> list[Json]:
    """Deadline[] of a course. `categories` maps a title key to its grading category.

    The same work on two sites is listed once, under Canvas when it is there.
    """
    untracked = _never_submitted_series(raw.get("canvas") or [], now)
    out: dict[str, Json] = {}
    excused = {_key(r["title"]) for r in raw.get("canvas") or [] if r.get("excused")}
    for source in ("canvas", "crowdmark", "coursys"):
        for row in raw.get(source) or []:
            key, due = _key(row["title"]), _when(row.get("dueAt"))
            if key in excused:
                continue
            state = "untracked"
            if due is not None and source == "canvas":
                state = _canvas_state(row)
                if state != "submitted" and _series(row["title"]) in untracked:
                    state = "untracked"
            elif source == "crowdmark" and (due or key in out):
                state = _crowdmark_state(row, due or _when(out[key]["dueAt"]), now)
            elif row.get("score") is not None:
                state = "submitted"
            if key in out and source != "canvas":
                # Canvas knows little about work on another site, so a better answer replaces its own.
                if state == "submitted" or out[key]["submissionState"] == "untracked" and state != "untracked":
                    out[key] |= {"submissionState": state, "submitted": state == "submitted"}
                continue
            if due is None or is_exam_title(row["title"]):
                continue
            # Canvas can list two assignments with one title; both are real.
            out[key if key not in out else row["id"]] = {
                "id": f"{spec.slug}:{row['id']}", "courseSlug": spec.slug, "courseCode": spec.code, "title": row["title"],
                "dueAt": due.astimezone(TZ).isoformat(), "dueDisplay": due_display(due),
                "category": categories.get(key) or "Other", "url": row.get("url"), "pointsPossible": row.get("outOf"),
                "submitted": state == "submitted", "submissionState": state, "source": source,
            }
    return sorted(out.values(), key=lambda d: (d["dueAt"], d["title"]))


# ---------------------------------------------------------------- exams


def _exam_weight(kind: str, number: int | None, categories: list[Json]) -> float | None:
    """Weight of the category that holds only this exam."""
    found = [c for c in categories if kinds_of(c["name"]) == [kind]]
    exact = [c for c in found if _number_of(c["name"]) == number]
    if number is not None and exact:
        return exact[0]["weight"] or None
    if len(found) != 1 or re.search(r"(?:exams|terms|tests)$", found[0]["name"].strip(), re.I):
        return None
    return found[0]["weight"] or None


def build_exams(spec: CourseSpec, raw: Json, schedule: list[Json], categories: list[Json]) -> list[Json]:
    """Exam[] of a course. SFU's own schedule comes first; a dated item on another site adds what it lacks."""
    season = spec.term_id.partition("-")[2]
    out: list[Json] = []

    def add(title: str, date: str, weight: float | None, extra: Json) -> None:
        exam = {"id": f"{spec.slug}:exam:{len(out) + 1}", "title": title, "date": date, **extra}
        if weight:
            exam["weightPercent"] = weight
        out.append(exam)

    ordered = sorted(schedule, key=lambda e: (e["date"], e.get("startTime", "")))
    is_final = [n == len(ordered) - 1 and int(e["date"][5:7]) in _LAST_MONTHS.get(season, ()) for n, e in enumerate(ordered)]
    midterms = is_final.count(False)
    for n, row in enumerate(ordered):
        extra = {k: row[k] for k in ("startTime", "endTime", "location") if row.get(k)}
        times = [_clock(dt.time.fromisoformat(row[k])) for k in ("startTime", "endTime") if row.get(k)]
        if times:
            extra["timeDisplay"] = " – ".join(times)
        number = n + 1 if midterms > 1 else None
        title = "Final Exam" if is_final[n] else f"Midterm {number}" if number else "Midterm"
        add(title, row["date"], _exam_weight("final" if is_final[n] else "midterm", number, categories), extra)

    official = list(out)
    seen: set[str] = set()
    for source in ("canvas", "crowdmark", "coursys"):
        for row in raw.get(source) or []:
            due, title = _when(row.get("dueAt")), row["title"]
            if due is None or row.get("excused") or not is_exam_title(title) or _key(title) in seen:
                continue
            seen.add(_key(title))
            local = due.astimezone(TZ)
            kinds = kinds_of(title)
            final = "final" in kinds
            if any(
                final and e["title"] == "Final Exam"
                or not final and abs((dt.date.fromisoformat(e["date"]) - local.date()).days) <= 2
                for e in official
            ):
                continue
            kind = "final" if final else kinds[0]
            # The due time is when hand-in closes, not when the exam starts, so no time is shown.
            add(title, local.date().isoformat(), _exam_weight(kind, _number_of(title), categories), {})
    return sorted(out, key=lambda e: (e["date"], e.get("startTime", "")))
