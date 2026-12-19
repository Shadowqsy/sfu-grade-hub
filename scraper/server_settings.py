"""Reads, checks and saves the settings of one course, for the local server.

Settings live in three files in the config folder:
  grading_schemes.json  terms[termId][slug]: categories, cutoffs, altSchemes, hurdles, scores, candidates, ...
  stats_config.json     terms[termId][slug]: credits, note, passFail
  ignored_courses.txt   hidden courses

Older files without `terms` hold the courses directly; they are read, and saved in the new form.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import sys
import warnings
from pathlib import Path
from typing import Any, Callable, Iterable

from .common import (
    _num, data_dir, ignored_courses_file, load_json, raw_cache_file, save_json_atomic, schemes_file, site_dir,
    stats_config_file, write_text_atomic,
)
from .courses import CourseSpec, load_courses_cache, load_ignored_courses, set_course_hidden
from .final_needed import DEFAULT_CUTOFFS, ESTIMATED_SOURCE, GPA_POINTS, cutoffs_for
from .grading import _key

SLUG_RE = re.compile(r"[a-z0-9-]+")
CUTOFF_LETTERS = [letter for letter, _ in DEFAULT_CUTOFFS]  # best first; F is everything below the lowest
USER_CUTOFFS = "set by you"
DEFAULT_CREDITS = 3
RECOMPUTE_TIMEOUT = 90  # seconds

STALE_MESSAGE = "Settings changed elsewhere — reload to see the latest version."

# Syntax that Python and JavaScript read differently. Keep the same as DIVERGENT in scheme.ts.
_DIVERGENT = re.compile(
    r"\(\?P|\(\?[aiLmsux-]+[:)]|\(\?<[A-Za-z_]|\\[AZzkpPuU]|\(\?\(|\(\?#|\(\?>|[*+?}]\+"
)
_NESTED_QUANTIFIER_RE = re.compile(r"\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)\s*(?:[+*]|\{\d+,)")

Json = dict[str, Any]
Reply = tuple[int, Json]


class RecomputeBusy(Exception):
    """A sync started outside this server is using the data."""


class DamagedFile(Exception):
    """A settings file is not valid JSON, so saving would lose what is in it."""


# ---------------------------------------------------------------- reading the files


def _dict(value: Any) -> Json:
    return value if isinstance(value, dict) else {}


def _rows(value: Any) -> list[Json]:
    return [row for row in value if isinstance(row, dict)] if isinstance(value, list) else []


def _entry(doc: Json, term_id: str, slug: str) -> Json:
    """The course's own part of a settings file; {} when there is none."""
    entry = _dict(_dict(doc.get("terms")).get(term_id)).get(slug)
    if isinstance(entry, dict):
        return entry
    return _dict(doc.get(slug)) or _dict(_dict(doc.get("courses")).get(slug))


def _with_entry(doc: Json, term_id: str, slug: str, entry: Json) -> Json:
    terms = _dict(doc.get("terms"))
    return {**doc, "version": 2, "terms": {**terms, term_id: {**_dict(terms.get(term_id)), slug: entry}}}


def _load_for_update(path: Path) -> Json:
    data = load_json(path, None)
    if data is None and (not path.exists() or not path.read_bytes().strip()):
        return {}
    if not isinstance(data, dict):
        raise DamagedFile(f"{path.name} is damaged, so nothing was saved. Fix or remove it and try again.")
    return data


_SEASONS = {"spring": 1, "summer": 2, "fall": 3}


def _term_order(term_id: str) -> tuple[int, int]:
    year, _, season = term_id.partition("-")
    return int(year) if year.isdecimal() else 0, _SEASONS.get(season, 0)


def _default_term() -> str | None:
    current = load_json(site_dir() / "index.json", {}).get("current")
    if isinstance(current, str) and SLUG_RE.fullmatch(current):
        return current
    return max((spec.term_id for spec in load_courses_cache()), key=_term_order, default=None)


def _term_data(term_id: str) -> Json:
    return load_json(site_dir() / f"{term_id}.json", {})


def _term_course(term: Json, slug: str) -> Json | None:
    return next((c for c in _rows(term.get("courses")) if c.get("slug") == slug), None)


