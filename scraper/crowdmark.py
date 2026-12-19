"""Marks and class score distributions from Crowdmark. Needs the SFU browser sign-in.

Every student's score is needed for an exact rank. Those lists stay in cache/crowdmark_class_stats.json
and are never written to the dashboard's files.
"""
from __future__ import annotations

import datetime as dt
import json
import math
import re
import urllib.parse
from typing import Any, Iterable

from .common import CANVAS_BASE_URL, HEALTH, TZ, _date, _num, _when, cache_dir, emit_event, load_json, save_json_atomic
from .courses import CourseSpec, _season, term_of
from .http_client import MAX_JSON_BYTES, CanvasClient, _origin, is_same_origin
from .syllabus_parse import course_codes

API = "https://app.crowdmark.com/api/v2/student"
RESULTS_API = "https://app.crowdmark.com/api/v1/student/results"  # only v1 has the class scores
SIGN_IN = "https://app.crowdmark.com/sign-in"
HEADERS = {"Accept": "application/vnd.api+json, application/json"}
RECHECK_DAYS = 7  # for assessments whose instructor hides the distribution
MAX_PAGES = 50

Json = dict[str, Any]


class CrowdmarkLoginRequired(Exception):
    """Crowdmark did not accept the saved sign-in, and Canvas could not renew it."""


def class_stats_path():
    return cache_dir() / "crowdmark_class_stats.json"


def load_class_stats() -> Json:
    return load_json(class_stats_path(), {})


def save_class_stats(stats: Json) -> None:
    save_json_atomic(class_stats_path(), stats, mode=0o600)


# ---------------------------------------------------------------- statistics


def _percentile(ordered: list[float], share: float) -> float:
    """Linear interpolation between ranks."""
    position = share * (len(ordered) - 1)
    low, high = math.floor(position), math.ceil(position)
    return ordered[low] + (ordered[high] - ordered[low]) * (position - low)


def compute_distribution_stats(scores: Iterable[Any], total_points: float | None = None) -> Json | None:
    """Statistics of every student's score, all in percent, with a histogram of 5%-wide bins.

    `scores` are points out of `total_points`, or already percents without it. The `scores` in the result
    are for the local cache only.
    """
    if total_points is not None and total_points <= 0:
        return None
    values = [v for s in scores if (v := _num(s)) is not None]
    if not values:
        return None
    percents = sorted(v / total_points * 100 if total_points is not None else v for v in values)
    n = len(percents)
    mean = math.fsum(percents) / n
    counts: dict[int, int] = {}
    for p in percents:
        # Rounded first: exactly 70% must not land in the 65 bin through floating-point error.
        start = max(0, math.floor(round(p, 6) / 5) * 5)
        counts[start] = counts.get(start, 0) + 1
    return {
        "students": n, "mean": round(mean, 2), "median": round(_percentile(percents, 0.5), 2),
        "stdDev": round(math.sqrt(math.fsum((p - mean) ** 2 for p in percents) / n), 2),
        "low": round(percents[0], 2), "high": round(percents[-1], 2),
        "lowerQ": round(_percentile(percents, 0.25), 2), "upperQ": round(_percentile(percents, 0.75), 2),
        "scores": [round(p, 4) for p in percents],
        "bins": [{"pct": b, "count": counts.get(b, 0)} for b in range(min(counts), max(100, *counts) + 5, 5)],
    }


