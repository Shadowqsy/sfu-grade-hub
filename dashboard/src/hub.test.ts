// Synthetic Node unit tests for SFU Grade Hub (100% invented DEMO/TEST fixtures).
import test from "node:test";
import assert from "node:assert/strict";
import { assign, cutoffErrors, fromMatch, matchError, toMatch, weightTotal } from "./scheme.ts";
import { simulateCourse, simulateTerm } from "./simulate.ts";
import { computeCgpa, honourRollStatus, neededNextTermGpa, projectNextTermCgpa, termSortKey } from "./cgpa.ts";
import { buildSpotlightSlides } from "./spotlight.ts";
import type { Course, TermData } from "./types.ts";

const GPA_SCALE: Record<string, number> = {
  "A+": 4.33, A: 4.0, "A-": 3.67, "B+": 3.33, B: 3.0, "B-": 2.67,
  "C+": 2.33, C: 2.0, "C-": 1.67, D: 1.0, F: 0.0,
};

function syntheticCourse(over: Partial<Course> = {}): Course {
  return {
    slug: "demo-100",
    code: "DEMO 100",
    title: "Intro Computing (Invented Fixture)",
    accentColor: "#CC0633",
    credits: 3,
    note: null,
    currentPercent: 85.0,
    letter: "A",
    gpaPoints: 4.0,
    cutoffs: [{ letter: "A+", min: 90 }, { letter: "A", min: 85 }, { letter: "A-", min: 80 }, { letter: "B+", min: 75 }, { letter: "D", min: 50 }],
    cutoffSource: "syllabus",
    cutoffsEstimated: false,
    categories: [
      { name: "Quizzes", weight: 20, earned: 19, possible: 20, percent: 95, counted: ["Quiz 2: 9/10", "Quiz 3: 10/10"], dropLowest: 1, dropped: ["Quiz 1"] },
      { name: "Midterm", weight: 40, earned: 60, possible: 100, percent: 60, counted: ["Midterm: 60/100"], dropLowest: 0, dropped: [] },
      { name: "Final Exam", weight: 40, earned: 0, possible: 0, percent: null, counted: [], dropLowest: 0, dropped: [] },
    ],
    need: { currentPercent: 71.67, gradedWeight: 60, remainingWeight: 40, totalWeight: 100, remaining: [{ name: "Final Exam", weight: 40 }], complete: false },
    assessments: [
      { title: "Quiz 1", score: 4, outOf: 10, percent: 40, category: "Quizzes", date: "2030-01-20", dueOn: null, markedOn: "2030-01-20", source: "canvas", missing: false, excused: false, dropped: true },
      { title: "Quiz 2", score: 10, outOf: 10, percent: 100, category: "Quizzes", date: "2030-01-27", dueOn: null, markedOn: "2030-01-27", source: "crowdmark", missing: false, excused: false, class: { mean: 7, meanPercent: 70, high: 10, highPercent: 100, students: 40 }, standing: { percentile: 100, rank: 1, students: 40, tied: 2, method: "exact", top: true } },
    ],
    classAverage: { percent: 70, yoursOnSame: 100, coverage: 1, items: 1 },
    insights: {
      countedMarks: 1, averageMark: 100, consistency: null, best: "Quiz 2", worst: "Quiz 2",
      aboveClass: 1, comparedToClass: 1, avgVsClass: 30, avgPercentile: 100, rankedMarks: 1,
      contributions: [], lostTotal: 0, gradedWeight: 60, submissions: { submitted: 2, missing: 0, tracked: 2 },
    },
    history: [],
    exams: [],
    finalWeightPercent: 40,
    hurdles: [],
    needsReview: [],
    schemeSource: "Canvas syllabus",
    altSchemes: [{ label: "Scheme B", weights: { Quizzes: 20, Midterm: 10, "Final Exam": 70 } }],
    ...over,
  };
}

function syntheticTerm(courses: Course[], gpa: number | null = 4.0, termId = "2030-spring"): TermData {
  return {
    generatedAt: "2030-03-01T00:00:00Z",
    term: "Spring 2030",
    termId,
    lastSyncAt: "2030-03-01T00:00:00Z",
    warnings: [],
    gpa,
    gpaScale: GPA_SCALE,
    courses,
    deadlines: [],
  };
}

