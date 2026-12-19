"""Collects every grading scheme that can be found for a course and picks the one to use.

grading_schemes.json holds {"version": 2, "terms": {termId: {slug: scheme}}}. Every scheme found stays
in `candidates`, so the student can switch between them. A sync never replaces what they edited.
"""
from __future__ import annotations

import copy
import datetime as dt
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable

import requests

from .common import HEALTH, TZ, _num, emit_event, load_json, save_json_atomic, schemes_file, stats_config_file
from .courses import CourseSpec
from .grading import AssessmentItem, assign_category
from .http_client import CanvasClient
from .sfu_outlines import Outline, OutlineUnavailable, fetch_outline
from .syllabus_parse import (
    LETTERS, Syllabus, _sentences, bucket_of, gather_documents, html_segments, is_complete, kinds_of, parse_exam_hurdles,
    parse_letter_cutoffs, parse_segments, synthesize_match, tidy, weight_total,
)

Json = dict[str, Any]

GROUPS, SYLLABUS, OUTLINE = "canvas-groups", "canvas-syllabus", "sfu-outline"  # candidate ids; they never change
_PRIORITY = (GROUPS, SYLLABUS, OUTLINE)
_SHORT = {GROUPS: "Canvas", SYLLABUS: "syllabus", OUTLINE: "SFU outline"}
MAX_BONUS_TOTAL = 110  # Canvas groups can include a bonus group


# ---------------------------------------------------------------- settings files


def _dict(value: Any) -> Json:
    return value if isinstance(value, dict) else {}


def course_entry(doc: Json, term_id: str, slug: str) -> Json:
    """A course's part of a settings file. Files from before terms were stored hold it directly."""
    entry = _dict(_dict(doc.get("terms")).get(term_id)).get(slug)
    if isinstance(entry, dict):
        return entry
    return _dict(doc.get(slug)) or _dict(_dict(doc.get("courses")).get(slug))


def with_course_entry(doc: Json, term_id: str, slug: str, entry: Json) -> Json:
    terms = _dict(doc.get("terms"))
    return {**doc, "version": 2, "terms": {**terms, term_id: {**_dict(terms.get(term_id)), slug: entry}}}


def load_schemes() -> Json:
    return load_json(schemes_file(), {})


def load_stats_config() -> Json:
    return load_json(stats_config_file(), {})


def _is_damaged(path: Path) -> bool:
    return path.exists() and bool(path.read_bytes().strip()) and not isinstance(load_json(path, None), dict)


# ---------------------------------------------------------------- what was found


@dataclass
class Evidence:
    """Everything the sources say about one course."""

    groups: list[Json] = field(default_factory=list)  # ready categories
    syllabus: Syllabus | None = None
    syllabus_label: str = "Canvas syllabus"
    outline: Outline | None = None
    standard: list[list[Any]] | None = None
    sentences: list[str] = field(default_factory=list)  # for exam hurdles, the syllabus first
    unreachable: set[str] = field(default_factory=set)  # candidate ids that could not be checked this time


def parse_assignment_groups(rows: Any) -> tuple[list[Json], bool]:
    """(categories of a weighted Canvas course, whether a group drops its highest marks)."""
    out: list[Json] = []
    drops_highest = False
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict) or not isinstance(row.get("id"), int):
            continue
        weight, name = _num(row.get("group_weight")) or 0.0, " ".join(str(row.get("name") or "").split())[:80]
        titles = [str(a.get("name") or "") for a in row.get("assignments") or [] if isinstance(a, dict)]
        # An empty 0% group is noise. One with work in it must stay, or its items would be matched elsewhere by title.
        if not name or weight <= 0 and not titles:
            continue
        taken = {c["name"].lower() for c in out}
        base, n = name, 2
        while name.lower() in taken:
            name, n = f"{base} {n}", n + 1
        rules = _dict(row.get("rules"))
        drops_highest = drops_highest or bool(_num(rules.get("drop_highest")))
        drop = int(_num(rules.get("drop_lowest")) or 0)
        category = {
            "name": name, "weight": tidy(weight), "dropLowest": drop, "canvasGroupId": row["id"],
            "neverDrop": [i for i in rules.get("never_drop") or [] if isinstance(i, (int, str))], "_titles": titles,
        }
        if drop:
            category["dropSource"] = "canvas"
        out.append(category)
    return (out if weight_total(out) > 0 else []), drops_highest