def _spec(slug: str, term_id: str) -> CourseSpec | None:
    return next((s for s in load_courses_cache() if s.slug == slug and s.term_id == term_id), None)


def _is_hidden(slug: str, spec: CourseSpec | None) -> bool:
    def plain(text: Any) -> str:  # "CMPT 120", "cmpt-120" and "CMPT120" are the same course
        return re.sub(r"[\s_-]+", "", str(text)).casefold()

    names = {plain(slug)} | ({plain(spec.canvas_id)} if spec else set())
    return any(plain(rule) in names for rule in load_ignored_courses())


def _show(slug: str, spec: CourseSpec | None) -> None:
    set_course_hidden(slug, False)
    if spec:  # the file can also name a course by its Canvas id
        set_course_hidden(str(spec.canvas_id), False)


def _identity(slug: str, term_id: str) -> Json | None:
    """{"code", "title"} of a known course. A hidden one may be missing from everything but the hidden lists."""
    spec = _spec(slug, term_id)
    if spec:
        return {"code": spec.code, "title": spec.title}
    term = _term_data(term_id)
    for row in _rows(term.get("courses")) + _rows(term.get("hiddenCourses")):
        if row.get("slug") == slug:
            code = str(row.get("code") or slug.upper().replace("-", " "))
            return {"code": code, "title": str(row.get("title") or code)}
    if _is_hidden(slug, None):
        code = slug.upper().replace("-", " ")
        return {"code": code, "title": code}
    return None


# ---------------------------------------------------------------- CourseSettings


def _first(entry: Json, *names: str) -> Any:
    return next((entry[n] for n in names if entry.get(n) is not None), None)


def _tidy(number: float) -> int | float:
    return int(number) if float(number).is_integer() else number


def _pin_title(pin: Any) -> str:
    title = pin.get("title") if isinstance(pin, dict) else pin
    return title.strip() if isinstance(title, str) else ""


def _public_category(category: Json) -> Json:
    """A stored category as `SchemeCategory`."""
    out: Json = {
        "name": str(category.get("name") or ""),
        "weight": _tidy(_num(category.get("weight")) or 0),
        "dropLowest": max(0, int(_num(_first(category, "dropLowest", "drop_lowest")) or 0)),
        "match": str(category.get("match") or ""),
        "items": [title for pin in category.get("items") or [] if (title := _pin_title(pin))],
        "canvasGroupId": category.get("canvasGroupId"),
    }
    rules = []
    for rule in _first(category, "itemWeights", "item_weights") or []:
        match, weight = (rule.get("match"), rule.get("weight")) if isinstance(rule, dict) else rule
        rules.append({"match": str(match or ""), "weight": _tidy(_num(weight) or 0)})
    return {**out, "itemWeights": rules} if rules else out


def _public_cutoffs(scale: Iterable[tuple[str, float]]) -> list[Json]:
    return [{"letter": letter, "min": _tidy(minimum)} for letter, minimum in scale]


def _public_candidate(row: Json) -> Json:
    categories = [_public_category(c) for c in _rows(row.get("categories"))]
    total = _num(row.get("weightTotal"))
    kind = str(row.get("kind") or row.get("source") or "manual")
    return {
        "id": str(row.get("id") or ""), "label": str(row.get("label") or kind), "kind": kind,
        "categories": categories,
        "weightTotal": _tidy(round(sum(c["weight"] for c in categories), 2) if total is None else total),
        "cutoffs": _public_cutoffs(cutoffs_for(row)[0]) if row.get("cutoffs") else None,
        "hurdles": _rows(row.get("hurdles")), "altSchemes": _rows(row.get("altSchemes")),
        "credits": _num(row.get("credits")),
    }


def _known_items(slug: str, term_id: str) -> list[Json]:
    """Every assessment title, from the dashboard data, else from the last sync's raw marks."""
    course = _term_course(_term_data(term_id), slug)
    if course is not None:
        rows = _rows(course.get("assessments"))
    else:
        raw = load_json(raw_cache_file(), {})
        rows = _raw_rows(_entry(raw, term_id, slug))
    graded: dict[str, bool] = {}
    for row in rows:
        title = str(row.get("title") or row.get("name") or "").strip()
        if title:
            has_mark = _num(row.get("score")) is not None and not row.get("excused")
            graded[title] = graded.get(title, False) or has_mark
    return [{"title": title, "graded": has_mark} for title, has_mark in graded.items()]


