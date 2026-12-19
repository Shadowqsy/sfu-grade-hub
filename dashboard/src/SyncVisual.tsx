import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { Check } from "lucide-react";
import type { AuthStatus, SyncDiff, SyncEvent, SyncMode, SyncStageId } from "./syncTypes";
import "./syncVisual.css";

/* ---------------- shared contract (SyncModal and SyncOrb import these) ---------------- */

export type SyncVisualState = "standby" | "running" | "success" | "warning" | "error";
export interface SyncCourse { slug: string; code: string; title: string }
export type SyncSourceId = "canvas" | "coursys" | "crowdmark" | "cache";
/** "off": this source is not connected (Canvas token only, or skipped at sign-in). It is not a failure. */
export type SyncSourceState = "pending" | "active" | "done" | "warn" | "error" | "off";

export interface SourceSummary {
  id: SyncSourceId;
  label: string;
  /** CSS colour, e.g. "var(--s1)". */
  color: string;
  state: SyncSourceState;
  /** Short state text, e.g. "Reading". */
  stateText: string;
  /** Ready to print, e.g. "62 assignments · 5 courses". Never contains a grade. */
  countText: string;
}
export interface SourceInput { mode: SyncMode; stage: SyncStageId | null; state: SyncVisualState; events: SyncEvent[]; auth?: AuthStatus | null }

/* ---------------- source state & counts ---------------- */

interface Source { id: SyncSourceId; label: string; color: string; stages: SyncStageId[]; unit: NonNullable<SyncEvent["unit"]> }

const REMOTE: Source[] = [
  { id: "canvas", label: "Canvas", color: "var(--s1)", stages: ["canvas", "syllabus"], unit: "assignment" },
  { id: "coursys", label: "CourSys", color: "var(--s7)", stages: ["coursys"], unit: "activity" },
  { id: "crowdmark", label: "Crowdmark", color: "var(--s2)", stages: ["crowdmark", "copies"], unit: "assessment" },
];
const LOCAL: Source[] = [{ id: "cache", label: "Local Cache", color: "var(--s3)", stages: ["starting", "stats"], unit: "deadline" }];
const STAGE_ORDER: SyncStageId[] = ["starting", "login", "canvas", "syllabus", "coursys", "crowdmark", "copies", "stats", "done"];
const STATE_TEXT: Record<SyncSourceState, string> = { pending: "Waiting", active: "Reading", done: "Received", warn: "Some skipped", error: "Interrupted", off: "Not connected" };

const rank = (s: SyncStageId | null | undefined) => (s ? STAGE_ORDER.indexOf(s) : -1);
const textOf = (e: SyncEvent) => `${e.label ?? ""} ${e.detail ?? ""}`;
const plural = (n: number, one: string) => `${n.toLocaleString()} ${n === 1 ? one : /y$/.test(one) ? one.replace(/y$/, "ies") : `${one}s`}`;

/** Events worth a pulse: everything but raw log lines and the final "complete". */
export const countSignals = (events: SyncEvent[]) => events.filter((e) => e.kind === "item" || e.kind === "stage" || e.kind === "warning" || e.kind === "auth").length;

/** The source an event belongs to: named by the event, else the one its stage reads. */
const sourceOf = (e: SyncEvent): SyncSourceId | null =>
  e.source ?? [...REMOTE, ...LOCAL].find((s) => e.stage != null && s.stages.includes(e.stage))?.id ?? null;

/** Newest sign-in state per source in this run. */
export function authStates(events: SyncEvent[]): Partial<Record<SyncSourceId, NonNullable<SyncEvent["authState"]>>> {
  const out: ReturnType<typeof authStates> = {};
  for (const e of events) if (e.kind === "auth" && e.source && e.authState) out[e.source] = e.authState;
  return out;
}

/** Sources this run cannot read because the student has not connected them. */
function offSources({ mode, stage, events, auth }: SourceInput): Set<SyncSourceId> {
  const off = new Set<SyncSourceId>();
  if (mode === "offline") return off;
  const seen = new Set(events.filter((e) => e.kind === "item").map(sourceOf));
  const signIn = authStates(events);
  const signedIn = rank(stage) > rank("login");
  for (const id of ["coursys", "crowdmark"] as const) {
    if (seen.has(id)) continue;
    const s = signIn[id];
    if (s ? s === "skipped" || (s === "waiting" && signedIn) : mode !== "login" && (auth?.method === "token" || auth?.[id].state === "missing")) off.add(id);
  }
  return off;
}