def parse_grading_standard(rows: Any, standard_id: int | None) -> list[list[Any]] | None:
    """The course's own Canvas letter scale as [[letter, minimum], ...]. Below the lowest one is F."""
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict) or standard_id is None or str(row.get("id")) != str(standard_id):
            continue
        scale = []
        for step in row.get("grading_scheme") or []:
            letter, value = str(_dict(step).get("name") or "").strip().upper(), _num(_dict(step).get("value"))
            if letter in LETTERS and letter != "F" and value is not None:
                scale.append([letter, tidy(value * 100 if value <= 1.5 else value)])
        scale.sort(key=lambda step: -step[1])
        ordered = [LETTERS.index(letter) for letter, _ in scale]
        if len(scale) >= 4 and ordered == sorted(set(ordered)):
            return scale
    return None


def gather(client: CanvasClient, spec: CourseSpec, session: requests.Session | None = None) -> Evidence:
    """Ask every source about one course."""
    found = Evidence()
    base = f"/api/v1/courses/{spec.canvas_id}"
    if spec.weighted:
        rows = client.get_all(f"{base}/assignment_groups", {"include[]": "assignments", "per_page": 100})
        if rows is None:
            found.unreachable.add(GROUPS)
        found.groups, drops_highest = parse_assignment_groups(rows)
        if drops_highest:
            HEALTH.warn("syllabus", "Canvas drops the highest marks in a group, which is not supported here.", spec.slug)
    if spec.grading_standard_id is not None:
        found.standard = parse_grading_standard(client.get_all(f"{base}/grading_standards"), spec.grading_standard_id)

    documents, answered = gather_documents(client, spec)
    if not answered:
        found.unreachable.add(SYLLABUS)
    parsed = [(d, parse_segments(d.segments, spec.code, spec.listings)) for d in documents]
    weighted = [(d, s) for d, s in parsed if s.categories]
    if weighted:
        best = next(((d, s) for d, s in weighted if is_complete(s.categories)), None)
        document, syllabus = best or min(weighted, key=lambda row: abs(row[1].total - 100))
        found.syllabus_label = document.label
    else:
        syllabus = Syllabus()
    syllabus.cutoffs = syllabus.cutoffs or next((s.cutoffs for _, s in parsed if s.cutoffs), None)
    found.syllabus = syllabus
    for document, _ in parsed:
        found.sentences += _sentences(document.segments)

    try:
        found.outline = fetch_outline(spec, session=session)
    except OutlineUnavailable:
        found.unreachable.add(OUTLINE)
    if found.outline:
        found.sentences += _sentences(html_segments(found.outline.text))
    return found


# ---------------------------------------------------------------- candidates


def _finished(categories: list[Json]) -> list[Json]:
    """Categories in the saved form, each with a title pattern."""
    names = [c["name"] for c in categories]
    out = []
    for category in categories:
        titles = category.get("_titles") or []
        row = {
            "name": category["name"], "weight": category["weight"], "dropLowest": category.get("dropLowest", 0),
            "match": synthesize_match(category["name"], names, titles), "items": [],
            "canvasGroupId": category.get("canvasGroupId"),
        }
        if category.get("neverDrop"):
            row["neverDrop"] = category["neverDrop"]
        if row["dropLowest"]:
            row["dropSource"] = category.get("dropSource") or "syllabus"
        out.append(row)
    return out


def _same_category(name: str, categories: list[Json], all_names: list[str]) -> Json | None:
    """The category another source means by `name`, when there is only one it can be."""
    exact = [c for c in categories if c["name"].lower() == name.lower()]
    if exact:
        return exact[0]
    if sum(bucket_of(n) == bucket_of(name) for n in all_names) != 1:
        return None
    close = [c for c in categories if bucket_of(c["name"]) == bucket_of(name)]
    return close[0] if len(close) == 1 else None


def _borrow_drops(categories: list[Json], syllabus: Syllabus | None) -> list[str]:
    """Add the syllabus's drop rules where the source itself has none. Returns the disagreements."""
    disagree = []
    names = [c["name"] for c in (syllabus.categories if syllabus else [])]
    for rule in syllabus.categories if syllabus else []:
        if not rule["dropLowest"]:
            continue
        mine = _same_category(rule["name"], categories, names)
        if mine is None:
            continue
        if not mine.get("dropLowest"):
            mine["dropLowest"], mine["dropSource"] = rule["dropLowest"], "syllabus"
        elif mine["dropLowest"] != rule["dropLowest"]:
            disagree.append(f"{mine['name']}: {mine['dropLowest']} here, {rule['dropLowest']} in the syllabus")
    return disagree


