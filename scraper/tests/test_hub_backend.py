"""Synthetic unit & integration tests for SFU Grade Hub backend (100% invented fixtures)."""

from __future__ import annotations

import builtins
import datetime as dt
import json
import os
import random
import socket
import sys
import tempfile
import threading
import time
import unittest
from fractions import Fraction
from itertools import combinations
from pathlib import Path
from unittest import mock

import requests

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scraper import common, courses, crowdmark, final_needed, grading, http_client, keepsafe, server, server_auth, server_settings, stats_sync, syllabus_parse, weights_engine  # noqa: E402


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class DropLowestAndBestOfTests(unittest.TestCase):
    def test_unequal_point_totals_optimal_drop(self) -> None:
        # 0/1, 0/100, 15/15 with drop 1 -> optimal drops 0/100 (index 1) -> 15/16 = 93.75%
        items = [(0.0, 1.0), (0.0, 100.0), (15.0, 15.0)]
        dropped = grading.apply_drop_lowest(items, 1)
        self.assertEqual(dropped, {1})

    def test_drop_lowest_matches_brute_force_random(self) -> None:
        rng = random.Random(42)
        for _ in range(300):
            m = rng.randint(2, 7)
            n = rng.randint(1, m)
            items = [(round(rng.uniform(0, p := rng.choice([1.0, 5.0, 10.0, 25.0, 100.0])), 2), p) for _ in range(m)]
            for policy in ("locked", "canvas"):
                got = grading.apply_drop_lowest(items, n, policy=policy)
                if m <= n:
                    if policy == "locked":
                        self.assertEqual(got, set())
                        continue
                    eff_n = m - 1
                else:
                    eff_n = n
                keep = m - eff_n
                best_ratio = max(
                    sum(Fraction(str(items[i][0])) for i in comb) / sum(Fraction(str(items[i][1])) for i in comb)
                    for comb in combinations(range(m), keep)
                )
                kept = [i for i in range(m) if i not in got]
                got_ratio = sum(Fraction(str(items[i][0])) for i in kept) / sum(Fraction(str(items[i][1])) for i in kept)
                self.assertEqual(got_ratio, best_ratio)

    def test_never_drop_and_bonus_zero_point_items(self) -> None:
        items = [(0.0, 10.0), (5.0, 10.0), (10.0, 10.0), (2.0, 0.0)]
        dropped = grading.apply_drop_lowest(items, 1, never=frozenset({0}))
        self.assertNotIn(0, dropped)
        self.assertEqual(dropped, {1})

    def test_grade_course_drop_lowest_and_best_of_dual_schemes(self) -> None:
        items = [
            grading.AssessmentItem(id="q1", title="Quiz 1", score=4.0, out_of=10.0),
            grading.AssessmentItem(id="q2", title="Quiz 2", score=9.0, out_of=10.0),
            grading.AssessmentItem(id="q3", title="Quiz 3", score=10.0, out_of=10.0),
            grading.AssessmentItem(id="mt", title="Midterm", score=60.0, out_of=100.0),
            grading.AssessmentItem(id="fin", title="Final Exam", score=95.0, out_of=100.0),
        ]
        scheme = {
            "categories": [
                {"name": "Quizzes", "weight": 20, "match": "^quiz", "dropLowest": 1},
                {"name": "Midterm", "weight": 40, "match": "^midterm", "dropLowest": 0},
                {"name": "Final Exam", "weight": 40, "match": "^final", "dropLowest": 0},
            ],
            "altSchemes": [
                {"label": "Scheme B", "weights": {"Quizzes": 20, "Midterm": 10, "Final Exam": 70}},
            ],
        }
        res = grading.grade_course(items, scheme)
        self.assertEqual(set(res.dropped_ids), {"q1"})
        q_cat = next(c for c in res.categories if c.name == "Quizzes")
        self.assertEqual(q_cat.percent, 95.0)  # (9 + 10) / 20
        self.assertEqual(q_cat.dropped, ["Quiz 1"])
        self.assertNotIn("Quiz 1", " ".join(q_cat.counted))
        # Scheme A = 0.2*95 + 0.4*60 + 0.4*95 = 81.0; Scheme B = 0.2*95 + 0.1*60 + 0.7*95 = 91.5
        self.assertEqual(res.percent, 91.5)
        self.assertEqual(res.active_scheme_label, "Scheme B")
        self.assertEqual(res.alt_scheme_delta, 10.5)