def _raw_rows(entry: Json) -> list[Json]:
    """The lists of marks inside a course's raw data, whichever site they came from."""
    return [row for value in entry.values() if isinstance(value, list) for row in _rows(value)]


def _review_flags(value: Any) -> list[Json]:
    flags = []
    for flag in value if isinstance(value, list) else []:
        if isinstance(flag, dict):
            flags.append({"code": str(flag.get("code") or "review"), "message": str(flag.get("message") or "")})
        elif flag:
            flags.append({"code": "review", "message": str(flag)})
    return flags


def _active_candidate(scheme: Json) -> Json:
    wanted = scheme.get("activeCandidateId")
    return next((c for c in _rows(scheme.get("candidates")) if wanted and c.get("id") == wanted), {})


def _stored_credits(scheme: Json, config: Json) -> int | float:
    for source in (config, scheme, _active_candidate(scheme)):
        value = _num(source.get("credits"))
        if value is not None:
            return _tidy(value)
    return DEFAULT_CREDITS


def _pass_fail(scheme: Json, config: Json, spec: CourseSpec | None) -> bool:
    value = _first(config, "passFail")
    if value is None:
        value = _first(scheme, "passFail")
    return bool(spec and spec.pass_fail) if value is None else bool(value)


def _revision(scheme: Json, config: Json, hidden: bool) -> str:
    text = json.dumps([scheme, config, hidden], sort_keys=True, ensure_ascii=True, separators=(",", ":"))
    return hashlib.sha256(text.encode()).hexdigest()


def _build_settings(slug: str, term_id: str, identity: Json) -> Json:
    scheme = _entry(load_json(schemes_file(), {}), term_id, slug)
    config = _entry(load_json(stats_config_file(), {}), term_id, slug)
    spec = _spec(slug, term_id)
    hidden = _is_hidden(slug, spec)
    scale, cutoff_source = cutoffs_for(scheme)
    categories = [_public_category(c) for c in _rows(scheme.get("categories"))]
    note = config.get("note") if config.get("note") is not None else scheme.get("note")
    source = _first(scheme, "sourceLabel", "schemeSource", "source")
    return {
        "slug": slug, "code": identity["code"], "title": identity["title"], "termId": term_id,
        "revision": _revision(scheme, config, hidden),
        "credits": _stored_credits(scheme, config),
        "note": note if isinstance(note, str) and note else None,
        "passFail": _pass_fail(scheme, config, spec),
        "hidden": hidden,
        "source": str(source) if source and categories else None,
        "categories": categories,
        "candidates": [_public_candidate(c) for c in _rows(scheme.get("candidates"))],
        "activeCandidateId": scheme.get("activeCandidateId"),
        "altSchemes": [
            {"label": str(a.get("label") or ""), "weights": _dict(a.get("weights"))}
            for a in _rows(scheme.get("altSchemes"))
        ],
        "cutoffs": _public_cutoffs(scale),
        "cutoffSource": cutoff_source,
        "cutoffsEstimated": cutoff_source == ESTIMATED_SOURCE,
        "lockedByUser": bool(scheme.get("lockedByUser")),
        "scores": {str(k): _tidy(v) for k, raw in _dict(scheme.get("scores")).items() if (v := _num(raw)) is not None},
        "hurdles": _rows(scheme.get("hurdles")),
        "needsReview": _review_flags(scheme.get("needsReview")),
        "items": _known_items(slug, term_id),
    }


def _locate(slug: str, term_id: str | None) -> tuple[str, Json] | Reply:
    """(term id, identity), or the error reply."""
    if not isinstance(slug, str) or not SLUG_RE.fullmatch(slug):
        return 400, {"error": "Invalid course slug."}
    if term_id is not None and not (isinstance(term_id, str) and SLUG_RE.fullmatch(term_id)):
        return 400, {"error": "Invalid termId."}
    term_id = term_id or _default_term()
    identity = _identity(slug, term_id) if term_id else None
    if term_id is None or identity is None:
        return 404, {"error": f"No course {slug} was found{f' in {term_id}' if term_id else ''}."}
    return term_id, identity