def percentile_estimate(score: float | None, stats: Json | None, raw_scores: list[float] | None = None) -> Json | None:
    """`Standing` of types.ts: the share of the class at or below this mark.

    Exact with every student's score (in the same points as `score`), else estimated from the quartiles,
    else from mean and standard deviation. None when there is too little to go on.
    """
    if score is None:
        return None
    if raw_scores:
        n, tolerance = len(raw_scores), 1e-6
        above = sum(x > score + tolerance for x in raw_scores)
        return {
            "percentile": round((n - above) / n * 100, 1), "method": "exact", "top": above == 0, "rank": above + 1,
            "students": n, "tied": sum(abs(x - score) <= tolerance for x in raw_scores),
        }
    if not stats:
        return None
    points = [stats.get(k) for k in ("low", "lowerQ", "median", "upperQ", "high")]
    if all(p is not None for p in points):
        if score >= points[4]:
            return {"percentile": 100.0, "method": "quartiles", "top": True}
        if score < points[0]:
            return {"percentile": 0.0, "method": "quartiles", "top": False}
        n = max(k for k, p in enumerate(points) if p <= score)  # on a tie, the highest quartile reached
        low, high = points[n], points[n + 1]
        return {"percentile": round(25 * (n + (score - low) / (high - low)), 1), "method": "quartiles", "top": False}
    mean, deviation = stats.get("mean"), stats.get("stdDev")
    if mean is None or not deviation:
        return None
    z = (score - mean) / deviation
    percentile = 50 * (1 + math.erf(z / math.sqrt(2)))
    return {
        "percentile": round(min(max(percentile, 0.5), 99.5), 1), "method": "bell curve", "z": round(z, 2),
        "top": stats.get("high") is not None and score >= stats["high"],
    }


def parse_results(payload: Any) -> tuple[Json | None, bool]:
    """(distribution, whether the instructor shows it) from a results answer."""
    for row in (payload.get("included") if isinstance(payload, dict) else None) or []:
        if isinstance(row, dict) and row.get("type") == "exam-masters":
            found = row.get("attributes") or {}
            results, total = found.get("results"), _num(found.get("total-points"))
            if found.get("include-results") and isinstance(results, list) and total:
                return compute_distribution_stats(results, total), True
    return None, False


# ---------------------------------------------------------------- requests


def get_json(context: Any, url: str) -> Json | None:
    response = context.request.get(url, headers=HEADERS)
    try:
        if response.status != 200:
            return None
        headers = {k.lower(): v for k, v in (response.headers or {}).items()}
        length = headers.get("content-length", "").strip()
        if length.isdigit() and int(length) > MAX_JSON_BYTES:
            HEALTH.warn("crowdmark", f"Crowdmark sent an answer that was too large for {urllib.parse.urlsplit(url).path}.")
            return None
        raw = response.body()
        if len(raw) > MAX_JSON_BYTES:
            HEALTH.warn("crowdmark", f"Crowdmark sent an answer that was too large for {urllib.parse.urlsplit(url).path}.")
            return None
        data = json.loads(raw.decode("utf-8", errors="replace"))
    except ValueError:
        data = None
    finally:
        response.dispose()
    return data if isinstance(data, dict) else None


def _all_pages(context: Any, path: str) -> tuple[list[Json], dict[str, Json]] | None:
    """(rows, exam masters by id) of every page; None when one fails."""
    rows: list[Json] = []
    masters: dict[str, Json] = {}
    for number in range(1, MAX_PAGES + 1):
        page = get_json(context, f"{API}/{path}{'&' if '?' in path else '?'}page%5Bnumber%5D={number}")
        if page is None:
            return None
        rows += [r for r in page.get("data") or [] if isinstance(r, dict)]
        masters |= {
            str(x["id"]): x for x in page.get("included") or []
            if isinstance(x, dict) and x.get("type") == "exam-masters" and x.get("id") is not None
        }
        if not ((page.get("meta") or {}).get("pagination") or {}).get("next-page"):
            break
    return rows, masters


def list_courses(context: Any) -> list[Json] | None:
    found = _all_pages(context, "courses")
    return None if found is None else [c for c in found[0] if c.get("id") is not None]


def list_assessments(context: Any, course_id: str) -> tuple[list[Json], dict[str, Json]] | None:
    return _all_pages(context, f"assignments?filter%5Bcourse%5D={urllib.parse.quote(course_id, safe='')}")


