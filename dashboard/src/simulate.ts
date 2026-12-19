// What-if grade and GPA simulation. Pure: no DOM or React, so it runs under `node --test`.
import type { Course, Cutoff, Hurdle, TermData } from "./types";

const EPS = 1e-9;

export type Overrides = Record<string, number>;
export type TermOverrides = Record<string, Overrides>;
export type Preset = "current" | "best" | "worst" | "target";

export interface HurdleResult {
  hurdle: Hurdle;
  average: number | null;
  status: "passed" | "failed" | "pending";
}

export interface SimulatedCourse {
  slug: string;
  percent: number | null;
  rawLetter: string | null;
  letter: string | null;
  gpaPoints: number | null;
  catPercents: Record<string, number | null>;
  editedCategories: string[];
  hurdleResults: HurdleResult[];
  hurdleCapped: boolean;
  percentDelta: number | null;
  letterChanged: boolean;
  /** Best-of courses: the scheme that gives `percent`. Null when there is only one scheme. */
  activeSchemeLabel: string | null;
  /** Percentage points the winning scheme leads the next best by. */
  altSchemeDelta: number | null;
  /** Category weights in the winning scheme. */
  weights: Record<string, number>;
}

export interface SimulatedTerm {
  courses: SimulatedCourse[];
  gpa: number | null;
  gpaDelta: number | null;
  credits: number;
  failedHurdles: number;
  editedCourseCount: number;
}

const round = (n: number, dp: number) => {
  const f = 10 ** dp;
  return Math.round((n + Number.EPSILON) * f) / f;
};

/** Same rule as letter_for in the Python backend: first cutoff (descending) the percent reaches. */
export function letterFor(percent: number, cutoffs: Cutoff[]): string {
  const sorted = [...cutoffs].sort((a, b) => b.min - a.min);
  for (const k of sorted) if (percent >= k.min - EPS) return k.letter;
  return "F";
}

/* ---------------- best-of schemes ---------------- */

export interface SchemeOption { label: string; weights: Record<string, number> }

const PRIMARY_LABEL = "Scheme A";
const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Every scheme the course can be graded under. `categories` may hold the primary weights, or the weights of the
 * alternate scheme that is winning now; in the second case the two entries are the same scheme, so list it once.
 */
export function schemeOptions(course: Course): SchemeOption[] {
  const own = Object.fromEntries(course.categories.map((k) => [k.name, k.weight]));
  const alts = (course.altSchemes ?? []).map((s): SchemeOption => ({
    label: s.label,
    weights: Object.fromEntries(course.categories.map((k) => {
      const key = k.name in s.weights ? k.name : Object.keys(s.weights).find((n) => sameName(n, k.name));
      return [k.name, key != null ? s.weights[key] : 0];
    })),
  }));
  const active = course.activeSchemeLabel ?? null;
  const twin = active == null ? -1 : alts.findIndex((s) => s.label === active
    && course.categories.every((k) => Math.abs(s.weights[k.name] - k.weight) < 0.005));
  if (twin >= 0) return [alts[twin], ...alts.filter((_, i) => i !== twin)];
  const label = active != null && !alts.some((s) => s.label === active) ? active : PRIMARY_LABEL;
  return [{ label, weights: own }, ...alts];
}

/** Weighted average over the categories that have a percent. */
function weightedPercent(weights: Record<string, number>, catPercents: Record<string, number | null>): number | null {
  let w = 0, sum = 0;
  for (const [name, weight] of Object.entries(weights)) {
    const p = catPercents[name];
    if (weight > 0 && p != null) { w += weight; sum += weight * p; }
  }
  return w > 0 ? sum / w : null;
}

/** Counts in at least one of the course's schemes. */
export const weighted = (course: Course): Course["categories"] => {
  const options = schemeOptions(course);
  return course.categories.filter((k) => options.some((s) => s.weights[k.name] > 0));
};

export function evaluateHurdles(course: Course, catPercents: Record<string, number | null>, weights?: Record<string, number>): HurdleResult[] {
  return (course.hurdles ?? []).map((hurdle) => {
    const wanted = new Set(hurdle.categories.map((n) => n.toLowerCase()));
    const matched = course.categories.filter((k) => wanted.has(k.name.toLowerCase()));
    let w = 0, sum = 0, pending = matched.length === 0;
    for (const k of matched) {
      const p = catPercents[k.name] ?? null;
      if (p == null) { pending = true; continue; }
      const weight = weights?.[k.name] ?? k.weight;
      w += weight; sum += weight * p;
    }
    const average = w > 0 ? round(sum / w, 2) : null;
    const status: HurdleResult["status"] = pending || average == null
      ? "pending"
      : sum / w >= hurdle.minPercent - EPS ? "passed" : "failed";
    return { hurdle, average, status };
  });
}

