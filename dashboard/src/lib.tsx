import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { normalizeTerm } from "./scheme";
import type { Assessment, Course, Deadline, Exam, IndexFile, TermData } from "./types";

export { counts, gpaCourses, inGrade, isGraded, normalizeTerm } from "./scheme";

// ---------- safe storage ----------
/** localStorage throws when the browser blocks it or it is full; the app must keep working then. */
export const storage = {
  get(key: string): string | null { try { return localStorage.getItem(key); } catch { return null; } },
  set(key: string, value: string) { try { localStorage.setItem(key, value); } catch { /* kept for this visit only */ } },
  remove(key: string) { try { localStorage.removeItem(key); } catch { /* nothing saved */ } },
  json(key: string): unknown { try { return JSON.parse(this.get(key) ?? "null"); } catch { return null; } },
};

// ---------- platform ----------
const IS_MAC = typeof navigator !== "undefined" && /mac|iphone|ipad|ipod/i.test(`${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`);
/** Prefix for a shortcut label: `${modKey()}K` is "⌘K" on a Mac and "Ctrl+K" elsewhere. */
export const modKey = (): string => (IS_MAC ? "⌘" : "Ctrl+");

// ---------- data loading ----------
export type DataStatus = "loading" | "empty" | "ready" | "error";

interface Ctx {
  status: DataStatus;
  index: IndexFile | null;
  termId: string | null;
  setTermId: (id: string) => void;
  data: TermData | null;
  allTerms: TermData[];
  reload: () => void;
  /** Also set beside older data that is still shown, when refreshing it failed. */
  error: string | null;
  loading: boolean;
}
const DataCtx = createContext<Ctx>({ status: "loading", index: null, termId: null, setTermId: () => {}, data: null, allTerms: [], reload: () => {}, error: null, loading: true });
export const useData = () => useContext(DataCtx);

const TERM_KEY = "cs:term";

/** The parsed file, or null when it isn't there. A static host answers a missing file with an HTML page and status 200. */
async function loadJson(url: string, signal: AbortSignal): Promise<unknown> {
  const name = url.split("/").pop();
  const r = await fetch(url, { cache: "no-store", signal }).catch((e: unknown) => {
    if ((e as Error)?.name === "AbortError") throw e;
    throw new Error("SFU Grade Hub is not answering. Start it again, then retry.");
  });
  if (r.status === 404) { void r.body?.cancel().catch(() => {}); return null; }
  if (!r.ok) { void r.body?.cancel().catch(() => {}); throw new Error(`${name} could not be read (HTTP ${r.status}).`); }
  if (!(r.headers.get("content-type") ?? "").includes("json")) { void r.body?.cancel().catch(() => {}); return null; }
  return r.json().catch(() => { throw new Error(`${name} is damaged. Run a sync to rebuild it.`); });
}

/** A term with something to show. Hidden courses count, or hiding the last one would leave no way to bring it back. */
const hasCourses = (t: TermData) => t.courses.length > 0 || (t.hiddenCourses?.length ?? 0) > 0;

interface Loaded { index: IndexFile | null; terms: Record<string, TermData>; failed: Record<string, string> }

