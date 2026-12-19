// Grading-scheme and grade-membership rules. Pure: no DOM or React, so it runs under `node --test`.
// The matching rules must stay the same as the Python backend's.
import type { Assessment, Category, Course, Cutoff, SchemeCategory, TermData } from "./types.ts";

/* ---------------- matchers ---------------- */

/** Letters that can have a cutoff. F is everything below the lowest one. */
export const LETTERS = ["A+", "A", "A-", "B+", "B", "B-", "C+", "C", "C-", "D"];

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export type MatchMode = "starts" | "contains" | "exact" | "regex";

/** The pattern to store. Blank text gives a blank pattern: "" would otherwise match every title. */
export function toMatch(mode: MatchMode, text: string): string {
  if (mode === "regex") return text;
  const t = esc(text.trim());
  if (!t) return "";
  return mode === "exact" ? `^${t}$` : mode === "starts" ? `^${t}` : t;
}

/** The simple mode that produced a pattern, or "regex" when none did. */
export function fromMatch(match: string): { mode: MatchMode; text: string } {
  const body = match.replace(/^\^/, "").replace(/(?<!\\)\$$/, "");
  const text = body.replace(/\\([.*+?^${}()|[\]\\])/g, "$1");
  for (const mode of ["exact", "starts", "contains"] as const) if (text && toMatch(mode, text) === match) return { mode, text };
  return { mode: "regex", text: match };
}

/** Syntax that Python's re and JavaScript read differently, so the preview would lie. */
const DIVERGENT = /\(\?P|\(\?[aiLmsux-]+[:)]|\(\?<[A-Za-z_]|\\[AZzkpPuU]|\(\?\(|\(\?#|\(\?>|[*+?}]\+/;
/** Nested quantifiers (e.g. (a+)+) can backtrack exponentially in Python re and JS RegExp. */
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)\s*(?:[+*]|\{\d+,)/;

export function matchError(match: string): string | null {
  if (!match.trim()) return "needs a matcher";
  if (match.length > 300) return "matcher is too long (max 300)";
  if (DIVERGENT.test(match)) return "matcher uses syntax this editor does not support";
  if (NESTED_QUANTIFIER.test(match)) return "Matcher repeats a group that already repeats. Simplify it.";
  try { new RegExp(match, "i"); return null; } catch { return "matcher is not a valid pattern"; }
}

type Matchable = Pick<SchemeCategory, "name" | "match" | "items">;
const norm = (t: string) => t.trim().toLowerCase();

/** Category name for each title: pinned titles first, then the first matcher that fits, else null. */
export function assign(titles: string[], cats: Matchable[]): Map<string, string | null> {
  const rx = cats.map((c) => (matchError(c.match) ? null : new RegExp(c.match, "i")));
  const pin = new Map<string, string>();
  for (const c of cats) for (const t of c.items ?? []) if (!pin.has(norm(t))) pin.set(norm(t), c.name);
  return new Map(titles.map((t) => [t, pin.get(norm(t)) ?? cats[rx.findIndex((r) => r?.test(t.trim()))]?.name ?? null]));
}

/* ---------------- weights and cutoffs ---------------- */

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export const weightTotal = (cats: { weight: number }[]) =>
  round2(cats.reduce((s, c) => s + (Number.isFinite(c.weight) ? c.weight : 0), 0));

/** Scales weights to add up to exactly 100; the rounding remainder goes to the largest. */
export function scaleTo100(weights: number[]): number[] {
  const clean = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const total = clean.reduce((a, b) => a + b, 0);
  if (total <= 0) return weights;
  const out = clean.map((w) => round2((w / total) * 100));
  const big = out.indexOf(Math.max(...out));
  out[big] = round2(out[big] + 100 - out.reduce((a, b) => a + b, 0));
  return out;
}

export function cutoffErrors(cs: Cutoff[]): string[] {
  const out: string[] = [], rank = (l: string) => LETTERS.indexOf(l);
  if (new Set(cs.map((c) => c.letter)).size !== cs.length) out.push("A letter is listed twice.");
  for (const c of cs) {
    if (rank(c.letter) < 0) out.push(`${c.letter} is not a letter with a cutoff (F is everything below the lowest).`);
    if (!Number.isFinite(c.min) || c.min < 0 || c.min > 100) out.push(`${c.letter} must be 0 to 100%.`);
  }
  const s = [...cs].sort((a, b) => rank(a.letter) - rank(b.letter));
  for (let i = 1; i < s.length; i++) {
    if (s[i].letter !== s[i - 1].letter && s[i].min >= s[i - 1].min) out.push(`${s[i].letter} must be below ${s[i - 1].letter}.`);
  }
  return out;
}

/* ---------------- what is in the grade ---------------- */

/** Belongs to the grade: in a category and worth points. */
export const counts = (a: Assessment) => a.category != null && a.outOf > 0;
/** Belongs to the grade and has a mark. Includes marks that `dropLowest` leaves out. */
export const isGraded = (a: Assessment) => counts(a) && a.score != null && !a.excused;
/** Used in the grade right now. The backend decides what is dropped; never work it out here. */
export const inGrade = (a: Assessment) => isGraded(a) && !a.dropped;

/** Courses that count toward a GPA. */
export const gpaCourses = <T extends { passFail?: boolean }>(courses: T[]) => courses.filter((c) => !c.passFail);

/* ---------------- older data files ---------------- */

const normalizeCategory = (k: Category): Category => ({ ...k, counted: k.counted ?? [], dropLowest: k.dropLowest ?? 0, dropped: k.dropped ?? [] });

const normalizeCourse = (c: Course): Course => ({
  ...c,
  categories: (c.categories ?? []).map(normalizeCategory),
  assessments: c.assessments ?? [], cutoffs: c.cutoffs ?? [], history: c.history ?? [], exams: c.exams ?? [],
  needsReview: c.needsReview ?? [],
  schemeSource: c.schemeSource ?? null,
});

/** Fills in fields that older term files lack, so the rest of the app can rely on them. */
export const normalizeTerm = (d: TermData): TermData => ({
  ...d, courses: (d.courses ?? []).map(normalizeCourse), deadlines: d.deadlines ?? [], warnings: d.warnings ?? [], gpaScale: d.gpaScale ?? {},
});
