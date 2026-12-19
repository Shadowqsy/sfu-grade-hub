"""Collects marks and writes the dashboard's files: site/<termId>.json and site/index.json.

Everything collected is kept in cache/raw.json, so the files can be rebuilt without the network after the
student changes a setting. Other students' scores are used only to work out a rank and are never written.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import re
import statistics
from dataclasses import asdict, dataclass, fields, replace
from typing import Any, Callable, Iterator

from .browser_session import (
    BrowserSession, BrowserSetupError, CaptchaError, detect_captcha, run_in_browser_thread, save_storage_state,
)
from .common import (
    CANVAS_BASE_URL, HEALTH, TZ, _date, _num, _when, class_stats_file, emit_event, history_file, load_json, raw_cache_file,
    save_json_atomic, site_dir,
)
from .courses import CourseSpec, _key as _course_key, discover_courses, load_courses_cache, load_ignored_courses
from .coursys import CourSysLoginRequired, collect_coursys
from .crowdmark import (
    CrowdmarkLoginRequired, collect_crowdmark, launch_urls, load_class_stats, percentile_estimate, save_class_stats,
)
from .crowdmark_files import graded_copies, sync_copies
from .deadlines import build_deadlines, build_exams
from .final_needed import GPA_POINTS, compute, cutoffs_for, letter_for
from .grading import (
    AssessmentItem, CourseGrade, _apply_manual_scores, _base_title, _has_item_weights, _is_adjusted, _is_graded,
    _item_weight, _key, _without_duplicates, grade_course,
)
from .http_client import (
    AuthExpiredError, BrowserClient, CanvasClient, CanvasUnavailableError, TokenClient, has_saved_session, read_saved_token,
)
from .sfu_outlines import cached_outline
from .syllabus_parse import kinds_of, tidy
from .weights_engine import course_entry, empty_scheme, load_schemes, load_stats_config, refresh_schemes

Json = dict[str, Any]


class NotSignedIn(Exception):
    """There is no access token and no saved SFU sign-in."""


class NoSavedData(Exception):
    """There is nothing to build the dashboard from."""


# ---------------------------------------------------------------- raw marks


def load_raw() -> Json:
    """{"terms": {termId: {slug: {"spec", "canvas", "crowdmark", "coursys"}}}, "collected": {termId: {...}}}"""
    raw = load_json(raw_cache_file(), {})
    for part in ("terms", "collected"):
        if not isinstance(raw.get(part), dict):
            raw[part] = {}
    return {**raw, "version": 2}


def _raw_course(raw: Json, spec: CourseSpec) -> Json:
    return raw["terms"].setdefault(spec.term_id, {}).setdefault(spec.slug, {})


def _read_spec(value: Any) -> CourseSpec | None:
    try:
        values = {f.name: value[f.name] for f in fields(CourseSpec) if f.name in value}
        return CourseSpec(**{**values, "sections": tuple(values["sections"]), "listings": tuple(values["listings"])})
    except (KeyError, TypeError):
        return None


def known_specs(raw: Json) -> list[CourseSpec]:
    """Every course ever synced. courses.json has only the active ones, so past terms come from raw.json."""
    found = {}
    for term in raw["terms"].values():
        for course in term.values() if isinstance(term, dict) else ():
            if isinstance(course, dict) and (spec := _read_spec(course.get("spec"))):
                found[spec.term_id, spec.slug] = spec
    found.update({(s.term_id, s.slug): s for s in load_courses_cache()})
    return [found[key] for key in sorted(found)]


def is_hidden(spec: CourseSpec, ignored: set[str]) -> bool:
    names = {_course_key(spec.slug), _course_key(spec.code), _course_key(spec.canvas_id)}
    return bool(names & {_course_key(rule) for rule in ignored})


def _discovery_rules(ignored: set[str]) -> set[str]:
    """Rules that discovery applies itself: names and Canvas ids.

    A course hidden by its code is still discovered, so the dashboard can list it and offer to show it again.
    """
    return {rule for rule in ignored if not re.fullmatch(r"[a-z]{2,5}\d{3}[a-z]?", _course_key(rule))}


_STATISTICS = {"mean": "mean", "median": "median", "min": "low", "max": "high", "lower_q": "lowerQ", "upper_q": "upperQ"}


def parse_assignments(rows: list[Any]) -> list[Json]:
    """Canvas assignments with your submission, in the form kept in raw.json."""
    out = []
    for row in rows:
        if not isinstance(row, dict) or row.get("id") is None or row.get("published") is False:
            continue
        sub = row.get("submission") if isinstance(row.get("submission"), dict) else {}
        # With manual posting, a mark can be in the answer before the instructor releases it.
        posted = not (row.get("post_manually") and "posted_at" in sub and sub["posted_at"] is None)
        score = _num(sub.get("score")) if posted else None
        marked = [d for d in (_when(sub.get("graded_at")), _when(sub.get("posted_at"))) if d] if score is not None else []
        statistic = row.get("score_statistics") if isinstance(row.get("score_statistics"), dict) else {}
        summary = {ours: _num(statistic.get(theirs)) for theirs, ours in _STATISTICS.items() if _num(statistic.get(theirs)) is not None}
        out.append({
            "id": f"canvas:{row['id']}", "title": " ".join(str(row.get("name") or "Untitled").split()),
            "score": score, "outOf": _num(row.get("points_possible")), "excused": bool(sub.get("excused")),
            "missing": bool(sub.get("missing")), "omitFromFinal": bool(row.get("omit_from_final_grade")), "posted": posted,
            "notGraded": row.get("grading_type") == "not_graded", "groupId": row.get("assignment_group_id"),
            "dueAt": row.get("due_at"), "markedOn": _date(min(marked).isoformat()) if marked else None,
            "submitted": bool(sub.get("submitted_at")), "submissionTypes": row.get("submission_types") or [],
            "url": row.get("html_url"), "class": summary or None,
        })
    return out


# ---------------------------------------------------------------- one list of assessments per course

_POINTS = ("mean", "median", "low", "high", "lowerQ", "upperQ", "stdDev")


def _scaled(stats: Json, factor: float) -> Json:
    return {k: round(stats[k] * factor, 2) for k in _POINTS if stats.get(k) is not None}


def _renamer(scheme: Json) -> Callable[[str], str]:
    """`rename` rules of hand-written schemes: [[pattern, replacement], ...]."""
    rules = []
    for rule in scheme.get("rename") or []:
        try:
            rules.append((re.compile(str(rule[0]), re.I), str(rule[1])))
        except (re.error, IndexError, KeyError, TypeError):
            continue

    def rename(title: str) -> str:
        return next((pattern.sub(new, title) for pattern, new in rules if pattern.search(title)), title)

    return rename


def merge_items(course: Json, scheme: Json, distributions: Json, copies: dict[str, str]) -> list[Json]:
    """One row per assessment. Canvas rows come first; the other sites fill in what Canvas does not know.

    `_scores` holds the class's scores in points for the exact rank. It must not leave this module.
    """
    rename = _renamer(scheme)
    rows: list[Json] = []
    by_title: dict[str, list[Json]] = {}

    def add(item: Json, source: str) -> Json:
        row = {
            "excused": False, "missing": False, "omitFromFinal": False, "posted": True, "groupId": None, "markedOn": None,
            "copyPath": None, "class": None, **item, "title": rename(item["title"]), "source": source, "_scores": None,
            "dueOn": _date(item.get("dueAt")),
        }
        row["class"] = dict(row["class"]) if row["class"] else None
        rows.append(row)
        by_title.setdefault(_key(row["title"]), []).append(row)
        return row

    for item in course.get("canvas") or []:
        if not item.get("notGraded"):
            add(item, "canvas")

    taken: set[tuple[str, int]] = set()
    for source in ("crowdmark", "coursys"):
        for item in course.get(source) or []:
            stats, scores = item.get("class"), None
            if source == "crowdmark":
                saved = distributions.get(item.get("scoreUuid") or "")
                stats = saved.get("stats") if isinstance(saved, dict) else None
            same = [r for r in by_title.get(_key(rename(item["title"])), []) if r["source"] != source and (source, id(r)) not in taken]
            row = same[0] if same else None
            if row is None:
                row = add({**item, "class": None}, source)
            else:
                taken.add((source, id(row)))
                row["dueOn"] = row["dueOn"] or _date(item.get("dueAt"))
                if item.get("score") is not None and not row["excused"]:
                    _take_mark(row, item, source)
            if source == "crowdmark":
                row["copyPath"] = copies.get(item["id"])
            if not stats or not row.get("outOf") or not item.get("outOf"):
                continue
            if source == "crowdmark":  # percents of every student, better than Canvas's summary
                scores = [p * row["outOf"] / 100 for p in stats.get("scores") or []]
                row["class"] = _scaled(stats, row["outOf"] / 100) | {k: stats[k] for k in ("students", "bins") if stats.get(k)}
                row["_scores"] = scores
            elif not row["class"]:
                row["class"] = _scaled(stats, row["outOf"] / item["outOf"])
    means = scheme.get("classMeans") or scheme.get("class_means")
    for title, percent in means.items() if isinstance(means, dict) else ():
        for row in by_title.get(_key(title), []):
            if _num(percent) is not None and row.get("outOf") and not (row["class"] or {}).get("mean"):
                row["class"] = {**(row["class"] or {}), "mean": round(_num(percent) * row["outOf"] / 100, 2)}
    return rows


def _take_mark(row: Json, item: Json, source: str) -> None:
    """Add another site's mark to a row of the same title. A mark that is already there stays."""
    if row["score"] is None:
        out_of, theirs = row.get("outOf"), item.get("outOf")
        if out_of and theirs:
            row["score"] = round(item["score"] * out_of / theirs, 2)
        else:
            row["score"], row["outOf"] = item["score"], theirs if theirs else out_of
        row.update({"source": source, "posted": True, "missing": False})
        row["markedOn"] = item.get("markedOn")
    # Canvas dates a mark again when it is uploaded again, so the earliest release counts.
    row["markedOn"] = min(filter(None, (row.get("markedOn"), item.get("markedOn"))), default=None)


