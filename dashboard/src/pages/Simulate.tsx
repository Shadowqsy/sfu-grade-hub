import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { AlertTriangle, Award, ChevronDown, RotateCcw, Scale, SlidersHorizontal } from "lucide-react";
import type { Category, Course, TermData } from "../types";
import { courseColor, pct, storage, useData } from "../lib";
import { computeCgpa } from "../cgpa";
import { cleanOverrides, presetOverrides, simulateTerm, weighted, type Overrides, type SimulatedCourse, type TermOverrides } from "../simulate";
import { Dot, Empty, EstBadge, PassFailBadge, StatusTag } from "../ui";

const storeKey = (termId: string) => `cs:sim:${termId}`;

const save = (termId: string, o: TermOverrides) =>
  (Object.keys(o).length === 0 ? storage.remove(storeKey(termId)) : storage.set(storeKey(termId), JSON.stringify(o)));

/** The saved scenario. Categories that were renamed or removed since are dropped, here and in storage. */
function loadOverrides(data: TermData): TermOverrides {
  const saved = storage.json(storeKey(data.termId));
  const clean = cleanOverrides(saved, data.courses);
  if (saved != null && JSON.stringify(saved) !== JSON.stringify(clean)) save(data.termId, clean);
  return clean;
}

const signed = (n: number, dp = 2) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toFixed(dp)}`;

function DeltaPill({ value, unit = "", dp = 2 }: { value: number | null; unit?: string; dp?: number }) {
  if (value == null || Math.abs(value) < 0.005) return null;
  const tone = value > 0 ? "text-good" : "text-crit";
  return <span className={`grade-val rounded-full border border-hair px-1.5 py-px text-xs font-medium tnum ${tone}`}>{signed(value, dp)}{unit}</span>;
}

const PRESETS: { id: string; label: string; run: (d: TermData) => TermOverrides }[] = [
  { id: "current", label: "Current pace", run: (d) => presetOverrides(d, "current") },
  { id: "aim-a-", label: "Aim A-", run: (d) => presetOverrides(d, "target", "A-") },
  { id: "aim-a", label: "Aim A", run: (d) => presetOverrides(d, "target", "A") },
  { id: "best", label: "Best case", run: (d) => presetOverrides(d, "best") },
  { id: "worst", label: "Worst case", run: (d) => presetOverrides(d, "worst") },
];

function NumberBox({ value, onCommit, label }: { value: number | null; onCommit: (v: number | null) => void; label: string }) {
  const [draft, setDraft] = useState(value == null ? "" : String(value));
  useEffect(() => setDraft(value == null ? "" : String(value)), [value]);
  const commit = (s: string) => {
    if (s.trim() === "") return onCommit(null);
    const n = Number(s);
    if (Number.isFinite(n)) onCommit(Math.min(100, Math.max(0, n)));
  };
  return (
    <input type="number" inputMode="decimal" min={0} max={100} step={0.5} value={draft} placeholder="—" aria-label={label}
      onChange={(e) => { setDraft(e.target.value); commit(e.target.value); }}
      onBlur={() => setDraft(value == null ? "" : String(value))}
      className="grade-val w-16 rounded-lg border border-hair bg-transparent px-2 py-1 text-right text-sm tnum outline-none focus:border-ink" />
  );
}

function CategoryRow({ id, k, weight, value, edited, fallback, onChange }: {
  id: string; k: Category; /** In the scheme that is winning. */ weight: number; value: number | null; edited: boolean; fallback: number; onChange: (v: number | null) => void;
}) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-2">
      <div className="min-w-0">
        <label htmlFor={id} className="flex items-baseline gap-2 text-sm">
          <span className={`truncate ${edited ? "font-medium" : ""}`}>{k.name}</span>
          <span className="shrink-0 text-xs text-muted tnum">{+weight.toFixed(2)}%{k.dropLowest > 0 && ` · drops lowest ${k.dropLowest}`}</span>
          {k.percent != null && <span className="shrink-0 text-xs text-muted tnum">actual <span className="grade-val">{pct(k.percent, 1)}</span></span>}
          {k.percent == null && !edited && <span className="shrink-0 text-xs text-muted">not set</span>}
          {k.percent == null && k.dropLowest > 0 && <span className="truncate text-xs text-muted">average after drops</span>}
        </label>
        <input id={id} type="range" min={0} max={100} step={0.5} value={value ?? fallback}
          onChange={(e) => onChange(Number(e.target.value))}
          className={`mt-1 w-full transition-opacity [body[data-privacy='1']_&:not(:hover):not(:focus)]:opacity-0 ${value == null ? "opacity-50" : ""}`} style={{ accentColor: "var(--accent)" }} />
      </div>
      <div className="flex items-center gap-1">
        <NumberBox value={value} onCommit={onChange} label={`${k.name} percent`} />
        {edited && (
          <button type="button" className="rounded-md p-1 text-muted hover:text-ink" onClick={() => onChange(null)} aria-label={`Reset ${k.name}`} title="Reset">
            <RotateCcw size={13} aria-hidden />
          </button>
        )}
      </div>
    </div>
  );
}

function HurdleStrip({ sim }: { sim: SimulatedCourse }) {
  if (sim.hurdleResults.length === 0) return null;
  return (
    <div className="mt-3 flex flex-wrap gap-2">
      {sim.hurdleResults.map((r) => (
        <div key={r.hurdle.label} className={`rounded-lg border px-2.5 py-1.5 text-xs ${r.status === "failed" ? "border-crit [body[data-privacy='1']_&]:border-hair" : "border-hair"}`}>
          <div className="flex items-center gap-2">
            <span className="font-medium">{r.hurdle.label}</span>
            <span className="tnum text-muted"><span className="grade-val">{r.average != null ? pct(r.average, 1) : "—"}</span> / ≥ {r.hurdle.minPercent}%</span>
            {r.status === "passed" && <span className="grade-val"><StatusTag tone="good" label="Passed" /></span>}
            {r.status === "pending" && <StatusTag tone="neutral" label="Pending" />}
            {r.status === "failed" && <span className="grade-val"><StatusTag tone="crit" label="Failed" /></span>}
          </div>
          {r.status === "failed" && <div className="grade-val mt-0.5 text-crit">Letter capped at {r.hurdle.failCapLetter}</div>}
        </div>
      ))}
    </div>
  );
}

function CourseSim({ c, sim, overrides, color, highlight, onSet, onReset }: {
  c: Course; sim: SimulatedCourse; overrides: Overrides; color: string; highlight: boolean;
  onSet: (cat: string, v: number | null) => void; onReset: () => void;
}) {
  const inScheme = weighted(c);
  const ungraded = inScheme.filter((k) => k.percent == null);
  const graded = inScheme.filter((k) => k.percent != null);
  const allGraded = ungraded.length === 0;
  const gradedEdited = graded.some((k) => k.name in overrides);
  const [open, setOpen] = useState(allGraded || gradedEdited);
  useEffect(() => { if (gradedEdited) setOpen(true); }, [gradedEdited]);
  const edited = sim.editedCategories.length > 0;
  const fallback = c.currentPercent ?? 0;
  const row = (k: Category) => (
    <CategoryRow key={k.name} id={`sim-${c.slug}-${k.name.replace(/\W+/g, "-")}`} k={k} weight={sim.weights[k.name] ?? k.weight} value={overrides[k.name] ?? k.percent} edited={k.name in overrides} fallback={fallback}
      onChange={(v) => onSet(k.name, v)} />
  );
  if (inScheme.length === 0) {
    return (
      <section id={`sim-${c.slug}`} className={`card scroll-mt-6 p-4 sm:p-5 ${highlight ? "ring-2 ring-[var(--accent)]" : ""}`}>
        <Link to={`/course/${c.slug}`} className="flex items-center gap-2 text-base font-semibold hover:underline"><Dot color={color} /> {c.code}{c.passFail && <PassFailBadge />}</Link>
        <p className="truncate text-xs text-muted">{c.title}</p>
        {c.currentPercent != null && <p className="mt-3 text-sm">Canvas total <span className="grade-val font-semibold tnum">{pct(c.currentPercent)} {c.letter ?? ""}</span></p>}
        <div className="mt-3 flex flex-wrap items-center gap-3 rounded-xl border border-dashed border-hair px-3 py-3 text-sm">
          <span className="min-w-0 flex-1">Set weights to simulate</span>
          <Link to={`/course/${c.slug}`} state={{ openSettings: true }} className="btn">Set up weights</Link>
        </div>
      </section>
    );
  }
  return (
    <section id={`sim-${c.slug}`} className={`card scroll-mt-6 p-4 sm:p-5 ${highlight ? "ring-2 ring-[var(--accent)]" : ""}`}>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <Link to={`/course/${c.slug}`} className="flex items-center gap-2 text-base font-semibold hover:underline"><Dot color={color} /> {c.code}{c.passFail && <PassFailBadge />}</Link>
          <p className="truncate text-xs text-muted">{c.title} · {c.credits} credits</p>
        </div>
        <div className="flex items-center gap-2">
          {edited && <button type="button" className="btn !px-2 !py-1 text-xs" onClick={onReset}><RotateCcw size={12} aria-hidden /> Reset</button>}
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-baseline gap-x-2 gap-y-1 tnum">
        <span className="grade-val text-sm text-muted">{pct(c.currentPercent)} {c.letter ?? ""}</span>
        <span className="text-muted" aria-hidden>→</span>
        <span className="grade-val font-num text-3xl font-semibold">{pct(sim.percent)}</span>
        <span className={`grade-val text-2xl font-semibold ${sim.hurdleCapped ? "text-crit" : ""}`}>{sim.letter ?? "—"}</span>
        {sim.letter && c.cutoffsEstimated && <EstBadge />}
        <DeltaPill value={sim.percentDelta} unit="%" />
        {sim.letterChanged && sim.letter && c.letter && <span className="text-xs text-muted">was <span className="grade-val">{c.letter}</span></span>}
        {sim.hurdleCapped && sim.rawLetter && <span className="grade-val text-xs text-crit">({sim.rawLetter} before the hurdle cap)</span>}
      </div>
      {sim.activeSchemeLabel && (
        <p className="mt-2 inline-flex items-center gap-1.5 rounded-full border border-hair px-2.5 py-0.5 text-xs text-muted" aria-live="polite">
          <Scale size={12} aria-hidden />
          {sim.altSchemeDelta === 0 ? "All schemes give the same grade" : <>Using <span className="font-medium text-ink">{sim.activeSchemeLabel}</span>{sim.altSchemeDelta != null && <span className="grade-val tnum">(+{sim.altSchemeDelta}% ahead)</span>}</>}
        </p>
      )}
      <HurdleStrip sim={sim} />

      <div className="mt-3 divide-y divide-hair">
        {ungraded.map(row)}
      </div>
      {allGraded && <p className="mt-1 text-xs text-muted">All categories are graded. Drag a slider to see how a different mark would have changed things.</p>}
      {graded.length > 0 && (
        <div className="mt-2">
          {!allGraded && (
            <button type="button" className="flex items-center gap-1 text-xs text-muted hover:text-ink" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
              <ChevronDown size={14} aria-hidden className={`transition-transform ${open ? "rotate-180" : ""}`} />
              Adjust graded categories ({graded.length})
            </button>
          )}
          {open && <div className="divide-y divide-hair">{graded.map(row)}</div>}
        </div>
      )}
    </section>
  );
}

export function SimulatePage({ data }: { data: TermData }) {
  const [overrides, setOverrides] = useState<TermOverrides>(() => loadOverrides(data));
  const [params] = useSearchParams();
  const focus = params.get("course");

  // Also after a sync or a settings change, which can rename categories.
  useEffect(() => { setOverrides(loadOverrides(data)); }, [data]);

  const update = (next: TermOverrides) => { setOverrides(next); save(data.termId, next); };
  const setCat = (slug: string, cat: string, v: number | null) => {
    const cur = { ...(overrides[slug] ?? {}) };
    if (v == null) delete cur[cat]; else cur[cat] = v;
    const next = { ...overrides };
    if (Object.keys(cur).length) next[slug] = cur; else delete next[slug];
    update(next);
  };
  const resetCourse = (slug: string) => { const next = { ...overrides }; delete next[slug]; update(next); };

  useEffect(() => {
    if (!focus) return;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const t = setTimeout(() => document.getElementById(`sim-${focus}`)?.scrollIntoView({ behavior: calm ? "auto" : "smooth", block: "start" }), 50);
    return () => clearTimeout(t);
  }, [focus]);

  const { allTerms } = useData();
  const sim = useMemo(() => simulateTerm(data, overrides), [data, overrides]);
  const cgpaSim = useMemo(() => computeCgpa(allTerms.length ? allTerms : [data], data.termId, overrides), [allTerms, data, overrides]);
  const anyEdited = sim.editedCourseCount > 0;
  const d = sim.gpaDelta;
  const projCgpa = cgpaSim.simulatedCgpa ?? cgpaSim.cgpa;

  return (
    <div className="space-y-4">
      <section className="card p-5 sm:p-6">
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div>
            <div className="flex items-center gap-2 text-sm text-muted"><SlidersHorizontal size={15} aria-hidden /> What-if simulator · {data.term}</div>
            <div className="mt-2 flex items-baseline gap-3">
              <span className="grade-val font-num text-6xl font-semibold leading-none sm:text-7xl">{sim.gpa != null ? sim.gpa.toFixed(2) : "—"}</span>
              <span className={`grade-val text-lg font-medium tnum ${d == null || Math.abs(d) < 0.005 ? "text-muted" : d > 0 ? "text-good" : "text-crit"}`}>
                {d == null ? "" : Math.abs(d) < 0.005 ? "no change" : signed(d)}
              </span>
            </div>
            <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted tnum">
              <span>Simulated term GPA · current <span className="grade-val">{data.gpa != null ? data.gpa.toFixed(2) : "—"}</span> · {sim.credits} credits{anyEdited ? ` · ${sim.editedCourseCount} course${sim.editedCourseCount === 1 ? "" : "s"} edited` : ""}</span>
              {projCgpa != null && (
                <Link to="/cgpa" className="inline-flex items-center gap-1 rounded-full border border-hair px-2 py-0.5 text-xs text-ink hover:border-ink" style={{ background: "var(--glass-solid)" }}>
                  <Award size={12} aria-hidden /> Projected CGPA <span className="grade-val">{projCgpa.toFixed(2)}</span>
                  {cgpaSim.simulatedDelta != null && Math.abs(cgpaSim.simulatedDelta) >= 0.005 && (
                    <span className={`grade-val ${cgpaSim.simulatedDelta > 0 ? "text-good" : "text-crit"}`}>({signed(cgpaSim.simulatedDelta)})</span>
                  )}
                </Link>
              )}
            </p>
          </div>
          <div className="flex flex-wrap gap-2" role="group" aria-label="Scenario presets">
            {PRESETS.map((p) => (
              <button key={p.id} type="button" className="btn" onClick={() => update(p.run(data))}>{p.label}</button>
            ))}
            <button type="button" className="btn" onClick={() => update({})} disabled={!anyEdited} style={!anyEdited ? { cursor: "default" } : undefined}>
              <RotateCcw size={14} aria-hidden /> Reset all
            </button>
          </div>
        </div>
        {sim.failedHurdles > 0 && (
          <div className="grade-val mt-4 flex items-start gap-2 rounded-xl border px-3 py-2 text-sm text-crit" style={{ borderColor: "currentColor" }}>
            <AlertTriangle size={16} aria-hidden className="mt-0.5 shrink-0" />
            <span>{sim.failedHurdles} exam hurdle{sim.failedHurdles === 1 ? " is" : "s are"} failed in this scenario; the affected letter{sim.failedHurdles === 1 ? " is" : "s are"} capped.</span>
          </div>
        )}
        <p className="mt-3 text-xs text-muted">Presets fill only categories that are not graded yet. Changes are saved on this computer. Pass/Fail courses never change the GPA.</p>
      </section>

      {data.courses.length === 0 ? <Empty>No courses this term.</Empty> : (
        <div className="grid items-start gap-4 lg:grid-cols-2">
          {data.courses.map((c, i) => (
            <CourseSim key={c.slug} c={c} sim={sim.courses[i]} overrides={overrides[c.slug] ?? {}} color={courseColor(c.slug, data.courses)}
              highlight={focus === c.slug} onSet={(cat, v) => setCat(c.slug, cat, v)} onReset={() => resetCourse(c.slug)} />
          ))}
        </div>
      )}
    </div>
  );
}