class CoursesAndAuthTests(unittest.TestCase):
    def test_dynamic_discovery_filters_non_courses_and_disambiguates_sections(self) -> None:
        raw_courses = [
            {
                "id": 90001,
                "name": "(Spring 2030) DEMO 100 D100 / DEMO 101 D200 Intro Computing",
                "term": {"name": "Spring 2030"},
                "sections": [{"name": "DEMO 101 D200"}],
                "apply_assignment_group_weights": True,
                "enrollments": [{"type": "student", "computed_current_score": 88.5}],
            },
            {
                "id": 90002,
                "name": "SFU Academic Integrity Tutorial",
                "term": {"name": "Spring 2030"},
                "sections": [],
            },
            {
                "id": 90003,
                "name": "TEST 201 D100 Linear Systems",
                "term": {"name": "Spring 2030"},
                "sections": [{"name": "TEST 201 D100"}],
            },
        ]

        class FakeClient:
            mode = "token"

            def get_all(self, path, params=None):
                return raw_courses

        with tempfile.TemporaryDirectory() as td, mock.patch.dict(os.environ, {"HUB_DATA_DIR": td}):
            specs, skipped = courses.discover_courses(FakeClient(), ignored={"test-201"})
        self.assertEqual(len(specs), 1)
        self.assertEqual(specs[0].code, "DEMO 101")
        self.assertEqual(specs[0].slug, "demo-101")
        self.assertEqual(specs[0].term_id, "2030-spring")
        self.assertEqual(len(skipped), 2)

    def test_token_client_never_imports_playwright_and_strips_auth_off_origin(self) -> None:
        real_import = builtins.__import__

        def guard(name, *a, **kw):
            if name.startswith("playwright"):
                raise AssertionError("Playwright must not be imported in token mode")
            return real_import(name, *a, **kw)

        with mock.patch.object(builtins, "__import__", side_effect=guard):
            client = http_client.TokenClient("synthetic-token-12345678901234567890")
            calls: list[tuple[str, dict]] = []

            class FakeResp:
                def __init__(self, status: int, headers: dict, content: bytes = b"ok"):
                    self.status_code = status
                    self.headers = headers
                    self.content = content

                def __enter__(self):
                    return self

                def __exit__(self, *exc):
                    return False

                def iter_content(self, chunk_size=65536):
                    yield self.content

            def fake_get(url, headers=None, allow_redirects=False, timeout=None, params=None, **kwargs):
                calls.append((url, dict(headers or {})))
                if "canvas.sfu.ca" in url:
                    return FakeResp(302, {"Location": "https://cdn.example.invalid/file.pdf"})
                return FakeResp(200, {"Content-Type": "application/pdf"}, b"%PDF-1.4")

            with mock.patch.object(client._session, "get", side_effect=fake_get):
                data = client.get_bytes("https://canvas.sfu.ca/files/1/download")
            self.assertEqual(data, b"%PDF-1.4")
            self.assertIn("Authorization", calls[0][1])
            self.assertNotIn("Authorization", calls[1][1])


class SyllabusAndCrowdmarkTests(unittest.TestCase):
    def test_shared_syllabus_table_disambiguation_and_drop_lowest(self) -> None:
        html = """
        <h2>Evaluation</h2>
        <table>
          <tr><th>Component</th><th>DEMO 100</th><th>DEMO 101</th></tr>
          <tr><td>Quizzes (best 8 of 10)</td><td>20%</td><td>10%</td></tr>
          <tr><td>Midterm</td><td>30%</td><td>35%</td></tr>
          <tr><td>Final Exam</td><td>50%</td><td>55%</td></tr>
        </table>
        """
        parsed = syllabus_parse.parse_segments(
            syllabus_parse.html_segments(html),
            code="DEMO 100",
            listings=("DEMO 100", "DEMO 101"),
        )
        cats = {c["name"]: c for c in parsed.categories}
        self.assertEqual(sum(c["weight"] for c in parsed.categories), 100)
        self.assertEqual(cats["Final Exam"]["weight"], 50)
        q = next(c for c in parsed.categories if "quiz" in c["name"].lower())
        self.assertEqual(q["weight"], 20)
        self.assertEqual(q["dropLowest"], 2)

    def test_crowdmark_exact_distribution_bins_and_bonus(self) -> None:
        dist = crowdmark.compute_distribution_stats([7.0, 8.0, 9.0, 10.0, 10.5], total_points=10.0)
        assert dist is not None
        self.assertEqual(dist["students"], 5)
        self.assertEqual(dist["high"], 105.0)
        self.assertEqual(dist["bins"][-1], {"pct": 105, "count": 1})
        standing = crowdmark.percentile_estimate(10.0, None, raw_scores=[7.0, 8.0, 9.0, 10.0, 10.5])
        self.assertEqual(standing, {"percentile": 80.0, "rank": 2, "students": 5, "tied": 1, "method": "exact", "top": False})