def crowdmark_ok(context: Any) -> bool:
    """Whether Crowdmark accepts the sign-in. False also when it cannot be reached."""
    try:
        response = context.request.get(f"{API}/courses", headers=HEADERS, timeout=10000)
        try:
            return response.status == 200
        finally:
            response.dispose()
    except Exception:
        return False


def launch_urls(client: CanvasClient, canvas_ids: Iterable[int]) -> list[str]:
    """Canvas module links that open Crowdmark, which signs the student in there."""
    urls: list[str] = []
    for canvas_id in canvas_ids:
        for module in client.get_all(f"/api/v1/courses/{canvas_id}/modules", {"include[]": "items", "per_page": 100}) or []:
            for item in (module.get("items") if isinstance(module, dict) else None) or []:
                if not isinstance(item, dict):
                    continue
                html_url = item.get("html_url")
                if (
                    isinstance(html_url, str)
                    and is_same_origin(html_url, CANVAS_BASE_URL)
                    and "crowdmark" in json.dumps(item).lower()
                ):
                    urls.append(html_url)
    return urls


_FORM = "form[action*='crowdmark.com/lti']"


def _is_crowdmark_lti_url(action: Any) -> bool:
    if not isinstance(action, str):
        return False
    origin = _origin(action)
    if origin is None or origin[0] != "https":
        return False
    host = origin[1]
    return host == "crowdmark.com" or host.endswith(".crowdmark.com")


