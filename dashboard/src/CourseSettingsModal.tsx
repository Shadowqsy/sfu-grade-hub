import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, ArrowDown, ArrowUp, CheckCircle2, CloudOff, EyeOff, Loader2, Plus, RotateCcw, Settings2, Trash2, X } from "lucide-react";
import { LETTERS, assign, cutoffErrors, fromMatch, matchError, scaleTo100, toMatch, weightTotal, type MatchMode } from "./scheme";
import { ApiError, ApiUnavailableError, API_UNAVAILABLE_MESSAGE, settingsApi, type CourseSettings, type CourseSettingsPatch } from "./syncTypes";
import type { AltScheme, Course, Cutoff, Hurdle, ItemWeight, SchemeCandidate, SchemeCategory, SchemeCategoryInput } from "./types";
import { dialogPanelStyle, inputCls, useDialog } from "./ui";

const CAP_LETTERS = ["F", "D", "C-", "C", "C+", "B-"];
const EXAM_RE = /midterm|final|exam/i;
const MODE_LABEL: Record<MatchMode, string> = { starts: "Starts with", contains: "Contains", exact: "Exact", regex: "Pattern" };
const labelCls = "mb-1 block text-xs font-medium text-muted";

/* ---------------- form state ---------------- */

// Numbers stay text while typing. Other sections point at a category by its row key, so a rename follows through at once.
interface CatRow {
  key: number; originalName: string | null; name: string; weight: string; drop: string;
  mode: MatchMode; text: string; items: string[]; canvasGroupId: number | null; itemWeights: ItemWeight[];
}
interface AltRow { key: number; label: string; weights: Record<number, string> }
interface CutoffRow { key: number; letter: string; min: string }
interface ScoreRow { key: number; title: string; percent: string }
/** `missing` holds category names that no row has any more. */
interface HurdleRow { key: number; label: string; cats: number[]; missing: string[]; minPercent: string; failCapLetter: string; note: string }
interface Form {
  credits: string; note: string; passFail: boolean; activeCandidateId: string | null;
  cats: CatRow[]; alts: AltRow[]; estimated: boolean; cutoffs: CutoffRow[]; scores: ScoreRow[]; hurdles: HurdleRow[];
}

let rowKey = 0;
const nextKey = () => ++rowKey;
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const number = (s: string) => (s.trim() === "" ? NaN : Number(s));
const maxTwoDecimals = (n: number) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;

const catRow = (c: SchemeCategory, originalName: string | null): CatRow => ({
  key: nextKey(), originalName, name: c.name, weight: String(c.weight), drop: String(c.dropLowest ?? 0),
  ...(c.match ? fromMatch(c.match) : { mode: "contains" as const, text: "" }),
  items: [...(c.items ?? [])], canvasGroupId: c.canvasGroupId ?? null, itemWeights: (c.itemWeights ?? []).map((w) => ({ ...w })),
});
const altRow = (s: AltScheme, cats: CatRow[]): AltRow => ({
  key: nextKey(), label: s.label,
  weights: Object.fromEntries(cats.map((c) => {
    const name = Object.keys(s.weights).find((n) => same(n, c.name));
    return [c.key, name != null ? String(s.weights[name]) : "0"];
  })),
});
const cutoffRows = (cs: Cutoff[]): CutoffRow[] => cs.filter((c) => c.letter !== "F").map((c) => ({ key: nextKey(), letter: c.letter, min: String(c.min) }));
const hurdleRow = (h: Hurdle, cats: CatRow[]): HurdleRow => ({
  key: nextKey(), label: h.label, minPercent: String(h.minPercent), failCapLetter: h.failCapLetter, note: h.note ?? "",
  cats: cats.filter((c) => h.categories.some((n) => same(n, c.name))).map((c) => c.key),
  missing: h.categories.filter((n) => !cats.some((c) => same(c.name, n))),
});

function toForm(s: CourseSettings): Form {
  const cats = s.categories.map((c) => catRow(c, c.name));
  return {
    credits: String(s.credits), note: s.note ?? "", passFail: s.passFail, activeCandidateId: s.activeCandidateId, cats,
    alts: s.altSchemes.map((a) => altRow(a, cats)), estimated: s.cutoffsEstimated, cutoffs: cutoffRows(s.cutoffs),
    scores: Object.entries(s.scores).map(([title, p]) => ({ key: nextKey(), title, percent: String(p) })),
    hurdles: s.hurdles.map((h) => hurdleRow(h, cats)),
  };
}

type Sections = Required<Pick<CourseSettingsPatch, "credits" | "note" | "passFail" | "categories" | "activeCandidateId" | "altSchemes" | "cutoffs" | "scores" | "hurdles">>;

/** Everything the form would save, one entry per part of the patch. */
function toSections(f: Form): Sections {
  const nameOf = new Map(f.cats.map((c) => [c.key, c.name.trim()]));
  return {
    credits: number(f.credits),
    note: f.note.trim() || null,
    passFail: f.passFail,
    activeCandidateId: f.activeCandidateId,
    categories: f.cats.map((c): SchemeCategoryInput => ({
      originalName: c.originalName, name: c.name.trim(), weight: number(c.weight), dropLowest: number(c.drop), match: toMatch(c.mode, c.text),
      items: c.items, canvasGroupId: c.canvasGroupId, itemWeights: c.itemWeights,
    })),
    altSchemes: f.alts.map((a) => ({
      label: a.label.trim(),
      weights: Object.fromEntries(f.cats.map((c) => [c.name.trim(), number(a.weights[c.key] ?? "0")])),
    })),
    cutoffs: f.estimated ? null : f.cutoffs.map((c) => ({ letter: c.letter, min: number(c.min) })).sort((a, b) => b.min - a.min),
    scores: Object.fromEntries(f.scores.map((s) => [s.title.trim(), number(s.percent)])),
    hurdles: f.hurdles.map((h): Hurdle => ({
      label: h.label.trim() || "Weighted exam average", categories: [...h.cats.flatMap((k) => nameOf.get(k) ?? []), ...h.missing],
      minPercent: number(h.minPercent), failCapLetter: h.failCapLetter, ...(h.note.trim() ? { note: h.note.trim() } : {}),
    })),
  };
}