def get_course_settings(slug: str, term_id: str | None = None) -> Reply:
    """200 `CourseSettings` for any known course, also one without a grading scheme yet."""
    found = _locate(slug, term_id)
    if isinstance(found[0], int):
        return found
    return 200, _build_settings(slug, *found)


# ---------------------------------------------------------------- checking a patch


class _Errors:
    def __init__(self) -> None:
        self.fields: list[Json] = []

    def add(self, path: str, message: str) -> None:
        self.fields.append({"path": path, "message": message})

    def number(self, path: str, value: Any, low: float, high: float, what: str) -> int | float | None:
        """The number when it is in range. NaN fails the comparison."""
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not low <= value <= high:
            self.add(path, f"{what} must be a number from {low} to {high}.")
            return None
        return value

    def text(self, path: str, value: Any, longest: int, what: str) -> str | None:
        text = value.strip() if isinstance(value, str) else ""
        if not 1 <= len(text) <= longest:
            self.add(path, f"{what} must be 1 to {longest} characters.")
            return None
        return text

    def weight(self, path: str, value: Any) -> int | float | None:
        weight = self.number(path, value, 0, 200, "Weight")
        if weight is not None and abs(round(weight, 2) - weight) > 1e-9:
            self.add(path, "Weight can have at most 2 decimals.")
            return None
        return weight


def match_error(match: str) -> str | None:
    """Why this title pattern cannot be used. Same rules as matchError in scheme.ts."""
    if len(match) > 300:
        return "Matcher is too long (max 300 characters)."
    if _DIVERGENT.search(match):
        return "Matcher uses syntax this editor does not support."
    if _NESTED_QUANTIFIER_RE.search(match):
        return "Matcher repeats a group that already repeats. Simplify it."
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            re.compile(match, re.IGNORECASE)
    except (re.error, OverflowError, RecursionError):
        return "Matcher is not a valid pattern."
    return None


def _merge_pins(titles: list[str], old: list[Any]) -> list[Any]:
    """Titles from the editor, each with the extra details (Canvas id, own weight) its old pin had."""
    by_title = {_key(_pin_title(pin)): pin for pin in old if isinstance(pin, dict) and _pin_title(pin)}
    untitled = [pin for pin in old if isinstance(pin, dict) and not _pin_title(pin)]  # the editor cannot show these
    return [by_title.get(_key(title), title) for title in titles] + untitled


