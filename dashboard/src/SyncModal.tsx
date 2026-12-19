import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { AlertTriangle, ArrowDown, ArrowRight, CalendarClock, Check, CircleAlert, FileText, GraduationCap, KeyRound, Loader2, LogIn, Minus, PanelRight, Play, RefreshCw, ShieldAlert, X } from "lucide-react";
import {
  API_UNAVAILABLE_MESSAGE, ApiError, ApiUnavailableError, authApi, isTypingTarget, syncApi,
  type AuthStatus, type SyncDiff, type SyncEvent, type SyncMode, type SyncResult, type SyncStageId, type SyncStatusResponse,
} from "./syncTypes";
import {
  CountUp, CourseList, SourceLines, authStates, countSignals, summarizeSources, useTween,
  type SyncCourse, type SyncVisualState,
} from "./SyncVisual";
import { useStored } from "./lib";
import { SyncOrb } from "./SyncOrb";
import { tabbables } from "./ui";

/* ---------------- static config ---------------- */

const MODES: { id: SyncMode; label: string; desc: string }[] = [
  { id: "stats", label: "Quick grades", desc: "Marks, deadlines and class averages from Canvas, CourSys and Crowdmark" },
  { id: "full", label: "Full sync", desc: "Quick grades, plus the options below" },
  { id: "offline", label: "Offline", desc: "Recalculate from data already on this computer (no network)" },
  { id: "login", label: "SFU Login", desc: "Opens Chromium to sign in to SFU, then runs a full sync" },
];

/** A request from outside the modal to start a mode as soon as it opens. A new `id` is a new request. */
export interface SyncRequest { id: number; mode: SyncMode }

/** How far the sync has come when each stage starts. Rough checkpoints, not time. */
const FULL_PROGRESS: Partial<Record<SyncStageId, number>> = { starting: 0.03, login: 0.05, canvas: 0.1, syllabus: 0.28, coursys: 0.42, crowdmark: 0.55, copies: 0.7, stats: 0.92 };
const PROGRESS: Record<SyncMode, Partial<Record<SyncStageId, number>>> = {
  stats: { starting: 0.04, canvas: 0.12, coursys: 0.42, crowdmark: 0.62, stats: 0.92 },
  full: FULL_PROGRESS,
  login: FULL_PROGRESS,
  offline: { starting: 0.15, stats: 0.7 },
};

const STAGE_LABEL: Record<SyncStageId, string> = {
  starting: "Starting", login: "Signing in", canvas: "Canvas", syllabus: "Syllabus weights", coursys: "CourSys",
  crowdmark: "Crowdmark", copies: "Crowdmark PDFs", stats: "Calculating grades", done: "Done",
};

/** Which source a stage reads from, as a colour: the orb takes the colour of the site being read. */
const STAGE_COLOR: Record<SyncStageId, string> = {
  starting: "var(--accent)", login: "var(--accent)", canvas: "var(--s1)", syllabus: "var(--s1)", coursys: "var(--s7)",
  crowdmark: "var(--s2)", copies: "var(--s2)", stats: "var(--accent)", done: "var(--good)",
};
const STATE_COLOR: Record<SyncVisualState, string> = {
  standby: "var(--accent)", running: "var(--accent)", success: "var(--good)", warning: "var(--warn)", error: "var(--crit)",
};

/** Fallback for events not marked `sensitive`: scores, percentages and GPAs. "\b[0-4]\.\d\d\b" is the GPA form. */
const SECRET_RE = /%|\d\s*\/\s*\d|\b[0-4]\.\d\d\b/;

type DrawerTab = "activity" | "log";

/* ---------------- helpers ---------------- */

const fmtSecs = (ms: number) => `${(Math.max(0, ms) / 1000).toFixed(ms < 60_000 ? 1 : 0)}s`;
const fmtGpa = (g: number | null | undefined) => (g == null ? "—" : g.toFixed(2));
const fmtPct = (p: number | null | undefined) => (p == null ? "—" : `${Math.round(p * 10) / 10}%`);
const fmtNum = (n: number) => String(Math.round(n * 100) / 100);
const signed = (n: number, digits = 2) => `${n > 0 ? "+" : n < 0 ? "−" : "±"}${Math.abs(n).toFixed(digits)}`;
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

