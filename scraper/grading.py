"""Turns marks and a grading scheme into a course grade. No files and no network."""
from __future__ import annotations

import re
from dataclasses import dataclass, field, replace
from fractions import Fraction
from functools import lru_cache
from typing import Any, Literal, Sequence

from .common import _num


@dataclass(frozen=True)
class AssessmentItem:
    id: str  # "canvas:<assignment id>", "crowdmark:<id>", ...
    title: str
    score: float | None = None  # None: not graded yet
    out_of: float | None = None  # 0: bonus marks
    excused: bool = False
    missing: bool = False
    omit_from_final: bool = False
    posted: bool = True
    canvas_group_id: int | None = None
    source: str = "canvas"


@dataclass
class CategoryResult:
    """`earned`, `possible`, `percent` and `counted` leave out the dropped items."""

    id: str
    name: str
    weight: float  # in the scheme that gives the grade
    earned: float
    possible: float
    percent: float | None  # None: nothing graded yet
    counted: list[str]
    drop_lowest: int
    dropped: list[str]
    dropped_ids: list[str]


@dataclass
class CourseGrade:
    percent: float | None
    categories: list[CategoryResult]
    dropped_ids: list[str]
    unmatched_ids: list[str]  # items in no category, so they count 0%
    active_scheme_label: str | None = None  # only for best-of courses
    alt_scheme_delta: float | None = None  # lead over the next best scheme, in percentage points
    notes: list[str] = field(default_factory=list)
    category_by_id: dict[str, str] = field(default_factory=dict)  # item id -> category name


# ---------------------------------------------------------------- dropping the lowest marks


def _drop_lowest(
    items: Sequence[tuple[float, float]],
    n: int,
    never: frozenset[int] = frozenset(),
    policy: Literal["locked", "canvas"] = "locked",
) -> frozenset[int]:
    """Indexes of the (score, possible) items to drop so the rest has the highest sum(score)/sum(possible).

    Dropping the lowest percentages is only right when every item is out of the same total, so
    this improves the kept set until its ratio stops rising. Fractions keep ties exact.

    When `n` would drop everything, "locked" drops nothing and "canvas" keeps the best one, as Canvas does.
    """
    pool = [i for i in range(len(items)) if i not in never]
    fixed = [i for i in range(len(items)) if i in never]
    if n <= 0 or not pool:
        return frozenset()
    if len(pool) <= n:
        if policy == "locked":
            return frozenset()
        n = len(pool) - 1
        if n <= 0:
            return frozenset()
    keep = len(pool) - n
    s = [Fraction(str(score)) for score, _ in items]
    p = [Fraction(str(possible)) for _, possible in items]
    if not any(p):  # only bonus items: drop the lowest scores
        return frozenset(sorted(pool, key=lambda i: (s[i], i))[:n])

    def percent(i: int) -> Fraction:
        return s[i] / p[i] if p[i] else Fraction(10**9) + s[i]

    def ratio(kept: list[int]) -> Fraction | None:
        possible = sum(p[i] for i in kept + fixed)
        return sum(s[i] for i in kept + fixed) / possible if possible else None

    kept = sorted(pool, key=lambda i: (-percent(i), i))[:keep]
    best = ratio(kept)
    if best is None:  # only bonus items were kept, which has no percentage
        kept = sorted(pool, key=lambda i: (-p[i], i))[:keep]
        best = ratio(kept)
    while True:
        new = sorted(pool, key=lambda i: (-(s[i] - best * p[i]), -percent(i), i))[:keep]
        if ratio(new) is None:
            new[-1] = max((i for i in pool if p[i]), key=lambda i: (s[i] - best * p[i], percent(i), -i))
        improved = ratio(new)
        if improved <= best:
            return frozenset(pool) - frozenset(kept)
        kept, best = new, improved


@lru_cache(maxsize=1024)
def _drop_cached(
    items: tuple[tuple[float, float], ...],
    n: int,
    never: frozenset[int],
    policy: Literal["locked", "canvas"],
) -> frozenset[int]:
    return _drop_lowest(items, n, never, policy)


