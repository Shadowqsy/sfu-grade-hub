import type { Course, Target } from "./types";
import { pct, useStored } from "./lib";

export const DEFAULT_TARGET = "A-";
export const useTarget = (slug: string) => useStored(`cs:target:${slug}`, DEFAULT_TARGET);

export function findTarget(c: Course, letter: string): Target | undefined {
  return c.need?.targets?.find((t) => t.letter === letter);
}

export interface Headline { text: string; tone: "good" | "warn" | "crit" | "neutral"; }

/** One-line "what do I need" for a course card or the course screen. */
export function headline(c: Course, letter: string): Headline {
  const n = c.need;
  if (!n) return { text: c.fromCanvasFallback ? "From Canvas · set weights to see what you need" : "No grading weights yet", tone: "neutral" };
  if (n.complete) {
    const fl = n.finalLetter ?? c.letter;
    return { text: `Final: ${pct(n.finalPercent ?? c.currentPercent)}${fl ? ` (${fl})` : ""}`, tone: "good" };
  }
  const t = findTarget(c, letter);
  if (!t) return { text: `No ${letter} cutoff for this course`, tone: "neutral" };
  const rest = `${+n.remainingWeight.toFixed(2)}%`;
  if (t.status === "locked") return { text: `${t.letter} is locked in (${pct(t.minPercent, 0)} cutoff)`, tone: "good" };
  if (t.status === "out_of_reach") return { text: `${t.letter} is out of reach (needs ${pct(t.neededPercent, 1)} on the remaining ${rest})`, tone: "crit" };
  return { text: `${t.letter} needs ${pct(t.neededPercent, 1)} on the remaining ${rest}`, tone: t.neededPercent > 90 ? "warn" : "neutral" };
}
