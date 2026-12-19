import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { CheckSquare, ExternalLink, ListChecks, Square } from "lucide-react";
import type { Course, Deadline, Exam, TermData } from "../types";
import { assessmentPercent, countdown, displayTitle, rankLabel, rankTitle, courseColor, deadlineStatus, examStart, longDate, num, pct, shortDate, gpaCourses, isGraded, useData, webUrl } from "../lib";
import { useDoneDeadlines } from "../done";
import { headline, useTarget } from "../need";
import { CopyImageButton, TermCard } from "../share";
import { SpotlightCard } from "../SpotlightCard";
import { Dot, DroppedBadge, Empty, EstBadge, HiddenCourses, PassFailBadge, Section, StatusTag } from "../ui";

/** Canvas has not recorded a submission, so the student may check it off locally. */
const checkable = (d: Deadline) => d.submissionState !== "submitted" && !d.submitted;

function CheckBox({ d, done, onToggle }: { d: Deadline; done: boolean; onToggle: () => void }) {
  const Icon = done ? CheckSquare : Square;
  return (
    <button type="button" role="checkbox" aria-checked={done} onClick={onToggle}
      aria-label={done ? `Uncheck ${d.title}` : `Check off ${d.title}`} title={done ? "Uncheck (saved on this computer)" : "Mark as done (saved on this computer)"}
      className={`-ml-0.5 shrink-0 rounded-md p-0.5 hover:text-ink ${done ? "text-good" : "text-muted"}`}>
      <Icon size={16} aria-hidden />
    </button>
  );
}

function DueRow({ d, past, all, done = false, onToggle }: { d: Deadline; past: boolean; all: Course[]; done?: boolean; onToggle?: () => void }) {
  const now = new Date();
  const st = deadlineStatus(d, now);
  const href = webUrl(d.url);
  return (
    <li className="flex items-start gap-2 border-t border-hair py-2 first:border-t-0">
      {onToggle && checkable(d) ? <CheckBox d={d} done={done} onToggle={onToggle} /> : <Dot color={courseColor(d.courseSlug, all)} className="mt-1.5" />}
      <div className="min-w-0 flex-1">
        <div className={`truncate text-sm ${done ? "text-muted line-through" : ""}`}>
          {href ? <a href={href} target="_blank" rel="noreferrer" className="link">{displayTitle(d)}</a> : displayTitle(d)}
        </div>
        <div className="flex items-center gap-1.5 text-xs text-muted">
          {onToggle && checkable(d) && <Dot color={courseColor(d.courseSlug, all)} className="!h-2 !w-2" />}
          <span>{d.courseCode} · {d.dueDisplay}{past ? " · past" : ""}</span>
        </div>
      </div>
      <div className="shrink-0">
        {done ? <StatusTag tone="good" label="Done (local)" /> : <>
        {st === "missing" && <StatusTag tone="crit" label="Missing" />}
        {st === "late" && <StatusTag tone="warn" label="Not submitted" />}
        {st === "submitted" && <StatusTag tone="good" label="Submitted" />}
        {st === "open" && d.submissionState === "in_person" && <StatusTag tone="neutral" label="In person" />}
        {st === "open" && d.submissionState !== "in_person" && !past && <StatusTag tone="neutral" label={d.submissionState === "untracked" ? "Untracked" : "To do"} icon="clock" />}
        </>}
      </div>
    </li>
  );
}

function isExamDupe(d: Deadline, courses: Course[]): boolean {
  if (!d.dueAt || !/final|midterm|exam/i.test(d.title)) return false;
  const dt = new Date(d.dueAt);
  const day = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  return !!courses.find((c) => c.slug === d.courseSlug)?.exams.some((e) => e.date === day);
}