export function DataProvider({ children }: { children: React.ReactNode }) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [chosen, setChosen] = useState<string | null>(() => storage.get(TERM_KEY));
  const [error, setError] = useState<string | null>(null);
  const [rev, setRev] = useState(0);

  const reload = useCallback(() => { setError(null); setRev((r) => r + 1); }, []);
  const setTermId = useCallback((id: string) => { storage.set(TERM_KEY, id); setChosen(id); }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    const load = async () => {
      const index = (await loadJson("/data/index.json", ctrl.signal)) as IndexFile | null;
      const refs = Array.isArray(index?.terms) ? index.terms : [];
      if (!index || refs.length === 0) { setLoaded({ index: null, terms: {}, failed: {} }); return; }
      const terms: Record<string, TermData> = {}, failed: Record<string, string> = {};
      await Promise.all(refs.map(async (t) => {
        try {
          const raw = (await loadJson(`/data/${t.file}`, ctrl.signal)) as TermData | null;
          if (!raw || !Array.isArray(raw.courses)) throw new Error(`${t.file} is missing or damaged. Run a sync to rebuild it.`);
          terms[t.id] = normalizeTerm(raw);
        } catch (e) {
          if (ctrl.signal.aborted) throw e;
          failed[t.id] = (e as Error).message;
        }
      }));
      setLoaded((prev) => {
        // Keep showing the last good copy of a term that could not be refreshed.
        for (const id of Object.keys(failed)) if (prev?.terms[id]) terms[id] = prev.terms[id];
        return { index, terms, failed };
      });
    };
    load().catch((e: unknown) => { if (!ctrl.signal.aborted) setError((e as Error)?.message || "The data could not be loaded."); });
    return () => ctrl.abort();
  }, [rev]);

  const value = useMemo((): Ctx => {
    const index = loaded?.index ?? null;
    const refs = index?.terms ?? [];
    const pick = (id: string | null | undefined) => (refs.some((t) => t.id === id) ? id! : null);
    const termId = pick(chosen) ?? pick(index?.current) ?? refs[0]?.id ?? null;
    const allTerms = refs.flatMap((t) => loaded?.terms[t.id] ?? []);
    const empty = loaded != null && Object.keys(loaded.failed).length === 0 && !allTerms.some(hasCourses);
    const data = empty || termId == null ? null : loaded?.terms[termId] ?? null;
    const problem = error ?? (termId != null ? loaded?.failed[termId] ?? null : null);
    const status: DataStatus = data ? "ready" : problem ? "error" : empty ? "empty" : "loading";
    return { status, index, termId, setTermId, data, allTerms, reload, error: problem, loading: status === "loading" };
  }, [loaded, chosen, error, reload, setTermId]);

  return <DataCtx.Provider value={value}>{children}</DataCtx.Provider>;
}