/** Only the parts that changed, so a save never rewrites something the student did not touch. */
function changes(form: Form, saved: Sections): Partial<Sections> {
  const now = toSections(form);
  return Object.fromEntries((Object.keys(now) as (keyof Sections)[]).filter((k) => JSON.stringify(now[k]) !== JSON.stringify(saved[k])).map((k) => [k, now[k]])) as Partial<Sections>;
}

/** Problems by path, spelled like the server's: "categories.2.weight". */
function validate(f: Form): Map<string, string> {
  const out = new Map<string, string>();
  const add = (path: string, message: string) => { if (!out.has(path)) out.set(path, message); };
  const credits = number(f.credits);
  if (!(credits >= 0 && credits <= 12)) add("credits", "Credits must be a number from 0 to 12.");

  const weightError = (w: number) => (!(w >= 0 && w <= 200) ? "must be 0 to 200%" : !maxTwoDecimals(w) ? "can have at most 2 decimals" : null);
  const pinned = new Map<string, number>();
  f.cats.forEach((c, i) => {
    const name = c.name.trim(), label = name || `Category ${i + 1}`;
    if (!name) add(`categories.${i}.name`, `Category ${i + 1} needs a name.`);
    else if (name.length > 80) add(`categories.${i}.name`, `${name.slice(0, 20)}… is longer than 80 characters.`);
    else if (f.cats.findIndex((x) => same(x.name, name)) !== i) add(`categories.${i}.name`, `Two categories are called ${name}.`);
    const w = weightError(number(c.weight));
    if (w) add(`categories.${i}.weight`, `${label}: weight ${w}.`);
    const drop = number(c.drop);
    if (!(Number.isInteger(drop) && drop >= 0 && drop <= 20)) add(`categories.${i}.dropLowest`, `${label}: drop lowest must be a whole number from 0 to 20.`);
    const match = toMatch(c.mode, c.text);
    const m = match.trim() || (c.items.length === 0 && c.canvasGroupId == null) ? matchError(match) : null;
    if (m) add(`categories.${i}.match`, match.trim() ? `${label}: ${m}.` : `${label}: say which titles belong here, or add one from the list below.`);
    for (const t of c.items) {
      const k = t.trim().toLowerCase();
      if (pinned.has(k) && pinned.get(k) !== i) add(`categories.${i}.items`, `“${t}” is added to two categories.`);
      pinned.set(k, i);
    }
    c.itemWeights.forEach((x, j) => { if (!(x.weight >= 0 && x.weight <= 200)) add(`categories.${i}.itemWeights.${j}.weight`, `${label}: item weights must be 0 to 200%.`); });
  });
  f.alts.forEach((a, i) => {
    const label = a.label.trim();
    if (!label) add(`altSchemes.${i}.label`, "Each alternate scheme needs a name.");
    else if (f.alts.findIndex((x) => same(x.label, label)) !== i) add(`altSchemes.${i}.label`, `Two schemes are called ${label}.`);
    for (const c of f.cats) {
      const w = weightError(number(a.weights[c.key] ?? "0"));
      if (w) add(`altSchemes.${i}.weights.${c.name.trim()}`, `${label || "Scheme"}, ${c.name.trim() || "category"}: weight ${w}.`);
    }
    if (weightTotal(f.cats.map((c) => ({ weight: number(a.weights[c.key] ?? "0") }))) <= 0) add(`altSchemes.${i}.weights`, `${label || "This scheme"} needs at least one weight above 0.`);
  });
  if (!f.estimated) {
    if (f.cutoffs.length === 0) add("cutoffs", "Add at least one letter cutoff, or use the estimated scale.");
    cutoffErrors(f.cutoffs.map((c) => ({ letter: c.letter, min: number(c.min) }))).forEach((e, i) => add(i === 0 ? "cutoffs" : `cutoffs#${i}`, e));
  }
  f.scores.forEach((s, i) => {
    const t = s.title.trim();
    if (!t) add(`scores.${i}.title`, `Manual score ${i + 1} needs a title.`);
    else if (f.scores.findIndex((x) => same(x.title, t)) !== i) add(`scores.${i}.title`, `“${t}” has two manual scores.`);
    const p = number(s.percent);
    if (!(p >= 0 && p <= 150)) add(`scores.${i}.percent`, `${t ? `“${t}”` : `Manual score ${i + 1}`} needs a percent from 0 to 150.`);
  });
  f.hurdles.forEach((h, i) => {
    const name = h.label.trim() ? `“${h.label.trim()}”` : `Hurdle ${i + 1}`;
    if (h.missing.length) add(`hurdles.${i}.categories`, `${name} uses a category that no longer exists: ${h.missing.join(", ")}.`);
    else if (!h.cats.some((k) => f.cats.some((c) => c.key === k))) add(`hurdles.${i}.categories`, `${name} needs at least one category.`);
    const m = number(h.minPercent);
    if (!(m >= 0 && m <= 100)) add(`hurdles.${i}.minPercent`, `${name}: minimum must be 0 to 100%.`);
  });
  return out;
}

/* ---------------- modal ---------------- */

interface Props {
  open: boolean; course: Course; termId: string;
  onClose: () => void; onSaved: () => void;
  /** The course was hidden, so its page is about to disappear. */
  onHidden: () => void;
}

