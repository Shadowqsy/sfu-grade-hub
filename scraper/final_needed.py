"""What average is needed on the rest of a course, for each letter grade.

Finishing at T% needs an average x on everything that is not graded yet:
    (earned + remaining * x) / total = T   ->   x = (T * total - earned) / remaining
"""
from __future__ import annotations

from typing import Any

from .common import _num

GPA_POINTS: dict[str, float] = {
    "A+": 4.33, "A": 4.0, "A-": 3.67, "B+": 3.33, "B": 3.0, "B-": 2.67,
    "C+": 2.33, "C": 2.0, "C-": 1.67, "D": 1.0, "F": 0.0,
}

# SFU has no official percent scale, so this is an estimate for courses that publish none.
DEFAULT_CUTOFFS: list[tuple[str, float]] = [
    ("A+", 90.0), ("A", 85.0), ("A-", 80.0), ("B+", 76.0), ("B", 72.0), ("B-", 68.0),
    ("C+", 64.0), ("C", 60.0), ("C-", 55.0), ("D", 50.0),
]
ESTIMATED_SOURCE = "estimated (no cutoffs in the syllabus)"
_EPS = 1e-9


def cutoffs_for(scheme: dict[str, Any] | None) -> tuple[list[tuple[str, float]], str]:
    """(letter, minimum percent) best first, and where they came from.

    `cutoffs` is {"source", "scale"} or only the scale; a scale row is [letter, min] or {"letter", "min"}.
    """
    raw = (scheme or {}).get("cutoffs")
    rows = raw.get("scale") if isinstance(raw, dict) else raw
    scale = []
    for row in rows if isinstance(rows, (list, tuple)) else []:
        if isinstance(row, dict):
            letter, minimum = row.get("letter"), _num(row.get("min"))
        elif isinstance(row, (list, tuple)) and len(row) == 2:
            letter, minimum = row[0], _num(row[1])
        else:
            continue
        if letter and minimum is not None:
            scale.append((str(letter), minimum))
    if not scale:
        return list(DEFAULT_CUTOFFS), ESTIMATED_SOURCE
    source = raw.get("source") if isinstance(raw, dict) else None
    return sorted(scale, key=lambda row: -row[1]), str(source or "syllabus")


def letter_for(score: float, scale: list[tuple[str, float]]) -> str:
    return next((letter for letter, minimum in scale if score >= minimum - _EPS), "F")


def compute(breakdown: dict[str, Any] | None, scheme: dict[str, Any] | None = None) -> dict[str, Any] | None:
    """The `Need` object of types.ts, plus the cutoff source. None when no weights are known.

    breakdown: {"categories": [{"name", "weight", "percent"}]}; percent is None until something is graded.
    """
    rows = [
        (str(c.get("name") or ""), _num(c.get("weight")) or 0.0, _num(c.get("percent")))
        for c in (breakdown or {}).get("categories") or [] if isinstance(c, dict)
    ]
    rows = [row for row in rows if row[1] > 0]
    total = sum(weight for _, weight, _ in rows)
    if total <= 0:
        return None
    graded_weight = sum(weight for _, weight, percent in rows if percent is not None)
    earned = sum(weight * percent / 100 for _, weight, percent in rows if percent is not None)
    left = [{"name": name, "weight": weight} for name, weight, percent in rows if percent is None]
    remaining = sum(row["weight"] for row in left)
    scale, source = cutoffs_for(scheme)
    out: dict[str, Any] = {
        "currentPercent": round(earned / graded_weight * 100, 2) if graded_weight else None,
        "gradedWeight": round(graded_weight, 2),
        "remainingWeight": round(remaining, 2),
        "totalWeight": round(total, 2),
        "remaining": left,
        "cutoffSource": source,
        "cutoffsEstimated": source == ESTIMATED_SOURCE,
    }
    floor = earned / total * 100  # 0% on the rest
    if not left:
        return {
            **out, "complete": True, "finalPercent": round(floor, 2), "finalLetter": letter_for(floor, scale),
            "targets": [],
        }
    ceiling = (earned + remaining) / total * 100  # 100% on the rest
    targets = []
    for letter, minimum in scale:
        needed = (minimum / 100 * total - earned) / remaining * 100
        status = "locked" if needed <= _EPS else "out_of_reach" if needed > 100 + _EPS else "possible"
        targets.append({"letter": letter, "minPercent": minimum, "neededPercent": round(needed, 1), "status": status})
    return {
        **out, "complete": False,
        "floorPercent": round(floor, 2), "floorLetter": letter_for(floor, scale),
        "ceilingPercent": round(ceiling, 2), "ceilingLetter": letter_for(ceiling, scale),
        "targets": targets,
    }
