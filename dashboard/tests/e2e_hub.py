"""Playwright E2E suite for SFU Grade Hub against the real Python local server (100% synthetic data)."""

from __future__ import annotations

import datetime as dt
import os
import socket
import sys
import tempfile
import threading
from pathlib import Path
from playwright.sync_api import sync_playwright

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scraper import common, courses, server, stats_sync  # noqa: E402


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _seed_synthetic_data() -> None:
    specs = [
        courses.CourseSpec(
            slug="demo-100", code="DEMO 100", title="Intro Computing", canvas_id=90001,
            accent_color="#CC0633", term_id="2030-spring", term_label="Spring 2030",
            sections=("d100",), listings=("DEMO 100",), weighted=False,
            grading_standard_id=None, canvas_current_score=88.0, syllabus_body=None,
        ),
        courses.CourseSpec(
            slug="test-201", code="TEST 201", title="Applied Modeling", canvas_id=90002,
            accent_color="#2563eb", term_id="2030-spring", term_label="Spring 2030",
            sections=("d100",), listings=("TEST 201",), weighted=False,
            grading_standard_id=None, canvas_current_score=82.5, syllabus_body=None,
        ),
    ]
    courses.save_courses_cache(specs)
    common.save_json_atomic(common.schemes_file(), {
        "version": 2,
        "terms": {
            "2030-spring": {
                "demo-100": {
                    "source": "canvas_syllabus",
                    "sourceLabel": "Canvas syllabus",
                    "lockedByUser": False,
                    "needsReview": [{"code": "sources_disagree", "message": "Syllabus and outline differ on Final Exam weight"}],
                    "categories": [
                        {"name": "Quizzes", "weight": 20, "match": "^quiz", "dropLowest": 1},
                        {"name": "Midterm", "weight": 40, "match": "^midterm", "dropLowest": 0},
                        {"name": "Final Exam", "weight": 40, "match": "^final", "dropLowest": 0},
                    ],
                    "altSchemes": [
                        {"label": "Scheme B", "weights": {"Quizzes": 20, "Midterm": 10, "Final Exam": 70}},
                    ],
                    "cutoffs": None,
                    "hurdles": [],
                    "scores": {},
                    "candidates": [
                        {
                            "id": "canvas-syllabus", "label": "Canvas syllabus", "kind": "canvas_syllabus",
                            "weightTotal": 100, "cutoffs": None, "hurdles": [], "credits": 3,
                            "categories": [
                                {"name": "Quizzes", "weight": 20, "match": "^quiz", "dropLowest": 1},
                                {"name": "Midterm", "weight": 40, "match": "^midterm", "dropLowest": 0},
                                {"name": "Final Exam", "weight": 40, "match": "^final", "dropLowest": 0},
                            ],
                        },
                        {
                            "id": "sfu-outline", "label": "SFU course outline", "kind": "sfu_outline",
                            "weightTotal": 100, "cutoffs": None, "hurdles": [], "credits": 3,
                            "categories": [
                                {"name": "Quizzes", "weight": 15, "match": "^quiz", "dropLowest": 0},
                                {"name": "Midterm", "weight": 35, "match": "^midterm", "dropLowest": 0},
                                {"name": "Final Exam", "weight": 50, "match": "^final", "dropLowest": 0},
                            ],
                        },
                    ],
                },
                "test-201": {
                    "source": None, "sourceLabel": None, "lockedByUser": False,
                    "needsReview": [{"code": "no_weights", "message": "No syllabus weights found"}],
                    "categories": [], "altSchemes": [], "cutoffs": None, "hurdles": [], "scores": {}, "candidates": [],
                },
            }
        },
    })
    from dataclasses import asdict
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
                    "spec": {**asdict(specs[0]), "sections": list(specs[0].sections), "listings": list(specs[0].listings)},
                    "canvas": [
                        {"id": "canvas:1", "title": "Quiz 1", "score": 3.0, "outOf": 10.0, "markedOn": "2030-01-20", "dueOn": "2030-01-20", "source": "canvas", "missing": False, "excused": False},
                        {"id": "canvas:2", "title": "Quiz 2", "score": 10.0, "outOf": 10.0, "markedOn": "2030-01-27", "dueOn": "2030-01-27", "source": "canvas", "missing": False, "excused": False},
                        {"id": "canvas:3", "title": "Midterm", "score": 60.0, "outOf": 100.0, "markedOn": "2030-02-15", "dueOn": "2030-02-15", "source": "canvas", "missing": False, "excused": False},
                        {"id": "canvas:4", "title": "Final Exam", "score": 95.0, "outOf": 100.0, "markedOn": "2030-03-05", "dueOn": "2030-03-05", "source": "canvas", "missing": False, "excused": False},
                    ],
                    "coursys": [],
                    "crowdmark": [],
                },
                "test-201": {
                    "spec": {**asdict(specs[1]), "sections": list(specs[1].sections), "listings": list(specs[1].listings)},
                    "canvas": [
                        {"id": "canvas:5", "title": "Lab 1", "score": 16.5, "outOf": 20.0, "markedOn": "2030-02-01", "dueOn": "2030-02-01", "source": "canvas", "missing": False, "excused": False},
                    ],
                    "coursys": [],
                    "crowdmark": [],
                },
            }
        },
    }
    common.save_json_atomic(common.raw_cache_file(), raw)
    stats_sync.write_site(raw, now=dt.datetime(2030, 3, 10, 12, 0, tzinfo=common.TZ))