def _check_categories(rows: Any, scheme: Json, candidate: Json, errors: _Errors) -> tuple[list[Json], dict[str, str]]:
    """(the new categories, old name key -> new name). Fields the editor does not know are kept."""
    if not isinstance(rows, list) or len(rows) > 40:
        errors.add("categories", "Categories must be a list of at most 40.")
        return [], {}
    old = {_key(c.get("name")): c for c in _rows(scheme.get("categories"))}
    from_candidate = {_key(c.get("name")): c for c in _rows(candidate.get("categories"))}
    out: list[Json] = []
    renames: dict[str, str] = {}
    names: set[str] = set()
    pinned: set[str] = set()
    for n, row in enumerate(rows):
        at = f"categories.{n}"
        if not isinstance(row, dict):
            errors.add(at, "Must be an object.")
            continue
        name = errors.text(f"{at}.name", row.get("name"), 80, "Name")
        if name is not None:
            if _key(name) in names:
                errors.add(f"{at}.name", f'"{name}" is listed twice.')
            names.add(_key(name))

        original = row.get("originalName")
        base: Json = {}
        if original is None:
            base = from_candidate.get(_key(name), {})
        elif not isinstance(original, str) or _key(original) not in old:
            errors.add(f"{at}.originalName", "This category no longer exists. Reload and try again.")
        elif _key(original) in renames:
            errors.add(f"{at}.originalName", f'Two rows were edited from "{original}".')
        else:
            base = old[_key(original)]
            renames[_key(original)] = name or ""

        weight = errors.weight(f"{at}.weight", row.get("weight"))
        drop = row.get("dropLowest", 0)
        if isinstance(drop, float) and drop.is_integer():
            drop = int(drop)
        if isinstance(drop, bool) or not isinstance(drop, int) or not 0 <= drop <= 20:
            errors.add(f"{at}.dropLowest", "Drop lowest must be a whole number from 0 to 20.")
            drop = 0

        match = row.get("match", "")
        if not isinstance(match, str):
            errors.add(f"{at}.match", "Matcher must be text.")
            match = ""
        match = match if match.strip() else ""
        if match and (problem := match_error(match)):
            errors.add(f"{at}.match", problem)

        pins = base.get("items") or []
        if "items" in row:
            titles = row["items"] if isinstance(row["items"], list) else None
            if titles is None or not all(isinstance(t, str) and 1 <= len(t.strip()) <= 300 for t in titles):
                errors.add(f"{at}.items", "Pinned titles must be a list of text.")
                titles = []
            pins = _merge_pins([t.strip() for t in titles], pins)
        for title in filter(None, map(_pin_title, pins)):
            if _key(title) in pinned:
                errors.add(f"{at}.items", f'"{title}" is pinned twice.')
            pinned.add(_key(title))

        group = row.get("canvasGroupId", base.get("canvasGroupId"))
        if group is not None and (isinstance(group, bool) or not isinstance(group, int)):
            errors.add(f"{at}.canvasGroupId", "Must be a Canvas group number.")
        if not match and not pins and group is None:
            errors.add(f"{at}.match", "Add a matcher or pin at least one title.")

        new = {
            **base, "name": name, "weight": weight, "dropLowest": drop, "match": match,
            "items": pins, "canvasGroupId": group,
        }
        if "dropSource" in base and drop != _public_category(base)["dropLowest"]:
            new["dropSource"] = "user"
        new.pop("drop_lowest", None)
        if "itemWeights" in row:
            new["itemWeights"] = _check_item_weights(row["itemWeights"], f"{at}.itemWeights", errors)
            new.pop("item_weights", None)
            if not new["itemWeights"]:
                del new["itemWeights"]
        out.append(new)
    return out, renames


def _check_item_weights(rows: Any, at: str, errors: _Errors) -> list[Json]:
    if rows is None:
        return []
    if not isinstance(rows, list) or len(rows) > 100:
        errors.add(at, "Item weights must be a list.")
        return []
    out = []
    for n, row in enumerate(rows):
        match = _dict(row).get("match")
        problem = match_error(match) if isinstance(match, str) and match.strip() else "Needs a matcher."
        if problem:
            errors.add(f"{at}.{n}.match", problem)
        out.append({"match": match, "weight": errors.weight(f"{at}.{n}.weight", _dict(row).get("weight"))})
    return out


def _check_alt_schemes(rows: Any, names: dict[str, str], errors: _Errors) -> list[Json]:
    """`names` maps each category's key to its name."""
    if not isinstance(rows, list) or len(rows) > 10:
        errors.add("altSchemes", "Alternate schemes must be a list of at most 10.")
        return []
    out: list[Json] = []
    labels: set[str] = set()
    for n, row in enumerate(rows):
        at = f"altSchemes.{n}"
        label = errors.text(f"{at}.label", _dict(row).get("label"), 40, "Label")
        if label is not None and _key(label) in labels:
            errors.add(f"{at}.label", f'"{label}" is listed twice.')
        labels.add(_key(label))
        weights = _dict(row).get("weights")
        if not isinstance(weights, dict) or not weights:
            errors.add(f"{at}.weights", "Give at least one category a weight.")
            continue
        checked = {}
        for name, value in weights.items():
            path = f"{at}.weights.{name}"
            if _key(name) not in names:
                errors.add(path, f'There is no category "{name}".')
            checked[names.get(_key(name), name)] = errors.weight(path, value)
        out.append({**row, "label": label, "weights": checked})
    return out


