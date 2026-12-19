import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Award, ChevronDown, GraduationCap, Info, SlidersHorizontal, Target } from "lucide-react";
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { TermData } from "../types";
import { cleanOverrides } from "../simulate";
import {
  computeCgpa, DEANS_MIN, GOOD_STANDING_MIN, HONOUR_CREDIT_MIN, honourRollStatus, MAX_GPA, neededNextTermGpa, PRESIDENTS_MIN, projectNextTermCgpa,
  type CgpaTerm, type HonourRollStatus,
} from "../cgpa";
import { courseColor, pct, storage } from "../lib";
import { CgpaCard, CopyImageButton } from "../share";
import { ChartTooltipBox, Dot, Empty, EstBadge, Legend, PassFailBadge, Section, StatusTag, TableView } from "../ui";

const TICK = { fill: "var(--muted)", fontSize: 12 } as const;
const AXIS = { stroke: "var(--axis)" } as const;
const TERM_COLOR = "var(--s1)";
const RUNNING_COLOR = "var(--s2)";

const gpaText = (n: number | null | undefined) => (n == null ? "—" : n.toFixed(2));
const signed = (n: number, dp = 2) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toFixed(dp)}`;

function DeltaPill({ value }: { value: number | null }) {
  if (value == null || Math.abs(value) < 0.005) return null;
  const tone = value > 0 ? "text-good" : "text-crit";
  return <span className={`grade-val rounded-full border border-hair px-1.5 py-px text-xs font-medium tnum ${tone}`}>{signed(value)}</span>;
}

function HonourBadge({ s }: { s: HonourRollStatus }) {
  if (s.tier === "presidents") return <StatusTag tone="good" label="President's Honour Roll" icon="check" />;
  if (s.tier === "deans") return <StatusTag tone="good" label="Dean's Honour Roll" icon="check" />;
  if (s.tier === "good") return <StatusTag tone="neutral" label={s.meetsCreditMin ? "Good standing" : `Good standing · < ${HONOUR_CREDIT_MIN} cr`} icon="minus" />;
  if (s.tier === "below") return <StatusTag tone="crit" label="Below 2.00" />;
  return <StatusTag tone="neutral" label="No grades yet" icon="clock" />;
}

function RollTile({ title, rule, gpa, min, credits, needCredits }: {
  title: string; rule: string; gpa: number | null; min: number; credits: number; needCredits: boolean;
}) {
  const gpaOk = gpa != null && gpa >= min - 1e-9;
  const creditsOk = !needCredits || credits >= HONOUR_CREDIT_MIN;
  let tag: React.ReactNode;
  if (gpa == null) tag = <StatusTag tone="neutral" label="No grades yet" icon="clock" />;
  else if (gpaOk && creditsOk) tag = <StatusTag tone="good" label="Met" />;
  else if (!gpaOk) tag = <StatusTag tone={min === GOOD_STANDING_MIN ? "crit" : "warn"} label={`Need +${(min - gpa).toFixed(2)}`} />;
  else tag = <StatusTag tone="warn" label={`< ${HONOUR_CREDIT_MIN} cr`} />;
  return (
    <div className="rounded-2xl border border-hair px-4 py-3" style={{ background: "var(--glass-solid)" }}>
      <div className="flex items-start justify-between gap-2">
        <div className="text-sm font-medium">{title}</div>
        {gpa == null ? tag : <span className="grade-val">{tag}</span>}
      </div>
      <div className="mt-0.5 text-xs text-muted tnum">{rule}</div>
    </div>
  );
}

function Hero({ terms, currentTermId, current, summary, simCgpa, simDelta, editedCourses }: {
  terms: TermData[]; currentTermId: string; current: CgpaTerm | null; summary: ReturnType<typeof computeCgpa>;
  simCgpa: number | null; simDelta: number | null; editedCourses: number;
}) {
  const n = summary.terms.length;
  return (
    <section className="card p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm text-muted"><GraduationCap size={15} aria-hidden /> Cumulative GPA</div>
        <CopyImageButton filename="cumulative-gpa.png" build={() => <CgpaCard terms={terms} currentTermId={currentTermId} />} />
      </div>
      <div className="mt-1 flex flex-wrap items-baseline gap-x-4 gap-y-2">
        <span className="grade-val font-num text-7xl font-semibold leading-none">{gpaText(summary.cgpa)}</span>
        <span className="text-sm text-muted tnum">
          {summary.totalGradedCredits} graded credit{summary.totalGradedCredits === 1 ? "" : "s"} across {n} term{n === 1 ? "" : "s"} · SFU 4.33 scale
          {summary.anyEstimated && "*"}
        </span>
      </div>
      {simCgpa != null && (
        <Link to="/simulate" className="lift mt-4 inline-flex flex-wrap items-center gap-2 rounded-full border border-hair px-3 py-1 text-sm" style={{ background: "var(--glass-solid)" }}>
          <SlidersHorizontal size={14} aria-hidden className="text-muted" />
          <span>With your What-If scenario: <span className="grade-val font-semibold tnum">{simCgpa.toFixed(2)}</span></span>
          <DeltaPill value={simDelta} />
          <span className="text-xs text-muted">{editedCourses} course{editedCourses === 1 ? "" : "s"} edited</span>
        </Link>
      )}
      <div className="mt-5 text-xs font-medium text-muted">
        SFU standing{current ? ` · honour rolls use ${current.label} (${current.gradedCredits} graded cr)` : ""}
      </div>
      <div className="mt-2 grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(200px,1fr))]">
        <RollTile title="President's Honour Roll" rule={`Term GPA ≥ ${PRESIDENTS_MIN.toFixed(2)} & ≥ ${HONOUR_CREDIT_MIN} credits`}
          gpa={current?.gpa ?? null} min={PRESIDENTS_MIN} credits={current?.gradedCredits ?? 0} needCredits />
        <RollTile title="Dean's Honour Roll" rule={`Term GPA ≥ ${DEANS_MIN.toFixed(2)} & ≥ ${HONOUR_CREDIT_MIN} credits`}
          gpa={current?.gpa ?? null} min={DEANS_MIN} credits={current?.gradedCredits ?? 0} needCredits />
        <RollTile title="Academic Standing" rule={`CGPA ≥ ${GOOD_STANDING_MIN.toFixed(2)}`}
          gpa={summary.cgpa} min={GOOD_STANDING_MIN} credits={summary.totalGradedCredits} needCredits={false} />
      </div>
      {summary.anyEstimated && (
        <p className="mt-3 text-xs text-muted">* Some letters use estimated cutoffs because the syllabus publishes no letter scale.</p>
      )}
      {terms.length > 0 && current?.gpa == null && <p className="mt-2 text-xs text-muted">The current term has no graded courses yet.</p>}
    </section>
  );
}

function Trend({ summary }: { summary: ReturnType<typeof computeCgpa> }) {
  const rows = summary.terms.map((t) => ({ label: t.label, term: t.gpa, running: t.runningCgpa, credits: t.gradedCredits }));
  if (rows.length < 2) {
    return (
      <Section title="Term-by-term trend">
        <div className="flex items-start gap-2 rounded-xl border border-hair px-3 py-3 text-sm" style={{ background: "var(--glass-solid)" }}>
          <Info size={16} aria-hidden className="mt-0.5 shrink-0 text-muted" />
          <p className="text-muted">
            Only one term is loaded so far. The trend chart of term GPA and running CGPA appears automatically once another term has synced.
          </p>
        </div>
      </Section>
    );
  }
  const vals = rows.flatMap((r) => [r.term, r.running]).filter((v): v is number => v != null);
  const lo = vals.length && Math.min(...vals) >= 2.5 ? Math.max(0, Math.floor((Math.min(...vals) - 0.25) * 2) / 2) : 0;
  const ticks: number[] = [];
  for (let v = lo; v <= 4.0 + 1e-9; v += lo > 0 ? 0.25 : 1) ticks.push(+v.toFixed(2));
  ticks.push(MAX_GPA);
  const last = rows[rows.length - 1];
  return (
    <Section className="card-solid" title="Term-by-term trend" sub="Term GPA and running CGPA; dashed lines are the Dean's (3.50) and President's (4.00) thresholds">
      <Legend items={[{ label: "Term GPA", color: TERM_COLOR }, { label: "Running CGPA", color: RUNNING_COLOR, shape: "line" }]} />
      <div className="grade-val h-[260px]" role="img" aria-label={`Line chart of GPA by term, ending at term GPA ${gpaText(last.term)} and CGPA ${gpaText(last.running)}`}>
        <ResponsiveContainer>
          <LineChart data={rows} margin={{ top: 12, right: 96, bottom: 4, left: 0 }}>
            <CartesianGrid stroke="var(--grid)" vertical={false} />
            <XAxis dataKey="label" tick={TICK} axisLine={AXIS} tickLine={false} />
            <YAxis domain={[lo, MAX_GPA]} ticks={ticks} tickFormatter={(v: number) => v.toFixed(2)} tick={TICK} axisLine={false} tickLine={false} width={44} />
            <ReferenceLine y={DEANS_MIN} stroke="var(--muted)" strokeWidth={1.5} strokeDasharray="6 4" label={{ value: "Dean's 3.50", position: "right", fill: "var(--muted)", fontSize: 11 }} />
            <ReferenceLine y={PRESIDENTS_MIN} stroke="var(--muted)" strokeWidth={1.5} strokeDasharray="6 4" label={{ value: "President's 4.00", position: "right", fill: "var(--muted)", fontSize: 11 }} />
            <Tooltip cursor={{ stroke: "var(--axis)" }} content={({ active, payload }) => {
              const p = active && (payload?.[0]?.payload as (typeof rows)[number] | undefined);
              if (!p) return null;
              return (
                <ChartTooltipBox>
                  <div className="text-muted">{p.label} · {p.credits} graded cr</div>
                  <div className="tnum">Term GPA <span className="font-medium">{gpaText(p.term)}</span></div>
                  <div className="tnum">Running CGPA <span className="font-medium">{gpaText(p.running)}</span></div>
                </ChartTooltipBox>
              );
            }} />
            <Line type="linear" dataKey="term" stroke={TERM_COLOR} strokeWidth={2} isAnimationActive={false} connectNulls
              dot={{ r: 4, fill: TERM_COLOR, stroke: "var(--surface)", strokeWidth: 2 }} activeDot={{ r: 6, stroke: "var(--surface)", strokeWidth: 2 }} />
            <Line type="linear" dataKey="running" stroke={RUNNING_COLOR} strokeWidth={2} isAnimationActive={false} connectNulls
              dot={{ r: 3, fill: RUNNING_COLOR, stroke: "var(--surface)", strokeWidth: 2 }} activeDot={{ r: 5, stroke: "var(--surface)", strokeWidth: 2 }} />
          </LineChart>
        </ResponsiveContainer>
      </div>
      <div className="grade-rows"><TableView columns={["Term", "Term GPA", "Running CGPA", "Graded credits"]} rows={rows.map((r) => [r.label, gpaText(r.term), gpaText(r.running), r.credits])} /></div>
    </Section>
  );
}

function TermCard({ t, data, isCurrent }: { t: CgpaTerm; data: TermData | undefined; isCurrent: boolean }) {
  const [open, setOpen] = useState(isCurrent);
  const all = data?.courses ?? [];
  return (
    <section className="card p-4 sm:p-5">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-1 text-left">
        <div className="flex items-center gap-2">
          <ChevronDown size={16} aria-hidden className={`text-muted transition-transform ${open ? "rotate-180" : ""}`} />
          <span className="text-base font-semibold">{t.label}</span>
          {isCurrent && <span className="rounded-full border border-hair px-1.5 py-px text-[11px] text-muted">current</span>}
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm tnum">
          <span><span className="text-muted">Term GPA</span> <span className="grade-val font-semibold">{gpaText(t.gpa)}</span></span>
          <span className="text-muted">{t.gradedCredits}/{t.totalCredits} cr graded</span>
          <span className="text-muted">CGPA <span className="grade-val">{gpaText(t.runningCgpa)}</span></span>
          <span className="grade-val"><HonourBadge s={t.honourRoll} /></span>
        </div>
      </button>
      {open && (
        t.courses.length === 0 ? <div className="mt-3"><Empty>No courses in this term.</Empty></div> : (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-sm tnum">
              <thead className="text-left text-xs text-muted">
                <tr>
                  <th className="py-1 pr-2 font-medium">Course</th>
                  <th className="px-2 font-medium text-right">Credits</th>
                  <th className="px-2 font-medium text-right">Grade</th>
                  <th className="px-2 font-medium">Letter</th>
                  <th className="pl-2 font-medium text-right">GPA points</th>
                </tr>
              </thead>
              <tbody>
                {t.courses.map((c) => (
                  <tr key={c.slug} className="border-t border-hair">
                    <td className="py-1.5 pr-2">
                      <div className="flex items-center gap-2">
                        <Dot color={courseColor(c.slug, all)} />
                        {isCurrent ? <Link to={`/course/${c.slug}`} className="link font-medium">{c.code}</Link> : <span className="font-medium">{c.code}</span>}
                        {c.passFail && <PassFailBadge />}
                        <span className="hidden truncate text-xs text-muted sm:inline">{c.title}</span>
                      </div>
                    </td>
                    <td className="px-2 text-right">{c.credits}</td>
                    <td className="px-2 text-right text-muted"><span className="grade-val">{pct(c.percent, 1)}</span></td>
                    <td className="px-2"><span className="grade-val">{c.letter ?? "—"}</span>{c.estimated && <EstBadge />}</td>
                    <td className="pl-2 text-right">{c.passFail ? <span className="text-muted" title="Not counted in your GPA">P/F</span> : <span className="grade-val">{c.gpaPoints != null ? c.gpaPoints.toFixed(2) : "—"}</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      )}
    </section>
  );
}

const TARGETS = [3.0, 3.5, 3.7, 4.0];

function Planner({ cgpa, credits }: { cgpa: number | null; credits: number }) {
  const [nextCredits, setNextCredits] = useState(15);
  const [nextGpa, setNextGpa] = useState(() => +(cgpa ?? 3.7).toFixed(2));
  const [targetSel, setTargetSel] = useState<string>("3.5");
  const [custom, setCustom] = useState("3.80");
  const projected = projectNextTermCgpa(cgpa, credits, nextCredits, nextGpa);
  const delta = projected != null && cgpa != null ? +(projected - cgpa).toFixed(2) : null;
  const targetValue = targetSel === "custom" ? Number(custom) : Number(targetSel);
  const targetValid = (targetSel !== "custom" || custom.trim() !== "") && Number.isFinite(targetValue) && targetValue >= 0 && targetValue <= MAX_GPA;
  const need = targetValid ? neededNextTermGpa(cgpa, credits, nextCredits, targetValue) : null;

  return (
    <Section title="Next-term CGPA planner" sub="Plan the next term: how many credits, and the term GPA you expect">
      <div className="grid gap-5 md:grid-cols-2">
        <div className="space-y-4">
          <div>
            <label htmlFor="plan-credits" className="flex items-baseline justify-between text-sm">
              <span>Next-term credits</span><span className="font-semibold tnum">{nextCredits}</span>
            </label>
            <input id="plan-credits" type="range" min={3} max={21} step={1} value={nextCredits}
              onChange={(e) => setNextCredits(Number(e.target.value))} className="mt-1 w-full" style={{ accentColor: "var(--accent)" }} />
            <div className="flex justify-between text-xs text-muted tnum"><span>3</span><span>21</span></div>
          </div>
          <div>
            <label htmlFor="plan-gpa" className="flex items-baseline justify-between text-sm">
              <span>Expected next-term GPA</span><span className="grade-val font-semibold tnum">{nextGpa.toFixed(2)}</span>
            </label>
            <input id="plan-gpa" type="range" min={0} max={MAX_GPA} step={0.01} value={nextGpa}
              onChange={(e) => setNextGpa(Number(e.target.value))}
              className="mt-1 w-full transition-opacity [body[data-privacy='1']_&:not(:hover):not(:focus)]:opacity-0" style={{ accentColor: "var(--accent)" }} />
            <div className="flex justify-between text-xs text-muted tnum"><span>0.00</span><span>{MAX_GPA.toFixed(2)}</span></div>
          </div>
        </div>
        <div className="rounded-2xl border border-hair px-4 py-3" style={{ background: "var(--glass-solid)" }}>
          <div className="text-xs text-muted">Projected CGPA</div>
          <div className="mt-0.5 flex items-baseline gap-2">
            <span className="grade-val font-num text-5xl font-semibold leading-none">{gpaText(projected)}</span>
            <DeltaPill value={delta} />
          </div>
          <div className="mt-1 text-xs text-muted tnum">{credits + nextCredits} graded credits after next term (now {credits})</div>
          <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted">That term on its own: <span className="grade-val"><HonourBadge s={honourRollStatus(nextGpa, nextCredits)} /></span></div>
        </div>
      </div>

      <div className="mt-5 border-t border-hair pt-4">
        <div className="flex items-center gap-2 text-sm font-medium"><Target size={15} aria-hidden /> Target CGPA</div>
        <div className="mt-2 flex flex-wrap items-center gap-2" role="radiogroup" aria-label="Target CGPA">
          {TARGETS.map((t) => {
            const v = String(t);
            const on = targetSel === v;
            return (
              <button key={v} type="button" role="radio" aria-checked={on} onClick={() => setTargetSel(v)}
                className={`btn !px-3 !py-1 text-sm tnum ${on ? "ring-2 ring-[var(--accent)]" : ""}`}>{t.toFixed(2)}</button>
            );
          })}
          <button type="button" role="radio" aria-checked={targetSel === "custom"} onClick={() => setTargetSel("custom")}
            className={`btn !px-3 !py-1 text-sm ${targetSel === "custom" ? "ring-2 ring-[var(--accent)]" : ""}`}>Custom</button>
          {targetSel === "custom" && (
            <input type="number" min={0} max={MAX_GPA} step={0.01} value={custom} aria-label="Custom target CGPA"
              onChange={(e) => setCustom(e.target.value)}
              className="w-20 rounded-lg border border-hair bg-transparent px-2 py-1 text-right text-sm tnum outline-none focus:border-ink" />
          )}
        </div>
        <div className="mt-3 text-sm">
          {need == null ? <span className="text-muted">Enter a target between 0 and {MAX_GPA.toFixed(2)}.</span>
            : need.status === "locked" ? (
              <span className="grade-val flex flex-wrap items-center gap-2"><StatusTag tone="good" label="Locked in" icon="lock" /> Your CGPA stays at or above {targetValue.toFixed(2)} even with a 0.00 term over {nextCredits} credits.</span>
            ) : need.status === "out_of_reach" ? (
              <span className="grade-val flex flex-wrap items-center gap-2"><StatusTag tone="crit" label="Out of reach" /> It would take a <span className="font-semibold tnum">{need.needed.toFixed(2)}</span> term GPA over {nextCredits} credits, above the {MAX_GPA.toFixed(2)} maximum. Try more credits.</span>
            ) : (
              <span className="grade-val flex flex-wrap items-center gap-2"><StatusTag tone={need.needed > 4.0 ? "warn" : "good"} label="Possible" /> You need a <span className="font-semibold tnum">{need.needed.toFixed(2)}</span> term GPA over {nextCredits} credits to reach a {targetValue.toFixed(2)} CGPA.</span>
            )}
        </div>
      </div>
    </Section>
  );
}

export function CgpaPage({ terms, currentTermId }: { terms: TermData[]; currentTermId: string }) {
  // The saved what-if scenario, for courses that are still in the term.
  const sim = useMemo(() => {
    const courses = terms.find((t) => t.termId === currentTermId)?.courses ?? [];
    const all = cleanOverrides(storage.json(`cs:sim:${currentTermId}`), courses);
    return Object.fromEntries(Object.entries(all).filter(([slug]) => courses.some((c) => c.slug === slug)));
  }, [terms, currentTermId]);
  const summary = useMemo(() => computeCgpa(terms, currentTermId, sim), [terms, currentTermId, sim]);
  const current = summary.terms.find((t) => t.termId === currentTermId) ?? summary.terms[summary.terms.length - 1] ?? null;
  const editedCourses = Object.keys(sim).length;
  const byId = new Map(terms.map((t) => [t.termId, t]));

  if (terms.length === 0) return <Empty>No term data loaded yet.</Empty>;

  return (
    <div className="space-y-4">
      <Hero terms={terms} currentTermId={currentTermId} current={current} summary={summary} simCgpa={summary.simulatedCgpa} simDelta={summary.simulatedDelta} editedCourses={editedCourses} />
      <Trend summary={summary} />
      <div className="space-y-3">
        <div className="flex items-center gap-2 px-1 text-sm font-medium text-muted"><Award size={15} aria-hidden /> Terms</div>
        {[...summary.terms].reverse().map((t) => (
          <TermCard key={t.termId} t={t} data={byId.get(t.termId)} isCurrent={t.termId === current?.termId} />
        ))}
      </div>
      <Planner key={`${summary.cgpa}-${summary.totalGradedCredits}`} cgpa={summary.cgpa} credits={summary.totalGradedCredits} />
    </div>
  );
}
