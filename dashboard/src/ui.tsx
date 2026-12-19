import { Component, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode, type RefObject } from "react";
import { AlertTriangle, CheckCircle2, CircleAlert, Clock, Lock, Minus, Monitor, Moon, Sun } from "lucide-react";
import { storage } from "./lib";
import { settingsApi } from "./syncTypes";
import type { TermData } from "./types";

export function Section({ title, sub, right, children, className = "" }: {
  title: string; sub?: React.ReactNode; right?: React.ReactNode; children: React.ReactNode; className?: string;
}) {
  return (
    <section className={`card min-w-0 p-4 sm:p-5 ${className}`}>
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <div>
          <h2 className="text-base font-semibold">{title}</h2>
          {sub && <p className="mt-0.5 text-sm text-muted">{sub}</p>}
        </div>
        {right}
      </div>
      {children}
    </section>
  );
}

export function EstBadge() {
  return (
    <span title="The syllabus publishes no letter scale, so this letter is an estimate."
      className="ml-1.5 inline-block rounded border border-hair px-1.5 py-px align-middle text-[11px] font-medium uppercase tracking-wide text-muted">
      est.
    </span>
  );
}

const PILL = "ml-1.5 inline-block whitespace-nowrap rounded border border-hair px-1.5 py-px align-middle text-[11px] font-medium tracking-wide text-muted";

/** A graded mark that the category's "drop lowest" rule leaves out. */
export function DroppedBadge() {
  return <span title="Not used in your grade: lowest mark dropped in this category" className={PILL}>dropped</span>;
}

export function PassFailBadge() {
  return <span title="Pass/Fail course: not counted in your GPA" className={PILL}>Pass/Fail</span>;
}

