"""Marks, due dates and class statistics from CourSys. Needs the SFU browser sign-in."""
from __future__ import annotations

import datetime as dt
import re
from typing import Any

from .browser_session import CaptchaError, is_login_url, open_page
from .common import HEALTH, TZ, _when, emit_event
from .courses import CourseSpec

HOME = "https://coursys.sfu.ca/"
RECHECK_DAYS = 7  # class statistics of an activity rarely change

Json = dict[str, Any]


class CourSysLoginRequired(Exception):
    """CourSys did not accept the saved sign-in."""


# ---------------------------------------------------------------- reading tables

_NUMBER = r"\d+(?:\.\d+)?"
_MARK_RE = re.compile(rf"\s*({_NUMBER})\s*/\s*({_NUMBER})\s*(?:\([^)]*\))?\s*")
_NO_MARK_RE = re.compile(rf"\s*(?:[-–—]+|not\s+graded|n/a)?\s*/\s*({_NUMBER})\s*", re.I)
_WEIGHT_TAG_RE = re.compile(rf"\s*\({_NUMBER}%\)")
_ADJUSTED_RE = re.compile(r"^(.*?)\s*-\s*adjusted\b", re.I)
_MONTHS = {m: n for n, m in enumerate("jan feb mar apr may jun jul aug sep oct nov dec".split(), 1)}
_DUE_RE = re.compile(
    r"\b([A-Z][a-z]{2})[a-z]*\.?\s+(\d{1,2}),\s+(\d{4})(?:,?\s+(?:at\s+)?(?:(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?|(noon|midnight)))?", re.I)


def parse_due(text: str) -> str | None:
    """"Sept. 20, 2030, 11:59 p.m." -> an ISO time in Vancouver. Without a time, the end of that day."""
    m = _DUE_RE.search(text or "")
    if not m or m[1].lower() not in _MONTHS:
        return None
    hour, minute = 23, 59
    if m[7]:
        hour, minute = (12, 0) if m[7].lower() == "noon" else (0, 0)
    elif m[4]:
        hour, minute = int(m[4]) % 12 + (12 if m[6].lower() == "p" else 0), int(m[5] or 0)
    try:
        return dt.datetime(int(m[3]), _MONTHS[m[1].lower()], int(m[2]), hour, minute, tzinfo=TZ).isoformat()
    except ValueError:
        return None


def parse_activities(rows: list[Json]) -> list[Json]:
    """Activities from table rows ({"cells": [...], "href": "..."}) of a course page.

    "Quiz 4 - Adjusted" is the official mark, so the plain "Quiz 4" row is left out.
    """
    found: dict[str, Json] = {}
    for row in rows:
        cells = [" ".join(str(c or "").split()) for c in row.get("cells") or []]
        if len(cells) < 2 or not cells[0]:
            continue
        marks = [m for cell in cells[1:] if (m := _MARK_RE.fullmatch(cell)) and float(m[2]) > 0]
        blanks = [m for cell in cells[1:] if (m := _NO_MARK_RE.fullmatch(cell))]
        due = next((d for cell in cells[1:] if (d := parse_due(cell))), None)
        if not marks and not blanks and not due:
            continue
        title = " ".join(_WEIGHT_TAG_RE.sub("", cells[0]).split())
        href = str(row.get("href") or "")
        name = href.rstrip("/").rsplit("/", 1)[-1] or re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")
        found.setdefault(title.lower(), {
            "id": f"coursys:{name}", "title": title,
            "score": float(marks[0][1]) if marks else None,
            "outOf": float(marks[0][2]) if marks else float(blanks[0][1]) if blanks else None,
            "dueAt": due, "url": href or None,
        })
    adjusted = {m[1].strip().lower() for title, item in found.items() if item["score"] is not None and (m := _ADJUSTED_RE.match(title))}
    return [
        item for title, item in found.items()
        if _ADJUSTED_RE.match(title) or not any(re.match(rf"{re.escape(base)}(?!\w)", title) for base in adjusted)
    ]