class ServerIntegrationTests(unittest.TestCase):
    def _seed_synthetic_term(self) -> None:
        spec = courses.CourseSpec(
            slug="demo-100", code="DEMO 100", title="Intro Computing", canvas_id=90001,
            accent_color="#CC0633", term_id="2030-spring", term_label="Spring 2030",
            sections=("d100",), listings=("DEMO 100",), weighted=False,
            grading_standard_id=None, canvas_current_score=85.0, syllabus_body=None,
        )
        courses.save_courses_cache([spec])
        common.save_json_atomic(common.schemes_file(), {
            "version": 2,
            "terms": {
                "2030-spring": {
                    "demo-100": {
                        "source": "canvas_syllabus",
                        "sourceLabel": "Canvas syllabus",
                        "lockedByUser": False,
                        "needsReview": [{"code": "sources_disagree", "message": "Check weights"}],
                        "categories": [
                            {"name": "Quizzes", "weight": 20, "match": "^quiz", "dropLowest": 1},
                            {"name": "Midterm", "weight": 30, "match": "^midterm", "dropLowest": 0},
                            {"name": "Final Exam", "weight": 50, "match": "^final", "dropLowest": 0},
                        ],
                        "cutoffs": None,
                        "hurdles": [{"label": "Exam pass", "categories": ["Midterm", "Final Exam"], "minPercent": 50, "failCapLetter": "F"}],
                        "altSchemes": [],
                        "scores": {},
                        "candidates": [],
                    }
                }
            },
        })
        raw = {
            "version": 2,
            "collected": {
                "2030-spring": {
                    "lastSyncAt": "2030-03-10T12:00:00-07:00",
                    "dataCollectedAt": "2030-03-10T12:00:00-07:00",
                    "warnings": [],
                }
            },
            "terms": {
                "2030-spring": {
                    "demo-100": {
                        "spec": {
                            "slug": "demo-100", "code": "DEMO 100", "title": "Intro Computing", "canvas_id": 90001,
                            "accent_color": "#CC0633", "term_id": "2030-spring", "term_label": "Spring 2030",
                            "sections": ["d100"], "listings": ["DEMO 100"], "weighted": False,
                            "grading_standard_id": None, "canvas_current_score": 85.0, "syllabus_body": None,
                        },
                        "canvas": [
                            {"id": "canvas:1", "title": "Quiz 1", "score": 4.0, "outOf": 10.0, "markedOn": "2030-02-01", "dueOn": "2030-02-01", "source": "canvas", "missing": False, "excused": False},
                            {"id": "canvas:2", "title": "Quiz 2", "score": 9.0, "outOf": 10.0, "markedOn": "2030-02-10", "dueOn": "2030-02-10", "source": "canvas", "missing": False, "excused": False},
                            {"id": "canvas:3", "title": "Midterm", "score": 80.0, "outOf": 100.0, "markedOn": "2030-02-20", "dueOn": "2030-02-20", "source": "canvas", "missing": False, "excused": False},
                        ],
                        "coursys": [],
                        "crowdmark": [],
                    }
                }
            },
        }
        common.save_json_atomic(common.raw_cache_file(), raw)
        stats_sync.write_site(raw, now=dt.datetime(2030, 3, 10, 12, 0, tzinfo=common.TZ))

    def test_full_http_lifecycle_guard_settings_done_deadlines_and_shutdown(self) -> None:
        with tempfile.TemporaryDirectory() as td, mock.patch.dict(os.environ, {"HUB_DATA_DIR": td}):
            port = _free_port()
            httpd = server.HubServer(port=port)
            t = threading.Thread(target=httpd.serve_forever, daemon=True)
            t.start()
            base = f"http://127.0.0.1:{port}"
            try:
                # Health + empty state JSON 404
                r_health = requests.get(f"{base}/api/health", timeout=5)
                self.assertEqual(r_health.status_code, 200)
                self.assertEqual(r_health.json()["app"], "sfu-grade-hub")
                r_empty = requests.get(f"{base}/data/index.json", timeout=5)
                self.assertEqual(r_empty.status_code, 404)
                self.assertIn("application/json", r_empty.headers.get("content-type", ""))

                # Strict local guard: foreign Origin & Sec-Fetch-Site rejected on /api, /data, /files (GET & POST)
                self.assertEqual(requests.post(f"{base}/api/done-deadlines", json={"termId": "2030-spring", "ids": ["a"]}, headers={"Origin": "https://evil.example"}).status_code, 403)
                self.assertEqual(requests.get(f"{base}/files/test.pdf", headers={"Origin": "https://evil.example"}).status_code, 403)
                self.assertEqual(requests.get(f"{base}/data/index.json", headers={"Sec-Fetch-Site": "cross-site"}).status_code, 403)
                self.assertEqual(requests.get(f"{base}/api/sync/stream", headers={"Sec-Fetch-Site": "cross-site"}).status_code, 403)
                self.assertEqual(requests.get(f"{base}/api/health", headers={"Sec-Fetch-Site": "same-site"}).status_code, 403)

                # HTML CSP sent on index.html, NOT on JSON API
                r_html = requests.get(f"{base}/", timeout=5)
                if r_html.status_code == 200:
                    csp = r_html.headers.get("Content-Security-Policy", "")
                    self.assertIn("default-src 'self'", csp)
                    self.assertIn("object-src 'none'", csp)
                self.assertNotIn("Content-Security-Policy", r_health.headers)

                # Done deadlines persistence
                p_done = requests.post(f"{base}/api/done-deadlines", json={"termId": "2030-spring", "ids": ["d1", "d2", "d1"]}, headers={"Origin": base})
                self.assertEqual(p_done.status_code, 200)
                self.assertEqual(p_done.json()["ids"], ["d1", "d2"])
                g_done = requests.get(f"{base}/api/done-deadlines?termId=2030-spring")
                self.assertEqual(g_done.json(), {"termId": "2030-spring", "ids": ["d1", "d2"], "exists": True})

                # Seed synthetic term -> test CourseSettings GET/POST with bonus score 105% + category rename cascade + hidden/unhide
                self._seed_synthetic_term()
                g_set = requests.get(f"{base}/api/course-settings/demo-100?termId=2030-spring")
                self.assertEqual(g_set.status_code, 200)
                st = g_set.json()
                rev = st["revision"]

                # Stale revision -> 409
                self.assertEqual(
                    requests.post(f"{base}/api/course-settings/demo-100?termId=2030-spring", json={"revision": "wrong", "credits": 4}, headers={"Origin": base}).status_code,
                    409,
                )

                # Save with rename (Midterm -> Exam 1), bonus score 105%, altScheme, markReviewed
                patch = {
                    "revision": rev,
                    "credits": 4,
                    "scores": {"Quiz 2": 105},
                    "markReviewed": True,
                    "categories": [
                        {"originalName": "Quizzes", "name": "Quizzes", "weight": 20, "match": "^quiz", "dropLowest": 1},
                        {"originalName": "Midterm", "name": "Exam 1", "weight": 30, "match": "^midterm", "dropLowest": 0},
                        {"originalName": "Final Exam", "name": "Final Exam", "weight": 50, "match": "^final", "dropLowest": 0},
                    ],
                    "altSchemes": [{"label": "Scheme B", "weights": {"Quizzes": 20, "Exam 1": 10, "Final Exam": 70}}],
                }
                p_set = requests.post(f"{base}/api/course-settings/demo-100?termId=2030-spring", json=patch, headers={"Origin": base})
                self.assertEqual(p_set.status_code, 200, p_set.text)
                body = p_set.json()
                self.assertEqual(body["settings"]["hurdles"][0]["categories"], ["Exam 1", "Final Exam"])
                self.assertEqual(body["settings"]["needsReview"], [])
                self.assertTrue(body["settings"]["lockedByUser"])

                # Hide & Unhide
                p_hide = requests.post(f"{base}/api/course-settings/demo-100?termId=2030-spring", json={"revision": body["settings"]["revision"], "hidden": True}, headers={"Origin": base})
                self.assertEqual(p_hide.status_code, 200)
                self.assertIsNone(p_hide.json()["course"])
                p_unhide = requests.post(f"{base}/api/course-settings/demo-100/unhide?termId=2030-spring", json={}, headers={"Origin": base})
                self.assertEqual(p_unhide.status_code, 200)
                self.assertIsNotNone(p_unhide.json()["course"])

                # Shutdown endpoint stops server cleanly
                r_shut = requests.post(f"{base}/api/shutdown", json={}, headers={"Origin": base})
                self.assertEqual(r_shut.status_code, 200)
                t.join(timeout=5)
                self.assertFalse(t.is_alive())
            finally:
                httpd.server_close()