def apply_drop_lowest(
    items: Sequence[tuple[float, float]],
    n: int,
    never: frozenset[int] | set[int] = frozenset(),
    policy: Literal["locked", "canvas"] = "locked",
) -> set[int]:
    """Indexes of the (score, possible) items to drop so the rest has the highest sum(score)/sum(possible)."""
    return set(_drop_cached(tuple(items), n, frozenset(never), policy))


# ---------------------------------------------------------------- matching items to categories


def _key(text: Any) -> str:
    return " ".join(str(text or "").split()).casefold()


@lru_cache(maxsize=512)
def _pattern(match: str) -> re.Pattern[str]:
    try:
        return re.compile(match, re.IGNORECASE)
    except re.error:  # typed by hand, e.g. "Quiz (1": look for the text itself
        return re.compile(re.escape(match), re.IGNORECASE)


def _matches(match: Any, title: str) -> bool:
    # An empty pattern would match every title.
    return bool(match) and _pattern(str(match)).search(title.strip()) is not None


def _canvas_id(value: Any) -> str:
    return str(value if value is not None else "").removeprefix("canvas:")


def _pinned_by(pin: Any, item: AssessmentItem) -> bool:
    """A pin is a title, or an object with `title` and/or `canvasAssignmentId`."""
    title, assignment = (pin.get("title"), pin.get("canvasAssignmentId")) if isinstance(pin, dict) else (pin, None)
    if assignment is not None and item.source == "canvas" and _canvas_id(item.id) == _canvas_id(assignment):
        return True
    return bool(_key(title)) and _key(title) == _key(item.title)


def assign_category(item: AssessmentItem, categories: list[dict]) -> dict | None:
    """Pinned item, else Canvas group, else the first category whose `match` fits the title, else None."""
    for category in categories:
        if any(_pinned_by(pin, item) for pin in category.get("items") or []):
            return category
    if item.canvas_group_id is not None:
        for category in categories:
            group = category.get("canvasGroupId")
            if group is not None and str(group) == str(item.canvas_group_id):
                return category
    return next((c for c in categories if _matches(c.get("match"), item.title)), None)


# ---------------------------------------------------------------- duplicates

_ADJUSTED_RE = re.compile(r"[\s\-\u2013\u2014:(\[]*\badjusted\b(?:\s+(?:score|mark|grade))?[\s)\]:\-\u2013\u2014]*", re.IGNORECASE)


def _is_adjusted(item: AssessmentItem) -> bool:
    return _ADJUSTED_RE.search(item.title) is not None


def _base_title(item: AssessmentItem) -> str:
    """"Quiz 1 - Adjusted" and "Quiz 1" give the same key."""
    return _key(_ADJUSTED_RE.sub(" ", item.title)) or _key(item.title)


def _is_graded(item: AssessmentItem) -> bool:
    return (
        item.score is not None and item.out_of is not None and item.out_of >= 0
        and item.posted and not item.excused and not item.omit_from_final
    )


def _without_duplicates(items: list[AssessmentItem], manual: set[str], by_group: bool) -> list[AssessmentItem]:
    """One graded item per assessment: a manual score wins, then an adjusted mark, then the first one."""
    groups: dict[str, list[AssessmentItem]] = {}
    for item in items:
        groups.setdefault(_base_title(item), []).append(item)
    out: list[AssessmentItem] = []
    for copies in groups.values():
        best = min(copies, key=lambda i: (i.id not in manual, not _is_adjusted(i)))
        if by_group and best.id not in manual and not _is_adjusted(best):
            # Canvas counts every assignment in a group, even when two have the same title.
            from_canvas = [i for i in copies if i.source == "canvas"]
            out += from_canvas or [best]
        else:
            out.append(best)
    return out


# ---------------------------------------------------------------- the course grade


def _option(category: dict, name: str, legacy: str) -> Any:
    value = category.get(name)
    return category.get(legacy) if value is None else value