def main() -> int:
    errors: list[str] = []
    with tempfile.TemporaryDirectory() as td:
        os.environ["HUB_DATA_DIR"] = td
        port = _free_port()
        httpd = server.HubServer(port=port)
        t = threading.Thread(target=httpd.serve_forever, daemon=True)
        t.start()
        base = f"http://127.0.0.1:{port}"
        try:
            with sync_playwright() as p:
                browser = p.chromium.launch()
                page = browser.new_page(viewport={"width": 1280, "height": 900})
                page.on("console", lambda m: errors.append(f"console.{m.type}: {m.text}") if m.type == "error" and "404 (Not Found)" not in m.text else None)
                page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))

                # 1. Empty state -> Clean Onboarding screen (no errors!)
                page.goto(base, wait_until="domcontentloaded")
                page.get_by_text("Connect SFU").wait_for(state="visible", timeout=5000)
                txt = page.inner_text("body")
                assert "Connect SFU" in txt, f"Expected Onboarding screen, got: {txt[:300]}"
                assert "Canvas only" in txt, "Expected Canvas-only token note on Onboarding"
                print("PASS 1: Clean empty-state Onboarding renders with 0 errors")

                # 2. Seed synthetic term -> Home renders SFU Grade Hub, DEMO 100, TEST 201
                _seed_synthetic_data()
                page.reload(wait_until="domcontentloaded")
                page.get_by_text("DEMO 100").first.wait_for(state="visible", timeout=5000)
                home_txt = page.inner_text("body")
                assert "DEMO 100" in home_txt and "TEST 201" in home_txt, f"Expected seeded courses: {home_txt[:300]}"
                accent = page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toLowerCase()")
                assert accent in ("#cc0633", "#f04465"), f"Expected SFU Crimson accent, got {accent}"
                print(f"PASS 2: Home renders synthetic term with SFU Crimson accent ({accent})")

                # 3. DEMO 100 Course page: DroppedBadge, Best-of Scheme B, needsReview banner, AssessmentModal
                page.goto(f"{base}/course/demo-100", wait_until="domcontentloaded")
                page.locator("tr[aria-haspopup='dialog']", has_text="Quiz 1").first.wait_for(state="visible", timeout=5000)
                c_txt = page.inner_text("body")
                assert "dropped" in c_txt.lower(), "Expected DroppedBadge on Quiz 1"
                assert "Scheme B" in c_txt, "Expected active Best-of Scheme B indicator"
                page.locator("tr[aria-haspopup='dialog']", has_text="Quiz 1").first.click()
                page.locator("[role='dialog']").wait_for(state="visible", timeout=4000)
                assert "Dropped" in page.locator("[role='dialog']").inner_text()
                page.keyboard.press("Escape")
                print("PASS 3: DEMO 100 shows DroppedBadge, Best-of Scheme B, and AssessmentModal Dropped note")

                # 4. Upgraded CourseSettingsModal -> edit & save against real Python server_settings.py
                page.get_by_role("button", name="Edit settings").click()
                page.locator("[role='dialog']").wait_for(state="visible", timeout=4000)
                page.locator("[role='dialog']").get_by_text("SFU course outline").first.wait_for(state="visible", timeout=5000)
                dlg_txt = page.locator("[role='dialog']").inner_text()
                assert "SFU course outline" in dlg_txt and "100%" in dlg_txt, f"Missing source switcher/total: {dlg_txt[:400]}"
                page.get_by_role("button", name="Looks right").click()
                page.get_by_role("button", name="Looks right").wait_for(state="hidden", timeout=8000)
                page.keyboard.press("Escape")
                page.locator("[role='dialog']").wait_for(state="hidden", timeout=4000)
                print("PASS 4: Upgraded CourseSettingsModal renders source switcher & saves cleanly to Python server")

                # 5. TEST 201 unweighted Canvas fallback banner
                page.goto(f"{base}/course/test-201", wait_until="domcontentloaded")
                page.get_by_text("Set up weights").first.wait_for(state="visible", timeout=5000)
                t_txt = page.inner_text("body")
                assert "Canvas" in t_txt and "Set up weights" in t_txt, f"Missing fallback banner on TEST 201: {t_txt[:300]}"
                print("PASS 5: Unweighted course displays Canvas fallback & Set up weights button")

                # 6. Mobile 390x844 overflow check + Privacy Mode check
                page.set_viewport_size({"width": 390, "height": 844})
                page.goto(f"{base}/course/demo-100", wait_until="domcontentloaded")
                page.locator("tr[aria-haspopup='dialog']", has_text="Quiz 1").first.wait_for(state="visible", timeout=5000)
                ov = page.evaluate("document.documentElement.scrollWidth - window.innerWidth")
                assert ov <= 1, f"Mobile horizontal overflow: {ov}px"
                page.evaluate("document.body.dataset.privacy = '1'")
                page.mouse.move(0, 0)
                page.wait_for_timeout(240)
                blurred = page.evaluate("getComputedStyle(document.querySelector('.grade-val')).filter")
                assert "blur" in blurred, f"Expected privacy blur, got {blurred}"
                page.evaluate("delete document.body.dataset.privacy")
                print("PASS 6: Mobile 390px 0px overflow & Privacy Mode blur verified")

                # 6b. Deferred routes (/term, /cgpa, /simulate) render cleanly under CSP + Privacy Mode hides sliders
                page.set_viewport_size({"width": 1280, "height": 900})
                page.goto(f"{base}/term", wait_until="domcontentloaded")
                page.get_by_text("DEMO 100").first.wait_for(state="visible", timeout=5000)
                page.goto(f"{base}/cgpa", wait_until="domcontentloaded")
                page.locator("#plan-gpa").wait_for(state="visible", timeout=5000)
                page.goto(f"{base}/simulate", wait_until="domcontentloaded")
                page.locator("input[type='range']").first.wait_for(state="visible", timeout=5000)
                page.evaluate("document.body.dataset.privacy = '1'")
                page.mouse.move(0, 0)
                page.wait_for_timeout(300)
                slider_opacity = float(page.evaluate("getComputedStyle(document.querySelector('input[type=\"range\"]')).opacity"))
                assert slider_opacity < 0.05, f"Expected simulator slider hidden in Privacy Mode, got opacity={slider_opacity}"
                page.evaluate("delete document.body.dataset.privacy")
                print("PASS 6b: Deferred /term & /cgpa routes load under CSP and Privacy Mode hides sliders")

                # 7. Stop server button -> shuts down real Python server cleanly
                page.goto(base, wait_until="domcontentloaded")
                page.get_by_role("button", name="Stop server").wait_for(state="visible", timeout=5000)
                page.get_by_role("button", name="Stop server").click()
                page.wait_for_timeout(400)
                assert "stopped" in page.inner_text("body").lower(), "Expected stopped screen after Stop server"
                t.join(timeout=5)
                assert not t.is_alive(), "Python server did not shut down after Stop server click"
                print("PASS 7: In-app Stop server cleanly stops Python server and shows stopped screen")

                browser.close()
        finally:
            try:
                httpd.shutdown()
            except Exception:
                pass
            httpd.server_close()

    assert not errors, f"Browser errors: {errors}"
    print("ALL 7 SFU-GRADE-HUB E2E SUITES PASSED (0 console/page errors)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
