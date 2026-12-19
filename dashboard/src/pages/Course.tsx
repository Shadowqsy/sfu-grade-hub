import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, ChevronRight, ExternalLink, FileText, Info, Scale, Search, Settings2, ShieldAlert, X } from "lucide-react";
import type { Assessment, Course, TermData } from "../types";
import { assessmentPercent, counts, coverageNote, displayTitle, rankLabel, rankTitle, courseColor, fileHref, num, pct, shortDate, useData, inGrade, isGraded, webUrl } from "../lib";
import { AssessmentModal } from "../AssessmentModal";
import { CourseSettingsModal } from "../CourseSettingsModal";
import { findTarget, headline, useTarget } from "../need";
import { CopyImageButton, CourseCard } from "../share";
import { ContributionBar, ExamCard, MarksList, TileRow, courseTiles } from "../stats";
import { ChunkErrorBoundary, Dot, DroppedBadge, Empty, EstBadge, PassFailBadge, Section, StatusTag, deferred } from "../ui";

const CourseCharts = deferred(
  () => import("./CourseCharts").then((m) => ({ default: m.CourseCharts })),
  <div className="grid gap-4 xl:grid-cols-2" aria-hidden>
    <div className="card card-solid min-h-[360px]" />
    <div className="card card-solid min-h-[360px]" />
  </div>,
);

/** Graded out of listed, so a settled category reads differently from one still waiting on marks. */
function SettledPill({ graded, total }: { graded: number; total: number }) {
  if (total === 0) return null;
  const settled = graded === total;
  return (
    <span title={settled ? "Every listed item is graded" : `${graded} of ${total} listed items graded`}
      className={`ml-2 inline-block whitespace-nowrap rounded-full border border-hair px-1.5 py-px align-middle text-xs tnum ${settled ? "text-good" : "text-muted"}`}>
      {graded} / {total}{settled && " ✓"}
    </span>
  );
}