/** Courses the student hid, each with a button to bring it back. Shows nothing when there are none. */
export function HiddenCourses({ data, onChanged }: { data: TermData; onChanged: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const hidden = data.hiddenCourses ?? [];
  if (hidden.length === 0) return null;
  const unhide = async (slug: string) => {
    setBusy(slug);
    setError(null);
    try { await settingsApi.unhide(slug, data.termId); onChanged(); }
    catch (e) { setError((e as Error).message || "The course could not be shown again."); }
    finally { setBusy(null); }
  };
  return (
    <details className="card px-4 py-3 text-sm">
      <summary className="cursor-pointer select-none text-muted hover:text-ink">Hidden courses ({hidden.length})</summary>
      <ul className="mt-2">
        {hidden.map((h) => (
          <li key={h.slug} className="flex items-center gap-3 border-t border-hair py-2">
            <span className="min-w-0 flex-1 truncate"><span className="font-medium">{h.code}</span> <span className="text-muted">{h.title}</span></span>
            <button type="button" className="btn !px-2.5 !py-1 text-xs" disabled={busy != null} onClick={() => unhide(h.slug)} aria-label={`Unhide ${h.code}`}>
              {busy === h.slug ? "Unhiding…" : "Unhide"}
            </button>
          </li>
        ))}
      </ul>
      {error && <p role="alert" className="mt-1 text-crit">{error}</p>}
    </details>
  );
}

export function Dot({ color, className = "" }: { color: string; className?: string }) {
  return <span aria-hidden className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${className}`} style={{ background: color }} />;
}

export function Stat({ label, value, sub }: { label: string; value: React.ReactNode; sub?: React.ReactNode }) {
  return (
    <div className="card px-4 py-3">
      <div className="text-xs text-muted">{label}</div>
      <div className="mt-0.5 text-2xl font-semibold leading-tight">{value}</div>
      {sub && <div className="mt-0.5 text-xs text-muted">{sub}</div>}
    </div>
  );
}

type Tone = "good" | "warn" | "crit" | "neutral";
export function StatusTag({ tone, label, icon }: { tone: Tone; label: string; icon?: "check" | "alert" | "lock" | "clock" | "minus" }) {
  const Icon = { check: CheckCircle2, alert: CircleAlert, lock: Lock, clock: Clock, minus: Minus }[icon ?? (tone === "good" ? "check" : tone === "neutral" ? "clock" : "alert")];
  const cls = { good: "text-good", warn: "text-warn", crit: "text-crit", neutral: "text-muted" }[tone];
  return (
    <span className={`inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium ${cls}`}>
      <Icon size={13} aria-hidden /> {label}
    </span>
  );
}

export function WarningsIcon() { return <AlertTriangle size={14} aria-hidden />; }

export function Empty({ children }: { children: React.ReactNode }) {
  return <p className="rounded-lg border border-dashed border-hair px-3 py-4 text-sm text-muted">{children}</p>;
}

/** Table view for a chart: the same numbers, reachable without hover or colour. */
export function TableView({ columns, rows }: { columns: string[]; rows: (string | number)[][] }) {
  return (
    <details className="mt-3 text-sm">
      <summary className="cursor-pointer select-none text-muted hover:text-ink">Table view</summary>
      <div className="mt-2 max-h-64 overflow-auto rounded-lg border border-hair">
        <table className="w-full tnum text-left text-xs">
          <thead className="sticky top-0 bg-surface text-muted">
            <tr>{columns.map((c) => <th key={c} className="px-2.5 py-1.5 font-medium">{c}</th>)}</tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} className="border-t border-hair">
                {r.map((v, j) => <td key={j} className="px-2.5 py-1">{v}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

export function Legend({ items }: { items: { label: string; color: string; shape?: "dot" | "ring" | "line" | "square" }[] }) {
  return (
    <ul className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
      {items.map((it) => (
        <li key={it.label} className="flex items-center gap-1.5">
          {it.shape === "ring" ? (
            <span aria-hidden className="inline-block h-2.5 w-2.5 rounded-full border-2" style={{ borderColor: it.color }} />
          ) : it.shape === "line" ? (
            <span aria-hidden className="inline-block h-0.5 w-4 rounded" style={{ background: it.color }} />
          ) : it.shape === "square" ? (
            <span aria-hidden className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: it.color }} />
          ) : (
            <Dot color={it.color} />
          )}
          {it.label}
        </li>
      ))}
    </ul>
  );
}

export function ChartTooltipBox({ children }: { children: React.ReactNode }) {
  return (
    <div className="max-w-[260px] rounded-lg border border-hair bg-surface px-3 py-2 text-xs shadow-lg" style={{ color: "var(--ink)" }}>
      {children}
    </div>
  );
}

// ---------- dialogs ----------
const FOCUSABLE = "a[href],button,input,select,textarea,summary,[tabindex]";
/** Elements Tab can land on: enabled, not tabindex=-1, and visible. */
export const tabbables = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) =>
  x.tabIndex >= 0 && !(x as HTMLButtonElement).disabled && x.getClientRects().length > 0 && getComputedStyle(x).visibility !== "hidden");

/** Keeps keyboard focus inside an open dialog, handles Escape, and gives focus back on close. */
export function useDialog(ref: RefObject<HTMLElement | null>, open: boolean, onEscape: () => void) {
  const escape = useRef(onEscape);
  escape.current = onEscape;
  useLayoutEffect(() => {
    if (!open) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ref.current?.focus({ preventScroll: true });
    return () => { requestAnimationFrame(() => { if (opener && document.contains(opener)) opener.focus({ preventScroll: true }); }); };
  }, [open, ref]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      const d = ref.current;
      // The command palette can open above a dialog and then owns the keyboard.
      if (!d || e.defaultPrevented || document.querySelector(".palette")) return;
      if (e.key === "Escape") { e.preventDefault(); escape.current(); return; }
      if (e.key !== "Tab") return;
      const items = tabbables(d);
      if (items.length === 0) { e.preventDefault(); d.focus(); return; }
      const first = items[0], last = items[items.length - 1], at = document.activeElement;
      if (!d.contains(at) || at === d) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
      else if (e.shiftKey && at === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && at === last) { e.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, ref]);
}

export const dialogPanelStyle: React.CSSProperties = {
  background: "var(--glass-solid)", borderColor: "var(--glass-border)", boxShadow: "0 24px 80px rgba(10,12,30,0.35), inset 0 1px 0 var(--glass-hi)",
  animation: "pop 0.18s cubic-bezier(0.22,1,0.36,1) both",
};
export const inputCls =
  "w-full rounded-xl border border-hair bg-transparent px-3 py-2 text-sm outline-none transition-shadow placeholder:text-muted focus:border-[var(--accent)] focus:shadow-[0_0_0_3px_var(--accent-soft)] aria-[invalid=true]:border-[var(--crit)]";

const THEME_EVENT = "cs:theme-change";
export type ThemeMode = "auto" | "light" | "dark";
export const getTheme = (): ThemeMode => themeNow;
const isTheme = (v: string | null): v is ThemeMode => v === "auto" || v === "light" || v === "dark";
const savedTheme = storage.get("cs:theme");
/** Held here too, so the button still works when storage is blocked. */
let themeNow: ThemeMode = isTheme(savedTheme) ? savedTheme : "auto";
function applyTheme(mode: ThemeMode) {
  const root = document.documentElement;
  if (mode === "auto") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", mode);
}
export function cycleTheme() {
  const cur = getTheme();
  const next: ThemeMode = cur === "auto" ? "light" : cur === "light" ? "dark" : "auto";
  themeNow = next;
  storage.set("cs:theme", next);
  applyTheme(next);
  window.dispatchEvent(new Event(THEME_EVENT));
}
export function useTheme(): ThemeMode {
  const [mode, setMode] = useState<ThemeMode>(getTheme);
  useEffect(() => {
    applyTheme(getTheme());
    const h = () => setMode(getTheme());
    window.addEventListener(THEME_EVENT, h);
    return () => window.removeEventListener(THEME_EVENT, h);
  }, []);
  return mode;
}
export const themeIcon = (mode: ThemeMode) => (mode === "auto" ? Monitor : mode === "light" ? Sun : Moon);

// ---------- code splitting ----------
type LoadedComponent<P> = ComponentType<P> | { default: ComponentType<P> };

/** Suspense-free lazy component loader (avoids React 19's 300ms Suspense reveal delay). */
export function deferred<P extends object>(load: () => Promise<LoadedComponent<P>>, fallback: ReactNode = null) {
  let Ready: ComponentType<P> | null = null;
  let pending: Promise<void> | null = null;
  const preload = () =>
    (pending ??= load().then(
      (c) => { Ready = typeof c === "object" && c !== null && "default" in c ? c.default : c; },
      (e) => { pending = null; throw e; },
    ));
  return function Deferred(props: P) {
    const [, loaded] = useState(0);
    const [error, setError] = useState<unknown>(null);
    const hasReady = Ready != null;
    useEffect(() => {
      if (hasReady) return;
      let on = true;
      if (Ready) { loaded((n) => n + 1); return; }
      preload().then(() => on && loaded((n) => n + 1), (e) => on && setError(e));
      return () => { on = false; };
    }, [hasReady]);
    if (error) throw error;
    return Ready ? <Ready {...props} /> : <>{fallback}</>;
  };
}

/** Catches failed dynamic chunk imports (e.g. server restarted or rebuilt while a tab stayed open). */
export class ChunkErrorBoundary extends Component<{ children: ReactNode; resetKey?: string }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() {}
  componentDidUpdate(prev: { resetKey?: string }) {
    if (this.state.failed && prev.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section className="card flex flex-wrap items-center gap-3 p-4 text-sm" role="alert">
        <CircleAlert size={16} aria-hidden className="shrink-0 text-crit" />
        <p className="min-w-0 flex-1">
          <span className="font-medium">This view could not be loaded.</span>{" "}
          <span className="text-muted">SFU Grade Hub may have restarted or updated. Reload to try again.</span>
        </p>
        <button type="button" className="btn" onClick={() => window.location.reload()}>Reload</button>
      </section>
    );
  }
}