_STATS = {
    "mean": r"Mean Grade", "median": r"Median Grade", "stdDev": r"Standard Deviation",
    "low": r"Minimum Grade", "high": r"Maximum Grade",
}


def parse_stats(text: str) -> dict[str, float] | None:
    """Class statistics of an activity page, in points."""
    out = {key: float(m[1]) for key, name in _STATS.items() if (m := re.search(rf"{name}\s*:?\s*({_NUMBER})", text or ""))}
    return out if "mean" in out else None


# ---------------------------------------------------------------- reading the site

_ROWS_JS = """trs => trs.map(tr => ({
  cells: Array.from(tr.cells).map(td => td.innerText),
  href: (tr.querySelector('td a[href]') || {}).href || ''}))"""


def offering_url(links: list[str], spec: CourseSpec) -> str | None:
    """The course's page among the links of the home page, e.g. https://coursys.sfu.ca/2030sp-demo-100-d1/."""
    year, _, season = spec.term_id.partition("-")
    term = f"{year}{ {'spring': 'sp', 'summer': 'su', 'fall': 'fa'}.get(season, '') }"
    codes = "|".join(re.escape(c.lower().replace(" ", "-")) for c in dict.fromkeys((spec.code, *spec.listings)))
    pattern = re.compile(rf"https://coursys\.sfu\.ca/{re.escape(term)}-(?:{codes})-([a-z0-9]+)/?", re.I)
    found = sorted({m[0].rstrip("/") + "/": m[1].lower() for link in links if (m := pattern.fullmatch(link))}.items())
    # "d1" in CourSys is every section from d100 to d199.
    mine = [url for url, section in found if any(s.startswith(section) for s in spec.sections)]
    return mine[0] if mine else found[0][0] if found else None


def _goto(page: Any, url: str) -> None:
    open_page(page, url)
    if is_login_url(page.url):
        raise CourSysLoginRequired


def collect_coursys(
    context: Any | None, specs: list[CourseSpec], stats_cache: Json, now: dt.datetime
) -> dict[str, list[Json]]:
    """Activities by "termId/slug", in one visit per course. `context` is None in token mode.

    Class statistics are read once a mark is out, then kept in `stats_cache` for a week.
    Raises CourSysLoginRequired.
    """
    if context is None:
        emit_event("auth", source="coursys", authState="skipped")
        return {}
    out: dict[str, list[Json]] = {}
    page = context.new_page()
    try:
        _goto(page, HOME)
        links = page.eval_on_selector_all("a[href]", "els => els.map(e => e.href)")
        for spec in specs:
            url = offering_url(links, spec)
            if not url:
                continue
            try:
                _goto(page, url)
                items = parse_activities(page.eval_on_selector_all("table tr", _ROWS_JS))
                for item in items:
                    _add_stats(page, item, url, stats_cache, spec, now)
            except (CourSysLoginRequired, CaptchaError):
                raise
            except Exception as e:
                HEALTH.warn("coursys", f"{spec.code} could not be read ({type(e).__name__}).", spec.slug)
                continue
            out[f"{spec.term_id}/{spec.slug}"] = items
            emit_event("item", stage="coursys", source="coursys", label=spec.code, count=len(items), unit="activity")
    finally:
        page.close()
    return out


def _add_stats(page: Any, item: Json, course_url: str, cache: Json, spec: CourseSpec, now: dt.datetime) -> None:
    url = item["url"]
    if item["score"] is None or not url or not url.startswith(course_url):
        return
    saved = cache.get(url) if isinstance(cache.get(url), dict) else {}
    checked = _when(saved.get("checkedAt"))
    if checked is None or now - checked > dt.timedelta(days=RECHECK_DAYS):
        try:
            _goto(page, url)
            saved = {"stats": parse_stats(page.inner_text("body")) or saved.get("stats"), "checkedAt": now.isoformat()}
            cache[url] = saved
        except (CourSysLoginRequired, CaptchaError):
            raise
        except Exception as e:
            HEALTH.warn("coursys", f"Class statistics of {item['title']} could not be read ({type(e).__name__}).", spec.slug)
    if saved.get("stats"):
        item["class"] = saved["stats"]