function relTime(ts: string, now: number): string {
  const t = Date.parse(ts);
  if (Number.isNaN(t)) return "";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 3) return "now";
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ago`;
}

function diffIsEmpty(d: SyncDiff | null): boolean {
  if (!d) return true;
  return d.newMarks.length === 0 && d.updatedMarks.length === 0 && d.courseDeltas.length === 0 &&
    d.newDeadlines.length === 0 && d.newExams.length === 0 && (d.gpaDelta == null || Math.abs(d.gpaDelta) < 0.005);
}

function resultFromEvent(ev: SyncEvent, mode: SyncMode): SyncResult {
  const exitCode = ev.exitCode ?? 1;
  return {
    mode,
    exitCode,
    durationMs: ev.durationMs ?? 0,
    finishedAt: ev.ts,
    sessionExpired: !!ev.sessionExpired || exitCode === 3,
    captchaBlocked: !!ev.captchaBlocked || exitCode === 2,
    diff: ev.diff ?? null,
  };
}

/** Highest checkpoint reached, so progress never runs backwards. */
function progressOf(mode: SyncMode, stage: SyncStageId | null, events: SyncEvent[], state: SyncVisualState, copies: boolean): number {
  if (state === "standby") return 0;
  if (state === "success") return 1;
  const at = (s: SyncStageId | null | undefined) =>
    !s ? 0 : s === "crowdmark" && !copies && (mode === "full" || mode === "login") ? 0.65 : PROGRESS[mode][s] ?? 0;
  return Math.max(at(stage), ...events.filter((e) => e.kind === "stage").map((e) => at(e.stage)));
}

type Outcome = "ok" | "cached" | "login" | "captcha" | "cancelled" | "failed";

/** What really happened. Exit code 0 with a "cache" warning means saved data was used because no site could be read. */
function outcomeOf(result: SyncResult, events: SyncEvent[], cancelled: boolean): Outcome {
  if (result.exitCode !== 0 && (cancelled || events.some((e) => e.kind === "log" && /^cancel/i.test(e.detail ?? e.label ?? "")))) return "cancelled";
  if (result.sessionExpired) return "login";
  if (result.captchaBlocked) return "captcha";
  if (result.exitCode !== 0) return "failed";
  return events.some((e) => e.kind === "warning" && e.source === "cache") ? "cached" : "ok";
}
const OUTCOME: Record<Outcome, { state: SyncVisualState; label: string }> = {
  ok: { state: "success", label: "Synced" },
  cached: { state: "warning", label: "Cached data" },
  login: { state: "warning", label: "Login needed" },
  captcha: { state: "warning", label: "CAPTCHA" },
  cancelled: { state: "warning", label: "Cancelled" },
  failed: { state: "error", label: "Stopped" },
};

type NoticeAction = "login" | "token" | "again";

/** Headline, explanation and primary action for every outcome that is not a clean success. */
function noticeOf(outcome: Outcome, result: SyncResult, tokenOnly: boolean): { title: string; text: string; action: NoticeAction } {
  const signIn: NoticeAction = tokenOnly ? "token" : "login";
  switch (outcome) {
    case "failed": return { title: "Sync stopped", text: `Sync stopped (exit code ${result.exitCode}). Open the raw log for details.`, action: "again" };
    case "cancelled": return { title: "Sync cancelled", text: "You stopped this sync before it finished.", action: result.mode === "login" ? "login" : "again" };
    // An offline rebuild never contacts SFU, so signing in would not help.
    case "cached":
      return result.mode === "offline"
        ? { title: "Showing cached data", text: "The rebuild could not update everything, so the app still shows the previous data.", action: "again" }
        : { title: "Showing cached data", text: "The sync could not read the live sites, so your marks may be out of date. An expired sign-in is the usual cause.", action: signIn };
    case "login":
      if (tokenOnly) return { title: "Canvas did not accept your token", text: "It may have expired or been deleted. Create a new one, or sign in with SFU.", action: "token" };
      return result.mode === "login"
        ? { title: "Sign-in did not finish", text: "The window closed, or took too long, before Canvas was connected. Try again when you are ready.", action: "login" }
        : { title: "Your SFU session expired", text: "Sign in again to read your latest marks.", action: "login" };
    default: return { title: "Paused by a CAPTCHA", text: "A site asked to check that you are human. Wait a few minutes, or sign in and solve it in a visible browser.", action: signIn };
  }
}

const AUTH_TEXT = { waiting: "waiting for sign-in", connected: "connected", skipped: "skipped" } as const;
const SOURCE_LABEL = { canvas: "Canvas", coursys: "CourSys", crowdmark: "Crowdmark", cache: "Local cache" } as const;

/** One activity line, with the privacy rules every surface must share. */
function feedParts(ev: SyncEvent) {
  const badge = ev.kind === "warning" ? "Warning" : ev.kind === "auth" ? "Sign-in" : ev.stage ? STAGE_LABEL[ev.stage] : ev.kind === "stage" ? "Stage" : "Item";
  const counted = ev.count != null && ev.unit ? `${ev.count} ${ev.count === 1 ? ev.unit : ev.unit === "activity" ? "activities" : `${ev.unit}s`}` : null;
  const auth = ev.kind === "auth" && ev.source && ev.authState ? `${SOURCE_LABEL[ev.source]} ${AUTH_TEXT[ev.authState]}` : null;
  const text = ev.label ?? auth ?? (ev.kind === "stage" ? `Starting ${badge.toLowerCase()}` : ev.detail ?? counted ?? "");
  const sub = ev.kind !== "stage" && ev.label ? ev.detail ?? counted : null;
  // `sensitive` does not say which part holds the mark, so it hides both.
  const secretText = !!ev.sensitive || (ev.kind !== "stage" && SECRET_RE.test(text));
  const secretSub = sub != null && (!!ev.sensitive || SECRET_RE.test(sub));
  return { badge, text, sub, secretText, secretSub };
}

const hasRows = (d: SyncDiff | null) => d != null && (d.newMarks.length + d.updatedMarks.length + d.courseDeltas.length + d.newDeadlines.length + d.newExams.length + d.warnings.length > 0);
const gpaMoved = (d: SyncDiff | null) => d != null && d.gpaDelta != null && Math.abs(d.gpaDelta) >= 0.005 && d.gpaAfter != null;

/* ---------------- component ---------------- */

export function SyncModal({
  open,
  onClose,
  onSynced,
  onRunningChange,
  onConnect,
  request = null,
  courses,
}: {
  open: boolean;
  onClose: () => void;
  onSynced: () => void;
  onRunningChange?: (running: boolean) => void;
  /** Opens the connect panel (sign in or token). */
  onConnect?: () => void;
  request?: SyncRequest | null;
  courses?: SyncCourse[];
}) {
  const [selected, setSelected] = useState<SyncMode>("stats");
  const [running, setRunning] = useState(false);
  const [mode, setMode] = useState<SyncMode | null>(null);
  const [stage, setStage] = useState<SyncStageId | null>(null);
  const [startedAt, setStartedAt] = useState<string | null>(null);
  const [events, setEvents] = useState<SyncEvent[]>([]);
  const [result, setResult] = useState<SyncResult | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"start" | "cancel" | "finish" | null>(null);
  const [connected, setConnected] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [tab, setTab] = useState<DrawerTab>("activity");
  /** Lets "Change mode" go back to the start screen while the last result is still known. */
  const [composing, setComposing] = useState(false);
  /** The server's state is known, so a requested start can't be overwritten by an older answer. */
  const [probed, setProbed] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [syllabusPref, setSyllabusPref] = useStored("cs:sync:syllabus", "1");
  const [copiesPref, setCopiesPref] = useStored("cs:sync:copies", "0");
  const syllabus = syllabusPref !== "0", copies = copiesPref === "1";

  const onSyncedRef = useRef(onSynced);
  onSyncedRef.current = onSynced;
  const modeRef = useRef<SyncMode | null>(null);
  modeRef.current = mode;
  const handledRequest = useRef<number | null>(null);
  const seenIds = useRef(new Set<number>());
  const firedFor = useRef(new Set<string>());
  const lastCompleteAt = useRef(0);
  /** Best progress seen in the run that began at `run`. */
  const peak = useRef<{ run: string | null; value: number }>({ run: null, value: 0 });
  const dialogRef = useRef<HTMLDivElement>(null);
  const detailsRef = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const feedRef = useRef<HTMLDivElement>(null);
  const logRef = useRef<HTMLPreElement>(null);

  const applyStatus = useCallback((s: SyncStatusResponse) => {
    setRunning(s.running);
    setMode(s.mode ?? s.lastResult?.mode ?? null);
    setStage(s.stage);
    setStartedAt(s.startedAt);
    setEvents(s.events);
    seenIds.current = new Set(s.events.map((e) => e.id));
    setResult(s.running ? null : s.lastResult);
  }, []);

  const handleEvent = useCallback((ev: SyncEvent) => {
    if (seenIds.current.has(ev.id)) return;
    seenIds.current.add(ev.id);
    setEvents((list) => [...list, ev]);
    if (ev.kind === "stage" && ev.stage) setStage(ev.stage);
    if (ev.kind === "complete") {
      lastCompleteAt.current = Date.parse(ev.ts);
      const m = modeRef.current ?? "stats";
      const r = resultFromEvent(ev, m);
      setRunning(false);
      setBusy(null);
      setResult(r);
      if (r.exitCode === 0) {
        setStage("done");
        const key = `${r.finishedAt}|${ev.id}`;
        if (!firedFor.current.has(key)) { firedFor.current.add(key); onSyncedRef.current(); }
      }
    }
  }, []);

  // Probe the API, then attach to the live stream. Stay attached while a run is in flight even if the
  // modal is closed so completion still refreshes the dashboard; detach once idle and closed.
  const wantStream = open || running;
  useEffect(() => {
    if (!wantStream) return;
    const ac = new AbortController();
    let es: EventSource | null = null;
    let cancelled = false;
    syncApi.status(ac.signal)
      .then((s) => {
        if (cancelled) return;
        setUnavailable(false);
        applyStatus(s);
        setProbed(true);
        if (typeof EventSource === "undefined") return;
        es = new EventSource(syncApi.streamUrl);
        es.onopen = () => setConnected(true);
        es.onerror = () => setConnected(false);
        es.addEventListener("status", (e) => {
          try { applyStatus(JSON.parse((e as MessageEvent).data) as SyncStatusResponse); } catch { /* ignore malformed */ }
        });
        es.onmessage = (e) => {
          try { handleEvent(JSON.parse(e.data) as SyncEvent); } catch { /* ignore malformed */ }
        };
      })
      .catch((e: unknown) => {
        if (cancelled || (e as Error)?.name === "AbortError") return;
        if (e instanceof ApiUnavailableError) setUnavailable(true);
        else setError((e as Error).message);
      });
    return () => { cancelled = true; ac.abort(); es?.close(); setConnected(false); setProbed(false); };
  }, [wantStream, applyStatus, handleEvent]);

  // What is connected, for "Not connected" sources and the right sign-in advice. Read again after each run.
  useEffect(() => {
    if (!open) return;
    const ac = new AbortController();
    authApi.status(ac.signal).then(setAuth).catch(() => { /* optional: the sync works without it */ });
    return () => ac.abort();
  }, [open, result?.finishedAt]);

  // Lets the status strip spin its Sync button, including while the modal is closed.
  useEffect(() => { onRunningChange?.(running); }, [running, onRunningChange]);

  // The stage grows out of the button that opened it, and focus goes back there on close.
  useLayoutEffect(() => {
    if (!open) return;
    const from = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    opener.current = from;
    const r = from?.getBoundingClientRect();
    const el = dialogRef.current;
    if (el) {
      el.style.setProperty("--ox", r && r.width > 0 ? `${r.left + r.width / 2}px` : "50%");
      el.style.setProperty("--oy", r && r.height > 0 ? `${r.top + r.height / 2}px` : "50%");
    }
    return () => {
      const o = opener.current;
      opener.current = null;
      setDrawer(false);
      if (o) requestAnimationFrame(() => { if (document.contains(o)) o.focus({ preventScroll: true }); });
    };
  }, [open]);

  // Escape closes the details drawer first, then the dialog. Tab stays inside the dialog.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector(".palette")) return; // the command palette is open above this dialog
      if (e.key === "Tab") {
        const d = dialogRef.current;
        if (!d) return;
        const items = tabbables(d);
        if (items.length === 0) { e.preventDefault(); d.focus(); return; }
        const first = items[0], last = items[items.length - 1];
        const active = document.activeElement;
        if (!d.contains(active) || active === d) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
        else if (e.shiftKey && active === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
        return;
      }
      if (e.defaultPrevented) return;
      if (e.key !== "Escape" || (isTypingTarget(e.target) && (e.target as HTMLInputElement).type !== "checkbox")) return;
      e.preventDefault();
      if (drawer) { setDrawer(false); detailsRef.current?.focus({ preventScroll: true }); }
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, drawer]);

  const feed = useMemo(() => events.filter((e) => e.kind === "item" || e.kind === "stage" || e.kind === "warning" || e.kind === "auth"), [events]);
  const logs = useMemo(() => events.filter((e) => e.kind === "log"), [events]);

  // Auto-scroll the activity feed / raw log to the newest line.
  useEffect(() => {
    const el = feedRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [feed.length, drawer, tab]);
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [logs.length, drawer, tab]);

  // A new run or result always starts from its own screen.
  useEffect(() => { setComposing(false); }, [running, result?.finishedAt]);

  const startSync = useCallback(async (m: SyncMode) => {
    setError(null);
    setCancelled(false);
    setBusy("start");
    setSelected(m);
    try {
      const r = await syncApi.start(m === "full" || m === "login" ? { mode: m, syllabus, copies } : { mode: m });
      // The stream can deliver this run's first events (even its completion) before this response arrives.
      const started = Date.parse(r.startedAt);
      setEvents((list) => list.filter((e) => Date.parse(e.ts) >= started));
      setMode(r.mode);
      setStartedAt(r.startedAt);
      if (lastCompleteAt.current < started) {
        setResult(null);
        setStage("starting");
        setRunning(true);
      }
    } catch (e) {
      if (e instanceof ApiUnavailableError) setUnavailable(true);
      else if (e instanceof ApiError && e.status === 409) {
        // Something is already running: re-attach to it.
        try { applyStatus(await syncApi.status()); } catch { /* stream will catch up */ }
        setError("A sync is already running — showing its progress.");
      } else setError((e as Error).message || "Couldn't start sync.");
    } finally {
      setBusy(null);
    }
  }, [applyStatus, syllabus, copies]);

  // Start what the caller asked for, once per request.
  useEffect(() => {
    if (!open || !probed || !request || handledRequest.current === request.id) return;
    handledRequest.current = request.id;
    void startSync(request.mode);
  }, [open, probed, request, startSync]);

  const cancelSync = useCallback(async () => {
    setBusy("cancel");
    try {
      const r = await syncApi.cancel();
      if (r.cancelled) setCancelled(true);
      else { setError("Nothing to cancel — the sync had already finished."); setBusy(null); }
    } catch (e) {
      setError((e as Error).message || "Couldn't cancel sync.");
      setBusy(null);
    }
  }, []);

  /** "Continue": sync with the sites that are connected so far. */
  const finishLogin = useCallback(async () => {
    setError(null);
    setBusy("finish");
    try { await authApi.finishLogin(); }
    catch (e) {
      setBusy(null);
      // 409: the sign-in finished by itself a moment ago, and the stream is about to say so.
      if (!(e instanceof ApiError && e.status === 409)) setError((e as Error).message || "Couldn't continue.");
    }
  }, []);
  const signingIn = running && (stage === "login" || (mode === "login" && (stage == null || stage === "starting")));
  useEffect(() => { if (!signingIn) setBusy((b) => (b === "finish" ? null : b)); }, [signingIn]);

  const openLog = useCallback(() => { setTab("log"); setDrawer(true); }, []);
  const seeReport = useCallback(() => {
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    dialogRef.current?.querySelector(".sync-report")?.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
  }, []);
  const changeMode = useCallback(() => { if (result) setSelected(result.mode); setComposing(true); }, [result]);

  const activeMode: SyncMode = running ? mode ?? selected : result?.mode ?? mode ?? selected;
  const outcome = !running && result ? outcomeOf(result, events, cancelled) : null;
  const visualState: SyncVisualState = running ? "running" : outcome ? OUTCOME[outcome].state : "standby";
  const view = unavailable ? "unavailable"
    : signingIn ? "login"
    : running ? "running"
    : result && outcome && !composing ? (outcome === "ok" ? "success" : "notice")
    : "ready";
  const failed = !running && result != null && result.exitCode !== 0;
  const reached = failed && stage === "done" ? events.filter((e) => e.kind === "stage" && e.stage).at(-1)?.stage ?? null : stage;
  // The server keeps only the last 300 events, so re-attaching can lose early stages: never drop below this run's best.
  const measured = progressOf(activeMode, reached, events, visualState, copies);
  if (peak.current.run !== startedAt) peak.current = { run: startedAt, value: 0 };
  if (running) peak.current.value = Math.max(peak.current.value, measured);
  const progress = visualState === "standby" ? 0 : Math.max(measured, peak.current.value);
  const runKey = `${startedAt}|${running}`;

  // Keep keyboard focus inside the dialog as the screens change.
  useEffect(() => {
    if (!open) return;
    const d = dialogRef.current;
    if (d && !d.contains(document.activeElement)) (d.querySelector<HTMLElement>("[data-autofocus]") ?? d).focus({ preventScroll: true });
  }, [open, view, drawer]);
  // A primary button that disables itself (starting, cancelling) or a failed start must not drop focus out of the dialog.
  useEffect(() => {
    if (!open) return;
    const d = dialogRef.current;
    const a = document.activeElement as (HTMLElement & { disabled?: boolean }) | null;
    if (d && (!a || !d.contains(a) || a === d || a.disabled)) (d.querySelector<HTMLElement>("[data-autofocus]:not([disabled])") ?? d).focus({ preventScroll: true });
  }, [open, busy, error]);
  // Opening the drawer moves focus to its tabs.
  useEffect(() => {
    if (open && drawer) document.getElementById(`sync-tab-${tab}`)?.focus({ preventScroll: true });
    // Only when the drawer opens; arrow keys move focus themselves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, drawer]);

  if (!open) return null;

  const at = reached ?? "starting";
  const stageLabel = outcome ? OUTCOME[outcome].label
    : !running ? "Ready"
    : signingIn ? STAGE_LABEL.login
    : STAGE_LABEL[at];
  const sources = summarizeSources({ mode: activeMode, stage: reached, state: visualState, events, auth });
  const orbColor = view === "unavailable" ? "var(--muted)" : visualState === "running" ? STAGE_COLOR[at] : STATE_COLOR[visualState];
  const orbState: SyncVisualState = view === "unavailable" || view === "ready" ? "standby" : visualState;
  const diff = result?.diff ?? null;
  const modeLabel = MODES.find((m) => m.id === activeMode)!.label;
  const when = result ? new Date(result.finishedAt) : null;
  const whenText = when && !Number.isNaN(when.getTime()) ? when.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
  const latest = feed.at(-1);
  const tokenOnly = auth?.method === "token";
  const signIn = authStates(events);
  const waiting = signingIn ? "Waiting for you to sign in to the Chromium window…"
    : activeMode === "offline" ? "Reading files on this computer…" : "Connecting to SFU and reading courses…";

  const statusText = unavailable ? "Unavailable" : running ? (!connected ? "Reconnecting…" : signingIn ? "Signing in" : "Syncing") : outcome ? OUTCOME[outcome].label : "Ready";
  const statusTone = unavailable ? "var(--muted)" : visualState === "standby" ? "var(--muted)" : STATE_COLOR[visualState];
  const noticeText = view === "notice" && result && outcome ? noticeOf(outcome, result, tokenOnly) : null;
  const srStatus = unavailable ? API_UNAVAILABLE_MESSAGE : signingIn ? `Waiting for you to sign in.${signIn.canvas === "connected" ? " Canvas is connected. You can continue." : ""}` : running ? `Syncing. ${stageLabel}.` : outcome === "ok" ? "Sync complete." : noticeText ? `${noticeText.title}. ${noticeText.text}` : "";

  const sourcesAndCourses = (
    <div className="sync-band">
      <SourceLines sources={sources} />
      {courses && courses.length > 0 && <CourseList courses={courses} events={events} state={visualState} diff={diff} />}
    </div>
  );

  const errorLine = error && (
    <p className="sync-error" role="alert"><AlertTriangle size={15} aria-hidden />{error}</p>
  );

  const startButton = (label: string, m: SyncMode) => (
    <button type="button" className="sync-btn sync-btn-primary" data-autofocus onClick={() => startSync(m)} disabled={busy === "start"}>
      {busy === "start" ? <Loader2 size={18} className="sync-spin" aria-hidden /> : <Play size={16} fill="currentColor" aria-hidden />}
      {label}
    </button>
  );

  let body: ReactNode;
  let dock: ReactNode;
  let dockNote: ReactNode = <span className="sync-esc"><span className="kbd">esc</span> close</span>;

  if (view === "unavailable") {
    body = (
      <section className="sync-view" key="unavailable">
        <div className="sync-hero-sec"><div className="sync-col">
          <p className="sync-eyebrow">Sync grades</p>
          <p className="sync-headline">Unavailable</p>
          <p className="sync-lede"><strong>{API_UNAVAILABLE_MESSAGE}</strong></p>
        </div></div>
      </section>
    );
    dock = <button type="button" className="sync-btn sync-btn-primary" data-autofocus onClick={onClose}>Close</button>;
  } else if (view === "login") {
    body = (
      <section className="sync-view" key="login">
        <div className="sync-hero-sec"><div className="sync-col">
          <p className="sync-eyebrow">{modeLabel} · <Elapsed startedAt={startedAt} /> elapsed</p>
          <p className="sync-headline">Sign in to SFU</p>
          <p className="sync-lede">Finish signing in, with MFA, in the Chromium window that just opened. Your password goes only to SFU.</p>
          <ul className="sync-signin" aria-label="Connections">
            {(["canvas", "coursys", "crowdmark"] as const).map((id) => {
              const state = signIn[id] ?? "waiting";
              return (
                <li key={id} data-state={state}>
                  <span className="sync-signin-icon" aria-hidden>{state === "connected" ? <Check size={20} strokeWidth={3} /> : state === "skipped" ? <Minus size={20} /> : <Loader2 size={20} className="sync-spin" />}</span>
                  {SOURCE_LABEL[id]}
                  <span className="sync-signin-state">{state}</span>
                </li>
              );
            })}
          </ul>
          <p className="sync-hint">No CourSys or Crowdmark courses? Press Continue as soon as Canvas is connected.</p>
          {errorLine}
        </div></div>
      </section>
    );
    dockNote = "You can close this — the sync keeps running in the background.";
    dock = (
      <>
        <button type="button" className="sync-btn" onClick={cancelSync} disabled={busy === "cancel"}>
          {busy === "cancel" ? <Loader2 size={16} className="sync-spin" aria-hidden /> : <X size={16} aria-hidden />}Cancel
        </button>
        <button type="button" className="sync-btn sync-btn-primary" data-autofocus onClick={finishLogin} disabled={signIn.canvas !== "connected" || busy === "finish"}>
          {busy === "finish" ? <Loader2 size={18} className="sync-spin" aria-hidden /> : <ArrowRight size={18} aria-hidden />}Continue
        </button>
      </>
    );
  } else if (view === "running") {
    const line = latest ? feedParts(latest) : null;
    body = (
      <section className="sync-view" key="running">
        <div className="sync-hero-sec"><div className="sync-col">
          <p className="sync-eyebrow">{modeLabel} · <Elapsed startedAt={startedAt} /> elapsed</p>
          <Percent target={Math.round(progress * 100)} runKey={runKey} />
          <p className="sync-stage-label">{stageLabel}</p>
          {line ? (
            <p className="sync-latest" key={latest!.id}>
              <span className={line.secretText ? "grade-val" : ""}>{line.text}</span>
              {line.sub && <span className={`sync-latest-sub ${line.secretSub ? "grade-val" : ""}`}> · {line.sub}</span>}
            </p>
          ) : <p className="sync-latest">{waiting}</p>}
          {errorLine}
          <ModeList value={activeMode} disabled inline onChange={setSelected} />
        </div>{sourcesAndCourses}</div>
      </section>
    );
    dockNote = "You can close this — the sync keeps running in the background.";
    dock = (
      <button type="button" className="sync-btn" data-autofocus onClick={cancelSync} disabled={busy === "cancel"}>
        {busy === "cancel" ? <Loader2 size={16} className="sync-spin" aria-hidden /> : <X size={16} aria-hidden />}
        Cancel
      </button>
    );
  } else if (view === "success" && result) {
    const d = diff;
    const empty = diffIsEmpty(d);
    const gpaChanged = gpaMoved(d);
    const marks = (d?.newMarks.length ?? 0) + (d?.updatedMarks.length ?? 0);
    const bits = d ? [
      marks > 0 && `${count(marks, "mark")} in`,
      d.courseDeltas.length > 0 && `${count(d.courseDeltas.length, "course grade")} moved`,
      d.newDeadlines.length > 0 && count(d.newDeadlines.length, "new deadline"),
      d.newExams.length > 0 && count(d.newExams.length, "new exam"),
    ].filter(Boolean) as string[] : [];
    const hasReport = hasRows(d);
    body = (
      <section className="sync-view" key={`success-${result.finishedAt}`}>
        <div className="sync-hero-sec" data-tall={hasReport || undefined}><div className="sync-col">
          <p className="sync-eyebrow sync-eyebrow-good"><Check size={14} strokeWidth={3} aria-hidden />{modeLabel} · {fmtSecs(result.durationMs)}{whenText && ` · ${whenText}`}</p>
          {gpaChanged ? (
            <>
              <p className="sync-kicker">GPA</p>
              <div className="sync-gpa grade-val"><CountUp from={d!.gpaBefore ?? d!.gpaAfter!} to={d!.gpaAfter!} delay={650} /></div>
              <p className="sync-lede grade-val">
                <span className={d!.gpaDelta! > 0 ? "sync-up" : "sync-down"}>{signed(d!.gpaDelta!)}</span> from {fmtGpa(d!.gpaBefore)}
              </p>
            </>
          ) : empty ? (
            <>
              <p className="sync-hero sync-hero-sm">{result.mode === "offline" ? "No changes" : "Up to date"}</p>
              <p className="sync-lede">
                {result.mode === "offline" ? "No changes were recorded in this run." : "Everything is already up to date."}
                {d?.gpaAfter != null && <> GPA <span className="grade-val">{fmtGpa(d.gpaAfter)}</span>.</>}
              </p>
            </>
          ) : (
            <>
              <p className="sync-hero sync-hero-sm">Synced</p>
              <p className="sync-lede">No GPA change{(d?.gpaAfter ?? d?.gpaBefore) != null && <> (<span className="grade-val">{fmtGpa(d?.gpaAfter ?? d?.gpaBefore)}</span>)</>}.</p>
            </>
          )}
          {bits.length > 0 && <p className="sync-summary">{bits.map((b, i) => <span key={b}><span className="sync-bit">{b}{i < bits.length - 1 ? " ·" : ""}</span>{" "}</span>)}</p>}
          {errorLine}
          <div className="sync-actions-row">
            {hasReport && <button type="button" className="sync-link" onClick={seeReport}><ArrowDown size={14} aria-hidden />See what changed</button>}
            {hasReport && <button type="button" className="sync-link" onClick={openLog}><FileText size={14} aria-hidden />View raw log</button>}
            <button type="button" className="sync-link" onClick={changeMode}>Change mode</button>
          </div>
        </div>{sourcesAndCourses}</div>
        {hasReport && d && <Report d={d} />}
      </section>
    );
    dock = (
      <>
        <button type="button" className="sync-btn" onClick={() => startSync(activeMode)} disabled={busy === "start"}>
          {busy === "start" ? <Loader2 size={16} className="sync-spin" aria-hidden /> : <RefreshCw size={15} aria-hidden />}
          Sync again
        </button>
        <button type="button" className="sync-btn sync-btn-primary" data-autofocus onClick={onClose}>Done</button>
      </>
    );
  } else if (view === "notice" && result && outcome) {
    const n = noticeOf(outcome, result, tokenOnly);
    const Icon = outcome === "failed" ? CircleAlert : outcome === "cancelled" ? X : ShieldAlert;
    const showReport = hasRows(diff);
    body = (
      <section className="sync-view" key={`notice-${result.finishedAt}`}>
        <div className="sync-hero-sec" data-tall={showReport || undefined}><div className="sync-col">
          <p className="sync-eyebrow sync-eyebrow-tone"><Icon size={14} strokeWidth={2.5} aria-hidden />{OUTCOME[outcome].label} · {modeLabel} · {fmtSecs(result.durationMs)}</p>
          <p className="sync-headline">{n.title}</p>
          <p className="sync-lede">{n.text}</p>
          {gpaMoved(diff) && (
            <p className="sync-lede">GPA <span className="grade-val">{fmtGpa(diff!.gpaBefore)} → {fmtGpa(diff!.gpaAfter)} ({signed(diff!.gpaDelta!)})</span></p>
          )}
          {errorLine}
          <div className="sync-actions-row">
            {outcome !== "cancelled" && <button type="button" className="sync-link" onClick={openLog}><FileText size={14} aria-hidden />View raw log</button>}
            <button type="button" className="sync-link" onClick={changeMode}>Change mode</button>
          </div>
        </div>{sourcesAndCourses}</div>
        {showReport && diff && <Report d={diff} />}
      </section>
    );
    const Primary = n.action === "login" ? LogIn : n.action === "token" ? KeyRound : RefreshCw;
    dock = (
      <>
        {n.action === "login" && onConnect && <button type="button" className="sync-btn" onClick={onConnect}>Other ways to connect</button>}
        <button type="button" className="sync-btn sync-btn-primary" data-autofocus disabled={busy === "start"}
          onClick={() => (n.action === "token" && onConnect ? onConnect() : startSync(n.action === "login" ? "login" : activeMode))}>
          {busy === "start" ? <Loader2 size={18} className="sync-spin" aria-hidden /> : <Primary size={17} aria-hidden />}
          {n.action === "login" ? "Open SFU Login & Retry" : n.action === "token" ? "Update connection" : "Sync again"}
        </button>
      </>
    );
  } else {
    const chosen = selected;
    const noBrowser = chosen === "login" && auth != null && !auth.setup.chromium;
    body = (
      <section className="sync-view" key="ready">
        <div className="sync-hero-sec"><div className="sync-col">
          <p className="sync-eyebrow">{chosen === "offline" ? "Local files" : "3 sources"} · stays on this computer</p>
          <p className="sync-hero">Ready</p>
          <ModeList value={chosen} onChange={setSelected} describedBy="sync-mode-desc" />
          <p className="sync-desc" id="sync-mode-desc">
            {noBrowser ? "The sign-in browser is not installed. Start SFU Grade Hub again without --token-only to download it, or use a Canvas token." : MODES.find((m) => m.id === chosen)!.desc}
          </p>
          {(chosen === "full" || chosen === "login") && !noBrowser && (
            <fieldset className="sync-options">
              <legend className="sr-only">Full sync options</legend>
              <label className="sync-option"><input type="checkbox" checked={syllabus} onChange={(e) => setSyllabusPref(e.target.checked ? "1" : "0")} />Check syllabus for grading weights</label>
              <label className="sync-option"><input type="checkbox" checked={copies} onChange={(e) => setCopiesPref(e.target.checked ? "1" : "0")} />Save Crowdmark PDFs</label>
            </fieldset>
          )}
          {errorLine}
        </div></div>
      </section>
    );
    dock = noBrowser && onConnect
      ? <button type="button" className="sync-btn sync-btn-primary" data-autofocus onClick={onConnect}><KeyRound size={17} aria-hidden />Use a Canvas token</button>
      : startButton(chosen === "login" ? "Open SFU Login" : result ? "Sync again" : "Start sync", chosen);
  }

  return (
    <div className="palette-overlay sync-overlay">
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="sync-modal-title" tabIndex={-1}
        className="sync-stage" data-state={orbState} data-view={view}
        style={{ "--tone": orbColor } as CSSProperties}>

        <div className="sync-orb-slot" aria-hidden>
          <SyncOrb state={orbState} color={orbColor} pulse={countSignals(events)} progress={progress} />
        </div>
        <div className="sync-veil" aria-hidden />
        <div className="sync-rail" aria-hidden data-on={view === "running" || undefined}><span key={runKey} style={{ transform: `scaleX(${view === "running" ? Math.max(0.02, progress) : 0})` }} /></div>

        <header className="sync-top">
          <h2 id="sync-modal-title" className="sync-title">SFU Grade Hub · Sync grades</h2>
          <span className="sync-status" role="presentation">
            <span className="sync-status-dot" data-live={running || undefined} style={{ background: statusTone }} aria-hidden />
            {statusText}
          </span>
          <div className="sync-top-actions">
            {!unavailable && (
              <button ref={detailsRef} type="button" className="sync-chip" aria-expanded={drawer} aria-controls={drawer ? "sync-drawer" : undefined} onClick={() => setDrawer((v) => !v)}>
                <PanelRight size={16} aria-hidden />Details
              </button>
            )}
            <button type="button" className="sync-chip sync-chip-icon" onClick={onClose} aria-label="Close"><X size={20} aria-hidden /></button>
          </div>
        </header>

        <p className="sr-only" role="status">{srStatus}</p>

        <div className="sync-scroll">{body}</div>

        <footer className="sync-dock">
          <span className="sync-dock-note">{dockNote}</span>
          <div className="sync-dock-actions">{dock}</div>
        </footer>

        {drawer && (
          <>
            <div className="sync-drawer-scrim" onMouseDown={() => setDrawer(false)} aria-hidden />
            <aside id="sync-drawer" className="sync-drawer" aria-label="Sync details">
              <DrawerTabs tab={tab} onTab={setTab} activity={feed.length} logs={logs.length} />
              <div id="sync-panel" role="tabpanel" aria-labelledby={`sync-tab-${tab}`} className="sync-panel">
                {tab === "activity" && (
                  <div ref={feedRef} aria-live={running ? "polite" : undefined} className="sync-feed">
                    {feed.map((ev) => <FeedRow key={ev.id} ev={ev} />)}
                    {running && feed.every((e) => e.kind !== "item") && <p className="sync-empty">{waiting}</p>}
                    {!running && feed.length === 0 && <p className="sync-empty">No activity in this run.</p>}
                  </div>
                )}
                {tab === "log" && (logs.length > 0 ? (
                  <pre ref={logRef} className="grade-val sync-log">
                    {logs.map((l) => (
                      <div key={l.id} style={{ color: l.stream === "stderr" ? "var(--crit-text)" : undefined }}>{l.detail ?? l.label ?? ""}</div>
                    ))}
                  </pre>
                ) : <p className="sync-empty">No raw output in this run.</p>)}
              </div>
            </aside>
          </>
        )}
      </div>
    </div>
  );
}

/* ---------------- subcomponents ---------------- */

/** The four modes as large type. Still a radiogroup; arrow keys move and select. */
function ModeList({ value, onChange, disabled, inline, describedBy }: { value: SyncMode; onChange: (m: SyncMode) => void; disabled?: boolean; inline?: boolean; describedBy?: string }) {
  const move = (e: ReactKeyboardEvent) => {
    const step = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 0;
    if (!step || disabled) return;
    e.preventDefault();
    const next = MODES[(MODES.findIndex((m) => m.id === value) + step + MODES.length) % MODES.length].id;
    onChange(next);
    requestAnimationFrame(() => document.getElementById(`sync-mode-${next}`)?.focus());
  };
  return (
    <div role="radiogroup" aria-label="Sync mode" aria-describedby={describedBy} className={`sync-modes ${inline ? "sync-modes-inline" : ""}`} onKeyDown={move}>
      {MODES.map(({ id, label }, i) => (
        <button key={id} id={`sync-mode-${id}`} type="button" role="radio" aria-checked={value === id} disabled={disabled} tabIndex={value === id ? 0 : -1}
          className="sync-mode" onClick={() => onChange(id)}>
          <span className="sync-mode-idx" aria-hidden>{String(i + 1).padStart(2, "0")}</span>
          <span>{label}</span>
        </button>
      ))}
    </div>
  );
}

function DrawerTabs({ tab, onTab, activity, logs }: { tab: DrawerTab; onTab: (t: DrawerTab) => void; activity: number; logs: number }) {
  const tabs: { id: DrawerTab; label: string }[] = [
    { id: "activity", label: `Activity (${activity})` },
    { id: "log", label: `Raw log (${logs})` },
  ];
  return (
    <div role="tablist" aria-label="Sync details" className="sync-tabs"
      onKeyDown={(e) => {
        const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
        if (!step) return;
        e.preventDefault();
        const next = tabs[(tabs.findIndex((t) => t.id === tab) + step + tabs.length) % tabs.length].id;
        onTab(next);
        document.getElementById(`sync-tab-${next}`)?.focus();
      }}>
      {tabs.map((t) => (
        <button key={t.id} id={`sync-tab-${t.id}`} type="button" role="tab" aria-selected={tab === t.id} aria-controls="sync-panel" tabIndex={tab === t.id ? 0 : -1} onClick={() => onTab(t.id)}
          className="sync-tab tnum">
          {t.label}
        </button>
      ))}
    </div>
  );
}

/** Shared timers: a component re-renders only when the text it shows actually changes. */
function makeClock(ms: number) {
  const listeners = new Set<() => void>();
  let timer = 0;
  return (cb: () => void) => {
    listeners.add(cb);
    if (listeners.size === 1) timer = window.setInterval(() => listeners.forEach((f) => f()), ms);
    return () => { listeners.delete(cb); if (listeners.size === 0) window.clearInterval(timer); };
  };
}
const subscribeSecond = makeClock(1000);
const subscribeTenth = makeClock(250);

function Elapsed({ startedAt }: { startedAt: string | null }) {
  const text = useSyncExternalStore(subscribeTenth, () => (startedAt ? fmtSecs(Date.now() - Date.parse(startedAt)) : fmtSecs(0)));
  return <span className="tnum">{text}</span>;
}

function RelTime({ ts }: { ts: string }) {
  const text = useSyncExternalStore(subscribeSecond, () => relTime(ts, Date.now()));
  return <span className="sync-feed-time tnum">{text}</span>;
}

/** The giant percentage owns its tween, so each animation frame re-renders only this number. */
function Percent({ target, runKey }: { target: number; runKey: string }) {
  const value = Math.round(useTween(target, 900, runKey));
  return (
    <div className="sync-percent" role="progressbar" aria-label="Sync progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={value}>
      {value}<span className="sync-percent-sign">%</span>
    </div>
  );
}

const FeedRow = memo(function FeedRow({ ev }: { ev: SyncEvent }) {
  const { badge, text, sub, secretText, secretSub } = feedParts(ev);
  const color = ev.kind === "warning" ? "var(--warn)" : ev.stage ? STAGE_COLOR[ev.stage] : "var(--accent)";
  return (
    <div className="sync-feed-row" data-kind={ev.kind} style={{ "--c": color } as CSSProperties}>
      <span className="sync-feed-badge">{ev.kind === "stage" ? <ArrowRight size={11} aria-hidden /> : null}{badge}</span>
      <span className="sync-feed-text">
        <span className={`${ev.kind === "stage" ? "sync-feed-stage" : ""} ${secretText ? "grade-val" : ""}`}>{text}</span>
        {sub && <span className={`sync-feed-sub ${secretSub ? "grade-val" : ""}`}>{sub}</span>}
      </span>
      <RelTime ts={ev.ts} />
    </div>
  );
});

/** Everything the old "What changed" panel showed, as one long page under the headline. */
function Report({ d }: { d: SyncDiff }) {
  const marks = [
    ...d.newMarks.map((m) => ({ key: `n:${m.courseSlug}:${m.title}`, code: m.courseCode, title: m.title, score: `${fmtNum(m.score)}/${fmtNum(m.outOf)}`, pct: m.percent ?? (m.outOf ? (m.score / m.outOf) * 100 : null), updated: false })),
    ...d.updatedMarks.map((m) => ({ key: `u:${m.courseSlug}:${m.title}`, code: m.courseCode, title: m.title, score: `${fmtNum(m.oldScore)} → ${fmtNum(m.newScore)}/${fmtNum(m.outOf)}`, pct: m.outOf ? (m.newScore / m.outOf) * 100 : null, updated: true })),
  ];
  const side = d.courseDeltas.length > 0 || d.newDeadlines.length > 0 || d.newExams.length > 0 || d.warnings.length > 0;
  return (
    <section className="sync-report" aria-label="What changed in this sync">
      <div className="sync-report-grid" data-single={marks.length === 0 || !side || undefined}>
        {marks.length > 0 && (
          <div>
            <h3 className="sync-h3">New &amp; updated marks <span className="tnum">{marks.length}</span></h3>
            <ul className="sync-list">
              {marks.map((m, i) => (
                <li key={m.key} className="sync-mark" style={{ "--i": Math.min(i, 14) } as CSSProperties}>
                  <span className="sync-mark-code">{m.code}{m.updated && <em>Updated</em>}</span>
                  <span className="sync-mark-title">{m.title}</span>
                  <span className="grade-val sync-mark-score tnum">{m.score}</span>
                  <span className="grade-val sync-mark-pct tnum">{fmtPct(m.pct)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {side && (
          <div className="sync-report-side">
            {d.courseDeltas.length > 0 && (
              <div>
                <h3 className="sync-h3">Course grades <span className="tnum">{d.courseDeltas.length}</span></h3>
                <ul className="sync-list">
                  {d.courseDeltas.map((c, i) => (
                    <li key={c.slug} className="sync-delta" style={{ "--i": Math.min(i, 14) + (marks.length > 0 ? 3 : 0) } as CSSProperties}>
                      <b>{c.code}</b>
                      <span className="grade-val sync-delta-range tnum">{fmtPct(c.before)} → {fmtPct(c.after)}</span>
                      {c.delta != null && Math.abs(c.delta) >= 0.05 && <span className={`grade-val tnum ${c.delta > 0 ? "sync-up" : "sync-down"}`}>{signed(c.delta, 1)}</span>}
                      {c.letterBefore !== c.letterAfter && <span className="grade-val sync-delta-letter">{c.letterBefore ?? "—"} → {c.letterAfter ?? "—"}</span>}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {d.newDeadlines.length > 0 && (
              <div>
                <h3 className="sync-h3">New deadlines <span className="tnum">{d.newDeadlines.length}</span></h3>
                <ul className="sync-list sync-plain">
                  {d.newDeadlines.slice(0, 6).map((x, i) => (
                    <li key={i}><CalendarClock size={14} aria-hidden /><span><b>{x.courseCode}</b> {x.title} <span className="sync-dim">· {x.dueDisplay}</span></span></li>
                  ))}
                  {d.newDeadlines.length > 6 && <li className="sync-dim">+{d.newDeadlines.length - 6} more</li>}
                </ul>
              </div>
            )}
            {d.newExams.length > 0 && (
              <div>
                <h3 className="sync-h3">New exams <span className="tnum">{d.newExams.length}</span></h3>
                <ul className="sync-list sync-plain">
                  {d.newExams.map((x, i) => (
                    <li key={i}><GraduationCap size={14} aria-hidden /><span><b>{x.courseCode}</b> {x.title} <span className="sync-dim">· {x.date}</span></span></li>
                  ))}
                </ul>
              </div>
            )}
            {d.warnings.length > 0 && (
              <div>
                <h3 className="sync-h3 sync-h3-warn">Warnings <span className="tnum">{d.warnings.length}</span></h3>
                <ul className="sync-list sync-plain">
                  {d.warnings.map((w, i) => (
                    <li key={i}><AlertTriangle size={14} aria-hidden /><span><span className="sync-dim">{w.source}{w.courseSlug ? ` · ${w.courseSlug}` : ""}:</span> <span className={SECRET_RE.test(w.message) ? "grade-val" : ""}>{w.message}</span></span></li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