function Categories({ c, selected, onSelect }: { c: Course; selected: string | null; onSelect: (name: string | null) => void }) {
  if (c.categories.length === 0) return <Section title="Category breakdown"><Empty>No weights for this course yet. Set them up to see each category.</Empty></Section>;
  return (
    <Section title="Category breakdown" sub="Weight in the syllabus and your result so far; pick a category to see its assessments">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[420px] tnum text-sm">
          <thead className="text-left text-xs text-muted">
            <tr><th className="py-1 pl-2 pr-2 font-medium">Category</th><th className="px-2 text-right font-medium">Weight</th><th className="px-2 text-right font-medium">Your %</th><th className="px-2 text-right font-medium">Earned / possible</th></tr>
          </thead>
          <tbody>
            {c.categories.map((k) => {
              const items = c.assessments.filter((a) => a.category === k.name && counts(a));
              const gradedCount = items.filter(isGraded).length;
              const on = selected === k.name;
              // The whole row takes the click; the button's own click (mouse or keyboard) bubbles up to it.
              return (
                <tr key={k.name} onClick={() => onSelect(on ? null : k.name)} className="group cursor-pointer border-t border-hair" style={on ? { background: "var(--accent-soft)" } : undefined}>
                  <td className="py-1.5 pl-2 pr-2">
                    <button type="button" aria-pressed={on} title={on ? "Show all assessments" : `Show only ${k.name} below`}
                      className={`text-left underline-offset-2 group-hover:underline ${on ? "font-medium" : ""}`}>{k.name}</button>
                    <SettledPill graded={gradedCount} total={items.length} />
                    {k.dropLowest > 0 && (
                      <div className="text-xs text-muted" title={k.dropped.length ? `Dropped: ${k.dropped.join(", ")}` : "Nothing is dropped until more marks are in"}>
                        drops lowest {k.dropLowest}{k.dropped.length > 0 && ` · ${k.dropped.length} dropped`}
                      </div>
                    )}
                  </td>
                  <td className="px-2 text-right">{+k.weight.toFixed(2)}%</td>
                  <td className="grade-val px-2 text-right font-medium">{k.percent == null ? <span className="font-normal text-muted">not graded</span> : pct(k.percent)}</td>
                  <td className="grade-val px-2 text-right text-muted">{k.possible > 0 ? `${num(k.earned)} / ${num(k.possible)}` : "—"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Section>
  );
}

function NeedPanel({ c }: { c: Course }) {
  const [target, setTarget] = useTarget(c.slug);
  const n = c.need;
  if (!n) return <Section title="What do I need?"><Empty>{c.fromCanvasFallback ? "Set syllabus weights to see what you need on the rest." : "No grading weights for this course yet."}</Empty></Section>;
  if (n.complete) {
    return (
      <Section title="What do I need?">
        <div className="text-2xl font-semibold tnum">Final: <span className="grade-val">{pct(n.finalPercent ?? c.currentPercent)} <span className="ml-1">{n.finalLetter ?? c.letter}</span></span>{c.cutoffsEstimated && <EstBadge />}</div>
        <p className="mt-1 text-sm text-muted">Everything is graded; there is nothing left to earn.</p>
        <Link to={`/simulate?course=${c.slug}`} className="mt-2 inline-block text-xs text-muted hover:text-ink">Try scenarios in What-if Simulator →</Link>
      </Section>
    );
  }
  const letters = (n.targets?.length ? n.targets.map((t) => t.letter) : c.cutoffs.map((k) => k.letter));
  const t = findTarget(c, target);
  const h = headline(c, target);
  const tone = { good: "text-good", warn: "text-warn", crit: "text-crit", neutral: "text-ink" }[h.tone];
  const remaining = n.remaining.map((r) => `${r.name} (${+r.weight.toFixed(2)}%)`).join(", ");
  return (
    <Section title="What do I need?" sub={`${+n.remainingWeight.toFixed(2)}% of the course is still to be graded`}
      right={<Link to={`/simulate?course=${c.slug}`} className="text-xs text-muted hover:text-ink">Try scenarios in What-if Simulator →</Link>}>
      <div role="radiogroup" aria-label="Target letter" className="mb-3 flex flex-wrap gap-1">
        {letters.map((l) => (
          <button key={l} type="button" role="radio" aria-checked={l === target} onClick={() => setTarget(l)}
            className={`rounded-lg border px-2.5 py-1 text-sm tnum ${l === target ? "border-ink bg-ink font-semibold text-surface" : "border-hair text-muted hover:text-ink"}`}>
            {l}
          </button>
        ))}
      </div>
      <div className={`grade-val text-lg font-semibold ${tone}`}>{h.text}</div>
      {t && t.status === "possible" && <div className="mt-1 text-sm text-muted">To reach the {t.letter} cutoff of {pct(t.minPercent, 0)} overall. Remaining: {remaining}.</div>}
      {c.cutoffsEstimated && <div className="mt-1 text-xs text-muted">The {target} cutoff is an estimate; the syllabus publishes no scale.</div>}
      <dl className="mt-3 grid grid-cols-2 gap-2 text-sm">
        <div className="rounded-lg border border-hair p-2.5"><dt className="text-xs text-muted">Worst case (score 0 on the rest)</dt><dd className="grade-val tnum font-medium">{pct(n.floorPercent)} <span className="text-muted">{n.floorLetter}</span></dd></div>
        <div className="rounded-lg border border-hair p-2.5"><dt className="text-xs text-muted">Best case (full marks on the rest)</dt><dd className="grade-val tnum font-medium">{pct(n.ceilingPercent)} <span className="text-muted">{n.ceilingLetter}</span></dd></div>
      </dl>
      {n.targets && n.targets.length > 0 && (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[320px] tnum text-sm">
            <thead className="text-left text-xs text-muted"><tr><th className="py-1 font-medium">Letter</th><th className="text-right font-medium">Overall cutoff</th><th className="text-right font-medium">Needed on rest</th><th className="pl-3 font-medium">Status</th></tr></thead>
            <tbody>
              {n.targets.map((x) => (
                <tr key={x.letter} className={`border-t border-hair ${x.letter === target ? "font-medium" : ""}`}>
                  <td className="py-1">{x.letter}</td>
                  <td className="text-right">{pct(x.minPercent, 0)}</td>
                  <td className="grade-val text-right">{x.status === "possible" ? pct(x.neededPercent, 1) : "—"}</td>
                  <td className="grade-val pl-3">
                    {x.status === "possible" && <StatusTag tone="neutral" label="Possible" icon="clock" />}
                    {x.status === "locked" && <StatusTag tone="good" label="Locked in" icon="lock" />}
                    {x.status === "out_of_reach" && <StatusTag tone="crit" label="Out of reach" />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

const ASSESS_HEAD = (
  <thead className="text-left text-xs text-muted">
    <tr>
      <th className="py-1 pl-2 pr-2 font-medium">Title</th><th className="px-2 font-medium">Category</th>
      <th className="px-2 text-right font-medium">Mark</th><th className="px-2 text-right font-medium">%</th>
      <th className="px-2 text-right font-medium">Class mean</th><th className="px-2 font-medium">Rank</th><th className="hidden px-2 font-medium lg:table-cell">Date</th>
      <th className="hidden px-2 font-medium lg:table-cell">Source</th><th className="pl-2 font-medium">Links</th>
    </tr>
  </thead>
);

/** Your %, or null for an excused item: its stored score doesn't count. */
const yourPercent = (a: Assessment) => (a.excused ? null : assessmentPercent(a));

/** Your % minus the class mean %, or null when excused or either is unknown. */
function vsClass(a: Assessment): number | null {
  const p = yourPercent(a), m = a.class?.meanPercent;
  return p != null && m != null ? p - m : null;
}

function DeltaBadge({ delta }: { delta: number }) {
  const d = Math.round(delta * 10) / 10; // sign and colour follow the number shown
  return (
    <div title="Your mark minus the class mean, in percentage points" className={`text-xs font-medium ${d >= 0 ? "text-good" : "text-warn"}`}>
      {d >= 0 ? "+" : "−"}{Math.abs(d).toFixed(1)}%
    </div>
  );
}

function AssessRow({ a, onOpen }: { a: Assessment; onOpen: (a: Assessment) => void }) {
  const p = yourPercent(a);
  const rank = a.excused ? null : rankLabel(a);
  const delta = vsClass(a);
  const href = webUrl(a.url);
  return (
    <tr tabIndex={0} aria-haspopup="dialog" title="Click for full class distribution & details"
      className="group cursor-pointer border-t border-hair align-top transition-colors hover:bg-[var(--accent-soft)]"
      onClick={(e) => { if ((e.target as HTMLElement).closest("a, button")) return; onOpen(a); }}
      onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); onOpen(a); } }}>
      <td className="py-1.5 pl-2 pr-2"><span title={a.title}>{displayTitle(a)}</span>{a.dropped && <DroppedBadge />}<ChevronRight size={13} aria-hidden className="ml-0.5 inline-block align-[-2px] text-muted opacity-40 transition-opacity group-hover:opacity-100" /><div className="text-xs text-muted lg:hidden">{shortDate(a.date)} · <span className="capitalize">{a.source}</span></div></td>
      <td className="px-2">{a.category ?? <span className="text-muted" title="This item counts 0% in the syllabus">not counted</span>}</td>
      <td className={`grade-val px-2 text-right ${a.dropped ? "text-muted" : ""}`}>
        {a.excused ? <span className="text-muted">excused</span> : a.score == null ? (a.missing ? <StatusTag tone="crit" label="Missing" /> : <span className="text-muted">—/{num(a.outOf)}</span>) : `${num(a.score)}/${num(a.outOf)}`}
      </td>
      <td className={`grade-val px-2 text-right ${a.dropped ? "text-muted" : ""}`}>{p != null ? pct(p, 1) : "—"}{delta != null && <DeltaBadge delta={delta} />}</td>
      <td className="px-2 text-right">{a.class?.meanPercent != null ? pct(a.class.meanPercent, 1) : <span className="text-muted">—</span>}</td>
      <td className="grade-val px-2 whitespace-nowrap">{rank ? <span title={rankTitle(a)} className={a.standing?.top ? "font-medium text-good" : undefined}>{rank}</span> : <span className="text-muted">—</span>}</td>
      <td className="hidden whitespace-nowrap px-2 lg:table-cell">{shortDate(a.date)}</td>
      <td className="hidden px-2 capitalize lg:table-cell">{a.source}</td>
      <td className="pl-2 whitespace-nowrap">
        <span className="flex flex-col gap-0.5 lg:flex-row lg:gap-3">
          {href && <a href={href} target="_blank" rel="noreferrer" className="link inline-flex items-center gap-1">Open<ExternalLink size={11} aria-hidden /></a>}
          {a.copyPath && <a href={fileHref(a.copyPath)} target="_blank" rel="noreferrer" className="link inline-flex items-center gap-1"><FileText size={12} aria-hidden />My copy</a>}
        </span>
      </td>
    </tr>
  );
}

type StatusFilter = "all" | "graded" | "ungraded" | "missing" | "dropped";
const STATUS_FILTERS: { id: StatusFilter; label: string; test: (a: Assessment) => boolean }[] = [
  { id: "all", label: "All", test: () => true },
  { id: "graded", label: "Graded", test: (a) => a.score != null && !a.excused },
  { id: "ungraded", label: "Ungraded", test: (a) => a.score == null && !a.excused },
  { id: "missing", label: "Missing", test: (a) => a.missing && !a.excused },
  { id: "dropped", label: "Dropped", test: (a) => !!a.dropped },
];

type SortKey = "newest" | "lowest" | "highest" | "class" | "title";
const byNewest = (a: Assessment, b: Assessment) => (a.date === b.date ? 0 : a.date == null ? 1 : b.date == null ? -1 : a.date < b.date ? 1 : -1);
/** Compare by a number, unknowns always last, ties newest first. */
const byNumber = (f: (a: Assessment) => number | null, dir: 1 | -1) => (a: Assessment, b: Assessment) => {
  const x = f(a), y = f(b);
  if (x == null || y == null) return x === y ? byNewest(a, b) : x == null ? 1 : -1;
  return (x - y) * dir || byNewest(a, b);
};
const SORTS: Record<SortKey, { label: string; note: string; cmp: (a: Assessment, b: Assessment) => number }> = {
  newest: { label: "Newest", note: "newest first", cmp: byNewest },
  lowest: { label: "Lowest %", note: "lowest % first", cmp: byNumber(yourPercent, 1) },
  highest: { label: "Highest %", note: "highest % first", cmp: byNumber(yourPercent, -1) },
  class: { label: "vs Class avg", note: "furthest above the class average first", cmp: byNumber(vsClass, -1) },
  title: { label: "Title", note: "by title", cmp: (a, b) => displayTitle(a).localeCompare(displayTitle(b), "en", { numeric: true }) || byNewest(a, b) },
};

/** The same assessment, also after a sync has replaced the data objects. */
const sameAssessment = (a: Assessment, b: Assessment) => a === b || (a.title === b.title && a.source === b.source && a.date === b.date);

function AssessTable({ c, color, category, onClearCategory, selected, onSelect }: {
  c: Course; color: string; category: string | null; onClearCategory: () => void; selected: Assessment | null; onSelect: (a: Assessment | null) => void;
}) {
  const [query, setQuery] = useState("");
  const [picked, setStatus] = useState<StatusFilter>("all");
  const droppedCount = c.assessments.filter((a) => a.dropped).length;
  // The Dropped filter goes away when a sync leaves nothing dropped.
  const status = picked === "dropped" && droppedCount === 0 ? "all" : picked;
  const [sort, setSort] = useState<SortKey>("newest");
  const searchRef = useRef<HTMLInputElement>(null);
  const q = query.trim().toLowerCase();
  const filtering = q !== "" || status !== "all" || category != null;
  const passesStatus = STATUS_FILTERS.find((s) => s.id === status)!.test;
  const shown = c.assessments
    .filter((a) => passesStatus(a)
      && (category == null || (a.category === category && counts(a)))
      && (q === "" || [a.title, displayTitle(a), a.category ?? ""].some((t) => t.toLowerCase().includes(q))))
    .sort(SORTS[sort].cmp);
  const counted = shown.filter(counts);
  const uncounted = shown.filter((a) => !counts(a));
  // Prev/next follow the rows as shown: filtered, sorted, uncounted ones last.
  const indexIn = (list: Assessment[]) => {
    if (!selected) return -1;
    const exact = list.indexOf(selected);
    return exact >= 0 ? exact : list.findIndex((a) => sameAssessment(a, selected));
  };
  const visible = [...counted, ...uncounted];
  const inVisible = indexIn(visible);
  const steps = inVisible >= 0 ? visible : c.assessments;
  const at = inVisible >= 0 ? inVisible : indexIn(c.assessments);
  const clearFilters = () => { setQuery(""); setStatus("all"); onClearCategory(); searchRef.current?.focus({ preventScroll: true }); };
  return (<>
    <Section title="All assessments" sub={
      <span role="status">{filtering ? `Showing ${shown.length} of ${c.assessments.length}` : `${c.assessments.filter(inGrade).length} counted in your grade${droppedCount > 0 ? `, ${droppedCount} dropped` : ""}`}, {SORTS[sort].note}</span>
    }>
      <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
        <div className="relative w-full sm:w-56">
          <Search size={13} aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted" />
          <input ref={searchRef} type="text" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search assessments…" aria-label="Search assessments" autoComplete="off" spellCheck={false}
            className="w-full rounded-lg border border-hair bg-[var(--glass-solid)] py-1.5 pl-8 pr-7 text-sm placeholder:text-muted" />
          {query !== "" && (
            <button type="button" aria-label="Clear search" onClick={() => { setQuery(""); searchRef.current?.focus(); }}
              className="absolute right-1 top-1/2 -translate-y-1/2 p-1 text-muted hover:text-ink"><X size={13} aria-hidden /></button>
          )}
        </div>
        <div role="group" aria-label="Filter by status" className="flex rounded-lg border border-hair p-0.5">
          {STATUS_FILTERS.filter((s) => s.id !== "dropped" || droppedCount > 0).map((s) => (
            <button key={s.id} type="button" aria-pressed={status === s.id} onClick={() => setStatus(s.id)}
              className={`rounded-md px-2.5 py-1 ${status === s.id ? "bg-ink font-medium text-surface" : "text-muted hover:text-ink"}`}>{s.label}</button>
          ))}
        </div>
        {category != null && (
          <button type="button" onClick={onClearCategory} aria-label={`Clear category filter: ${category}`}
            className="inline-flex items-center gap-1 rounded-full border px-2.5 py-1 font-medium" style={{ background: "var(--accent-soft)", borderColor: "var(--accent)" }}>
            Category: {category} <X size={12} aria-hidden />
          </button>
        )}
        <label className="flex items-center gap-1.5 text-muted sm:ml-auto">
          Sort
          <select value={sort} onChange={(e) => setSort(e.target.value as SortKey)} className="rounded-lg border border-hair bg-[var(--glass-solid)] px-2 py-1.5 text-ink">
            {(Object.keys(SORTS) as SortKey[]).map((k) => <option key={k} value={k}>{SORTS[k].label}</option>)}
          </select>
        </label>
      </div>
      {shown.length === 0 ? (
        <Empty>
          {filtering
            ? <>No assessments match these filters. <button type="button" onClick={clearFilters} className="ml-1 font-medium text-ink underline underline-offset-2">Clear filters</button></>
            : "No assessments yet."}
        </Empty>
      ) : (
        <div className="overflow-x-auto">
          {counted.length > 0 && (
            <table className="w-full min-w-[560px] lg:min-w-[820px] tnum text-sm">
              {ASSESS_HEAD}
              <tbody>{counted.map((a, i) => <AssessRow key={i} a={a} onOpen={onSelect} />)}</tbody>
            </table>
          )}
          {uncounted.length > 0 && (
            // Opens itself while filtering, so matches in here aren't hidden behind the fold.
            <details open={filtering} className={counted.length > 0 ? "mt-3 border-t border-hair" : ""}>
              <summary className="cursor-pointer select-none py-2 text-sm text-muted hover:text-ink">Not counted in your grade ({uncounted.length})</summary>
              <table className="w-full min-w-[560px] lg:min-w-[820px] tnum text-sm opacity-60">
                {ASSESS_HEAD}
                <tbody>{uncounted.map((a, i) => <AssessRow key={i} a={a} onOpen={onSelect} />)}</tbody>
              </table>
            </details>
          )}
        </div>
      )}
    </Section>
    {/* outside the Section: its backdrop-filter would trap the fixed overlay */}
    {at >= 0 && (
      <AssessmentModal assessment={steps[at]} course={c} color={color} index={at} total={steps.length}
        onPrev={() => at > 0 && onSelect(steps[at - 1])} onNext={() => at < steps.length - 1 && onSelect(steps[at + 1])} onClose={() => onSelect(null)} />
    )}
  </>);
}

/** A calm prompt that opens the course settings. */
function CourseNotice({ text, action, onAction }: { text: string; action: string; onAction: () => void }) {
  return (
    <div className="mt-3 flex flex-wrap items-center gap-3 rounded-2xl border border-hair px-4 py-3 text-sm" style={{ background: "var(--glass-solid)" }}>
      <Info size={16} aria-hidden className="shrink-0 text-muted" />
      <p className="min-w-0 flex-1 basis-56">{text}</p>
      <button type="button" className="btn" onClick={onAction}>{action}</button>
    </div>
  );
}

export function CoursePage({ data }: { data: TermData }) {
  const { slug } = useParams();
  const { reload } = useData();
  const navigate = useNavigate();
  const { state: from, pathname } = useLocation();
  const [target] = useTarget(slug ?? "");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
  const [selectedAssess, setSelectedAssess] = useState<Assessment | null>(null);
  const assessRef = useRef<HTMLDivElement>(null);
  useEffect(() => { setSelectedCategory(null); setSelectedAssess(null); setSettingsOpen(false); }, [slug, data.termId]);
  useEffect(() => {
    const h = () => setSettingsOpen(true);
    window.addEventListener("cs:open-course-settings", h);
    return () => window.removeEventListener("cs:open-course-settings", h);
  }, []);
  useEffect(() => {
    if (!(from as { openSettings?: boolean } | null)?.openSettings) return;
    setSettingsOpen(true);
    navigate(pathname, { replace: true, state: null }); // so reloading the page does not open it again
  }, [from, pathname, navigate]);
  const c = data.courses.find((x) => x.slug === slug);
  if (!c) return <div><Link to="/" className="link">Back</Link><p className="mt-3 text-muted">No course “{slug}” in this term.</p></div>;
  const color = courseColor(c.slug, data.courses);
  // A sync or term switch can drop the selected category; ignore it then rather than filter to nothing.
  const category = c.categories.some((k) => k.name === selectedCategory) ? selectedCategory : null;
  const selectCategory = (name: string | null) => {
    setSelectedCategory(name);
    if (name == null) return;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    assessRef.current?.scrollIntoView({ behavior: calm ? "auto" : "smooth", block: "start" });
  };
  const sparse = c.assessments.filter(isGraded).length < 3;
  return (
    <div className="space-y-4">
      <CourseSettingsModal open={settingsOpen} course={c} termId={data.termId} onClose={() => setSettingsOpen(false)} onSaved={reload} onHidden={() => navigate("/")} />
      <div>
        <Link to="/" className="inline-flex items-center gap-1 text-sm text-muted hover:text-ink"><ArrowLeft size={14} aria-hidden /> All courses</Link>
        <div className="mt-2 flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
          <div>
            <h2 className="flex items-center gap-2 text-2xl font-semibold"><Dot color={color} /> {c.code}{c.passFail && <PassFailBadge />}</h2>
            <p className="text-sm text-muted">{c.title} · {c.credits} credits{c.finalWeightPercent != null && ` · final exam ${c.finalWeightPercent}%`}</p>
            <div className="grade-val mt-3 inline-block rounded-2xl border px-4 py-2 text-sm font-medium" style={{ background: "var(--accent-soft)", borderColor: "var(--accent)" }}>
              {headline(c, target).text}
            </div>
          </div>
          <div className="flex flex-col items-end gap-2">
          <div className="flex items-baseline gap-2">
            <span className="grade-val text-4xl font-semibold tnum">{pct(c.currentPercent)}</span>
            <span className="grade-val text-2xl font-semibold">{c.letter ?? ""}</span>
            {c.letter && c.cutoffsEstimated && <EstBadge />}
          </div>
          {c.activeSchemeLabel && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-hair px-2.5 py-0.5 text-xs text-muted" title="This course keeps the best of two or more grading schemes">
              <Scale size={12} aria-hidden /> Using {c.activeSchemeLabel}
              {c.altSchemeDelta != null && c.altSchemeDelta > 0 && <span className="grade-val tnum">(+{+c.altSchemeDelta.toFixed(2)}%)</span>}
            </span>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="btn" onClick={() => setSettingsOpen(true)} title="Edit weights, cutoffs, credits, manual scores and exam hurdles">
              <Settings2 size={14} aria-hidden /> Edit settings
            </button>
            <CopyImageButton filename={`${c.slug}-grades.png`} build={() => <CourseCard c={c} data={data} target={target} />} />
          </div>
          </div>
        </div>
        {c.fromCanvasFallback ? (
          <CourseNotice text="Showing Canvas's current total — set syllabus weights to unlock What-If & breakdown" action="Set up weights" onAction={() => setSettingsOpen(true)} />
        ) : c.needsReview.length > 0 && (
          <CourseNotice text={c.needsReview.length === 1 ? c.needsReview[0].message : `${c.needsReview.length} things to check in this course's weights`} action="Review weights" onAction={() => setSettingsOpen(true)} />
        )}
        <div className="card mt-3 p-3 text-sm">
          {c.cutoffsEstimated && <p className="mb-1 font-medium">Letter grades here are estimates: the syllabus publishes no letter scale.</p>}
          {c.note && <p className="text-muted">{c.note}</p>}
          {c.classAverage && (
            <p className="mt-1 text-sm">Class average ≈ <span className="font-medium tnum">{pct(c.classAverage.percent, 1)}</span> <span className="text-muted">(from {c.classAverage.items} assessments{coverageNote(c.classAverage) ? `; ${coverageNote(c.classAverage)}` : ""}; your grade on the same items: <span className="grade-val">{pct(c.classAverage.yoursOnSame, 1)}</span>)</span></p>
          )}
          {c.hurdles?.map((h) => (
            <p key={h.label} className="mt-1 flex items-start gap-1.5 text-sm">
              <ShieldAlert size={14} aria-hidden className="mt-0.5 shrink-0 text-muted" />
              <span>Exam hurdle: {h.label} ≥ {h.minPercent}% <span className="text-muted">(otherwise capped at {h.failCapLetter}){h.note ? ` · ${h.note}` : ""}</span></span>
            </p>
          ))}
          <p className="mt-1 text-xs text-muted">{c.schemeSource && <>Weights from: {c.schemeSource} · </>}Cutoff source: {c.cutoffSource}</p>
        </div>
      </div>
      <TileRow tiles={courseTiles(c)} />
      <ExamCard c={c} target={target} />
      <ContributionBar c={c} />
      <div className="grid gap-4 lg:grid-cols-2">
        <NeedPanel c={c} />
        <Categories c={c} selected={category} onSelect={selectCategory} />
      </div>
      {sparse ? <MarksList c={c} /> : (
        <ChunkErrorBoundary resetKey={c.slug}>
          <CourseCharts c={c} color={color} />
        </ChunkErrorBoundary>
      )}
      <div ref={assessRef} className="scroll-mt-24">
        <AssessTable key={`${data.termId}:${c.slug}`} c={c} color={color} selected={selectedAssess} onSelect={setSelectedAssess} category={category} onClearCategory={() => setSelectedCategory(null)} />
      </div>
    </div>
  );
}