function sourceStates(sources: Source[], input: SourceInput): SyncSourceState[] {
  const { mode, stage, state, events } = input;
  const off = offSources(input);
  const withOff = (states: SyncSourceState[]) => states.map((x, i): SyncSourceState => (off.has(sources[i].id) ? "off" : x));
  if (state === "standby") return withOff(sources.map(() => "pending"));
  const warned = new Set(events.filter((e) => e.kind === "warning").map(sourceOf));
  const settled = (s: Source): SyncSourceState => (warned.has(s.id) ? "warn" : "done");
  if (state === "success") return withOff(sources.map(settled));

  const peak = Math.max(rank(stage), ...events.filter((e) => e.kind === "stage").map((e) => rank(e.stage)));
  const base = sources.map((s): SyncSourceState => {
    if (s.id === "cache") return "active";
    if (stage && s.stages.includes(stage)) return "active";
    if (s.id === "canvas" && mode !== "login" && peak <= 0) return "active";
    return s.stages.some((x) => rank(x) <= peak) ? settled(s) : "pending";
  });
  if (state === "running") return withOff(base);
  // Finished, but from saved data: nothing live was read.
  if (warned.has("cache")) return withOff(sources.map(() => "warn"));

  // Stopped early: blame the site named by the last warning, else whatever was being read.
  const site = events.filter((e) => e.kind === "warning" && e.source && e.source !== "cache").at(-1)?.source;
  return withOff(base.map((b, i) => {
    if (site) return sources[i].id === site ? "error" : b === "active" ? "pending" : b;
    return b === "active" ? "error" : b;
  }));
}

/** Uses the structured counts only. Never print event text here: it can hold a mark. */
function sourceCounts(src: Source, events: SyncEvent[]): string | null {
  // Keyed by label (the course): a course can be reported again with a running total.
  const byUnit = new Map<string, Map<string, number>>();
  for (const e of events) {
    if (e.kind !== "item" || e.count == null || !e.unit || sourceOf(e) !== src.id) continue;
    const per = byUnit.get(e.unit) ?? new Map<string, number>();
    per.set(e.label ?? "", e.count);
    byUnit.set(e.unit, per);
  }
  const unit = byUnit.has(src.unit) ? src.unit : [...byUnit.keys()][0];
  if (!unit) return null;
  const per = byUnit.get(unit)!;
  const total = plural([...per.values()].reduce((a, b) => a + b, 0), unit);
  const courses = [...per.keys()].filter(Boolean).length;
  return courses > 0 && src.id !== "cache" ? `${total} · ${plural(courses, "course")}` : total;
}

/** One row per source: three remote sites, or the local cache for an offline rebuild. */
export function summarizeSources(input: SourceInput): SourceSummary[] {
  const sources = input.mode === "offline" ? LOCAL : REMOTE;
  const states = sourceStates(sources, input);
  return sources.map((src, i) => {
    const state = states[i];
    const count = input.state === "standby" || state === "off" ? null : sourceCounts(src, input.events);
    const fallback = { pending: "No data yet", active: "Listening…", done: "No count reported", warn: "See warnings", error: "Stopped here", off: "Sign in with SFU to add it" }[state];
    return { id: src.id, label: src.label, color: src.color, state, stateText: STATE_TEXT[state], countText: count ?? fallback };
  });
}

/* ---------------- motion helpers ---------------- */

const REDUCE = "(prefers-reduced-motion: reduce)";
const subscribeReduce = (cb: () => void) => {
  const m = window.matchMedia(REDUCE);
  m.addEventListener("change", cb);
  return () => m.removeEventListener("change", cb);
};
export function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribeReduce, () => window.matchMedia(REDUCE).matches, () => false);
}

/**
 * Eases toward `target`. Starts at the target, so opening on a half-finished sync doesn't count up from zero.
 * A new `resetKey` (a new run) restarts from 0 so progress only ever rises within a run.
 */