// ---------- persisted state ----------
// Every hook on the same key stays in sync (same-tab event + other tabs' storage event),
// and the value is re-read when the key changes (e.g. navigating to another course).
const STORED_EVENT = "cs:stored";
export function useStored(key: string, initial: string): [string, (v: string) => void] {
  const read = () => storage.get(key) ?? initial;
  const [state, setState] = useState(() => ({ key, v: read() }));
  const v = state.key === key ? state.v : read();
  useEffect(() => {
    setState({ key, v: read() });
    const sync = (e: Event) => {
      if (e instanceof StorageEvent) { if (e.key === key) setState({ key, v: read() }); return; }
      // The event carries the value, so this works even when storage is blocked.
      const d = (e as CustomEvent<{ key: string; v: string }>).detail;
      if (d.key === key) setState(d);
    };
    window.addEventListener(STORED_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => { window.removeEventListener(STORED_EVENT, sync); window.removeEventListener("storage", sync); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, initial]);
  return [v, (n) => {
    storage.set(key, n);
    setState({ key, v: n });
    window.dispatchEvent(new CustomEvent(STORED_EVENT, { detail: { key, v: n } }));
  }];
}

// ---------- colours ----------
// Course colour = fixed slot in the categorical palette by sorted slug, so it never changes with filtering.
export function courseColor(slug: string, courses: Course[]): string {
  const order = [...courses].map((c) => c.slug).sort();
  return `var(--s${(Math.max(0, order.indexOf(slug)) % 8) + 1})`;
}

// ---------- dates ----------
export function parseDay(s: string): Date {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
}
export function dayMs(s: string): number { return parseDay(s).getTime(); }
const fmtDay = new Intl.DateTimeFormat("en-CA", { month: "short", day: "numeric" });
const fmtDayYear = new Intl.DateTimeFormat("en-CA", { month: "short", day: "numeric", year: "numeric" });
const fmtDayDow = new Intl.DateTimeFormat("en-CA", { weekday: "short", month: "short", day: "numeric" });
const fmtTime = new Intl.DateTimeFormat("en-CA", { hour: "numeric", minute: "2-digit" });
export const shortDate = (s: string | null) => (s ? fmtDay.format(parseDay(s)) : "—");
export const longDate = (s: string | null) => (s ? fmtDayYear.format(parseDay(s)) : "—");
export const dowDate = (d: Date) => fmtDayDow.format(d);
export const msShort = (ms: number) => fmtDay.format(new Date(ms));
export function syncedLabel(iso: string | null): string {
  if (!iso) return "never";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "never";
  const mins = Math.round((Date.now() - d.getTime()) / 60000);
  const rel = mins < 1 ? "just now" : mins < 60 ? `${mins} min ago` : mins < 48 * 60 ? `${Math.round(mins / 60)} h ago` : `${Math.round(mins / 1440)} d ago`;
  return `${fmtDay.format(d)}, ${fmtTime.format(d)} (${rel})`;
}

export function examStart(e: Exam): Date {
  const [y, m, d] = e.date.split("-").map(Number);
  const [hh, mm] = (e.startTime ?? "00:00").split(":").map(Number);
  return new Date(y, m - 1, d, hh, mm);
}
export function countdown(to: Date, now: Date): string {
  const ms = to.getTime() - now.getTime();
  const abs = Math.abs(ms);
  const days = Math.floor(abs / 864e5);
  const hours = Math.floor((abs % 864e5) / 36e5);
  const mins = Math.floor((abs % 36e5) / 6e4);
  const t = days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
  return ms >= 0 ? `in ${t}` : `${t} ago`;
}

// ---------- numbers ----------
export const pct = (n: number | null | undefined, dp = 2) =>
  n == null || Number.isNaN(n) ? "—" : `${(+n.toFixed(dp)).toString()}%`;
export const num = (n: number | null | undefined) => (n == null || Number.isNaN(n) ? "—" : (+n.toFixed(2)).toString());

export function assessmentPercent(a: Assessment): number | null {
  if (a.percent != null) return a.percent;
  if (a.score != null && a.outOf > 0) return (a.score / a.outOf) * 100;
  return null;
}

export const coverageNote = (ca: { coverage: number | null }) =>
  ca.coverage != null && ca.coverage < 0.95 ? `class data for ${Math.round(ca.coverage * 100)}% of marks` : null;

export function deadlineStatus(d: Deadline, now: Date): "missing" | "late" | "submitted" | "open" {
  const past = d.dueAt != null && new Date(d.dueAt).getTime() < now.getTime();
  if (d.submissionState === "missing") return "missing";
  if (d.submissionState === "submitted" || d.submitted) return "submitted";
  if (past && d.submissionState === "pending") return "late";
  return "open";
}

export function fileHref(copyPath: string): string {
  return "/files/" + copyPath.split("/").map(encodeURIComponent).join("/");
}
/** Only allow http(s) URLs on synced external links. */
export const webUrl = (u?: string | null): string | undefined => (u && /^https?:\/\//i.test(u) ? u : undefined);
export const EMPTY_NOTE = "no class data";

/** Evenly spaced day-aligned ticks across [min, max] (ms). */
export function timeTicks(min: number, max: number, n = 5): number[] {
  if (n <= 1) return [new Date(min).setHours(0, 0, 0, 0)];
  const out: number[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < n; i++) {
    const d = new Date(min + ((max - min) * i) / (n - 1));
    d.setHours(0, 0, 0, 0);
    if (!seen.has(d.getTime())) { seen.add(d.getTime()); out.push(d.getTime()); }
  }
  return out;
}

/** "Top X%" from a percentile, clamped to 1–100. */
const topPercent = (percentile: number) => Math.min(100, Math.max(1, Math.round(100 - percentile)));

/** "top 28%" / "class high" for an assessment, or null when the class stats don't allow a rank. */
export function rankLabel(a: Assessment): string | null {
  const s = a.standing;
  if (!s) return null;
  if (s.top) return "class high";
  if (s.method === "exact" && s.rank != null && s.students != null) return `#${s.rank} of ${s.students}`;
  return `top ${topPercent(s.percentile)}%`;
}
export function rankTitle(a: Assessment): string {
  const s = a.standing;
  if (!s) return "";
  const highNote = a.class?.highPercent != null ? ` · class high ${pct(a.class.highPercent, 1)}` : "";
  if (s.method === "exact" && s.rank != null && s.students != null) {
    const topPct = topPercent(s.percentile);
    const others = (s.tied ?? 1) - 1;
    const tiedNote = others > 0 ? `, tied with ${others} other${others === 1 ? "" : "s"}` : "";
    return `Exact rank from Crowdmark's class distribution: #${s.rank} of ${s.students}${tiedNote} (top ${topPct}%${highNote}).`;
  }
  const estimate = s.method === "quartiles"
    ? `Estimate from the class quartiles: about ${Math.round(s.percentile)}% of the class scored at or below you`
    : `Estimate from the class mean and standard deviation (bell curve): about ${Math.round(s.percentile)}% of the class scored at or below you`;
  return `${estimate}${highNote}.`;
}

/** Friendly title: Canvas "Finals [date and room]" items display as "Final Exam". */
export const displayTitle = (a: { title: string }) => (/^Finals \[/.test(a.title) ? "Final Exam" : a.title);