class SecurityAndPerfHardeningTests(unittest.TestCase):
    def test_long_syllabus_line_does_not_backtrack(self) -> None:
        t0 = time.monotonic()
        parsed = syllabus_parse.parse_segments([syllabus_parse.Segment(lines=["A " * 30_000])], code="DEMO 100")
        elapsed = time.monotonic() - t0
        self.assertLess(elapsed, 1.0, f"Long syllabus line took {elapsed:.2f}s")
        self.assertEqual(parsed.categories, [])

    def test_nested_quantifier_matcher_rejected_and_normal_accepted(self) -> None:
        self.assertIsNotNone(server_settings.match_error(r"(\w+\s?)+$"))
        self.assertIsNotNone(server_settings.match_error(r"(a+)+"))
        self.assertIsNone(server_settings.match_error(r"^(lab|quiz)\s?\d+(\.\d+)?$"))

    def test_stream_cap_raises_503_above_max_streams(self) -> None:
        runner = server.SyncRunner()
        queues = []
        try:
            for _ in range(server.MAX_STREAMS):
                q, _ = runner.subscribe()
                queues.append(q)
            with self.assertRaises(server.ApiError) as ctx:
                runner.subscribe()
            self.assertEqual(ctx.exception.status, 503)
        finally:
            for q in queues:
                runner.unsubscribe(q)

    def test_crowdmark_origin_and_lti_host_validation(self) -> None:
        class FakeClient:
            def get_all(self, path, params=None):
                return [{
                    "items": [
                        {"title": "Crowdmark Exam 1", "html_url": "https://canvas.sfu.ca/courses/90001/modules/items/1"},
                        {"title": "Crowdmark Evil", "html_url": "https://evil.example/courses/90001/modules/items/2"},
                    ]
                }]

        urls = crowdmark.launch_urls(FakeClient(), [90001])  # type: ignore[arg-type]
        self.assertEqual(urls, ["https://canvas.sfu.ca/courses/90001/modules/items/1"])
        self.assertTrue(crowdmark._is_crowdmark_lti_url("https://app.crowdmark.com/lti"))
        self.assertTrue(crowdmark._is_crowdmark_lti_url("https://crowdmark.com/lti"))
        self.assertFalse(crowdmark._is_crowdmark_lti_url("https://evil.example/crowdmark.com/lti"))
        self.assertFalse(crowdmark._is_crowdmark_lti_url("http://app.crowdmark.com/lti"))

    def test_keepsafe_entry_path_blocks_traversal(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            outside = root.parent / "outside-probe.pdf"
            outside.write_bytes(b"%PDF-1.4")
            try:
                self.assertIsNone(keepsafe.entry_path({"path": "../outside-probe.pdf"}, root))
            finally:
                outside.unlink(missing_ok=True)

    def test_apply_drop_lowest_cache_accepts_set_and_isolates_mutations(self) -> None:
        items = [(0.0, 1.0), (0.0, 100.0), (15.0, 15.0)]
        first = grading.apply_drop_lowest(items, 1, never={0})
        self.assertEqual(first, {1})
        first.add(999)
        second = grading.apply_drop_lowest(items, 1, never={0})
        self.assertEqual(second, {1})


if __name__ == "__main__":
    unittest.main()