def to_item(row: Json) -> AssessmentItem:
    return AssessmentItem(
        id=row["id"], title=row["title"], score=row["score"], out_of=row.get("outOf"), excused=row["excused"],
        missing=row["missing"], omit_from_final=row["omitFromFinal"], posted=row["posted"], canvas_group_id=row["groupId"],
        source=str(row["id"]).partition(":")[0],
    )


def _not_counted(items: list[AssessmentItem], manual: set[str], grade: CourseGrade, scheme: Json) -> set[str]:
    """Ids that have a category but can never count: the plain copy of an adjusted mark, and 0% work."""
    out = {i.id for i in items if i.omit_from_final}
    alts = [a["weights"] for a in _alts(scheme)]
    for category in scheme.get("categories") or []:
        name = str(category.get("name") or "")
        mine = [i for i in items if grade.category_by_id.get(i.id) == name]
        weights = [_num(category.get("weight")) or 0, *(_num(w) or 0 for a in alts for n, w in a.items() if _key(n) == _key(name))]
        if not any(weights):
            out |= {i.id for i in mine}
            continue
        graded = [i for i in mine if _is_graded(i)]
        kept = {i.id for i in _without_duplicates(graded, manual, category.get("canvasGroupId") is not None)}
        out |= {i.id for i in graded} - kept
        if _has_item_weights(category):
            out |= {i.id for i in mine if not _item_weight(i, category)}
    return out