def _carry_alt_schemes(syllabus: Syllabus | None, categories: list[Json]) -> list[Json] | None:
    """The syllabus's best-of schemes under this source's category names; None when they do not fit."""
    out = []
    names = [c["name"] for c in (syllabus.categories if syllabus else [])]
    for alt in syllabus.alt_schemes if syllabus else []:
        weights = {c["name"]: 0 for c in categories}
        for name, weight in alt["weights"].items():
            mine = _same_category(name, categories, names)
            if mine is None:
                if weight:
                    return None
                continue
            weights[mine["name"]] = weight
        out.append({"label": alt["label"], "weights": weights})
    return out


def _rows(scale: list[list[Any]] | None) -> list[Json] | None:
    return [{"letter": letter, "min": minimum} for letter, minimum in scale] if scale else None


def build_candidates(found: Evidence) -> tuple[list[Json], list[Json]]:
    """(SchemeCandidate[] in order of preference, review flags about how they fit together)."""
    credits = found.outline.credits if found.outline else None
    notes = [_flag("drop_unclear", f"Check the drop rule: {text}") for text in (found.syllabus.unclear_drops if found.syllabus else [])[:3]]
    out: list[Json] = []

    def add(id_: str, kind: str, label: str, categories: list[Json], alts: list[Json], cutoffs: list[list[Any]] | None) -> None:
        ready = _finished(categories)
        out.append({
            "id": id_, "label": label, "kind": kind, "categories": ready, "weightTotal": tidy(weight_total(ready)),
            "cutoffs": _rows(cutoffs), "hurdles": parse_exam_hurdles(found.sentences, [c["name"] for c in ready]),
            "altSchemes": alts, "credits": credits,
        })

    for id_, kind, label, source in (
        (GROUPS, "canvas_groups", "Canvas assignment groups", found.groups),
        (SYLLABUS, "canvas_syllabus", found.syllabus_label, found.syllabus.categories if found.syllabus else []),
        (OUTLINE, "sfu_outline", f"SFU outline {found.outline.section.upper()}" if found.outline else "",
         found.outline.categories if found.outline else []),
    ):
        if not source:
            continue
        categories = [dict(c) for c in source]
        if id_ == SYLLABUS:
            add(id_, kind, label, categories, copy.deepcopy(found.syllabus.alt_schemes), found.syllabus.cutoffs)
            continue
        for text in _borrow_drops(categories, found.syllabus):
            notes.append({**_flag("drop_disagree", f"The number of dropped marks differs. {text}."), "_for": id_})
        alts = _carry_alt_schemes(found.syllabus, categories)
        if alts is None:
            notes.append({**_flag("best_of_unmapped", "The syllabus has a best-of scheme that does not fit these categories. Add it as Scheme B."), "_for": id_})
        add(id_, kind, label, categories, alts or [], found.standard if id_ == GROUPS else None)
    return out, notes


# ---------------------------------------------------------------- choosing


def _flag(code: str, message: str) -> Json:
    return {"code": code, "message": message[:300]}


def is_valid(candidate: Json) -> bool:
    total = weight_total(candidate["categories"])
    if candidate["kind"] == "canvas_groups" and 100 < total <= MAX_BONUS_TOTAL:
        return True
    return is_complete(candidate["categories"])


def _buckets(candidate: Json) -> dict[str, tuple[str, float]]:
    """Weight by kind of work, so "Midterm 1" and "Midterm 2" equal one "Midterms"."""
    out: dict[str, tuple[str, float]] = {}
    for category in candidate["categories"]:
        if not category["weight"]:
            continue
        # Numbers do not matter here: "Essay 1" and "Essay 2" are "Essays".
        key = bucket_of(category["name"]) if kinds_of(category["name"]) else bucket_of(category["name"]).rstrip(" 0123456789s")
        name, weight = out.get(key, (category["name"].rstrip(" 0123456789"), 0.0))
        out[key] = (name, weight + float(category["weight"]))
    return out


def differences(a: Json, b: Json) -> list[str]:
    """How two candidates disagree, e.g. "Final Exam 40% or 45%"; empty when they agree."""
    left, right = _buckets(a), _buckets(b)
    out = []
    for key in dict.fromkeys([*left, *right]):
        x, y = left.get(key, ("", 0.0))[1], right.get(key, ("", 0.0))[1]
        if abs(x - y) > 0.5:
            out.append(f"{(left.get(key) or right[key])[0]} {tidy(x)}% or {tidy(y)}%")
    return out


