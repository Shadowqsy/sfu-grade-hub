// Cumulative GPA, SFU honour roll standing and next-term planning. Pure: no DOM or React, so it runs under `node --test`.
import type { TermData } from "./types";
import { simulateTerm, type TermOverrides } from "./simulate.ts";

const EPS = 1e-9;
/** SFU's top letter (A+) on the 4.33 scale. */
export const MAX_GPA = 4.33;
/** Graded credits a term needs before it can count for the President's or Dean's Honour Roll. */
export const HONOUR_CREDIT_MIN = 12;
export const PRESIDENTS_MIN = 4.0;
export const DEANS_MIN = 3.5;
export const GOOD_STANDING_MIN = 2.0;

const round = (n: number, dp: number) => {
  const f = 10 ** dp;
  return Math.round((n + Number.EPSILON) * f) / f;
};

const SEASON_RANK: Record<string, number> = { spring: 1, summer: 2, fall: 3 };

/** Sort key for an SFU term id: `YYYY-spring` < `YYYY-summer` < `YYYY-fall` < next year. Unknown seasons sort after fall. */
export function termSortKey(termId: string): number {
  const m = /^(\d{4})-([a-z]+)$/i.exec(termId.trim());
  if (!m) return Number.MAX_SAFE_INTEGER;
  return Number(m[1]) * 10 + (SEASON_RANK[m[2].toLowerCase()] ?? 9);
}

export type HonourRollTier = "presidents" | "deans" | "good" | "below" | "incomplete";

export interface HonourRollStatus {
  tier: HonourRollTier;
  label: string;
  meetsCreditMin: boolean;
  nextTarget: { label: string; minGpa: number; gap: number } | null;
}

const target = (label: string, minGpa: number, gpa: number) => ({ label, minGpa, gap: round(Math.max(0, minGpa - gpa), 2) });

export function honourRollStatus(gpa: number | null, gradedCredits: number): HonourRollStatus {
  const meetsCreditMin = gradedCredits >= HONOUR_CREDIT_MIN;
  if (gpa == null) return { tier: "incomplete", label: "No graded courses yet", meetsCreditMin, nextTarget: null };
  if (gpa >= PRESIDENTS_MIN - EPS && meetsCreditMin) {
    return { tier: "presidents", label: "President's Honour Roll", meetsCreditMin, nextTarget: null };
  }
  if (gpa >= DEANS_MIN - EPS && meetsCreditMin) {
    return { tier: "deans", label: "Dean's Honour Roll", meetsCreditMin, nextTarget: target("President's Honour Roll", PRESIDENTS_MIN, gpa) };
  }
  if (gpa >= GOOD_STANDING_MIN - EPS) {
    const label = !meetsCreditMin && gpa >= DEANS_MIN - EPS
      ? `Good academic standing (honour roll GPA, but < ${HONOUR_CREDIT_MIN} graded credits)`
      : "Good academic standing";
    const nextTarget = gpa < DEANS_MIN - EPS
      ? target("Dean's Honour Roll", DEANS_MIN, gpa)
      : gpa < PRESIDENTS_MIN - EPS ? target("President's Honour Roll", PRESIDENTS_MIN, gpa) : null;
    return { tier: "good", label, meetsCreditMin, nextTarget };
  }
  return { tier: "below", label: "Below 2.00", meetsCreditMin, nextTarget: target("Good academic standing", GOOD_STANDING_MIN, gpa) };
}

export interface CgpaCourse {
  slug: string; code: string; title: string; credits: number;
  letter: string | null; gpaPoints: number | null; percent: number | null; estimated: boolean; passFail: boolean;
}

export interface CgpaTerm {
  termId: string;
  label: string;
  gpa: number | null;
  gradedCredits: number;
  /** Credits that can count toward the GPA, so not Pass/Fail ones. */
  totalCredits: number;
  courseCount: number;
  honourRoll: HonourRollStatus;
  /** Cumulative GPA over this term and every earlier one. */
  runningCgpa: number | null;
  courses: CgpaCourse[];
}

export interface CgpaSummary {
  terms: CgpaTerm[];
  cgpa: number | null;
  totalGradedCredits: number;
  totalCredits: number;
  standing: HonourRollStatus;
  anyEstimated: boolean;
  /** CGPA with the current term replaced by the what-if simulation, when overrides were given. */
  simulatedCgpa: number | null;
  simulatedDelta: number | null;
  simulatedTermGpa: number | null;
}