def _drop_count(category: dict) -> int:
    return max(0, int(_num(_option(category, "dropLowest", "drop_lowest")) or 0))


def _item_weight(item: AssessmentItem, category: dict) -> float | None:
    """The item's own weight in the category; None when the scheme gives it none."""
    for pin in category.get("items") or []:
        if isinstance(pin, dict) and _num(pin.get("weight")) is not None and _pinned_by(pin, item):
            return _num(pin["weight"])
    for rule in _option(category, "itemWeights", "item_weights") or []:
        match, weight = (rule.get("match"), rule.get("weight")) if isinstance(rule, dict) else rule
        if _matches(match, item.title):
            return _num(weight)
    return None


def _has_item_weights(category: dict) -> bool:
    return bool(_option(category, "itemWeights", "item_weights")) or any(
        isinstance(pin, dict) and _num(pin.get("weight")) is not None for pin in category.get("items") or []
    )


def _category_id(category: dict) -> str:
    return str(category.get("id") or re.sub(r"[^a-z0-9]+", "-", str(category.get("name") or "").lower()).strip("-"))


def _grade_category(category: dict, items: list[AssessmentItem], manual: set[str]) -> CategoryResult:
    # Excused or left out on Canvas also holds for the copy of that mark from another site.
    left_out = {_key(i.title) for i in items if i.source == "canvas" and (i.excused or i.omit_from_final)}
    graded = _without_duplicates(
        [
            i for i in items
            if _is_graded(i) and (i.source == "canvas" or i.id in manual or _key(i.title) not in left_out)
        ],
        manual, by_group=category.get("canvasGroupId") is not None,
    )
    if _has_item_weights(category):
        # Points become weight units, so the category percent is the weighted average of its items.
        marks = []
        for item in graded:
            weight = _item_weight(item, category)
            if weight and item.out_of:
                marks.append((item, (weight * item.score / item.out_of, weight)))
        graded, points = [item for item, _ in marks], [point for _, point in marks]
    else:
        points = [(item.score, item.out_of) for item in graded]

    drop = _drop_count(category)
    protected = {_canvas_id(i) for i in _option(category, "neverDrop", "never_drop") or []}
    never = frozenset(n for n, i in enumerate(graded) if i.source == "canvas" and _canvas_id(i.id) in protected)
    policy = "canvas" if category.get("dropSource") == "canvas" else "locked"
    dropped = apply_drop_lowest(points, drop, never, policy)
    kept = [n for n in range(len(graded)) if n not in dropped]
    earned = round(sum(points[n][0] for n in kept), 6)
    possible = round(sum(points[n][1] for n in kept), 6)
    return CategoryResult(
        id=_category_id(category), name=str(category.get("name") or ""), weight=_num(category.get("weight")) or 0.0,
        earned=earned, possible=possible, percent=round(earned / possible * 100, 2) if possible else None,
        counted=[graded[n].title for n in kept] if possible else [],  # bonus marks alone have no percentage
        drop_lowest=drop,
        dropped=[graded[n].title for n in sorted(dropped)], dropped_ids=[graded[n].id for n in sorted(dropped)],
    )


def _apply_manual_scores(
    items: list[AssessmentItem], scores: dict[str, Any], categories: list[dict]
) -> tuple[list[AssessmentItem], set[str], dict[str, float]]:
    """(items with manual scores applied, ids of those items, manual percent by category key).

    A score belongs to the items with that title, else to the category with that name, else to a
    new item that Canvas does not list.
    """
    out = list(items)
    manual: set[str] = set()
    by_category: dict[str, float] = {}
    names = {_key(c.get("name")) for c in categories}
    for title, value in scores.items():
        percent, key = _num(value), _key(title)
        if percent is None or not key:
            continue
        found = [n for n, item in enumerate(out) if _key(item.title) == key]
        if not found and key in names:
            by_category[key] = percent
            continue
        if not found:
            out.append(AssessmentItem(id=f"manual:{key}", title=str(title).strip(), source="manual"))
            found = [len(out) - 1]
        for n in found:
            out_of = out[n].out_of or 100.0
            out[n] = replace(
                out[n], score=round(percent * out_of / 100, 6), out_of=out_of,
                excused=False, omit_from_final=False, posted=True, missing=False,
            )
            manual.add(out[n].id)
    return out, manual, by_category