function DueSoon({ data }: { data: TermData }) {
  const [showAll, setShowAll] = useState(false);
  const { isDone, toggle, clear } = useDoneDeadlines(data.termId);
  const now = new Date();
  const t0 = now.getTime();
  const byDue = (a: Deadline, b: Deadline) => (a.dueAt ? +new Date(a.dueAt) : Infinity) - (b.dueAt ? +new Date(b.dueAt) : Infinity);
  const checkedOff = data.deadlines.filter((d) => checkable(d) && isDone(d.id)).sort(byDue);
  const sorted = data.deadlines.filter((d) => d.dueAt && !isExamDupe(d, data.courses) && !(checkable(d) && isDone(d.id))).sort(byDue);
  const row = (d: Deadline, past: boolean) => <DueRow key={d.id} d={d} past={past} all={data.courses} onToggle={() => toggle(d.id)} />;
  const soon = sorted.filter((d) => { const t = +new Date(d.dueAt!); return t >= t0 && t <= t0 + 14 * 864e5; });
  const overdue = sorted.filter((d) => +new Date(d.dueAt!) < t0 && ["missing", "late"].includes(deadlineStatus(d, now))).reverse();
  const recentPast = sorted.filter((d) => +new Date(d.dueAt!) < t0).slice(-5).reverse();
  return (
    <Section title="Due in the next 14 days">
      <div className="text-xs font-medium text-muted">Upcoming ({soon.length})</div>
      {soon.length > 0 ? (
        <ul>{soon.map((d) => row(d, false))}</ul>
      ) : (
        <div className="mt-1">
          <Empty>Nothing due in the next 14 days.</Empty>
          {overdue.length === 0 && recentPast.length > 0 && (
            <>
              <div className="mb-1 mt-3 text-xs font-medium text-muted">Most recent past deadlines</div>
              <ul>{recentPast.map((d) => row(d, true))}</ul>
            </>
          )}
        </div>
      )}
      {overdue.length > 0 && (
        <div className="mt-4">
          <div className="text-xs font-medium text-crit">Past due, not submitted ({overdue.length})</div>
          <ul>{(showAll ? overdue : overdue.slice(0, 5)).map((d) => row(d, true))}</ul>
          {overdue.length > 5 && (
            <button type="button" onClick={() => setShowAll(!showAll)} className="mt-1 text-sm text-muted underline underline-offset-2 hover:text-ink">
              {showAll ? "Show fewer" : `Show all ${overdue.length}`}
            </button>
          )}
        </div>
      )}
      {checkedOff.length > 0 && (
        <details className="group mt-4">
          <summary className="cursor-pointer select-none text-xs font-medium text-muted hover:text-ink">Checked off locally ({checkedOff.length})</summary>
          <ul className="mt-1">
            {checkedOff.map((d) => (
              <DueRow key={d.id} d={d} past={d.dueAt != null && +new Date(d.dueAt) < t0} all={data.courses} done onToggle={() => toggle(d.id)} />
            ))}
          </ul>
          <div className="mt-1 flex items-center justify-between gap-2 text-xs text-muted">
            <span>Saved on this computer; Canvas is not changed.</span>
            <button type="button" onClick={clear} className="underline underline-offset-2 hover:text-ink">Clear all</button>
          </div>
        </details>
      )}
    </Section>
  );
}