def _standing(row: Json) -> Json | None:
    if row["score"] is None or row["overridden"] or row["excused"]:
        return None
    # Your mark has 2 decimals and the saved percents 4, so your own entry in the list can be slightly off.
    scores = [row["score"] if abs(x - row["score"]) <= 0.0051 else x for x in row["_scores"] or []]
    return percentile_estimate(row["score"], row["class"], scores)


def build_assessments(rows: list[Json], items: list[AssessmentItem], manual: set[str], grade: CourseGrade, scheme: Json) -> list[Json]:
    """Assessment[] of types.ts. `items` are the rows with the student's own scores applied."""
    by_id = {r["id"]: r for r in rows}
    out_of_grade = _not_counted(items, manual, grade, scheme)
    out = []
    for item in items:
        row = by_id.get(item.id) or {
            "id": item.id, "source": "manual", "url": None, "class": None, "_scores": None, "copyPath": None,
            "dueOn": None, "markedOn": None,
        }
        row = {**row, "score": item.score, "outOf": item.out_of, "excused": item.excused, "overridden": item.id in manual}
        percent = round(item.score / item.out_of * 100, 2) if item.score is not None and item.out_of else None
        stats = row["class"]
        if stats and item.out_of:
            stats = {**stats}
            for value, name in (("mean", "meanPercent"), ("high", "highPercent")):
                if stats.get(value) is not None:
                    stats[name] = round(stats[value] / item.out_of * 100, 1)
        entry = {
            "id": item.id, "title": item.title, "score": tidy(item.score) if item.score is not None else None,
            "outOf": tidy(item.out_of or 0), "percent": percent,
            "category": None if item.id in out_of_grade else grade.category_by_id.get(item.id),
            "date": row["markedOn"] or row["dueOn"], "dueOn": row["dueOn"], "markedOn": row["markedOn"],
            "source": row["source"], "url": row.get("url"), "standing": _standing(row),
            "missing": item.missing, "excused": item.excused, "class": stats, "copyPath": row["copyPath"],
        }
        if item.id in grade.dropped_ids:
            entry["dropped"] = True
        if row["overridden"]:
            entry["overridden"] = True
        out.append(entry)
    _fill_dates(out)
    return sorted(out, key=lambda a: (a["date"] or "9999", a["title"]))


def _fill_dates(assessments: list[Json]) -> None:
    """"Quiz 1 - Adjusted" takes the date of "Quiz 1", since CourSys shows no marking dates."""
    dates = {_base_title(AssessmentItem(a["id"], a["title"])): a["date"] for a in assessments if a["date"]}
    for a in assessments:
        item = AssessmentItem(a["id"], a["title"])
        if a["date"] is None and a["score"] is not None and _is_adjusted(item):
            a["date"] = dates.get(_base_title(item))


# ---------------------------------------------------------------- numbers of a course


def in_grade(a: Json) -> bool:
    """Whether a mark is part of the current grade."""
    return bool(a["category"] and a["outOf"] and a["score"] is not None and not a["excused"] and not a.get("dropped"))