def _check_cutoffs(rows: Any, errors: _Errors) -> list[list[Any]]:
    """[letter, minimum] rows, best first."""
    if not isinstance(rows, list):
        errors.add("cutoffs", "Cutoffs must be a list.")
        return []
    seen: dict[str, tuple[int, int | float]] = {}
    for n, row in enumerate(rows):
        letter = _dict(row).get("letter")
        if letter not in CUTOFF_LETTERS:
            errors.add(f"cutoffs.{n}.letter", f"{letter} is not a letter with a cutoff (F is everything below the lowest).")
            continue
        if letter in seen:
            errors.add(f"cutoffs.{n}.letter", f"{letter} is listed twice.")
            continue
        minimum = errors.number(f"cutoffs.{n}.min", _dict(row).get("min"), 0, 100, letter)
        if minimum is not None:
            seen[letter] = (n, minimum)
    ordered = [(letter, *seen[letter]) for letter in CUTOFF_LETTERS if letter in seen]
    for (above, _, higher), (letter, n, minimum) in zip(ordered, ordered[1:]):
        if minimum >= higher:
            errors.add(f"cutoffs.{n}.min", f"{letter} must be below {above}.")
    return [[letter, minimum] for letter, _, minimum in ordered]


def _check_scores(scores: Any, errors: _Errors) -> Json:
    if not isinstance(scores, dict) or len(scores) > 500:
        errors.add("scores", "Scores must be a list of titles with a percent.")
        return {}
    out: Json = {}
    seen: set[str] = set()
    for raw_title, value in scores.items():
        title = errors.text(f"scores.{raw_title}", raw_title, 300, "Title")
        if title is None:
            continue
        if _key(title) in seen:
            errors.add(f"scores.{raw_title}", f'"{title}" is listed twice.')
        seen.add(_key(title))
        out[title] = errors.number(f"scores.{raw_title}", value, 0, 150, "Percent")
    return out


def _check_hurdles(rows: Any, names: dict[str, str], errors: _Errors) -> list[Json]:
    if not isinstance(rows, list) or len(rows) > 20:
        errors.add("hurdles", "Hurdles must be a list of at most 20.")
        return []
    out = []
    for n, row in enumerate(rows):
        at, row = f"hurdles.{n}", _dict(row)
        label = errors.text(f"{at}.label", row.get("label"), 200, "Label")
        categories = row.get("categories")
        if not isinstance(categories, list) or not categories or not all(isinstance(c, str) for c in categories):
            errors.add(f"{at}.categories", "Choose at least one category.")
            categories = []
        for name in categories:
            if _key(name) not in names:
                errors.add(f"{at}.categories", f'Hurdle "{label or n + 1}": there is no category "{name}".')
        minimum = errors.number(f"{at}.minPercent", row.get("minPercent"), 0, 100, "Minimum")
        if not isinstance(row.get("failCapLetter"), str) or row["failCapLetter"] not in GPA_POINTS:
            errors.add(f"{at}.failCapLetter", f"Must be one of {', '.join(GPA_POINTS)}.")
        note = row.get("note")
        if note is not None and (not isinstance(note, str) or len(note) > 500):
            errors.add(f"{at}.note", "Note must be text of at most 500 characters.")
        hurdle = {
            **row, "label": label, "categories": list(dict.fromkeys(names.get(_key(c), c) for c in categories)),
            "minPercent": minimum,
        }
        if not note:
            hurdle.pop("note", None)
        out.append(hurdle)
    return out


def _cascade(scheme: Json, patch: Json, old: list[Json], renames: dict[str, str], names: dict[str, str], errors: _Errors) -> None:
    """Carry renamed and deleted categories over to the saved hurdles and alternate schemes."""
    old_names = {_key(c.get("name")) for c in old}

    def new_name(name: Any) -> str | None:
        """None when the category was deleted."""
        key = _key(name)
        found = renames.get(key) or names.get(key)
        return found or (None if key in old_names else str(name))

    if "hurdles" not in patch and scheme.get("hurdles"):
        hurdles = []
        for hurdle in _rows(scheme["hurdles"]):
            used = [(name, new_name(name)) for name in hurdle.get("categories") or []]
            for name in [name for name, new in used if new is None]:
                errors.add("categories", f'"{name}" is used by the hurdle "{hurdle.get("label")}". Change the hurdle first.')
            hurdles.append({**hurdle, "categories": list(dict.fromkeys(new for _, new in used if new))})
        scheme["hurdles"] = hurdles
    if "altSchemes" not in patch and scheme.get("altSchemes"):
        alts = []
        for alt in _rows(scheme["altSchemes"]):
            weights = {new: w for name, w in _dict(alt.get("weights")).items() if (new := new_name(name))}
            if weights:
                alts.append({**alt, "weights": weights})
        scheme["altSchemes"] = alts