test("scheme helpers round-trip simple matchers, reject divergent regexes, and assign pins first", () => {
  for (const [mode, text] of [["starts", "Quiz"], ["contains", "Lab"], ["exact", "Final Exam"]] as const) {
    const pat = toMatch(mode, text);
    assert.deepEqual(fromMatch(pat), { mode, text });
    assert.equal(matchError(pat), null);
  }
  assert.ok(matchError("(?P<x>quiz)"));
  assert.ok(matchError("(?i)quiz"));
  assert.ok(matchError("[unclosed"));
  assert.ok(matchError("(\\w+\\s?)+$"));
  assert.ok(matchError("(a+)+"));
  assert.equal(matchError("^(lab|quiz)\\s?\\d+(\\.\\d+)?$"), null);

  const m = assign(["Quiz 1", "Bonus Special", "Midterm 1"], [
    { name: "Quizzes", match: "^quiz" },
    { name: "Midterm", match: "^midterm", items: ["Bonus Special"] },
  ]);
  assert.equal(m.get("Quiz 1"), "Quizzes");
  assert.equal(m.get("Bonus Special"), "Midterm");
  assert.equal(m.get("Midterm 1"), "Midterm");

  assert.equal(weightTotal([{ weight: 33.33 }, { weight: 66.67 }]), 100);
  assert.equal(cutoffErrors([{ letter: "A+", min: 90 }, { letter: "A", min: 85 }]).length, 0);
  assert.ok(cutoffErrors([{ letter: "A+", min: 85 }, { letter: "A", min: 90 }]).length > 0);
});

test("simulateCourse live-switches between Scheme A and Scheme B and respects Pass/Fail in term GPA", () => {
  const c = syntheticCourse();
  // High final (95%) makes Scheme B (20/10/70 -> 91.5%) beat Scheme A (20/40/40 -> 81%)
  const high = simulateCourse(c, { "Final Exam": 95 }, GPA_SCALE);
  assert.equal(high.percent, 91.5);
  assert.equal(high.letter, "A+");
  assert.equal(high.activeSchemeLabel, "Scheme B");

  // Low final (50%) keeps Scheme A (20/40/40 -> 63%) higher than Scheme B (20/10/70 -> 60%)
  const low = simulateCourse(c, { "Final Exam": 50 }, GPA_SCALE);
  assert.equal(low.percent, 63);
  assert.equal(low.activeSchemeLabel, "Scheme A");

  // Pass/Fail course must not enter simulated term GPA
  const pf = syntheticCourse({ slug: "coop-100", code: "COOP 100", passFail: true, currentPercent: 55, letter: "D", gpaPoints: 1.0, categories: [] });
  const termRes = simulateTerm(syntheticTerm([c, pf]), { "demo-100": { "Final Exam": 95 } });
  assert.equal(termRes.gpa, 4.33);
});

test("cgpa excludes passFail courses and computes honour roll + planner cleanly", () => {
  assert.ok(termSortKey("2030-spring") < termSortKey("2030-fall"));
  const c1 = syntheticCourse({ slug: "demo-100", credits: 12, gpaPoints: 4.0, letter: "A" });
  const pf = syntheticCourse({ slug: "coop-100", credits: 3, gpaPoints: 1.0, letter: "D", passFail: true });
  const sum = computeCgpa([syntheticTerm([c1, pf], 4.0)], "2030-spring");
  assert.equal(sum.cgpa, 4.0);
  assert.equal(honourRollStatus(4.0, 12).tier, "presidents");
  assert.equal(projectNextTermCgpa(3.5, 15, 15, 4.0), 3.75);
  assert.equal(neededNextTermGpa(3.5, 15, 15, 3.75)?.status, "possible");
});

test("spotlight excludes dropped marks and includes class-highs slide", () => {
  const slides = buildSpotlightSlides(syntheticTerm([syntheticCourse()]));
  const highs = slides.find((s) => s.id === "class-highs");
  assert.ok(highs);
  assert.equal(highs.value, "1");
  const perfect = slides.find((s) => s.id === "perfect-scores");
  assert.ok(perfect);
  assert.equal(perfect.value, "1"); // Quiz 1 (dropped 40%) excluded, Quiz 2 (100%) counted
});