def course_insights(assessments: list[Json], categories: list[Json], deadlines: list[Json], now: dt.datetime) -> Json:
    counted = [a for a in assessments if in_grade(a)]
    percents = [a["percent"] for a in counted]
    compared = [a for a in counted if (a["class"] or {}).get("meanPercent") is not None]
    ranked = [a for a in counted if a["standing"]]
    dated = sorted((a for a in counted if a["date"]), key=lambda a: a["date"])
    graded = [c for c in categories if c["percent"] is not None and c["weight"] > 0]
    contributions = [
        {"name": c["name"], "weight": c["weight"], "earned": round(c["weight"] * c["percent"] / 100, 2),
         "lost": round(c["weight"] * (100 - c["percent"]) / 100, 2)}
        for c in graded
    ]
    past = [d["submissionState"] for d in deadlines if (due := _when(d["dueAt"])) and due < now]
    submitted, missing = past.count("submitted"), past.count("missing")
    mean = statistics.fmean
    return {
        "countedMarks": len(counted), "averageMark": round(mean(percents), 1) if percents else None,
        "consistency": round(statistics.pstdev(percents), 1) if len(percents) >= 3 else None,
        "best": max(counted, key=lambda a: a["percent"])["title"] if counted else None,
        "worst": min(counted, key=lambda a: a["percent"])["title"] if counted else None,
        "aboveClass": sum(a["percent"] >= a["class"]["meanPercent"] for a in compared), "comparedToClass": len(compared),
        "avgVsClass": round(mean(a["percent"] - a["class"]["meanPercent"] for a in compared), 1) if compared else None,
        "avgPercentile": round(mean(a["standing"]["percentile"] for a in ranked), 1) if ranked else None,
        "rankedMarks": len(ranked),
        "trend": round(mean(a["percent"] for a in dated[-3:]) - mean(a["percent"] for a in dated), 1) if len(dated) >= 4 else None,
        "contributions": contributions, "lostTotal": round(sum(c["lost"] for c in contributions), 2) if graded else None,
        "gradedWeight": tidy(sum(c["weight"] for c in graded)),
        "submissions": {"submitted": submitted, "missing": missing, "tracked": submitted + missing},
    }


def class_average(assessments: list[Json], items: list[AssessmentItem], scheme: Json, categories: list[Json]) -> Json | None:
    """The class's grade on the marks that count for this student, with the weights in use now.

    Nothing is dropped again: the class is measured on the same work as the student.
    """
    weights = {c["name"]: c["weight"] for c in categories}
    plain = {"categories": [
        {**{k: v for k, v in c.items() if k not in ("drop_lowest", "dropSource")}, "dropLowest": 0, "weight": weights.get(c.get("name"), 0)}
        for c in scheme.get("categories") or []
    ]}
    counted = [a for a in assessments if in_grade(a) and weights.get(a["category"])]
    by_id = {i.id: i for i in items}
    means = {a["id"]: a["class"]["mean"] for a in counted if (a["class"] or {}).get("mean") is not None}
    if not means:
        return None
    theirs = grade_course([replace(by_id[i], score=mean) for i, mean in means.items()], plain).percent
    mine = grade_course([by_id[i] for i in means], plain).percent
    if theirs is None:
        return None
    total = sum(a["outOf"] for a in counted)
    covered = sum(a["outOf"] for a in counted if a["id"] in means)
    return {"percent": theirs, "yoursOnSame": mine, "coverage": round(covered / total, 3) if total else None, "items": len(means)}


def _scheme_hash(scheme: Json) -> str:
    text = json.dumps([scheme.get("categories") or [], scheme.get("altSchemes") or []], sort_keys=True)
    return hashlib.sha256(text.encode()).hexdigest()[:16]


def build_history(
    assessments: list[Json], items: list[AssessmentItem], scheme: Json, saved: Any, now: dt.datetime
) -> list[Json]:
    """The grade after each dated mark, and the grades that syncs saw under the same scheme."""
    today = now.astimezone(TZ).date().isoformat()  # a score you entered can belong to work that is due later
    dates = {a["id"]: min(a["date"], today) for a in assessments if a["date"] and a["score"] is not None}
    plain = {**scheme, "scores": {}}  # `items` already has them
    points: dict[str, Json] = {}
    for day in sorted(set(dates.values())) if scheme.get("categories") else ():
        percent = grade_course([i for i in items if dates.get(i.id, "9999") <= day], plain).percent
        if percent is not None:
            points[day] = {"date": day, "percent": percent, "kind": "rebuilt"}
    mark = _scheme_hash(scheme)
    for day, seen in saved.items() if isinstance(saved, dict) else ():
        if isinstance(seen, dict) and seen.get("scheme") == mark and _num(seen.get("percent")) is not None:
            points[day] = {"date": day, "percent": seen["percent"], "kind": "synced"}
    return [points[day] for day in sorted(points)]