def _apply_patch(patch: Json, scheme: Json, config: Json, errors: _Errors) -> tuple[Json, Json]:
    """The course's new scheme and config entries. They are only valid when `errors` stays empty."""
    new, conf = dict(scheme), dict(config)

    for field in ("passFail", "hidden", "markReviewed"):
        if field in patch and not isinstance(patch[field], bool):
            errors.add(field, "Must be true or false.")
    if "passFail" in patch:
        conf["passFail"] = patch["passFail"]
    if "credits" in patch:
        conf["credits"] = errors.number("credits", patch["credits"], 0, 12, "Credits")
    if "note" in patch:
        note = patch["note"]
        if note is not None and (not isinstance(note, str) or len(note.strip()) > 500):
            errors.add("note", "Note must be text of at most 500 characters.")
        # Kept as null, so a note from another place does not come back.
        conf["note"] = note.strip() or None if isinstance(note, str) else None

    if "activeCandidateId" in patch:
        wanted = patch["activeCandidateId"]
        if wanted is not None and wanted not in [c.get("id") for c in _rows(scheme.get("candidates"))]:
            errors.add("activeCandidateId", "This source is no longer available. Reload and try again.")
        new["activeCandidateId"] = wanted

    old_categories = _rows(scheme.get("categories"))
    if "categories" in patch:
        candidate = _active_candidate(new) if patch.get("activeCandidateId") else {}
        new["categories"], renames = _check_categories(patch["categories"], scheme, candidate, errors)
    names = {_key(c["name"]): c["name"] for c in _rows(new.get("categories")) if c.get("name")}
    if "categories" in patch:
        _cascade(new, patch, old_categories, renames, names, errors)

    if "altSchemes" in patch:
        new["altSchemes"] = _check_alt_schemes(patch["altSchemes"], names, errors)
    if "hurdles" in patch:
        new["hurdles"] = _check_hurdles(patch["hurdles"], names, errors)
    if "scores" in patch:
        new["scores"] = _check_scores(patch["scores"], errors)
    if "cutoffs" in patch:
        scale = [] if patch["cutoffs"] is None else _check_cutoffs(patch["cutoffs"], errors)
        if not scale:
            new.pop("cutoffs", None)
        elif [tuple(row) for row in scale] != cutoffs_for(scheme)[0]:  # else the saved source still holds
            new["cutoffs"] = {"source": USER_CUTOFFS, "scale": scale}

    if patch.get("markReviewed") is True:
        new["needsReview"] = []
    if errors.fields:
        return new, conf

    def public(entry: Json) -> list[Any]:
        return [
            [_public_category(c) for c in _rows(entry.get("categories"))], entry.get("altSchemes") or [],
            cutoffs_for(entry), entry.get("activeCandidateId"),
        ]

    if public(new) != public(scheme):
        new["lockedByUser"] = True  # a later sync must keep these
        if public(new)[0] != public(scheme)[0] and not new.get("activeCandidateId"):
            new["source"], new["sourceLabel"] = "manual", USER_CUTOFFS
    return new, conf


# ---------------------------------------------------------------- saving


def child_environment() -> dict[str, str]:
    """For Python programs the server starts."""
    return {
        **os.environ, "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8", "PYTHONUNBUFFERED": "1",
        "HUB_DATA_DIR": str(data_dir()),
    }


PROJECT_ROOT = Path(__file__).resolve().parent.parent


def recompute_offline(term_id: str) -> None:
    """Rebuild the dashboard data from marks already on this computer."""
    command = [sys.executable, "-m", "scraper.run_sync", "offline", "--recompute-grades", "--term", term_id]
    options: Json = {"creationflags": subprocess.CREATE_NO_WINDOW} if sys.platform == "win32" else {}
    try:
        done = subprocess.run(
            command, cwd=PROJECT_ROOT, env=child_environment(), stdin=subprocess.DEVNULL, capture_output=True,
            encoding="utf-8", errors="replace", timeout=RECOMPUTE_TIMEOUT, **options,
        )
    except subprocess.TimeoutExpired:
        raise RuntimeError("The grades took too long to recalculate.") from None
    if done.returncode == 5:
        raise RecomputeBusy
    if done.returncode != 0:
        lines = [line.strip() for line in done.stderr.splitlines() if line.strip()]
        raise RuntimeError(lines[-1][:300] if lines else f"exit code {done.returncode}")