/** The lower of two letters by GPA points. Unknown letters lose to known ones. */
export function capLetter(letter: string, cap: string, gpaScale: Record<string, number>): string {
  const a = gpaScale[letter], b = gpaScale[cap];
  if (b == null) return letter;
  if (a == null) return cap;
  return a <= b ? letter : cap;
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export function simulateCourse(course: Course, overrides: Overrides, gpaScale: Record<string, number>): SimulatedCourse {
  const catPercents: Record<string, number | null> = {};
  const editedCategories: string[] = [];
  for (const k of course.categories) {
    const o = overrides[k.name];
    if (finite(o)) { catPercents[k.name] = Math.min(100, Math.max(0, o)); editedCategories.push(k.name); }
    else catPercents[k.name] = k.percent;
  }

  // The highest grade wins; on a tie the first scheme stays.
  const options = schemeOptions(course);
  const results = options.map((s) => weightedPercent(s.weights, catPercents));
  let best = 0;
  results.forEach((r, i) => { if (r != null && (results[best] == null || r > results[best]! + EPS)) best = i; });
  const top = results[best];
  const others = results.filter((r, i): r is number => i !== best && r != null);
  const percent = top != null ? round(top, 2) : null;
  const rawLetter = percent != null ? letterFor(percent, course.cutoffs) : null;
  const { label, weights } = options[best];

  const hurdleResults = evaluateHurdles(course, catPercents, weights);
  let letter = rawLetter;
  let hurdleCapped = false;
  if (letter != null) {
    for (const r of hurdleResults) {
      if (r.status !== "failed") continue;
      const capped = capLetter(letter, r.hurdle.failCapLetter, gpaScale);
      if (capped !== letter) hurdleCapped = true;
      letter = capped;
    }
  }

  const gpaPoints = letter != null ? (gpaScale[letter] ?? null) : null;
  const percentDelta = percent != null && course.currentPercent != null ? round(percent - course.currentPercent, 2) : null;
  return {
    slug: course.slug, percent, rawLetter, letter, gpaPoints, catPercents, editedCategories,
    hurdleResults, hurdleCapped, percentDelta, letterChanged: letter !== course.letter,
    activeSchemeLabel: options.length > 1 && top != null ? label : null,
    altSchemeDelta: top != null && others.length > 0 ? round(top - Math.max(...others), 2) : null,
    weights,
  };
}

export function simulateTerm(data: TermData, allOverrides: TermOverrides): SimulatedTerm {
  const courses = data.courses.map((c) => simulateCourse(c, allOverrides[c.slug] ?? {}, data.gpaScale));
  let cr = 0, pts = 0;
  data.courses.forEach((c, i) => {
    if (c.passFail) return;
    // A course without weights cannot be simulated, so it keeps its real grade.
    const g = courses[i].percent != null ? courses[i].gpaPoints : c.gpaPoints;
    if (g != null && c.credits > 0) { cr += c.credits; pts += c.credits * g; }
  });
  const gpa = cr > 0 ? round(pts / cr, 2) : null;
  return {
    courses,
    gpa,
    gpaDelta: gpa != null && data.gpa != null ? round(gpa - data.gpa, 2) : null,
    credits: data.courses.reduce((s, c) => s + (c.passFail ? 0 : c.credits), 0),
    failedHurdles: courses.reduce((s, c) => s + c.hurdleResults.filter((r) => r.status === "failed").length, 0),
    editedCourseCount: courses.filter((c) => c.editedCategories.length > 0).length,
  };
}

/** Minimum uniform percent on every ungraded category to reach `letter`, or null if not computable. */
export function neededForLetter(course: Course, letter: string): number | null {
  const cut = course.cutoffs.find((k) => k.letter === letter);
  if (!cut) return null;
  const perScheme = schemeOptions(course).map(({ weights }) => {
    let gradedW = 0, gradedSum = 0, ungradedW = 0;
    for (const k of course.categories) {
      const weight = weights[k.name];
      if (!(weight > 0)) continue;
      if (k.percent == null) ungradedW += weight;
      else { gradedW += weight; gradedSum += weight * k.percent; }
    }
    return { gradedW, gradedSum, ungradedW };
  });
  if (perScheme.every((s) => s.ungradedW <= 0)) return null;
  // Only the best scheme counts, so reaching the cutoff in the easiest one is enough.
  const needed = Math.min(...perScheme.map(({ gradedW, gradedSum, ungradedW }) => {
    const total = gradedW + ungradedW;
    if (ungradedW > 0) return (cut.min * total - gradedSum) / ungradedW;
    return total > 0 && gradedSum / total >= cut.min - EPS ? 0 : Infinity;
  }));
  // Round up to 1 dp so the filled-in value actually reaches the cutoff.
  const up = Math.ceil(needed * 10 - EPS) / 10;
  return Math.min(100, Math.max(0, up));
}

export function presetOverrides(data: TermData, preset: Preset, targetLetter?: string): TermOverrides {
  const out: TermOverrides = {};
  for (const c of data.courses) {
    const ungraded = weighted(c).filter((k) => k.percent == null);
    if (ungraded.length === 0) continue;
    let value: number | null;
    if (preset === "current") value = c.currentPercent;
    else if (preset === "best") value = 100;
    else if (preset === "worst") value = 0;
    else value = targetLetter ? neededForLetter(c, targetLetter) : null;
    if (value == null) continue;
    out[c.slug] = Object.fromEntries(ungraded.map((k) => [k.name, value]));
  }
  return out;
}

/**
 * Saved overrides, checked and without categories that were renamed or removed.
 * A course that is hidden, or has no categories for now, keeps what it had.
 */
export function cleanOverrides(saved: unknown, courses: Course[]): TermOverrides {
  if (!saved || typeof saved !== "object") return {};
  const out: TermOverrides = {};
  for (const [slug, cats] of Object.entries(saved as Record<string, unknown>)) {
    if (!cats || typeof cats !== "object") continue;
    const known = courses.find((c) => c.slug === slug)?.categories.map((k) => k.name) ?? [];
    const clean: Overrides = {};
    for (const [name, v] of Object.entries(cats as Record<string, unknown>)) {
      if (finite(v) && (known.length === 0 || known.includes(name))) clean[name] = v;
    }
    if (Object.keys(clean).length) out[slug] = clean;
  }
  return out;
}