/** Render it outside any .card: a backdrop-filter ancestor would trap position: fixed. */
export function CourseSettingsModal({ open, course, termId, onClose, onSaved, onHidden }: Props) {
  const uid = useId();
  const [settings, setSettings] = useState<CourseSettings | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [loadError, setLoadError] = useState<{ message: string; gone: boolean } | null>(null);
  const [busy, setBusy] = useState<"save" | "review" | "hide" | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [serverErrors, setServerErrors] = useState<Map<string, string>>(new Map());
  const [attempt, setAttempt] = useState(0);
  const [confirming, setConfirming] = useState<"close" | "hide" | null>(null);
  const [undo, setUndo] = useState<Form | null>(null);
  const [loads, setLoads] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const ac = new AbortController();
    setSettings(null); setForm(null); setLoadError(null); setSaveError(null); setConflict(null);
    setServerErrors(new Map()); setAttempt(0); setConfirming(null); setUndo(null); setBusy(null);
    settingsApi.get(course.slug, termId, ac.signal)
      .then((s) => { setSettings(s); setForm(toForm(s)); })
      .catch((e: unknown) => {
        if (ac.signal.aborted) return;
        setLoadError({ message: e instanceof ApiUnavailableError ? API_UNAVAILABLE_MESSAGE : (e as Error).message || "The settings could not be loaded.", gone: e instanceof ApiUnavailableError });
      });
    return () => ac.abort();
  }, [open, course.slug, termId, loads]);

  const saved = useMemo(() => (settings ? toSections(toForm(settings)) : null), [settings]);
  const patch = useMemo(() => (form && saved ? changes(form, saved) : {}), [form, saved]);
  const dirty = Object.keys(patch).length > 0;
  const errors = useMemo(() => (form ? validate(form) : new Map<string, string>()), [form]);

  const requestClose = () => {
    if (busy) return;
    if (confirming) setConfirming(null);
    else if (dirty) setConfirming("close");
    else onClose();
  };
  useDialog(dialogRef, open, requestClose);

  // After a failed save, go to the first field with a problem.
  useEffect(() => {
    if (attempt > 0) dialogRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [attempt]);

  const edit = useCallback((f: (form: Form) => Partial<Form>) => {
    setForm((cur) => (cur ? { ...cur, ...f(cur) } : cur));
    setServerErrors((m) => (m.size ? new Map() : m));
    setSaveError(null);
    setConfirming(null);
  }, []);

  if (!open) return null;

  const fail = (e: unknown) => {
    if (e instanceof ApiError && e.status === 409) {
      setConflict(/sync/i.test(e.message) ? "A sync is running. Wait for it to finish, then save again." : "These settings changed elsewhere, in another tab or by a sync. Reload to see them; your unsaved edits here will be lost.");
    } else if (e instanceof ApiError && e.fields.length > 0) {
      setServerErrors(new Map(e.fields.map((x) => [x.path, x.message])));
      setAttempt((n) => n + 1);
    } else setSaveError(e instanceof ApiUnavailableError ? API_UNAVAILABLE_MESSAGE : (e as Error).message || "The settings could not be saved.");
  };

  const send = async (kind: "save" | "review" | "hide", body: Omit<CourseSettingsPatch, "revision">): Promise<CourseSettings | null> => {
    if (!settings) return null;
    setBusy(kind); setSaveError(null); setConflict(null); setServerErrors(new Map());
    try {
      return (await settingsApi.save(course.slug, { revision: settings.revision, ...body }, termId)).settings;
    } catch (e) { fail(e); return null; } finally { setBusy(null); }
  };
  const save = async () => {
    if (errors.size) { setAttempt((n) => n + 1); return; }
    if (!dirty) { onClose(); return; }
    if (await send("save", patch)) { onSaved(); onClose(); }
  };
  const markReviewed = async () => {
    const next = await send("review", { markReviewed: true });
    if (!next || !settings) return;
    // Only these two changed, so edits in progress stay.
    setSettings({ ...settings, revision: next.revision, needsReview: next.needsReview });
    onSaved();
  };
  const hide = async () => {
    if (dirty && confirming !== "hide") { setConfirming("hide"); return; }
    if (await send("hide", { hidden: true })) { onHidden(); onSaved(); }
  };

  const applyCandidate = (c: SchemeCandidate) => {
    const f = form!;
    setUndo(f);
    const cats = c.categories.map((k) => catRow(k, settings!.categories.find((s) => same(s.name, k.name))?.name ?? null));
    const oldName = (key: number) => f.cats.find((x) => x.key === key)?.name ?? "";
    edit(() => ({
      cats, activeCandidateId: c.id,
      alts: (c.altSchemes ?? []).map((a) => altRow(a, cats)),
      ...(c.cutoffs?.length ? { estimated: false, cutoffs: cutoffRows(c.cutoffs) } : {}),
      hurdles: c.hurdles.length
        ? c.hurdles.map((h) => hurdleRow(h, cats))
        : f.hurdles.map((h) => {
          const names = [...h.cats.map(oldName).filter(Boolean), ...h.missing];
          return { ...h, cats: cats.filter((k) => names.some((n) => same(n, k.name))).map((k) => k.key), missing: names.filter((n) => !cats.some((k) => same(n, k.name))) };
        }),
    }));
  };

  const shownErrors = new Map([...(attempt > 0 ? errors : []), ...serverErrors]);
  const summary = [...shownErrors.values(), ...(saveError ? [saveError] : [])];
  const err = (path: string) => shownErrors.get(path);

  return (
    <div className="palette-overlay !p-0 sm:!px-4 sm:!pt-[5vh]" onMouseDown={(e) => { if (e.target === e.currentTarget) requestClose(); }}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={`${uid}-title`} tabIndex={-1}
        className="flex h-[100dvh] w-full flex-col overflow-hidden border outline-none sm:h-auto sm:max-h-[90vh] sm:w-[min(820px,100%)] sm:rounded-[20px]" style={dialogPanelStyle}>

        <div className="flex items-center gap-3 border-b border-hair px-5 py-4">
          <Settings2 size={18} aria-hidden style={{ color: "var(--accent)" }} />
          <h2 id={`${uid}-title`} className="text-[16px] font-semibold">{course.code} settings</h2>
          <button type="button" className="ml-auto rounded-lg p-1.5 text-muted transition-colors hover:bg-[var(--accent-soft)] hover:text-ink" onClick={requestClose} aria-label="Close" disabled={busy != null}>
            <X size={18} aria-hidden />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-8 overflow-y-auto px-5 py-5" aria-busy={!form && !loadError}>
          {loadError ? (
            <div className="flex items-start gap-3 text-sm" role="alert">
              <CloudOff size={18} className="mt-0.5 shrink-0 text-muted" aria-hidden />
              <div><p className="font-medium">{loadError.message}</p><button type="button" className="btn mt-3" onClick={() => setLoads((n) => n + 1)}>Try again</button></div>
            </div>
          ) : !form || !settings ? (
            <p className="flex items-center gap-2 py-8 text-sm text-muted"><Loader2 size={15} className="animate-spin" aria-hidden /> Loading settings…</p>
          ) : (
            <>
              {settings.needsReview.length > 0 && (
                <section className="rounded-2xl border p-4 text-sm" style={{ borderColor: "var(--warn)", background: "color-mix(in srgb, var(--warn) 9%, transparent)" }} aria-label="Please check">
                  <h3 className="flex items-center gap-2 font-semibold"><AlertTriangle size={15} aria-hidden className="text-warn" /> Compare these weights with your syllabus</h3>
                  <ul className="mt-2 list-disc space-y-1 pl-5">{settings.needsReview.map((r, i) => <li key={`${r.code}-${i}`}>{r.message}</li>)}</ul>
                  <button type="button" className="btn mt-3" onClick={markReviewed} disabled={busy != null}>
                    {busy === "review" ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <CheckCircle2 size={14} aria-hidden />} Looks right
                  </button>
                </section>
              )}
              <SchemeSection form={form} settings={settings} course={course} edit={edit} err={err} onCandidate={applyCandidate}
                undo={undo ? () => { setForm(undo); setUndo(null); } : null} />
              <AltSection form={form} edit={edit} err={err} active={course.activeSchemeLabel ?? null} />
              <CutoffSection form={form} edit={edit} err={err} source={settings.cutoffSource} />
              <BasicsSection form={form} edit={edit} err={err} onHide={hide} hiding={busy === "hide"} disabled={busy != null} />
              <ScoreSection form={form} settings={settings} edit={edit} err={err} />
              <HurdleSection form={form} edit={edit} err={err} />
            </>
          )}
        </div>

        <div className="border-t border-hair px-5 py-3">
          {conflict && (
            <div role="alert" className="mb-2 flex flex-wrap items-center gap-3 text-sm text-warn">
              <AlertTriangle size={14} aria-hidden className="shrink-0" /><span className="min-w-0 flex-1">{conflict}</span>
              <button type="button" className="btn !py-1" onClick={() => setLoads((n) => n + 1)}><RotateCcw size={13} aria-hidden /> Reload</button>
            </div>
          )}
          {summary.length > 0 && (
            <ul className="mb-2 max-h-24 space-y-0.5 overflow-y-auto text-xs text-crit" role="alert">
              {summary.map((e, i) => <li key={i} className="flex items-start gap-1.5"><AlertTriangle size={12} aria-hidden className="mt-0.5 shrink-0" />{e}</li>)}
            </ul>
          )}
          {confirming ? (
            <div className="flex flex-wrap items-center justify-end gap-2" role="alert">
              <span className="mr-auto text-sm font-medium">{confirming === "hide" ? "Hide this course and discard your unsaved changes?" : "Discard your unsaved changes?"}</span>
              <button type="button" className="btn" autoFocus onClick={() => setConfirming(null)}>Keep editing</button>
              <button type="button" className="btn text-crit" disabled={busy != null} onClick={confirming === "hide" ? hide : onClose}>{confirming === "hide" ? "Discard and hide" : "Discard"}</button>
            </div>
          ) : (
            <div className="flex items-center justify-end gap-2">
              <span className="mr-auto text-xs text-muted" role="status">{dirty ? "Unsaved changes" : ""}</span>
              <button type="button" className="btn" onClick={requestClose} disabled={busy != null}>Cancel</button>
              {form && (
                <button type="button" className="btn btn-primary" onClick={save} disabled={busy != null}>
                  {busy === "save" && <Loader2 size={14} className="animate-spin" aria-hidden />}{busy === "save" ? "Saving & recalculating…" : "Save & recalculate"}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/* ---------------- sections ---------------- */

type Edit = (f: (form: Form) => Partial<Form>) => void;
type Err = (path: string) => string | undefined;
interface SectionProps { form: Form; edit: Edit; err: Err }

const replace = <T extends { key: number }>(rows: T[], key: number, p: Partial<T>) => rows.map((r) => (r.key === key ? { ...r, ...p } : r));
const without = <T extends { key: number }>(rows: T[], key: number) => rows.filter((r) => r.key !== key);

/** Weight total in words and an icon, not colour alone. */
function Total({ total }: { total: number }) {
  const ok = Math.abs(total - 100) < 0.005;
  const diff = +Math.abs(total - 100).toFixed(2);
  return (
    <span aria-live="polite" className={`inline-flex items-center gap-1.5 text-sm font-medium tnum ${ok ? "text-good" : "text-warn"}`}>
      {ok ? <CheckCircle2 size={14} aria-hidden /> : <AlertTriangle size={14} aria-hidden />}
      Total: {total}%{ok ? "" : total < 100 ? ` · ${diff}% missing` : ` · includes ${diff}% extra`}
    </span>
  );
}

function SchemeSection({ form, settings, course, edit, err, onCandidate, undo }: SectionProps & {
  settings: CourseSettings; course: Course; onCandidate: (c: SchemeCandidate) => void; undo: (() => void) | null;
}) {
  const uid = useId();
  const cats = form.cats;
  const patchCat = (key: number, p: Partial<CatRow>) => edit((f) => ({ cats: replace(f.cats, key, p) }));
  const move = (i: number, step: 1 | -1) => edit((f) => {
    const next = [...f.cats];
    [next[i], next[i + step]] = [next[i + step], next[i]];
    return { cats: next };
  });
  const remove = (key: number) => edit((f) => ({ cats: without(f.cats, key), hurdles: f.hurdles.map((h) => ({ ...h, cats: h.cats.filter((k) => k !== key) })) }));
  const add = () => edit((f) => ({ cats: [...f.cats, catRow({ name: "", weight: 0, dropLowest: 0, match: "" }, null)] }));
  /** A title can be pinned to one category only. */
  const pinTo = (title: string, key: number) => edit((f) => ({
    cats: f.cats.map((c) => ({ ...c, items: [...c.items.filter((t) => !same(t, title)), ...(c.key === key ? [title] : [])] })),
  }));
  const scale = () => edit((f) => {
    const next = scaleTo100(f.cats.map((c) => number(c.weight)));
    return { cats: f.cats.map((c, i) => ({ ...c, weight: String(next[i]) })) };
  });

  // Titles that belong to a Canvas group. Titles alone cannot show this, so it comes from how the course is graded now.
  const inGroup = useMemo(() => {
    const out = new Map<number, string[]>();
    for (const c of settings.categories) {
      if (c.canvasGroupId == null) continue;
      out.set(c.canvasGroupId, course.assessments.filter((a) => a.category === c.name && !(c.items ?? []).some((t) => same(t, a.title))).map((a) => a.title));
    }
    return out;
  }, [settings.categories, course.assessments]);

  const titles = settings.items.map((x) => x.title);
  const allPinned = cats.flatMap((c) => c.items);
  const assigned = assign(titles, cats.map((c) => ({
    name: String(c.key), match: toMatch(c.mode, c.text),
    items: [...c.items, ...(c.canvasGroupId != null ? inGroup.get(c.canvasGroupId) ?? [] : []).filter((t) => !allPinned.some((p) => same(p, t)))],
  })));
  const titlesOf = (key: number) => titles.filter((t) => assigned.get(t) === String(key));
  const loose = titles.filter((t) => assigned.get(t) == null);
  const total = weightTotal(cats.map((c) => ({ weight: number(c.weight) })));
  const active = settings.candidates.find((c) => c.id === form.activeCandidateId);
  const edited = active != null && (active.categories.length !== cats.length || active.categories.some((c, i) =>
    c.name !== cats[i].name.trim() || c.weight !== number(cats[i].weight) || (c.dropLowest ?? 0) !== number(cats[i].drop) || c.match !== toMatch(cats[i].mode, cats[i].text)));

  return (
    <section>
      <SectionTitle title="Grading scheme" sub={active ? `${edited ? "Edited from" : "From"} ${active.label}` : settings.source ? `From ${settings.source}` : "Enter the weights from your syllabus."} />

      {settings.candidates.length >= 2 && (
        <fieldset className="mb-4">
          <legend className={labelCls}>Schemes found for this course</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {settings.candidates.map((c) => {
              const on = c.id === form.activeCandidateId;
              return (
                <button key={c.id} type="button" aria-pressed={on} onClick={() => onCandidate(c)} className="rounded-xl border px-3 py-2 text-left text-sm"
                  style={on ? { borderColor: "var(--accent)", background: "var(--accent-soft)" } : { borderColor: "var(--hair)" }}>
                  <span className="font-medium">{c.label}</span>
                  <span className="block text-xs text-muted tnum">{c.categories.length} categor{c.categories.length === 1 ? "y" : "ies"} · {+c.weightTotal.toFixed(2)}%{c.altSchemes?.length ? " · best of" : ""}</span>
                </button>
              );
            })}
          </div>
          {undo && (
            <p className="mt-2 flex flex-wrap items-center gap-2 text-sm text-muted" role="status">
              Switched. Nothing is saved yet. <button type="button" className="inline-flex items-center gap-1 text-ink underline underline-offset-2" onClick={undo}><RotateCcw size={12} aria-hidden /> Undo</button>
            </p>
          )}
        </fieldset>
      )}

      <ol className="space-y-3">
        {cats.map((c, i) => {
          const mine = titlesOf(c.key);
          const id = `${uid}-${c.key}`;
          const label = c.name.trim() || `category ${i + 1}`;
          const p = `categories.${i}`;
          return (
            <li key={c.key} className="rounded-2xl border border-hair p-3">
              <div className="flex flex-wrap items-end gap-2">
                <Field id={`${id}-name`} label="Name" error={err(`${p}.name`)} className="min-w-[10rem] flex-1">
                  {(a) => <input {...a} className={inputCls} value={c.name} placeholder="e.g. Quizzes" onChange={(e) => patchCat(c.key, { name: e.target.value })} />}
                </Field>
                <Field id={`${id}-weight`} label="Weight %" error={err(`${p}.weight`)} className="w-24">
                  {(a) => <input {...a} type="number" min={0} max={200} step={0.01} inputMode="decimal" className={`${inputCls} text-right tnum`} value={c.weight} onChange={(e) => patchCat(c.key, { weight: e.target.value })} />}
                </Field>
                <Field id={`${id}-drop`} label="Drop lowest" error={err(`${p}.dropLowest`)} className="w-24">
                  {(a) => <input {...a} type="number" min={0} max={20} step={1} inputMode="numeric" className={`${inputCls} text-right tnum`} value={c.drop} onChange={(e) => patchCat(c.key, { drop: e.target.value })} />}
                </Field>
                <div className="flex">
                  <IconButton label={`Move ${label} up`} disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp size={15} aria-hidden /></IconButton>
                  <IconButton label={`Move ${label} down`} disabled={i === cats.length - 1} onClick={() => move(i, 1)}><ArrowDown size={15} aria-hidden /></IconButton>
                  <IconButton label={`Delete ${label}`} danger onClick={() => remove(c.key)}><Trash2 size={15} aria-hidden /></IconButton>
                </div>
              </div>
              <div className="mt-2 flex flex-wrap items-end gap-2">
                <div className="w-36">
                  <label htmlFor={`${id}-mode`} className={labelCls}>Title</label>
                  <select id={`${id}-mode`} className={inputCls} value={c.mode}
                    // Switching to Pattern keeps the same match; switching away would show escapes, so it keeps the plain text.
                    onChange={(e) => { const mode = e.target.value as MatchMode; patchCat(c.key, { mode, text: mode === "regex" ? toMatch(c.mode, c.text) : c.mode === "regex" ? fromMatch(c.text).text : c.text }); }}>
                    {(Object.keys(MODE_LABEL) as MatchMode[]).map((m) => <option key={m} value={m}>{MODE_LABEL[m]}</option>)}
                  </select>
                </div>
                <Field id={`${id}-match`} label={c.mode === "regex" ? "Regular expression" : "Text"} error={err(`${p}.match`)} className="min-w-[10rem] flex-1">
                  {(a) => <input {...a} className={`${inputCls} ${c.mode === "regex" ? "font-mono" : ""}`} spellCheck={false} value={c.text} placeholder={c.mode === "regex" ? "^quiz \\d+" : "e.g. Quiz"} onChange={(e) => patchCat(c.key, { text: e.target.value })} />}
                </Field>
              </div>
              {c.items.length > 0 && (
                <ul className="mt-2 flex flex-wrap gap-1.5" aria-label={`Titles added to ${label}`}>
                  {c.items.map((t) => (
                    <li key={t} className="inline-flex items-center gap-1 rounded-full border border-hair py-0.5 pl-2.5 pr-1 text-xs">
                      {t}<button type="button" className="rounded-full p-0.5 text-muted hover:text-ink" aria-label={`Remove ${t} from ${label}`} onClick={() => patchCat(c.key, { items: c.items.filter((x) => x !== t) })}><X size={12} aria-hidden /></button>
                    </li>
                  ))}
                </ul>
              )}
              {err(`${p}.items`) && <p className="mt-1 text-xs text-crit">{err(`${p}.items`)}</p>}
              <p className="mt-2 text-xs text-muted" title={mine.join("\n")}>
                {mine.length === 0 ? "Matches no items yet" : `Matches ${mine.length} item${mine.length === 1 ? "" : "s"}: ${mine.slice(0, 4).join(", ")}${mine.length > 4 ? ", …" : ""}`}
                {c.canvasGroupId != null && " · also takes everything in its Canvas group"}
              </p>
              {c.itemWeights.length > 0 && (
                <details className="mt-2 text-xs">
                  <summary className="cursor-pointer select-none text-muted hover:text-ink">Items have their own weights ({c.itemWeights.length})</summary>
                  <ul className="mt-2 space-y-1.5">
                    {c.itemWeights.map((w, j) => (
                      <li key={j} className="flex items-center gap-2">
                        <span className="min-w-0 flex-1 truncate">{fromMatch(w.match).text}</span>
                        <input type="number" min={0} max={200} step={0.01} aria-label={`Weight of ${fromMatch(w.match).text} in percent`} aria-invalid={err(`${p}.itemWeights.${j}.weight`) != null}
                          className={`${inputCls} !w-24 !py-1 text-right tnum`} defaultValue={w.weight}
                          onChange={(e) => patchCat(c.key, { itemWeights: c.itemWeights.map((x, n) => (n === j ? { ...x, weight: number(e.target.value) } : x)) })} />
                      </li>
                    ))}
                  </ul>
                  <button type="button" className="mt-2 text-muted underline underline-offset-2 hover:text-ink" onClick={() => patchCat(c.key, { itemWeights: [] })}>Weigh all items by points instead</button>
                </details>
              )}
            </li>
          );
        })}
      </ol>

      <div className="sticky -bottom-5 z-10 mt-3 flex flex-wrap items-center gap-3 border-t border-hair py-3 backdrop-blur-xl" style={{ background: "var(--glass-solid)" }}>
        <button type="button" className="btn text-[13px]" onClick={add}><Plus size={14} aria-hidden /> Add category</button>
        {cats.length > 0 && <span className="ml-auto flex flex-wrap items-center gap-3"><Total total={total} />
          {total > 0 && Math.abs(total - 100) >= 0.005 && <button type="button" className="btn text-[13px]" onClick={scale}>Scale to 100%</button>}</span>}
      </div>
      <p className="text-xs text-muted">The first category that matches a title gets it, so order matters. Nothing is dropped until more marks are in than the number to drop. A total other than 100% can be saved, for example for bonus marks.</p>

      {loose.length > 0 && cats.length > 0 && (
        <div className="mt-3 rounded-2xl border border-dashed border-hair p-3">
          <p className="text-sm font-medium">{loose.length} item{loose.length === 1 ? " matches" : "s match"} no category</p>
          <p className="text-xs text-muted">These do not count in your grade.</p>
          <ul className="mt-2 max-h-52 overflow-y-auto">
            {loose.map((t) => (
              <li key={t} className="flex items-center gap-2 border-t border-hair py-1.5 text-sm">
                <span className="min-w-0 flex-1 truncate" title={t}>{t}</span>
                <select aria-label={`Add ${t} to a category`} value="" onChange={(e) => pinTo(t, Number(e.target.value))} className="rounded-lg border border-hair bg-[var(--glass-solid)] px-2 py-1 text-xs">
                  <option value="" disabled>Add to…</option>
                  {cats.map((c, i) => <option key={c.key} value={c.key}>{c.name.trim() || `Category ${i + 1}`}</option>)}
                </select>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function AltSection({ form, edit, err, active }: SectionProps & { active: string | null }) {
  const uid = useId();
  const add = () => edit((f) => {
    const used = new Set(f.alts.map((a) => a.label.trim().toLowerCase()));
    const label = [..."BCDEFGHIJKLMNOPQRSTUVWXYZ"].map((l) => `Scheme ${l}`).find((l) => !used.has(l.toLowerCase())) ?? "";
    return { alts: [...f.alts, { key: nextKey(), label, weights: Object.fromEntries(f.cats.map((c) => [c.key, c.weight])) }] };
  });
  return (
    <section>
      <SectionTitle title="Best-of schemes" sub="For courses that grade you under two or more sets of weights and keep the highest. The weights above are Scheme A."
        badge={active && form.alts.length > 0 ? `Using ${active}` : undefined} />
      <div className="space-y-3">
        {form.alts.map((a, i) => {
          const id = `${uid}-${a.key}`;
          return (
            <div key={a.key} className="rounded-2xl border border-hair p-3">
              <div className="flex items-end gap-2">
                <Field id={`${id}-label`} label="Scheme name" error={err(`altSchemes.${i}.label`)} className="flex-1">
                  {(p) => <input {...p} maxLength={40} className={inputCls} value={a.label} onChange={(e) => edit((f) => ({ alts: replace(f.alts, a.key, { label: e.target.value }) }))} />}
                </Field>
                <IconButton label={`Remove ${a.label || "scheme"}`} danger onClick={() => edit((f) => ({ alts: without(f.alts, a.key) }))}><Trash2 size={15} aria-hidden /></IconButton>
              </div>
              <div className="mt-3 grid gap-x-6 gap-y-2 sm:grid-cols-2">
                {form.cats.map((c, j) => {
                  const e = err(`altSchemes.${i}.weights.${c.name.trim()}`);
                  return (
                    <div key={c.key} className="flex items-center gap-2 text-sm">
                      <label htmlFor={`${id}-${c.key}`} className="min-w-0 flex-1 truncate">{c.name.trim() || `Category ${j + 1}`}</label>
                      <input id={`${id}-${c.key}`} type="number" min={0} max={200} step={0.01} inputMode="decimal" aria-invalid={e != null} className={`${inputCls} !w-24 !py-1.5 text-right tnum`}
                        value={a.weights[c.key] ?? "0"} onChange={(ev) => edit((f) => ({ alts: replace(f.alts, a.key, { weights: { ...a.weights, [c.key]: ev.target.value } }) }))} />
                      <span className="text-muted" aria-hidden>%</span>
                    </div>
                  );
                })}
              </div>
              <div className="mt-3"><Total total={weightTotal(form.cats.map((c) => ({ weight: number(a.weights[c.key] ?? "0") })))} /></div>
            </div>
          );
        })}
        <button type="button" className="btn text-[13px]" onClick={add} disabled={form.cats.length === 0}><Plus size={14} aria-hidden /> Add alternate scheme</button>
      </div>
    </section>
  );
}

function CutoffSection({ form, edit, err, source }: SectionProps & { source: string }) {
  const problem = err("cutoffs");
  const free = LETTERS.filter((l) => !form.cutoffs.some((c) => c.letter === l));
  const sorted = [...form.cutoffs].sort((a, b) => LETTERS.indexOf(a.letter) - LETTERS.indexOf(b.letter));
  return (
    <section>
      <SectionTitle title="Letter cutoffs" sub={form.estimated ? "Your instructor's scale is not known, so letters are estimates." : `Source: ${source}`} badge={form.estimated ? "Estimated" : undefined} />
      {form.estimated ? (
        <>
          <p className="text-sm text-muted tnum">{sorted.length > 0 ? sorted.map((c) => `${c.letter} ${c.min}%`).join(" · ") : "The estimated scale will be used."}</p>
          <button type="button" className="btn mt-3 text-[13px]" onClick={() => edit(() => ({ estimated: false }))}>Enter my course&apos;s scale</button>
        </>
      ) : (
        <>
          <ul className="grid gap-2 sm:grid-cols-2">
            {sorted.map((c) => (
              <li key={c.key} className="flex items-center gap-2">
                <select aria-label="Letter" className={`${inputCls} !w-20`} value={c.letter} onChange={(e) => edit((f) => ({ cutoffs: replace(f.cutoffs, c.key, { letter: e.target.value }) }))}>
                  {LETTERS.filter((l) => l === c.letter || free.includes(l)).map((l) => <option key={l} value={l}>{l}</option>)}
                  {!LETTERS.includes(c.letter) && <option value={c.letter}>{c.letter}</option>}
                </select>
                <span className="text-sm text-muted">from</span>
                <input aria-label={`Minimum percent for ${c.letter}`} aria-invalid={problem != null && !(number(c.min) >= 0 && number(c.min) <= 100)} type="number" min={0} max={100} step={0.01} inputMode="decimal"
                  className={`${inputCls} !w-24 text-right tnum`} value={c.min} onChange={(e) => edit((f) => ({ cutoffs: replace(f.cutoffs, c.key, { min: e.target.value }) }))} />
                <span className="text-sm text-muted" aria-hidden>%</span>
                <IconButton label={`Remove ${c.letter}`} danger onClick={() => edit((f) => ({ cutoffs: without(f.cutoffs, c.key) }))}><Trash2 size={15} aria-hidden /></IconButton>
              </li>
            ))}
          </ul>
          {problem && <p className="mt-2 text-xs text-crit">{problem}</p>}
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" className="btn text-[13px]" disabled={free.length === 0} onClick={() => edit((f) => ({ cutoffs: [...f.cutoffs, { key: nextKey(), letter: free[0], min: "" }] }))}><Plus size={14} aria-hidden /> Add letter</button>
            <button type="button" className="btn text-[13px]" onClick={() => edit(() => ({ estimated: true, cutoffs: [] }))}>Use estimated scale</button>
          </div>
        </>
      )}
    </section>
  );
}

function BasicsSection({ form, edit, err, onHide, hiding, disabled }: SectionProps & { onHide: () => void; hiding: boolean; disabled: boolean }) {
  const uid = useId();
  return (
    <section>
      <SectionTitle title="Basics" />
      <div className="grid gap-3 sm:grid-cols-[120px_1fr]">
        <Field id={`${uid}-credits`} label="Credits" error={err("credits")}>
          {(a) => <input {...a} type="number" min={0} max={12} step={0.5} inputMode="decimal" className={`${inputCls} tnum`} value={form.credits} onChange={(e) => edit(() => ({ credits: e.target.value }))} />}
        </Field>
        <Field id={`${uid}-note`} label="Course note" error={err("note")}>
          {(a) => <textarea {...a} rows={2} className={`${inputCls} resize-y`} placeholder="Shown at the top of the course page" value={form.note} onChange={(e) => edit(() => ({ note: e.target.value }))} />}
        </Field>
      </div>
      <label className="mt-3 flex w-fit cursor-pointer items-center gap-2 text-sm">
        <input type="checkbox" className="h-4 w-4" style={{ accentColor: "var(--accent)" }} checked={form.passFail} onChange={(e) => edit(() => ({ passFail: e.target.checked }))} />
        Pass/Fail (exclude from GPA)
      </label>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button type="button" className="btn text-[13px]" onClick={onHide} disabled={disabled}>
          {hiding ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <EyeOff size={14} aria-hidden />} Hide this course
        </button>
        <span className="text-xs text-muted">Removes it from your dashboard and GPA. Bring it back from “Hidden courses” on Home.</span>
      </div>
    </section>
  );
}

function ScoreSection({ form, settings, edit, err }: SectionProps & { settings: CourseSettings }) {
  const listId = useId();
  const titles = [...new Set([...settings.items.map((x) => x.title), ...form.cats.map((c) => c.name.trim()).filter(Boolean)])];
  return (
    <section>
      <SectionTitle title="Manual scores" sub="Fill in a mark that is not posted yet, or replace one that is wrong. Use an assessment title, or a category name for the whole category." />
      <datalist id={listId}>{titles.map((n) => <option key={n} value={n} />)}</datalist>
      <ul className="space-y-2">
        {form.scores.map((s, i) => (
          <li key={s.key} className="flex items-center gap-2">
            <input aria-label="Assessment or category title" aria-invalid={err(`scores.${i}.title`) != null} list={listId} className={`${inputCls} min-w-0 flex-1`} placeholder="e.g. Final Exam"
              value={s.title} onChange={(e) => edit((f) => ({ scores: replace(f.scores, s.key, { title: e.target.value }) }))} />
            <input aria-label={`Percent for ${s.title || "this score"}`} aria-invalid={err(`scores.${i}.percent`) != null} type="number" min={0} max={150} step={0.1} inputMode="decimal" className={`${inputCls} grade-val !w-24 text-right tnum`}
              value={s.percent} onChange={(e) => edit((f) => ({ scores: replace(f.scores, s.key, { percent: e.target.value }) }))} />
            <span className="text-sm text-muted" aria-hidden>%</span>
            <IconButton label={`Remove ${s.title || "score"}`} danger onClick={() => edit((f) => ({ scores: without(f.scores, s.key) }))}><Trash2 size={15} aria-hidden /></IconButton>
          </li>
        ))}
      </ul>
      <button type="button" className="btn mt-3 text-[13px]" onClick={() => edit((f) => ({ scores: [...f.scores, { key: nextKey(), title: "", percent: "" }] }))}><Plus size={14} aria-hidden /> Add manual score</button>
    </section>
  );
}

function HurdleSection({ form, edit, err }: SectionProps) {
  const uid = useId();
  const patchHurdle = (key: number, p: Partial<HurdleRow>) => edit((f) => ({ hurdles: replace(f.hurdles, key, p) }));
  const add = () => edit((f) => ({
    hurdles: [...f.hurdles, { key: nextKey(), label: "Weighted exam average", cats: f.cats.filter((c) => EXAM_RE.test(c.name)).map((c) => c.key), missing: [], minPercent: "50", failCapLetter: "F", note: "" }],
  }));
  return (
    <section>
      <SectionTitle title="Exam hurdles" sub="Fall below the minimum on the selected categories and your letter is capped." />
      <div className="space-y-3">
        {form.hurdles.map((h, i) => {
          const id = `${uid}-${h.key}`;
          const pills = [
            ...form.cats.map((c, j) => ({ id: `c${c.key}`, name: c.name.trim() || `Category ${j + 1}`, on: h.cats.includes(c.key), toggle: () => patchHurdle(h.key, { cats: h.cats.includes(c.key) ? h.cats.filter((k) => k !== c.key) : [...h.cats, c.key] }) })),
            ...h.missing.map((n) => ({ id: `m${n}`, name: `${n} (removed)`, on: true, toggle: () => patchHurdle(h.key, { missing: h.missing.filter((x) => x !== n) }) })),
          ];
          const catError = err(`hurdles.${i}.categories`);
          return (
            <div key={h.key} className="space-y-3 rounded-2xl border border-hair p-3">
              <div className="flex items-end gap-2">
                <Field id={`${id}-label`} label="Label" error={err(`hurdles.${i}.label`)} className="flex-1">
                  {(a) => <input {...a} className={inputCls} value={h.label} onChange={(e) => patchHurdle(h.key, { label: e.target.value })} />}
                </Field>
                <IconButton label={`Remove hurdle ${h.label}`} danger onClick={() => edit((f) => ({ hurdles: without(f.hurdles, h.key) }))}><Trash2 size={15} aria-hidden /></IconButton>
              </div>
              <div role="group" aria-label="Hurdle categories">
                <span className={labelCls}>Categories</span>
                <div className="flex flex-wrap gap-1.5">
                  {pills.length === 0 && <span className="text-xs text-muted">Add a category first.</span>}
                  {pills.map((p) => (
                    <button key={p.id} type="button" aria-pressed={p.on} onClick={p.toggle} className="rounded-full border px-2.5 py-1 text-xs transition-colors"
                      style={{ borderColor: p.on ? "var(--accent)" : "var(--hair)", background: p.on ? "var(--accent-soft)" : "transparent", color: p.on ? "var(--accent)" : undefined, fontWeight: p.on ? 600 : 400 }}>
                      {p.name}
                    </button>
                  ))}
                </div>
                {catError && <p className="mt-1 text-xs text-crit">{catError}</p>}
              </div>
              <div className="grid gap-3 sm:grid-cols-[110px_120px_1fr]">
                <Field id={`${id}-min`} label="Minimum %" error={err(`hurdles.${i}.minPercent`)}>
                  {(a) => <input {...a} type="number" min={0} max={100} step={0.5} inputMode="decimal" className={`${inputCls} tnum`} value={h.minPercent} onChange={(e) => patchHurdle(h.key, { minPercent: e.target.value })} />}
                </Field>
                <Field id={`${id}-cap`} label="Letter cap" error={err(`hurdles.${i}.failCapLetter`)}>
                  {(a) => (
                    <select {...a} className={inputCls} value={h.failCapLetter} onChange={(e) => patchHurdle(h.key, { failCapLetter: e.target.value })}>
                      {[...new Set([...CAP_LETTERS, h.failCapLetter])].map((l) => <option key={l} value={l}>{l}</option>)}
                    </select>
                  )}
                </Field>
                <Field id={`${id}-note`} label="Note (optional)" error={err(`hurdles.${i}.note`)}>
                  {(a) => <input {...a} className={inputCls} placeholder="e.g. syllabus page 3" value={h.note} onChange={(e) => patchHurdle(h.key, { note: e.target.value })} />}
                </Field>
              </div>
            </div>
          );
        })}
        <button type="button" className="btn text-[13px]" onClick={add}><Plus size={14} aria-hidden /> Add exam hurdle</button>
      </div>
    </section>
  );
}

/* ---------------- small parts ---------------- */

function SectionTitle({ title, sub, badge }: { title: string; sub?: ReactNode; badge?: string }) {
  return (
    <div className="mb-3">
      <h3 className="flex items-center gap-2 text-sm font-semibold">{title}
        {badge && <span className="rounded-full border border-hair px-2 py-px text-[11px] font-medium text-muted">{badge}</span>}
      </h3>
      {sub && <p className="mt-0.5 text-xs text-muted">{sub}</p>}
    </div>
  );
}

/** A labelled control with its error tied to it for screen readers. */
function Field({ id, label, error, className = "", children }: {
  id: string; label: string; error?: string; className?: string;
  children: (a: { id: string; "aria-invalid": boolean; "aria-describedby"?: string }) => ReactNode;
}) {
  return (
    <div className={className}>
      <label htmlFor={id} className={labelCls}>{label}</label>
      {children({ id, "aria-invalid": error != null, "aria-describedby": error ? `${id}-error` : undefined })}
      {error && <p id={`${id}-error`} className="mt-1 text-xs text-crit">{error}</p>}
    </div>
  );
}

function IconButton({ label, onClick, disabled, danger, children }: { label: string; onClick: () => void; disabled?: boolean; danger?: boolean; children: ReactNode }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick} disabled={disabled}
      className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-muted transition-colors hover:bg-[var(--accent-soft)] disabled:pointer-events-none disabled:opacity-35 ${danger ? "hover:text-crit" : "hover:text-ink"}`}>
      {children}
    </button>
  );
}