def choose(candidates: list[Json]) -> tuple[Json | None, list[Json]]:
    """(the scheme to use, review flags)."""
    ordered = sorted(candidates, key=lambda c: _PRIORITY.index(c["id"]) if c["id"] in _PRIORITY else len(_PRIORITY))
    if not ordered:
        return None, [_flag("no_weights", "No grading weights were found. Add them from your syllabus.")]
    valid = [c for c in ordered if is_valid(c)]
    chosen = valid[0] if valid else min(ordered, key=lambda c: abs(weight_total(c["categories"]) - 100))
    flags = []
    if not valid:
        flags.append(_flag("weights_sum", f"The weights add up to {chosen['weightTotal']}%, not 100%."))
    elif not is_complete(chosen["categories"]):
        flags.append(_flag("weights_bonus", f"The weights add up to {chosen['weightTotal']}%. The extra is treated as bonus."))
    for other in valid:
        if other is not chosen and (found := differences(chosen, other)):
            text = "; ".join(found[:4])
            flags.append(_flag(
                "sources_disagree", f"The {_SHORT[chosen['id']]} and the {_SHORT[other['id']]} disagree: {text}. The first is used."))
    if chosen["altSchemes"]:
        flags.append(_flag("best_of_found", "This course uses the better of two or more schemes. Check that they were read correctly."))
    return chosen, flags


# ---------------------------------------------------------------- merging with what is saved


def _is_locked(existing: Json) -> bool:
    if existing.get("lockedByUser"):
        return True
    # A hand-written entry from an older version has weights, but no record that a sync made them.
    return bool(existing.get("categories")) and "auto" not in existing and not existing.get("autoBootstrapped")


def _merge_candidates(existing: Json, fresh: list[Json], unreachable: set[str]) -> list[Json]:
    """New candidates, plus earlier ones that could not be checked or are still in use."""
    ids = {c["id"] for c in fresh}
    keep = unreachable | ({existing["activeCandidateId"]} if existing.get("activeCandidateId") and _is_locked(existing) else set())
    old = [c for c in existing.get("candidates") or [] if isinstance(c, dict) and c.get("id") in keep - ids]
    return sorted([*fresh, *old], key=lambda c: _PRIORITY.index(c["id"]) if c["id"] in _PRIORITY else len(_PRIORITY))


def _cutoffs(chosen: Json | None, found: Evidence) -> Json | None:
    """The syllabus's letter scale, else Canvas's, else the outline's; None means the estimated one."""
    options = [
        (found.syllabus.cutoffs if found.syllabus else None, "syllabus"),
        (found.standard, "Canvas grading scheme"),
        (parse_letter_cutoffs(found.outline.grading_notes) if found.outline else None, "SFU outline"),
    ]
    for scale, source in options:
        if scale:
            return {"source": source, "scale": _rows(scale)}
    return None


def _unmatched(categories: list[Json], items: Iterable[AssessmentItem]) -> list[str]:
    graded = [i for i in items if not i.omit_from_final and (i.out_of or 0) > 0]
    return [i.title for i in graded if assign_category(i, categories) is None]