function Exams({ data }: { data: TermData }) {
  const now = new Date();
  const all: { c: Course; e: Exam; start: Date }[] = data.courses.flatMap((c) => c.exams.map((e) => ({ c, e, start: examStart(e) })));
  const upcoming = all.filter((x) => x.start >= now).sort((a, b) => +a.start - +b.start);
  const past = all.filter((x) => x.start < now).sort((a, b) => +b.start - +a.start).slice(0, 5);
  const rows = upcoming.length ? upcoming : past;
  return (
    <Section title={upcoming.length ? "Next exams" : "Exams"} sub={upcoming.length ? undefined : "No upcoming exams — most recent shown"}>
      {rows.length === 0 ? <Empty>No exams found for this term.</Empty> : (
        <ul>
          {rows.map(({ c, e, start }, i) => (
            <li key={i} className="flex items-start gap-2 border-t border-hair py-2 first:border-t-0">
              <Dot color={courseColor(c.slug, data.courses)} className="mt-1.5" />
              <div className="min-w-0 flex-1">
                <div className="text-sm">{c.code} · {e.title}{e.weightPercent != null && <span className="text-muted"> ({e.weightPercent}%)</span>}</div>
                <div className="text-xs text-muted">
                  {longDate(e.date)}{e.timeDisplay ? `, ${e.timeDisplay}` : ""}{e.location ? ` · ${e.location}` : ""}
                </div>
              </div>
              <div className={`shrink-0 text-right text-sm tnum ${start < now ? "text-muted" : "font-medium"}`}>
                {start < now ? "past" : countdown(start, now)}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function Recent({ data }: { data: TermData }) {
  const items = data.courses
    .flatMap((c) => c.assessments.map((a) => ({ c, a })))
    .filter(({ a }) => a.date && isGraded(a))
    .sort((x, y) => (y.a.date! < x.a.date! ? -1 : y.a.date! > x.a.date! ? 1 : 0))
    .slice(0, 8);
  return (
    <Section title="Recently marked">
      {items.length === 0 ? <Empty>No marks yet.</Empty> : (
        <ul>
          {items.map(({ c, a }, i) => {
            const p = assessmentPercent(a);
            const m = a.class?.meanPercent;
            const href = webUrl(a.url);
            return (
              <li key={i} className="flex items-start gap-2 border-t border-hair py-2 first:border-t-0">
                <Dot color={courseColor(c.slug, data.courses)} className="mt-1.5" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm">
                    {href ? <a href={href} target="_blank" rel="noreferrer" title={a.title} className="link inline-flex items-center gap-1">{displayTitle(a)}<ExternalLink size={11} aria-hidden /></a> : <span title={a.title}>{displayTitle(a)}</span>}{a.dropped && <DroppedBadge />}
                  </div>
                  <div className="text-xs text-muted">{c.code} · {shortDate(a.date)}</div>
                </div>
                <div className="shrink-0 text-right tnum">
                  <div className={`grade-val text-sm font-medium ${a.dropped ? "text-muted" : ""}`}>{num(a.score)}/{num(a.outOf)} <span className="text-muted font-normal">· {pct(p, 1)}</span></div>
                  {(m != null || rankLabel(a)) && <div className="text-xs text-muted">{m != null && `class avg ${pct(m, 1)}`}{m != null && rankLabel(a) && " · "}{rankLabel(a) && <span className="grade-val" title={rankTitle(a)}>{rankLabel(a)}</span>}</div>}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}


function CountUp({ value, dp = 2, className = "" }: { value: number | null; dp?: number; className?: string }) {
  const [v, setV] = useState(0);
  useEffect(() => {
    if (value == null) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) { setV(value); return; }
    let raf = 0;
    const t0 = performance.now();
    const tick = (t: number) => {
      const k = Math.min(1, (t - t0) / 900);
      setV(value * (1 - Math.pow(1 - k, 3)));
      if (k < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value]);
  return <span className={className}>{value == null ? "—" : v.toFixed(dp)}</span>;
}

function Ring({ value, color, size = 88 }: { value: number | null; color: string; size?: number }) {
  const r = (size - 12) / 2, C = 2 * Math.PI * r;
  const frac = value == null ? 0 : Math.max(0, Math.min(1, value / 100));
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={value == null ? "not graded yet" : `${pct(value)} course grade`} className="grade-val shrink-0">
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--grid)" strokeWidth={8} />
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={8} strokeLinecap="round"
        strokeDasharray={`${C * frac} ${C}`} transform={`rotate(-90 ${size / 2} ${size / 2})`} />
      <text x="50%" y="50%" dy="0.35em" textAnchor="middle" fontSize={size * 0.22} fontWeight={600} fill="var(--ink)" className="font-num">{value == null ? "—" : (+value.toFixed(1)).toString()}</text>
    </svg>
  );
}

function CourseTile({ c, all, span }: { c: Course; all: Course[]; span: string }) {
  const [target] = useTarget(c.slug);
  const h = headline(c, target);
  const graded = c.need ? c.need.gradedWeight : null;
  const tone = { good: "text-good", warn: "text-warn", crit: "text-crit", neutral: "text-muted" }[h.tone];
  const color = courseColor(c.slug, all);
  return (
    <Link to={`/course/${c.slug}`} className={`card lift block p-5 ${span}`}>
      <div className="flex items-center gap-4">
        <Ring value={c.currentPercent} color={color} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-sm font-medium"><Dot color={color} /> {c.code}{c.passFail && <PassFailBadge />}</div>
          <div className="truncate text-xs text-muted">{c.title}</div>
          <div className="mt-1 flex items-baseline gap-1.5"><span className="grade-val text-2xl font-semibold">{c.letter ?? "—"}</span>{c.letter && c.cutoffsEstimated && <EstBadge />}</div>
        </div>
      </div>
      <div className={`grade-val mt-3 text-sm ${tone}`}>{h.text}</div>
      <div className="mt-1 flex flex-wrap gap-x-3 text-xs text-muted tnum">
        {c.activeSchemeLabel && <span>using {c.activeSchemeLabel}</span>}
        {graded != null && <span>{+graded.toFixed(1)}% graded</span>}
        {c.classAverage && <span>class avg {pct(c.classAverage.percent, 1)}</span>}
        {c.insights?.avgPercentile != null && <span className="grade-val">typically top {Math.min(100, Math.max(1, Math.round(100 - c.insights.avgPercentile)))}%</span>}
      </div>
    </Link>
  );
}

function Mini({ label, value, tone, sub, grade = false }: { label: string; value: string; tone?: "warn" | "good"; sub?: string; grade?: boolean }) {
  return (
    <div className="rounded-2xl border border-hair px-4 py-3" style={{ background: "var(--glass-solid)" }}>
      <div className="text-xs text-muted">{label}</div>
      <div className={`mt-0.5 text-2xl font-semibold font-num ${tone === "warn" ? "text-warn" : tone === "good" ? "text-good" : ""}`}>{grade ? <span className="grade-val">{value}</span> : value}</div>
      {sub && <div className="text-xs text-muted">{sub}</div>}
    </div>
  );
}

/** Courses whose weights were guessed, conflict, or were not found. */
function CheckCourses({ courses }: { courses: Course[] }) {
  const todo = courses.filter((c) => c.fromCanvasFallback || c.needsReview.length > 0);
  if (todo.length === 0) return null;
  return (
    <section className="card col-span-12 flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3 text-sm">
      <span className="flex items-center gap-2"><ListChecks size={16} aria-hidden className="text-muted" /> Check the weights against your syllabus:</span>
      {todo.map((c) => (
        <Link key={c.slug} to={`/course/${c.slug}`} className="link">{c.code} <span className="text-muted">{c.fromCanvasFallback ? "(no weights yet)" : "(review)"}</span></Link>
      ))}
    </section>
  );
}

export function Home({ data }: { data: TermData }) {
  const { reload } = useData();
  const now = new Date();
  const cs = data.courses;
  const credits = gpaCourses(cs).reduce((s, c) => s + c.credits, 0);
  const graded = cs.filter((c) => c.currentPercent != null);
  const avg = graded.length ? graded.reduce((s, c) => s + c.currentPercent!, 0) / graded.length : null;
  const wa = new Date(now.getTime() - 7 * 864e5);
  const weekAgo = `${wa.getFullYear()}-${String(wa.getMonth() + 1).padStart(2, "0")}-${String(wa.getDate()).padStart(2, "0")}`;
  const released = cs.flatMap((c) => c.assessments).filter((a) => isGraded(a) && a.date && a.date >= weekAgo).length;
  const missing = cs.reduce((s, c) => s + (c.insights?.submissions.missing ?? 0), 0);
  const exams = cs.flatMap((c) => c.exams.map((e) => ({ c, e, start: examStart(e) }))).filter((x) => x.start >= now).sort((a, b) => +a.start - +b.start);
  const nx = exams[0];
  const ms = nx ? +nx.start - +now : 0;
  const days = Math.floor(ms / 864e5);
  const n = cs.length;
  const spanFor = (i: number) => (n % 3 === 1 && i === n - 1 ? "lg:col-span-12" : n % 3 === 2 && i >= n - 2 ? "lg:col-span-6" : "lg:col-span-4");
  if (n === 0) {
    return <div className="space-y-4"><Section title={data.term}><Empty>No courses in this term.</Empty></Section><HiddenCourses data={data} onChanged={reload} /></div>;
  }
  return (
    <div className="grid grid-cols-12 gap-4">
      <CheckCourses courses={cs} />
      <section className="card col-span-12 p-6 lg:col-span-7 lg:row-span-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-sm text-muted">Term GPA estimate</div>
          <CopyImageButton filename={`${data.termId}-grades.png`} build={() => <TermCard data={data} />} />
        </div>
        <div className="mt-1 flex flex-wrap items-baseline gap-x-4">
          <CountUp value={data.gpa} className="grade-val font-num text-7xl font-semibold leading-none sm:text-[80px]" />
          <span className="text-sm text-muted">{credits} credits · SFU 4.33 scale{gpaCourses(cs).some((c) => c.cutoffsEstimated) ? " · some letters est." : ""}</span>
        </div>
        <div className="mt-5 flex flex-wrap gap-2">
          {cs.map((c) => (
            <Link key={c.slug} to={`/course/${c.slug}`} className="lift inline-flex items-center gap-2 rounded-full border border-hair px-3 py-1 text-sm" style={{ background: "var(--glass-solid)" }}>
              <Dot color={courseColor(c.slug, cs)} /> {c.code} <span className="grade-val font-semibold">{c.letter ?? "—"}</span>{c.letter && c.cutoffsEstimated && <span className="text-xs text-muted">est.</span>}
            </Link>
          ))}
        </div>
        <div className="mt-5 grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(140px,1fr))]">
          <Mini grade label="Average course grade" value={pct(avg, 1)} sub={`across ${graded.length} graded course${graded.length === 1 ? "" : "s"}`} />
          <Mini label="Marks released" value={String(released)} sub="in the last 7 days" />
          <Mini label="Missing hand-ins" value={String(missing)} tone={missing > 0 ? "warn" : "good"} sub={missing > 0 ? "across all courses" : "all caught up"} />
        </div>
      </section>
      <section className="card col-span-12 p-6 sm:col-span-6 lg:col-span-5">
        <div className="text-sm text-muted">Next exam</div>
        {nx ? (
          <>
            <div className="mt-1 font-num text-5xl font-semibold leading-none">{days >= 1 ? `${days} day${days === 1 ? "" : "s"}` : `${Math.max(0, Math.floor(ms / 36e5))} h ${Math.floor((ms % 36e5) / 6e4)} m`}</div>
            <div className="mt-2 text-sm"><span className="font-medium">{nx.c.code} {nx.e.title}</span>{nx.e.weightPercent != null && <span className="text-muted"> · {nx.e.weightPercent}%</span>}</div>
            <div className="text-xs text-muted">{longDate(nx.e.date)}{nx.e.timeDisplay ? `, ${nx.e.timeDisplay}` : ""}{nx.e.location ? ` · ${nx.e.location}` : ""}</div>
          </>
        ) : <div className="mt-2 text-sm text-muted">No upcoming exams. Everything is written.</div>}
      </section>
      <SpotlightCard data={data} />
      {cs.map((c, i) => <CourseTile key={c.slug} c={c} all={cs} span={`col-span-12 sm:col-span-6 ${spanFor(i)}`} />)}
      <div className="col-span-12 grid gap-4 lg:col-span-5 lg:self-start">
        <DueSoon data={data} />
        <Exams data={data} />
      </div>
      <div className="col-span-12 lg:col-span-7 lg:self-start"><Recent data={data} /></div>
      <div className="col-span-12 empty:hidden"><HiddenCourses data={data} onChanged={reload} /></div>
    </div>
  );
}