/** Credits and credit-weighted points of a term's graded courses. Pass/Fail courses never count. */
function tally(courses: { credits: number; gpaPoints: number | null; passFail?: boolean }[]): { cr: number; pts: number } {
  let cr = 0, pts = 0;
  for (const c of courses) if (!c.passFail && c.gpaPoints != null && c.credits > 0) { cr += c.credits; pts += c.credits * c.gpaPoints; }
  return { cr, pts };
}

export function computeCgpa(terms: TermData[], currentTermId?: string, simOverrides?: TermOverrides): CgpaSummary {
  const sorted = [...terms].sort((a, b) => termSortKey(a.termId) - termSortKey(b.termId));
  let runCr = 0, runPts = 0, total = 0;
  const out: CgpaTerm[] = sorted.map((t) => {
    const { cr, pts } = tally(t.courses);
    runCr += cr; runPts += pts;
    const totalCredits = t.courses.reduce((s, c) => s + (c.passFail ? 0 : c.credits), 0);
    total += totalCredits;
    const gpa = cr > 0 ? round(pts / cr, 2) : null;
    return {
      termId: t.termId, label: t.term, gpa, gradedCredits: cr, totalCredits, courseCount: t.courses.length,
      honourRoll: honourRollStatus(gpa, cr),
      runningCgpa: runCr > 0 ? round(runPts / runCr, 2) : null,
      courses: t.courses.map((c) => ({
        slug: c.slug, code: c.code, title: c.title, credits: c.credits, letter: c.letter, gpaPoints: c.gpaPoints,
        percent: c.currentPercent, estimated: c.cutoffsEstimated && c.letter != null, passFail: !!c.passFail,
      })),
    };
  });
  const cgpa = runCr > 0 ? round(runPts / runCr, 2) : null;

  let simulatedCgpa: number | null = null, simulatedDelta: number | null = null, simulatedTermGpa: number | null = null;
  const current = currentTermId ? sorted.find((t) => t.termId === currentTermId) : undefined;
  if (current && simOverrides && Object.keys(simOverrides).length > 0) {
    const sim = simulateTerm(current, simOverrides);
    const real = tally(current.courses);
    // A course the simulator cannot grade (no grading scheme) keeps its actual letter.
    const simTally = tally(current.courses.map((c, i) => ({
      credits: c.credits, passFail: c.passFail,
      gpaPoints: sim.courses[i].percent != null ? sim.courses[i].gpaPoints : c.gpaPoints,
    })));
    simulatedTermGpa = simTally.cr > 0 ? round(simTally.pts / simTally.cr, 2) : null;
    const cr = runCr - real.cr + simTally.cr;
    const pts = runPts - real.pts + simTally.pts;
    simulatedCgpa = cr > 0 ? round(pts / cr, 2) : null;
    simulatedDelta = simulatedCgpa != null && cgpa != null ? round(simulatedCgpa - cgpa, 2) : null;
  }

  return {
    terms: out, cgpa, totalGradedCredits: runCr, totalCredits: total,
    standing: honourRollStatus(cgpa, runCr),
    anyEstimated: out.some((t) => t.courses.some((c) => c.estimated)),
    simulatedCgpa, simulatedDelta, simulatedTermGpa,
  };
}

/** CGPA after a next term of `nextCredits` at `nextGpa`, rounded to 2 dp. */
export function projectNextTermCgpa(currentCgpa: number | null, currentCredits: number, nextCredits: number, nextGpa: number): number | null {
  const cur = currentCgpa == null ? 0 : Math.max(0, currentCredits);
  const next = Math.max(0, nextCredits);
  if (cur + next <= 0) return null;
  return round(((currentCgpa ?? 0) * cur + nextGpa * next) / (cur + next), 2);
}

/** Term GPA needed over `nextCredits` to bring the CGPA to `targetCgpa`. */
export function neededNextTermGpa(
  currentCgpa: number | null, currentCredits: number, nextCredits: number, targetCgpa: number,
): { needed: number; status: "locked" | "possible" | "out_of_reach" } | null {
  if (nextCredits <= 0) return null;
  const cur = currentCgpa == null ? 0 : Math.max(0, currentCredits);
  const raw = (targetCgpa * (cur + nextCredits) - (currentCgpa ?? 0) * cur) / nextCredits;
  const needed = round(raw, 2);
  const status = raw <= EPS ? "locked" : raw > MAX_GPA + EPS ? "out_of_reach" : "possible";
  return { needed, status };
}