def _snapshot(paths: Iterable[Path]) -> dict[Path, str | None]:
    return {path: path.read_bytes().decode("utf-8") if path.exists() else None for path in paths}


def _restore(snapshot: dict[Path, str | None]) -> None:
    for path, text in snapshot.items():
        if text is None:
            path.unlink(missing_ok=True)
        else:
            write_text_atomic(path, text)


def _commit(
    slug: str, term_id: str, identity: Json, write: Callable[[], None], recompute_fn: Callable[[str], Any] | None
) -> Reply:
    """Write, recompute and answer; put every file back when either step fails."""
    config_files = (schemes_file(), stats_config_file(), ignored_courses_file())
    # The dashboard files too, so a recompute that fails half way does not leave new grades next to old settings.
    before = _snapshot((*config_files, site_dir() / "index.json", site_dir() / f"{term_id}.json"))
    try:
        write()
        (recompute_fn or recompute_offline)(term_id)
    except BaseException as e:
        _restore(before)
        if isinstance(e, RecomputeBusy):
            return 409, {"error": "A sync is running; save again when it finishes."}
        if not isinstance(e, Exception):
            raise
        return 500, {"error": f"Nothing was saved, because the grades could not be recalculated: {e}"}
    term = _term_data(term_id)
    settings = _build_settings(slug, term_id, identity)
    course = None if settings["hidden"] else _term_course(term, slug)
    return 200, {"ok": True, "gpa": _num(term.get("gpa")), "course": course, "settings": settings}


def save_course_settings(
    slug: str, patch: dict, term_id: str | None = None, recompute_fn: Callable[[str], Any] | None = None
) -> Reply:
    """Apply a `CourseSettingsPatch`. The caller makes sure that no sync or other save is running."""
    found = _locate(slug, term_id)
    if isinstance(found[0], int):
        return found
    term_id, identity = found
    if not isinstance(patch, dict):
        return 400, {"error": "The settings must be a JSON object.", "fields": []}
    try:
        schemes, configs = _load_for_update(schemes_file()), _load_for_update(stats_config_file())
    except DamagedFile as e:
        return 500, {"error": str(e)}
    scheme, config = _entry(schemes, term_id, slug), _entry(configs, term_id, slug)
    spec = _spec(slug, term_id)
    hidden = _is_hidden(slug, spec)

    if not isinstance(patch.get("revision"), str):
        return 400, {"error": "revision is required.", "fields": [{"path": "revision", "message": "Required."}]}
    if patch["revision"] != _revision(scheme, config, hidden):
        return 409, {"error": STALE_MESSAGE}
    errors = _Errors()
    new_scheme, new_config = _apply_patch(patch, scheme, config, errors)
    if errors.fields:
        more = len(errors.fields) - 1
        text = errors.fields[0]["message"] + (f" ({more} more)" if more else "")
        return 400, {"error": text, "fields": errors.fields}

    def write() -> None:
        if new_scheme != scheme:
            save_json_atomic(schemes_file(), _with_entry(schemes, term_id, slug, new_scheme))
        if new_config != config:
            save_json_atomic(stats_config_file(), _with_entry(configs, term_id, slug, new_config))
        if patch.get("hidden") is True and not hidden:
            set_course_hidden(slug, True)
        elif patch.get("hidden") is False and hidden:
            _show(slug, spec)

    return _commit(slug, term_id, identity, write, recompute_fn)


def unhide_course(
    slug: str, term_id: str | None = None, recompute_fn: Callable[[str], Any] | None = None
) -> Reply:
    """Show a hidden course again. Needs no revision, so it works from a list of hidden courses."""
    found = _locate(slug, term_id)
    if isinstance(found[0], int):
        return found
    term_id, identity = found
    return _commit(slug, term_id, identity, lambda: _show(slug, _spec(slug, term_id)), recompute_fn)
