import type { Course, TermData } from "./types.ts";
import { DEANS_MIN, HONOUR_CREDIT_MIN, PRESIDENTS_MIN, honourRollStatus } from "./cgpa.ts";
import { inGrade } from "./scheme.ts";

export interface SpotlightSlide {
  id: string;
  label: string;
  value: string;
  tone: "good" | "warn" | "neutral";
  detail: string;
  link?: { to: string; text: string };
  secret?: boolean;
}

const fmt1 = (n: number) => `${(+n.toFixed(1)).toString()}%`;
const fmt2 = (n: number) => n.toFixed(2);
const signed1 = (n: number) => {
  const d = Math.round(n * 10) / 10;
  const v = Object.is(d, -0) ? 0 : d;
  return `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(1)}%`;
};

function assessPct(a: Course["assessments"][number]): number | null {
  if (a.percent != null) return a.percent;
  if (a.score != null && a.outOf > 0) return (a.score / a.outOf) * 100;
  return null;
}

/** Plain-English, genuinely meaningful highlight slides for the Home spotlight card. */
export function buildSpotlightSlides(data: TermData): SpotlightSlide[] {
  const slides: SpotlightSlide[] = [];
  const cs = data.courses;

  // 1. Biggest lead over class average
  const leads = cs
    .filter((c) => c.classAverage != null && c.classAverage.yoursOnSame != null)
    .map((c) => ({
      c,
      diff: c.classAverage!.yoursOnSame! - c.classAverage!.percent,
      yours: c.classAverage!.yoursOnSame!,
      cls: c.classAverage!.percent,
    }))
    .sort((a, b) => b.diff - a.diff);
  if (leads.length > 0) {
    const top = leads[0];
    const d = Math.round(top.diff * 10) / 10; // sign follows the displayed value
    const pos = d >= 0;
    slides.push({
      id: "class-lead",
      label: pos ? "Biggest lead over class" : "Closest to class average",
      value: signed1(top.diff),
      tone: pos ? "good" : "warn",
      link: { to: `/course/${top.c.slug}`, text: top.c.code },
      detail: `${fmt1(top.yours)} vs ${fmt1(top.cls)} class average`,
      secret: true,
    });
  }

  // 2. Highest course grade
  const gradedCourses = cs.filter((c) => c.currentPercent != null).sort((a, b) => b.currentPercent! - a.currentPercent!);
  if (gradedCourses.length > 0) {
    const best = gradedCourses[0];
    slides.push({
      id: "highest-course",
      label: "Highest course",
      value: fmt1(best.currentPercent!),
      tone: "good",
      link: { to: `/course/${best.slug}`, text: best.code },
      detail: best.letter
        ? `${best.letter}${best.cutoffsEstimated ? " (est.)" : ""} · your strongest grade this term`
        : "your strongest grade this term",
      secret: true,
    });
  }

  // 3. Beat the class average across all courses
  let above = 0;
  let compared = 0;
  for (const c of cs) {
    if (c.insights && c.insights.comparedToClass > 0) {
      above += c.insights.aboveClass;
      compared += c.insights.comparedToClass;
    } else {
      for (const a of c.assessments) {
        if (!inGrade(a) || a.class?.meanPercent == null) continue;
        const p = assessPct(a);
        if (p == null) continue;
        compared += 1;
        if (p >= a.class.meanPercent - 1e-9) above += 1;
      }
    }
  }
  if (compared > 0) {
    const share = Math.round((above / compared) * 100);
    slides.push({
      id: "beat-class",
      label: "Beat the class average",
      value: `${above} of ${compared}`,
      tone: share >= 50 ? "good" : "warn",
      link: { to: "/term", text: `${share}%` },
      detail: "of graded items at or above the class mean",
      secret: true,
    });
  }

  // 4. Perfect scores (100%+)
  const perfectItems = cs.flatMap((c) =>
    c.assessments.filter((a) => {
      if (!inGrade(a)) return false;
      const p = assessPct(a);
      return p != null && p >= 99.95;
    }),
  );
  if (perfectItems.length > 0) {
    slides.push({
      id: "perfect-scores",
      label: "Perfect scores",
      value: String(perfectItems.length),
      tone: "good",
      detail: `100% mark${perfectItems.length === 1 ? "" : "s"} earned across all courses this term`,
      secret: true,
    });
  }

  // 5. Class highs (matched or beat the top mark in the class)
  const highs = cs.flatMap((c) =>
    c.assessments
      .filter((a) => inGrade(a) && a.standing?.top === true)
      .map((assessment) => ({ course: c, assessment })),
  );
  if (highs.length > 0) {
    const distinctCourses = new Set(highs.map((h) => h.course.slug)).size;
    const c = highs[0].course;
    slides.push({
      id: "class-highs",
      label: "Class highs",
      value: String(highs.length),
      tone: "good",
      link: distinctCourses === 1
        ? { to: `/course/${c.slug}`, text: c.code }
        : { to: "/term", text: `${distinctCourses} courses` },
      detail: `assessment${highs.length === 1 ? "" : "s"} where you matched or beat the class high`,
      secret: true,
    });
  }

  // 6. Term syllabus progress (how settled grades are)
  const withNeed = cs.filter((c) => c.need != null && c.need.totalWeight > 0);
  if (withNeed.length > 0) {
    const totalW = withNeed.reduce((s, c) => s + c.need!.totalWeight, 0);
    const gradedW = withNeed.reduce((s, c) => s + c.need!.gradedWeight, 0);
    const pctDone = totalW > 0 ? (gradedW / totalW) * 100 : 0;
    const unsettled = withNeed
      .filter((c) => !c.need!.complete && c.need!.remainingWeight > 0.05)
      .sort((a, b) => b.need!.remainingWeight - a.need!.remainingWeight);
    const detail = unsettled.length === 0
      ? (withNeed.length === 1 ? "your course is 100% graded" : `all ${withNeed.length} courses are 100% graded`)
      : unsettled.length === 1
        ? `only ${+unsettled[0].need!.remainingWeight.toFixed(1)}% left in ${unsettled[0].code}`
        : `${unsettled.length} courses still have ungraded weight`;
    slides.push({
      id: "term-settled",
      label: "Term graded",
      value: fmt1(pctDone),
      tone: unsettled.length === 0 ? "good" : "neutral",
      link: unsettled.length === 1 ? { to: `/course/${unsettled[0].slug}`, text: unsettled[0].code } : undefined,
      detail,
    });
  }

  // 7. Closest to next letter grade (only if any course isn't already at its top letter)
  const gaps = gradedCourses
    .map((c) => {
      const idx = c.cutoffs.findIndex((k) => k.letter === c.letter);
      if (idx <= 0) return null;
      const next = c.cutoffs[idx - 1];
      const gap = next.min - c.currentPercent!;
      if (gap < 0.05) return null; // would display as "0.0% away"
      return { c, next, gap };
    })
    .filter((x): x is NonNullable<typeof x> => x != null)
    .sort((a, b) => a.gap - b.gap);
  if (gaps.length > 0) {
    const g = gaps[0];
    slides.push({
      id: "next-letter",
      label: "Closest to next letter",
      value: `${g.gap.toFixed(1)}% away`,
      tone: "neutral",
      link: { to: `/course/${g.c.slug}`, text: g.c.code },
      detail: `${fmt1(g.c.currentPercent!)} (${g.c.letter}) → ${g.next.min}% for ${g.next.letter}${g.c.cutoffsEstimated ? " (est.)" : ""}`,
      secret: true,
    });
  }

  // 8. SFU Honour Roll standing
  if (data.gpa != null) {
    const gradedCredits = cs.filter((c) => !c.passFail && c.gpaPoints != null && c.credits > 0).reduce((s, c) => s + c.credits, 0);
    const hr = honourRollStatus(data.gpa, gradedCredits);
    const value =
      hr.tier === "presidents" ? "President's"
        : hr.tier === "deans" ? "Dean's"
          : hr.tier === "good" ? "Good standing"
            : "Below 2.00";
    const rule =
      hr.tier === "presidents" ? `≥ ${fmt2(PRESIDENTS_MIN)} over ${gradedCredits} credits`
        : hr.tier === "deans" ? `≥ ${fmt2(DEANS_MIN)} over ${gradedCredits} credits`
          : !hr.meetsCreditMin ? `GPA ${fmt2(data.gpa)} · needs ≥ ${HONOUR_CREDIT_MIN} credits for honour roll`
            : `Term GPA ${fmt2(data.gpa)} over ${gradedCredits} credits`;
    slides.push({
      id: "honour-roll",
      label: "SFU Honour Roll",
      value,
      tone: hr.tier === "presidents" || hr.tier === "deans" ? "good" : hr.tier === "below" ? "warn" : "neutral",
      link: { to: "/cgpa", text: "CGPA & standing" },
      detail: rule,
      secret: true,
    });
  }

  return slides;
}