def launch_from_canvas(context: Any, url: str, wait_ms: int = 6000) -> bool:
    """Open one Canvas link to Crowdmark and wait until Crowdmark accepts the sign-in."""
    if not is_same_origin(url, CANVAS_BASE_URL):
        return False
    before = list(context.pages)
    page = context.new_page()
    try:
        page.goto(url, wait_until="domcontentloaded")
        page.wait_for_timeout(1500)
        for frame in page.frames:
            if frame.locator(_FORM).count():
                action = frame.evaluate(f'document.querySelector("{_FORM}")?.action || ""')
                if _is_crowdmark_lti_url(action):
                    frame.evaluate(f'document.querySelector("{_FORM}").submit()')
                    break
        for _ in range(max(1, wait_ms // 1000)):
            if crowdmark_ok(context):
                return True
            page.wait_for_timeout(1000)
        return False
    except Exception:
        return False
    finally:
        for opened in [p for p in context.pages if p not in before]:
            try:
                opened.close()
            except Exception:
                pass


def ensure_session(context: Any, urls: Iterable[str]) -> bool:
    """Sign in to Crowdmark through Canvas when needed."""
    return crowdmark_ok(context) or any(launch_from_canvas(context, url) for url in list(urls)[:4])


# ---------------------------------------------------------------- courses and marks


def assessment_dates(rows: list[Json], masters: dict[str, Json]) -> list[dt.datetime]:
    values = [(a.get("attributes") or {}).get(k) for a in rows for k in ("due", "marks-sent-at", "submitted-at")]
    values += [(m.get("attributes") or {}).get("due") for m in masters.values()]
    return sorted(d for v in values if (d := _when(v)))


def course_term(name: str, dates: list[dt.datetime]) -> str | None:
    """"2030-spring" from the course's name, else from its assessments."""
    if re.search(r"\b(?:spring|summer|fall)\b", name, re.I) and re.search(r"\b20\d\d\b", name):
        return term_of({"term": {"name": name}})[0]
    return _season(dates[len(dates) // 2].astimezone(TZ).date())[0] if dates else None


def match_course(name: str, term_id: str | None, specs: list[CourseSpec]) -> CourseSpec | None:
    """The student's course a Crowdmark course belongs to. An undated one fits the only course with its code."""
    codes = course_codes(name.upper())
    found = [s for s in specs if s.code in codes] or [s for s in specs if set(s.listings) & set(codes)]
    if term_id is None:
        return found[0] if len(found) == 1 else None
    return next((s for s in found if s.term_id == term_id), None)


def master_of(row: Json, masters: dict[str, Json]) -> tuple[str, Json]:
    """(exam master id, its attributes)"""
    linked = ((row.get("relationships") or {}).get("exam-master") or {}).get("data") or {}
    master_id = str(linked.get("id") or "")
    return master_id, (masters.get(master_id) or {}).get("attributes") or {}


def parse_assessment(row: Json, masters: dict[str, Json]) -> Json | None:
    """One assessment. `score` stays None until the marks are released."""
    found = row.get("attributes") or {}
    master_id, master = master_of(row, masters)
    title = " ".join(str(master.get("title") or "").split())
    if not title or row.get("id") is None:
        return None
    out_of, share = _num(master.get("total-points")) or 100.0, _num(found.get("normalized-points"))
    released = bool(found.get("marks-sent-at")) and share is not None
    uuid = str(found.get("score-uuid") or "") or None
    page = f"score/{uuid}" if released and uuid else f"student/assessments/{urllib.parse.quote(master_id, safe='')}"
    due = _when(found.get("due") or master.get("due"))
    return {
        "id": f"crowdmark:{row['id']}", "title": title,
        "score": round(share * out_of, 2) if released else None, "outOf": out_of,
        "markedOn": _date(found.get("marks-sent-at")) if released else None,
        "dueAt": due.isoformat() if due else None,
        "submitted": bool(found.get("submitted-at")), "inPerson": str(master.get("type") or "").lower() == "administered",
        "scoreUuid": uuid if released else None, "url": f"https://app.crowdmark.com/{page}",
    }


def _needs_stats(saved: Any, now: dt.datetime) -> bool:
    if not isinstance(saved, dict):
        return True
    if saved.get("stats"):
        return False
    checked = _when(saved.get("checkedAt"))
    return checked is None or now - checked > dt.timedelta(days=RECHECK_DAYS)


def collect_crowdmark(
    context: Any, specs: list[CourseSpec], stats_cache: Json, now: dt.datetime, urls: Iterable[str] = ()
) -> dict[str, list[Json]]:
    """Assessments by "termId/slug". New class distributions are added to `stats_cache`.

    Raises CrowdmarkLoginRequired, or ConnectionError when the course list cannot be read.
    """
    if not ensure_session(context, urls):
        raise CrowdmarkLoginRequired
    courses = list_courses(context)
    if courses is None:
        raise ConnectionError("Crowdmark did not list the courses")
    out: dict[str, list[Json]] = {}
    codes = {code for s in specs for code in (s.code, *s.listings)}
    for course in courses:
        name = str((course.get("attributes") or {}).get("name") or "")
        if not codes & set(course_codes(name.upper())):
            continue
        listed = list_assessments(context, str(course["id"]))
        if listed is None:
            HEALTH.warn("crowdmark", f"The assessments of {name} could not be read.")
            continue
        spec = match_course(name, course_term(name, assessment_dates(*listed)), specs)
        if spec is None:
            continue
        items = [item for row in listed[0] if (item := parse_assessment(row, listed[1]))]
        for item in items:
            uuid = item["scoreUuid"]
            if not uuid or not _needs_stats(stats_cache.get(uuid), now):
                continue
            try:
                payload = get_json(context, f"{RESULTS_API}/{urllib.parse.quote(uuid, safe='')}")
            except Exception as e:
                HEALTH.warn("crowdmark", f"The class scores of {item['title']} could not be read ({type(e).__name__}).", spec.slug)
                continue
            if payload is not None:
                stats_cache[uuid] = {"stats": parse_results(payload)[0], "checkedAt": now.isoformat()}
        key = f"{spec.term_id}/{spec.slug}"
        out.setdefault(key, []).extend(items)  # Crowdmark can split a course into several
        emit_event("item", stage="crowdmark", source="crowdmark", label=spec.code, count=len(out[key]), unit="assessment")
    return out