# ---------------------------------------------------------------- one course


def _alts(scheme: Json) -> list[Json]:
    """Alternate schemes with the labels grade_course gives them."""
    found = [a for a in scheme.get("altSchemes") or [] if isinstance(a, dict) and isinstance(a.get("weights"), dict) and a["weights"]]
    return [{"label": str(a.get("label") or f"Alternate {n}"), "weights": a["weights"]} for n, a in enumerate(found, 1)]


def _emitted_alts(scheme: Json, active: str | None) -> list[Json]:
    """altSchemes for the dashboard.

    When an alternate wins, `categories` holds its weights. The normal weights are then listed here too, so
    the simulator can switch back to them.
    """
    alts = _alts(scheme)
    if active is None or active not in {a["label"] for a in alts}:
        return alts
    lettered = any(re.fullmatch(r"scheme [b-z]", a["label"].strip(), re.I) for a in alts)
    primary = {str(c.get("name") or ""): tidy(_num(c.get("weight")) or 0) for c in scheme.get("categories") or []}
    return [{"label": "Scheme A" if lettered else "Primary", "weights": primary}, *alts]


def _setting(config: Json, scheme: Json, name: str) -> Any:
    """The student's own value, also when it is null, else the one found by the sync."""
    return config[name] if name in config else scheme.get(name)


def _credits(config: Json, scheme: Json) -> int | float:
    active = next((c for c in scheme.get("candidates") or [] if c.get("id") == scheme.get("activeCandidateId")), {})
    values = (_num(source.get("credits")) for source in (config, scheme, active))
    return tidy(next((v for v in values if v is not None and v >= 0), 3))


@dataclass
class Context:
    """Saved data that every course of a build uses."""

    raw: Json
    schemes: Json
    config: Json
    history: Json
    distributions: Json
    copies: dict[str, str]
    now: dt.datetime

    @classmethod
    def load(cls, raw: Json, now: dt.datetime) -> Context:
        return cls(
            raw, load_schemes(), load_stats_config(), load_json(history_file(), {}), load_class_stats(), graded_copies(), now)


def build_course(spec: CourseSpec, ctx: Context) -> tuple[Json, list[Json]]:
    """(Course, Deadline[]) of types.ts."""
    marks = ctx.raw["terms"].get(spec.term_id, {}).get(spec.slug) or {}
    scheme = course_entry(ctx.schemes, spec.term_id, spec.slug) or empty_scheme()
    config = course_entry(ctx.config, spec.term_id, spec.slug)
    scheme = {**scheme, "categories": [c for c in scheme.get("categories") or [] if isinstance(c, dict)]}

    rows = merge_items(marks, scheme, ctx.distributions, ctx.copies)
    plain = [to_item(r) for r in rows]
    grade = grade_course(plain, scheme)
    items, manual, _ = _apply_manual_scores(plain, scheme.get("scores") or {}, scheme["categories"])
    assessments = build_assessments(rows, items, manual, grade, scheme)
    categories = [
        {"id": c.id, "name": c.name, "weight": tidy(c.weight), "earned": tidy(c.earned), "possible": tidy(c.possible),
         "percent": c.percent, "counted": c.counted, "dropLowest": c.drop_lowest, "dropped": c.dropped}
        for c in grade.categories
    ]

    scale, cutoff_source = cutoffs_for(scheme)
    fallback = not categories
    percent = spec.canvas_current_score if fallback else grade.percent
    percent = round(percent, 2) if percent is not None else None
    letter = letter_for(percent, scale) if percent is not None else None
    pass_fail = bool(config["passFail"] if "passFail" in config else scheme.get("passFail") or spec.pass_fail)

    names = {_key(i.title): grade.category_by_id[i.id] for i in items if i.id in grade.category_by_id}
    deadlines = build_deadlines(spec, marks, names, ctx.now)
    outline = cached_outline(spec)
    need = compute({"categories": categories}, scheme)
    if need:
        need = {k: v for k, v in need.items() if k not in ("cutoffSource", "cutoffsEstimated")}
        if need["currentPercent"] is None:  # nothing is graded yet; the type has a number here
            need["currentPercent"] = 0
    finals = [c["weight"] for c in categories if kinds_of(c["name"]) == ["final"] and c["weight"]]
    saved = _dict(_dict(ctx.history.get(spec.term_id)).get(spec.slug))
    course = {
        "slug": spec.slug, "code": spec.code, "title": spec.title, "accentColor": spec.accent_color,
        "credits": _credits(config, scheme), "note": _setting(config, scheme, "note") or None,
        "currentPercent": percent, "letter": letter,
        "gpaPoints": GPA_POINTS.get(letter) if letter and not pass_fail else None,
        "cutoffs": [{"letter": name, "min": tidy(minimum)} for name, minimum in scale],
        "cutoffSource": cutoff_source, "cutoffsEstimated": not scheme.get("cutoffs"),
        "categories": categories, "need": need, "assessments": assessments,
        "classAverage": class_average(assessments, items, scheme, categories),
        "insights": course_insights(assessments, categories, deadlines, ctx.now),
        "allowedAids": scheme.get("allowedAids"), "coverageSummary": scheme.get("coverageSummary"),
        "history": build_history(assessments, items, scheme, saved, ctx.now),
        "exams": build_exams(spec, marks, outline.exams if outline else [], categories),
        "finalWeightPercent": finals[0] if len(finals) == 1 else None,
        "hurdles": [h for h in scheme.get("hurdles") or [] if isinstance(h, dict)],
        "passFail": pass_fail, "needsReview": [f for f in scheme.get("needsReview") or [] if isinstance(f, dict)],
        "schemeSource": (scheme.get("sourceLabel") or scheme.get("source")) if categories else None,
        "activeSchemeLabel": grade.active_scheme_label, "altSchemes": _emitted_alts(scheme, grade.active_scheme_label),
        "altSchemeDelta": grade.alt_scheme_delta, "fromCanvasFallback": fallback,
    }
    return course, deadlines