export function useTween(target: number, ms = 900, resetKey = ""): number {
  const reduced = useReducedMotion();
  const [state, setState] = useState({ key: resetKey, value: target });
  const cur = useRef(target);
  const key = useRef(resetKey);
  useEffect(() => {
    if (key.current !== resetKey) { key.current = resetKey; cur.current = 0; }
    if (reduced) { cur.current = target; setState({ key: resetKey, value: target }); return; }
    const from = cur.current;
    if (from === target) { setState({ key: resetKey, value: target }); return; }
    const t0 = performance.now();
    let raf = 0;
    const tick = (t: number) => {
      const k = Math.min(1, (t - t0) / ms);
      cur.current = from + (target - from) * (1 - Math.pow(1 - k, 3));
      setState({ key: resetKey, value: cur.current });
      if (k < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target, ms, reduced, resetKey]);
  if (reduced) return target;
  // Until the effect catches up with a new run, show 0 rather than the last run's value.
  return state.key === resetKey ? state.value : 0;
}

/** Rolls from `from` to `to` once (after `delay` ms). Screen readers get only the final value, once. */
export function CountUp({ from, to, decimals = 2, delay = 0, duration = 1600 }: { from: number; to: number; decimals?: number; delay?: number; duration?: number }) {
  const reduced = useReducedMotion();
  const [value, setValue] = useState(reduced ? to : from);
  useEffect(() => {
    if (reduced) { setValue(to); return; }
    setValue(from);
    const t0 = performance.now() + delay;
    let raf = 0;
    const tick = (t: number) => {
      const k = Math.min(1, Math.max(0, (t - t0) / duration));
      setValue(from + (to - from) * (k === 1 ? 1 : 1 - Math.pow(2, -10 * k)));
      if (k < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [from, to, delay, duration, reduced]);
  return (
    <>
      <span aria-hidden>{[...value.toFixed(decimals)].map((ch, i) => (ch === "." ? <span key={i} className="sync-point">.</span> : ch))}</span>
      <span className="sr-only">{to.toFixed(decimals)}</span>
    </>
  );
}

/* ---------------- sources ---------------- */

/** Three slim lines (or one for an offline rebuild). Shown once per page. */
export function SourceLines({ sources }: { sources: SourceSummary[] }) {
  return (
    <ul className="sync-sources" aria-label="Sources" style={{ "--n": sources.length } as CSSProperties}>
      {sources.map((s) => (
        <li key={s.id} className="sync-src" data-state={s.state} style={{ "--c": s.color } as CSSProperties}>
          <span className="sync-src-name">{s.label}</span>
          <span className="sync-src-state">{s.stateText}</span>
          <span className="sync-src-count tnum">{s.countText}</span>
        </li>
      ))}
    </ul>
  );
}

/* ---------------- courses ---------------- */

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Matches "DEMO 100", "demo-100", "DEMO100"; not "DEMO 1000". */
function courseMatcher(c: SyncCourse): RegExp {
  const forms = [c.code, c.slug].filter(Boolean).map((s) => s.trim().split(/[\s_-]+/).map(escapeRe).join("[\\s_-]*"));
  return new RegExp(`(?<![a-z0-9])(?:${forms.join("|")})(?![a-z0-9])`, "i");
}

/** Course codes that light up as their data arrives, then carry their grade change. */
export function CourseList({ courses, events, state, diff }: { courses: SyncCourse[]; events: SyncEvent[]; state: SyncVisualState; diff: SyncDiff | null }) {
  const slots = useMemo(() => courses.map((c) => c.slug).sort(), [courses]);
  const mentions = useMemo(() => {
    // Not "starting": a line there can name every course before any is read.
    const texts = events.filter((e) => e.kind === "item" && e.stage !== "starting").map(textOf);
    return courses.map((c) => {
      const re = courseMatcher(c);
      return texts.filter((t) => re.test(t)).length;
    });
  }, [courses, events]);

  return (
    <ul className="sync-courses" aria-label="Courses in this sync">
      {courses.map((c, i) => {
        const delta = state === "success" ? diff?.courseDeltas.find((x) => x.slug === c.slug) : undefined;
        const status = delta ? "changed" : state === "success" ? "synced" : state !== "standby" && mentions[i] > 0 ? "seen" : "idle";
        const points = delta?.delta != null && Math.abs(delta.delta) >= 0.05 ? delta.delta : null;
        return (
          <li key={c.slug} className="sync-course" data-status={status} title={c.title}
            style={{ "--c": `var(--s${(slots.indexOf(c.slug) % 8) + 1})` } as CSSProperties}>
            <span className="sync-course-dot" aria-hidden />
            {c.code}
            {delta && (
              <span className={`grade-val tnum ${points == null ? "" : points > 0 ? "sync-up" : "sync-down"}`}>
                {points == null ? "Updated" : `${points > 0 ? "+" : "−"}${Math.abs(points).toFixed(1)}`}
              </span>
            )}
            {(status === "synced" || status === "changed") && <Check size={12} strokeWidth={3} className="sync-course-check" aria-hidden />}
            <span className="sr-only">{status === "idle" ? "" : status === "seen" ? "data received" : "synced"}</span>
          </li>
        );
      })}
    </ul>
  );
}