def _weighted_percent(results: list[CategoryResult], weights: list[float]) -> float | None:
    """Average over the graded categories, so ungraded ones neither help nor hurt."""
    graded = [(w, r.earned / r.possible) for w, r in zip(weights, results) if w > 0 and r.possible]
    total = sum(w for w, _ in graded)
    return sum(w * share for w, share in graded) / total * 100 if total else None


def _alt_weights(alt: dict, results: list[CategoryResult]) -> list[float]:
    """One weight per category; a category the scheme does not list counts 0%."""
    weights = {_key(name): _num(weight) or 0.0 for name, weight in (alt.get("weights") or {}).items()}
    return [weights.get(_key(r.name), 0.0) for r in results]


def grade_course(items: list[AssessmentItem], scheme: dict[str, Any]) -> CourseGrade:
    """The current grade under `scheme`, the best of them when it has `altSchemes`."""
    categories = [c for c in scheme.get("categories") or [] if isinstance(c, dict)]
    items, manual, category_scores = _apply_manual_scores(items, scheme.get("scores") or {}, categories)
    notes: list[str] = []

    assigned = [assign_category(item, categories) for item in items]
    # A copy from another site (or an "Adjusted" one) belongs where its original is.
    by_title: dict[str, dict] = {}
    for item, category in zip(items, assigned):
        if category is not None:
            by_title.setdefault(_base_title(item), category)
    assigned = [c if c is not None else by_title.get(_base_title(i)) for i, c in zip(items, assigned)]

    results: list[CategoryResult] = []
    for category in categories:
        result = _grade_category(category, [i for i, c in zip(items, assigned) if c is category], manual)
        percent = category_scores.get(_key(category.get("name")))
        if percent is not None:
            result.earned, result.possible, result.percent = percent, 100.0, round(percent, 2)
            result.counted, result.dropped, result.dropped_ids = [result.name], [], []
            notes.append(f"{result.name} uses the score you entered.")
        results.append(result)

    primary = [r.weight for r in results]
    percent = _weighted_percent(results, primary)
    label: str | None = None
    delta: float | None = None
    alts = [a for a in scheme.get("altSchemes") or [] if isinstance(a, dict) and a.get("weights")]
    if alts:
        labels = [str(a.get("label") or f"Alternate {n}") for n, a in enumerate(alts, 1)]
        # "Scheme B" needs a "Scheme A" next to it; any other name reads better next to "Primary".
        lettered = any(re.fullmatch(r"scheme [b-z]", name.strip(), re.IGNORECASE) for name in labels)
        label = "Scheme A" if lettered else "Primary"
        options = [(label, primary, percent)]
        for name, alt in zip(labels, alts):
            weights = _alt_weights(alt, results)
            options.append((name, weights, _weighted_percent(results, weights)))
        graded = [o for o in options if o[2] is not None]
        if graded:
            winner = graded[0]
            for option in graded[1:]:
                if option[2] > winner[2] + 1e-9:  # a tie stays with the earlier scheme
                    winner = option
            label, weights, percent = winner
            for result, weight in zip(results, weights):
                result.weight = weight
            others = [o[2] for o in graded if o is not winner]
            delta = round(percent - max(others), 2) if others else None
            if delta:
                notes.append(f"{label} gives the higher grade.")

    return CourseGrade(
        percent=round(percent, 2) if percent is not None else None,
        categories=results,
        dropped_ids=[i for r in results for i in r.dropped_ids],
        unmatched_ids=[item.id for item, c in zip(items, assigned) if c is None],
        active_scheme_label=label, alt_scheme_delta=delta, notes=notes,
        category_by_id={item.id: str(c.get("name") or "") for item, c in zip(items, assigned) if c is not None},
    )