def _dict(value: Any) -> Json:
    return value if isinstance(value, dict) else {}


# ---------------------------------------------------------------- one term


def term_gpa(courses: list[Json]) -> float | None:
    """Credit-weighted. Pass/Fail courses and courses without a grade are left out."""
    counted = [(c["gpaPoints"], c["credits"]) for c in courses if c["gpaPoints"] is not None and not c["passFail"]]
    credits = sum(n for _, n in counted)
    return round(sum(points * n for points, n in counted) / credits, 2) if credits else None


def build_term(term_id: str, specs: list[CourseSpec], ctx: Context, warnings: list[Json] | None = None) -> Json | None:
    """TermData of types.ts; None when the term has no course at all."""
    specs = [s for s in specs if s.term_id == term_id]
    if not specs:
        return None
    ignored = load_ignored_courses()
    hidden = [s for s in specs if is_hidden(s, ignored)]
    courses, deadlines = [], []
    for spec in sorted((s for s in specs if s not in hidden), key=lambda s: s.code):
        course, due = build_course(spec, ctx)
        courses.append(course)
        deadlines += due
    collected = _dict(ctx.raw["collected"].get(term_id))
    # A warning about a course belongs to its own term, and a hidden course needs none.
    shown = {s.slug for s in specs} - {s.slug for s in hidden}
    return {
        "generatedAt": ctx.now.isoformat(timespec="seconds"), "term": specs[0].term_label, "termId": term_id,
        "lastSyncAt": collected.get("lastSyncAt"), "dataCollectedAt": collected.get("dataCollectedAt"),
        "warnings": [w for w in warnings or [] if not w.get("courseSlug") or w["courseSlug"] in shown],
        "gpa": term_gpa(courses), "gpaScale": GPA_POINTS, "courses": courses,
        "deadlines": sorted(deadlines, key=lambda d: (d["dueAt"], d["courseCode"], d["title"])),
        "hiddenCourses": [{"slug": s.slug, "code": s.code, "title": s.title} for s in hidden],
    }


_SEASONS = ("spring", "summer", "fall")


def _term_order(term_id: str) -> tuple[int, int]:
    year, _, season = term_id.partition("-")
    return int(year) if year.isdecimal() else 0, _SEASONS.index(season) if season in _SEASONS else -1


def write_index(written: dict[str, str], now: dt.datetime) -> None:
    """index.json lists every term that has a file, newest first. `written` maps term ids to labels."""
    labels = {
        str(t["id"]): str(t.get("label") or t["id"])
        for t in load_json(site_dir() / "index.json", {}).get("terms") or [] if isinstance(t, dict) and t.get("id")
    } | written
    terms = sorted((t for t in labels if (site_dir() / f"{t}.json").is_file()), key=_term_order, reverse=True)
    if not terms:
        return
    today = now.astimezone(TZ).date()
    season = f"{today.year}-{_SEASONS[(today.month - 1) // 4]}"
    save_json_atomic(site_dir() / "index.json", {
        "current": season if season in terms else terms[0],
        "terms": [{"id": t, "label": labels[t], "file": f"{t}.json"} for t in terms],
    })


def write_site(raw: Json, now: dt.datetime, term_id: str | None = None, collected: set[str] = frozenset()) -> list[Json]:
    """Build and save the term files. `collected` holds the terms whose marks were read just now."""
    specs = known_specs(raw)
    ctx = Context.load(raw, now)
    out = []
    for term in sorted({s.term_id for s in specs}, key=_term_order):
        if term_id is not None and term != term_id:
            continue
        saved = _dict(raw["collected"].get(term)).get("warnings") or []
        warnings = list(HEALTH.warnings) if term in collected else [*saved, *(w for w in HEALTH.warnings if w not in saved)]
        data = build_term(term, specs, ctx, warnings)
        if data is None:
            continue
        save_json_atomic(site_dir() / f"{term}.json", data)
        out.append(data)
    if not out:
        raise NoSavedData("There is no saved data for this term yet." if term_id else "There is no saved data yet. Run a sync first.")
    write_index({d["termId"]: d["term"] for d in out}, now)
    return out