def merge_scheme(existing: Json, found: Evidence, spec: CourseSpec, items: Iterable[AssessmentItem], now: dt.datetime) -> Json:
    """The course's new entry. Keys this module does not know are kept."""
    fresh, notes = build_candidates(found)
    # A syllabus that was taken down does not make the weights wrong.
    candidates = _merge_candidates(existing, fresh, found.unreachable) or existing.get("candidates") or []
    stamp = now.isoformat(timespec="seconds")
    if _is_locked(existing):
        return {**existing, "candidates": candidates, "checkedAt": stamp, "lockedByUser": True}

    chosen, flags = choose(candidates)
    categories = copy.deepcopy(chosen["categories"]) if chosen else []
    flags += [{k: v for k, v in n.items() if k != "_for"} for n in notes if "_for" not in n or chosen and n["_for"] == chosen["id"]]
    cutoffs = _cutoffs(chosen, found)
    if cutoffs is None and found.unreachable:
        cutoffs = existing.get("cutoffs")
    if cutoffs is None:
        flags.append(_flag("no_cutoffs", "No letter cutoffs were found, so letters use an estimated scale."))
    credits = found.outline.credits if found.outline else existing.get("credits")
    if credits is None:
        flags.append(_flag("credits_defaulted", "The number of credits was not found, so 3 is used."))
    if len(spec.listings) > 1 and chosen:
        flags.append(_flag("cross_listed", f"This Canvas site is shared by {' and '.join(spec.listings)}. Check that the weights are for {spec.code}."))
    if categories and (titles := _unmatched(categories, items)):
        more = f" and {len(titles) - 3} more" if len(titles) > 3 else ""
        flags.append(_flag("unmatched_items", f"Not counted, because no category fits: {', '.join(titles[:3])}{more}."))

    # `auto` remembers what the last sync wrote. Whatever differs from it now was changed by the student.
    auto = _dict(existing.get("auto"))
    hurdles = copy.deepcopy(chosen["hurdles"]) if chosen else []
    saved_hurdles = existing.get("hurdles") or []
    names = {c["name"].lower() for c in categories}
    written_hurdles = hurdles
    if saved_hurdles != (auto.get("hurdles") or []):  # set by the student
        written_hurdles = saved_hurdles
        if any(str(n).lower() not in names for h in saved_hurdles for n in _dict(h).get("categories") or []):
            flags.append(_flag("hurdle_category_missing", "An exam hurdle uses a category that no longer exists. Check your hurdles."))
    dismissed = list(auto.get("dismissed") or [])
    still_open = [_dict(f).get("message") for f in existing.get("needsReview") or []]
    dismissed += [f["message"] for f in auto.get("needsReview") or [] if f["message"] not in still_open and f["message"] not in dismissed]
    review = [f for f in flags if f["message"] not in dismissed]

    entry = {
        **existing,
        "source": chosen["kind"] if chosen else None, "sourceLabel": chosen["label"] if chosen else None,
        "activeCandidateId": chosen["id"] if chosen else None,
        "updatedAt": stamp, "checkedAt": stamp, "lockedByUser": False, "needsReview": review,
        "categories": categories, "altSchemes": copy.deepcopy(chosen["altSchemes"]) if chosen else [],
        "hurdles": written_hurdles, "candidates": candidates, "scores": existing.get("scores") or {},
        "auto": {"hurdles": hurdles, "needsReview": review, "dismissed": dismissed},
    }
    entry.pop("cutoffs", None)
    if cutoffs:
        entry["cutoffs"] = cutoffs
    if credits is not None:
        entry["credits"] = credits
    return entry


def empty_scheme() -> Json:
    """For a course whose syllabus was not checked yet."""
    return {
        "source": None, "sourceLabel": None, "activeCandidateId": None, "lockedByUser": False,
        "needsReview": [_flag("no_weights", "No grading weights were found. Add them from your syllabus.")],
        "categories": [], "altSchemes": [], "hurdles": [], "candidates": [], "scores": {},
    }


def refresh_schemes(
    client: CanvasClient, specs: list[CourseSpec], items: dict[str, list[AssessmentItem]], *,
    check: str = "all", now: dt.datetime | None = None,
) -> None:
    """Update grading_schemes.json. Every course gets an entry, also when nothing was found.

    `check` is "all", "new" (courses never checked before) or "none". `items` holds the Canvas items by
    "termId/slug".
    """
    if _is_damaged(schemes_file()):
        HEALTH.warn("syllabus", "grading_schemes.json is damaged, so weights were not updated. Fix or remove the file.")
        return
    now = now or dt.datetime.now(TZ)
    before = load_schemes()
    evidence: dict[str, Evidence] = {}
    wanted = [
        s for s in specs
        if check == "all" or check == "new" and not (
            course_entry(before, s.term_id, s.slug).get("checkedAt") or course_entry(before, s.term_id, s.slug).get("categories"))
    ]
    if wanted:
        emit_event("stage", stage="syllabus", label="Checking syllabus weights")
    with requests.Session() as session:
        for spec in wanted:
            found = gather(client, spec, session)
            evidence[f"{spec.term_id}/{spec.slug}"] = found
            names = [c["label"] for c in build_candidates(found)[0]]
            emit_event(
                "item", stage="syllabus", source="canvas", label=spec.code,
                detail=f"Weights found in: {', '.join(names)}" if names else "No weights found",
            )
    doc = load_schemes()  # again: checking can take minutes
    for spec in specs:
        key = f"{spec.term_id}/{spec.slug}"
        existing = course_entry(doc, spec.term_id, spec.slug)
        if key in evidence:
            entry = merge_scheme(existing, evidence[key], spec, items.get(key, []), now)
        elif existing:
            continue
        else:
            entry = empty_scheme()
        doc = with_course_entry(doc, spec.term_id, spec.slug, entry)
    save_json_atomic(schemes_file(), doc)