def _save_snapshots(terms: list[Json], collected: set[str], now: dt.datetime) -> None:
    """Remember today's grade of every course whose marks were just read."""
    history, schemes = load_json(history_file(), {}), load_schemes()
    today = now.astimezone(TZ).date().isoformat()
    for data in terms:
        for course in data["courses"] if data["termId"] in collected else ():
            if course["currentPercent"] is not None:
                days = history.setdefault(data["termId"], {}).setdefault(course["slug"], {})
                days[today] = {
                    "percent": course["currentPercent"],
                    "scheme": _scheme_hash(course_entry(schemes, data["termId"], course["slug"])),
                }
    save_json_atomic(history_file(), history)


# ---------------------------------------------------------------- collecting


def _choose_client(context: Any | None, token: str | None) -> CanvasClient:
    """The access token when Canvas accepts it, else the SFU sign-in."""
    if token:
        client = TokenClient(token)
        if client.check_auth():
            return client
        if context is None:
            raise AuthExpiredError("Canvas rejected the access token. Create a new one in Canvas > Account > Settings.")
        HEALTH.warn("canvas", "Canvas rejected the access token, so the SFU sign-in was used. Create a new token or remove the old one.")
    browser = BrowserClient(context)
    if browser.check_auth():
        return browser
    page = context.new_page()
    try:
        page.goto(CANVAS_BASE_URL, wait_until="domcontentloaded")
        blocked = detect_captcha(page)
    except Exception:
        blocked = False
    finally:
        page.close()
    if blocked:
        raise CaptchaError("Canvas asked for a CAPTCHA. Sign in again and solve it in the window.")
    raise AuthExpiredError("The SFU sign-in has expired. Sign in again.")


def _collect_canvas(client: CanvasClient, specs: list[CourseSpec], raw: Json) -> set[str]:
    """Read every assignment. Returns the terms that were read; a course that fails keeps its earlier marks."""
    done = set()
    for spec in specs:
        rows = client.get_all(
            f"/api/v1/courses/{spec.canvas_id}/assignments", {"include[]": ["submission", "score_statistics"], "per_page": 100})
        if rows is None:
            HEALTH.warn("canvas", f"The marks of {spec.code} could not be read, so earlier ones are shown.", spec.slug)
            continue
        items = parse_assignments(rows)
        _raw_course(raw, spec)["canvas"] = items
        done.add(spec.term_id)
        emit_event("item", stage="canvas", source="canvas", label=spec.code, count=len(items), unit="assignment")
    return done


def _not_connected(source: str, name: str, raw: Json, specs: list[CourseSpec], reason: str = "") -> None:
    emit_event("auth", source=source, authState="skipped")
    if reason or any(_raw_course(raw, s).get(source) for s in specs):
        HEALTH.warn(source, reason or f"{name} needs a new sign-in, so earlier marks are shown.")


def _collect_coursys(context: Any | None, specs: list[CourseSpec], raw: Json, now: dt.datetime) -> None:
    if context is None:
        collect_coursys(None, specs, {}, now)  # only reports that it was skipped
        return
    emit_event("stage", stage="coursys", label="Reading CourSys")
    cache = load_json(class_stats_file(), {})
    try:
        found = collect_coursys(context, specs, cache, now)
    except CourSysLoginRequired:
        _not_connected("coursys", "CourSys", raw, specs)
    except CaptchaError:
        _not_connected("coursys", "CourSys", raw, specs, "CourSys asked for a CAPTCHA, so it was skipped.")
    except Exception as e:
        HEALTH.warn("coursys", f"CourSys could not be read ({type(e).__name__}).")
    else:
        emit_event("auth", source="coursys", authState="connected")
        for spec in specs:
            if (items := found.get(f"{spec.term_id}/{spec.slug}")) is not None:
                _raw_course(raw, spec)["coursys"] = items
    save_json_atomic(class_stats_file(), cache)


def _collect_crowdmark(
    context: Any | None, client: CanvasClient, specs: list[CourseSpec], raw: Json, now: dt.datetime, copies: bool
) -> None:
    if context is None:
        emit_event("auth", source="crowdmark", authState="skipped")
        if copies:
            HEALTH.warn("crowdmark", "PDF copies need the SFU sign-in, so none were saved.")
        return
    emit_event("stage", stage="crowdmark", label="Reading Crowdmark")

    def links() -> Iterator[str]:  # asks Canvas only when the sign-in has to be renewed
        yield from launch_urls(client, [s.canvas_id for s in specs])

    distributions = load_class_stats()
    try:
        found = collect_crowdmark(context, specs, distributions, now, links())
    except CrowdmarkLoginRequired:
        _not_connected("crowdmark", "Crowdmark", raw, specs)
        if copies:
            HEALTH.warn("crowdmark", "PDF copies need a Crowdmark sign-in, so none were saved.")
        return
    except (AuthExpiredError, KeyboardInterrupt):
        raise
    except Exception as e:
        HEALTH.warn("crowdmark", f"Crowdmark could not be read ({type(e).__name__}).")
        return
    finally:
        save_class_stats(distributions)
    emit_event("auth", source="crowdmark", authState="connected")
    for spec in specs:
        if (items := found.get(f"{spec.term_id}/{spec.slug}")) is not None:
            _raw_course(raw, spec)["crowdmark"] = items
    if copies:
        emit_event("stage", stage="copies", label="Saving PDF copies")
        sync_copies(context, specs, now)


def _collect(context: Any | None, token: str | None, mode: str, copies: bool, syllabus: bool, raw: Json, now: dt.datetime) -> set[str]:
    """One live pass over every site. Returns the terms whose marks were read."""
    emit_event("stage", stage="canvas", label="Reading Canvas")
    client = _choose_client(context, token)
    emit_event("auth", source="canvas", authState="connected")
    ignored = load_ignored_courses()
    found, _ = discover_courses(client, ignored=_discovery_rules(ignored), now=now)
    for spec in found:
        _raw_course(raw, spec)["spec"] = asdict(spec)
    specs = [s for s in found if not is_hidden(s, ignored)]
    done = _collect_canvas(client, specs, raw)

    items = {f"{s.term_id}/{s.slug}": [to_item(r) for r in merge_items({"canvas": _raw_course(raw, s).get("canvas")}, {}, {}, {})] for s in specs}
    refresh_schemes(client, specs, items, check="none" if not syllabus else "all" if mode == "full" else "new", now=now)
    _collect_coursys(context, specs, raw, now)
    _collect_crowdmark(context, client, specs, raw, now, copies)
    if client.mode == "browser":
        try:
            save_storage_state(context)  # Canvas renews its cookies while it is used
        except Exception as e:
            HEALTH.warn("canvas", f"The renewed sign-in could not be saved ({type(e).__name__}).")
    stamp = now.isoformat(timespec="seconds")
    for term in done:
        entry = raw["collected"].setdefault(term, {})
        entry["dataCollectedAt"] = stamp
        if mode == "full":
            entry["lastSyncAt"] = stamp
        entry["warnings"] = list(HEALTH.warnings)
    return done


def _collect_live(mode: str, copies: bool, syllabus: bool, raw: Json, now: dt.datetime) -> set[str]:
    token, session = read_saved_token(), has_saved_session()
    if not token and not session:
        raise NotSignedIn("You are not signed in. Sign in with SFU or add a Canvas access token.")

    def with_browser() -> set[str]:
        with BrowserSession() as browser:
            return _collect(browser.context, token, mode, copies, syllabus, raw, now)

    if session:
        try:
            return run_in_browser_thread(with_browser)
        except BrowserSetupError as e:
            if not token:
                raise
            HEALTH.warn("canvas", f"CourSys and Crowdmark were skipped. {e}")
    return _collect(None, token, mode, copies, syllabus, raw, now)


def sync_all(
    mode: str, copies: bool = False, syllabus: bool = True, *, term_id: str | None = None, now: dt.datetime | None = None
) -> list[Json]:
    """Collect (unless `mode` is "offline"), work out every grade again and write the dashboard's files.

    Raises NotSignedIn, AuthExpiredError, CaptchaError, BrowserSetupError, CanvasUnavailableError or NoSavedData.
    """
    now = now or dt.datetime.now(TZ)
    HEALTH.reset()
    raw = load_raw()
    collected: set[str] = set()
    if mode != "offline":
        try:
            collected = _collect_live(mode, copies, syllabus, raw, now)
        except CanvasUnavailableError as e:
            if not known_specs(raw):
                raise
            HEALTH.warn("cache", f"{e} Saved data is shown.")
        else:
            save_json_atomic(raw_cache_file(), raw)
            if not collected and known_specs(raw):
                HEALTH.warn("cache", "No marks could be read from Canvas. Saved data is shown.")
    emit_event("stage", stage="stats", label="Working out grades")
    terms = write_site(raw, now, term_id if mode == "offline" else None, collected)
    if collected:
        _save_snapshots(terms, collected, now)
    for data in terms:
        for course in data["courses"]:
            if course["currentPercent"] is not None and (not collected or data["termId"] in collected):
                emit_event(
                    "item", stage="stats", label=course["code"], detail=f"{course['currentPercent']}% ({course['letter']})", sensitive=True)
        emit_event("item", stage="stats", source="cache", label=data["term"], count=len(data["deadlines"]), unit="deadline")
    return terms
