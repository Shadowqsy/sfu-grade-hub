import { useEffect, useRef, useState } from "react";
import { AlertTriangle, ChevronsUp, ListChecks, Medal, Scissors, ThumbsUp, TrendingDown, TrendingUp, Waves, type LucideIcon } from "lucide-react";
import type { Assessment, Course } from "./types";
import { assessmentPercent, displayTitle, countdown, examStart, longDate, num, pct, rankLabel, rankTitle, shortDate, inGrade, isGraded } from "./lib";
import { headline } from "./need";
import { ChartTooltipBox, DroppedBadge, Empty, EstBadge, Section, TableView } from "./ui";

// ---------- stat tiles ----------
export interface Tile {
  id: string; label: string; value: string; sub: string; tone: "good" | "warn" | "crit" | "neutral";
  subTone?: "crit"; icon: LucideIcon;
  /** Personal grade data, blurred in privacy mode. Defaults to true. */
  secret?: boolean;
}

export function courseTiles(c: Course): Tile[] {
  const ins = c.insights;
  const out: Tile[] = [];
  if (!ins) return out;
  // 1) standing
  if (ins.avgPercentile != null) {
    out.push({ id: "standing", label: "Your typical rank", value: `Top ${Math.min(100, Math.max(1, Math.round(100 - ins.avgPercentile)))}%`, sub: `from ${ins.rankedMarks} mark${ins.rankedMarks === 1 ? "" : "s"} with class data`, tone: "good", icon: Medal });
  } else if (ins.avgVsClass != null) {
    const d = Math.round(ins.avgVsClass * 10) / 10; // sign and colour follow the number shown
    const pos = d >= 0;
    out.push({ id: "standing", label: "Versus the class", value: `${pos ? "+" : "−"}${Math.abs(d).toFixed(1)}%`, sub: `average difference from the class mean over ${ins.comparedToClass} mark${ins.comparedToClass === 1 ? "" : "s"}`, tone: pos ? "good" : "warn", icon: Medal });
  }
  // 2) beat the class
  if (ins.comparedToClass > 0) {
    out.push({ id: "beat", label: "Above the class average", value: `${ins.aboveClass} of ${ins.comparedToClass}`, sub: `marks beat the class mean (${Math.round((ins.aboveClass / ins.comparedToClass) * 100)}%)`, tone: ins.aboveClass / ins.comparedToClass >= 0.5 ? "good" : "warn", icon: ThumbsUp });
  }
  // 3) distance to the next letter
  const idx = c.cutoffs.findIndex((k) => k.letter === c.letter);
  if (idx >= 0 && c.currentPercent != null) {
    const cur = c.currentPercent;
    const margin = Math.round((cur - c.cutoffs[idx].min) * 100) / 100;
    const next = idx > 0 ? c.cutoffs[idx - 1] : null;
    out.push({
      id: "letter", label: `Margin above cutoff${c.cutoffsEstimated ? " (est.)" : ""}`,
      value: `${margin >= 0 ? "+" : "−"}${Math.abs(margin).toFixed(2)}%`,
      sub: next ? `${c.letter} · ${(next.min - cur).toFixed(2)}% to ${next.letter}` : `${c.letter} · top letter (cutoff ${c.cutoffs[idx].min}%)`,
      tone: "neutral", icon: ChevronsUp,
    });
  }
  // 4) trend
  if (ins.trend != null) {
    const d = Math.round(ins.trend * 10) / 10;
    const up = d >= 0;
    out.push({ id: "trend", label: "Recent form", value: `${up ? "+" : "−"}${Math.abs(d).toFixed(1)}%`, sub: "last 3 marks vs your average", tone: up ? "good" : "warn", icon: up ? TrendingUp : TrendingDown });
  }
  // 5) consistency
  if (ins.consistency != null) {
    out.push({ id: "consistency", label: "Consistency", value: `±${ins.consistency.toFixed(1)}%`, sub: "spread (std dev) of your marks", tone: "neutral", icon: Waves });
  }
  // 6) hand-ins
  if (ins.submissions.tracked > 0) {
    const s = ins.submissions;
    out.push({ id: "handins", label: "Hand-ins submitted", value: `${s.submitted} of ${s.tracked}`, sub: s.missing > 0 ? `${s.missing} missing` : "none missing", tone: s.missing > 0 ? "warn" : "good", subTone: s.missing > 0 ? "crit" : undefined, icon: s.missing > 0 ? AlertTriangle : ListChecks, secret: false });
  }
  // 7) points lost
  if (ins.contributions.length && ins.lostTotal != null) {
    const top = [...ins.contributions].sort((a, b) => b.lost - a.lost)[0];
    out.push({ id: "lost", label: "Course grade lost so far", value: `${+ins.lostTotal.toFixed(2)}%`, sub: ins.lostTotal > 0 ? `most in ${top.name} (${+top.lost.toFixed(2)}%)` : "nothing lost yet", tone: "neutral", icon: Scissors });
  }
  return out;
}

const TONE = { good: "text-good", warn: "text-warn", crit: "text-crit", neutral: "text-ink" } as const;

export function StatTile({ t }: { t: Tile }) {
  const Icon = t.icon;
  const blur = t.secret === false ? "" : "grade-val ";
  return (
    <div className="card p-4">
      <div className="flex items-center gap-1.5 text-xs text-muted"><Icon size={14} aria-hidden /> {t.label}</div>
      <div className={`${blur}mt-1 text-2xl font-semibold leading-tight tnum ${t.tone === "neutral" ? "" : TONE[t.tone]}`}>{t.value}</div>
      <div className={`${blur}mt-0.5 text-xs ${t.subTone === "crit" ? "font-medium text-crit" : "text-muted"}`}>{t.sub}</div>
    </div>
  );
}

export function TileRow({ tiles, lgCols }: { tiles: Tile[]; lgCols?: string }) {
  if (!tiles.length) return null;
  const lg = lgCols ?? (tiles.length === 6 ? "lg:grid-cols-6" : tiles.length === 7 ? "lg:grid-cols-4" : tiles.length === 5 ? "lg:grid-cols-5" : "");
  return <div className={`grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(170px,1fr))] ${lg}`}>{tiles.map((t) => <StatTile key={t.id} t={t} />)}</div>;
}

// ---------- where your grade comes from ----------
export function ContributionBar({ c, colorOf }: { c: Course; colorOf?: (i: number) => string }) {
  const ins = c.insights;
  if (!ins || !ins.contributions.length) return null;
  const col = colorOf ?? ((i) => `var(--s${(i % 8) + 1})`);
  const earned = ins.contributions.map((k, i) => ({ ...k, color: col(i) }));
  const earnedSum = earned.reduce((s, k) => s + k.earned, 0);
  const lostSum = ins.contributions.reduce((s, k) => s + k.lost, 0);
  const ungraded = Math.max(0, 100 - earnedSum - lostSum);
  const seg = (w: number, style: React.CSSProperties, title: string, key: string) => (
    <div key={key} title={title} style={{ width: `${w}%`, minWidth: w > 0 ? 2 : 0, height: "100%", borderRadius: 4, ...style }} />
  );
  return (
    <Section title="Where your grade comes from" className="card-solid"
      sub={<>Your <span className="grade-val">{pct(c.currentPercent)}</span> is built from <span className="grade-val">{+earnedSum.toFixed(2)}</span> points earned; <span className="grade-val">{+lostSum.toFixed(2)}</span> lost{ungraded > 0.05 && `, ${+ungraded.toFixed(1)} not graded yet`}. Bar = 100% of the course.</>}>
      <div role="img" aria-label="Stacked bar of points earned per category, points lost, and ungraded weight" className="grade-val flex h-7 gap-[2px] overflow-hidden rounded-lg">
        {earned.map((k) => seg(k.earned, { background: k.color }, `${k.name}: ${+k.earned.toFixed(2)} earned of ${+k.weight.toFixed(2)}`, k.name))}
        {lostSum > 0 && seg(lostSum, { background: "repeating-linear-gradient(135deg, var(--muted) 0 2px, transparent 2px 6px)", opacity: 0.55 }, `Lost: ${+lostSum.toFixed(2)}`, "lost")}
        {ungraded > 0 && seg(ungraded, { background: "var(--grid)" }, `Not graded yet: ${+ungraded.toFixed(1)}`, "ungraded")}
      </div>
      <ul className="mt-3 grid gap-x-6 gap-y-1.5 text-sm [grid-template-columns:repeat(auto-fill,minmax(230px,1fr))]">
        {earned.map((k) => (
          <li key={k.name} className="flex items-center gap-2">
            <span aria-hidden className="inline-block h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: k.color }} />
            <span className="min-w-0 flex-1 truncate">{k.name}</span>
            <span className="grade-val tnum text-muted">{+k.earned.toFixed(2)} / {+k.weight.toFixed(2)}</span>
            {k.lost > 0 && <span className="grade-val tnum text-xs text-muted">(−{+k.lost.toFixed(2)})</span>}
          </li>
        ))}
        {lostSum > 0 && <li className="flex items-center gap-2 text-muted"><span aria-hidden className="inline-block h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: "repeating-linear-gradient(135deg, var(--muted) 0 2px, transparent 2px 4px)" }} /> Lost <span className="grade-val tnum ml-auto">−{+lostSum.toFixed(2)}</span></li>}
        {ungraded > 0.05 && <li className="flex items-center gap-2 text-muted"><span aria-hidden className="inline-block h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: "var(--grid)" }} /> Not graded yet <span className="tnum ml-auto">{+ungraded.toFixed(1)}</span></li>}
      </ul>
    </Section>
  );
}

// ---------- exam card ----------
function Quotes({ text, label }: { text: string; label: string }) {
  const [open, setOpen] = useState(false);
  const lines = text.split(" | ").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  const total = lines.join(" ").length;
  const long = total > 240 || lines.length > 3;
  const shown = open || !long ? lines : lines.slice(0, 2).map((l) => (l.length > 140 ? l.slice(0, 140).trimEnd() + "…" : l));
  return (
    <div className="text-sm">
      <div className="text-xs font-medium text-muted">{label}</div>
      <div className="mt-1 space-y-1">
        {shown.map((l, i) => <blockquote key={i} className="border-l-2 pl-3 text-muted" style={{ borderColor: "var(--axis)" }}>“{l}”</blockquote>)}
      </div>
      {long && <button type="button" onClick={() => setOpen(!open)} className="mt-1 text-xs text-muted underline underline-offset-2 hover:text-ink">{open ? "show less" : "show more"}</button>}
    </div>
  );
}

/** Syllabus snippets can describe a different exam; drop coverage that names another one. */
function coverageFits(cov: string, examTitle: string): boolean {
  const c = cov.toLowerCase(), t = examTitle.toLowerCase();
  if (/midterm/.test(c) && !/midterm/.test(t)) return false;
  if (/\bfinal/.test(c) && !/final/.test(t)) return false;
  return true;
}

export function ExamCard({ c, target }: { c: Course; target: string }) {
  const now = new Date();
  const upcoming = c.exams.map((e) => ({ e, start: examStart(e) })).filter((x) => x.start >= now).sort((a, b) => +a.start - +b.start)[0];
  const aids = c.allowedAids, cov = c.coverageSummary;
  if (upcoming) {
    const { e, start } = upcoming;
    const h = headline(c, target);
    const covOk = !!cov && coverageFits(cov, e.title);
    return (
      <Section title={`Next exam: ${e.title}`} sub={`${longDate(e.date)}${e.timeDisplay ? ` · ${e.timeDisplay}` : ""}`}
        right={<span className="text-lg font-semibold tnum">{countdown(start, now)}</span>}>
        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-2 text-sm">
            {e.location && <div><span className="text-xs font-medium text-muted">Room </span>{e.location}</div>}
            {e.weightPercent != null && <div><span className="text-xs font-medium text-muted">Weight </span><span className="tnum">{e.weightPercent}% of the course</span></div>}
            <div><span className="text-xs font-medium text-muted">What you need </span><span className="grade-val">{h.text}</span></div>
            {c.need && !c.need.complete && c.need.floorPercent != null && <div className="text-xs text-muted tnum">Range after the exam: <span className="grade-val">{pct(c.need.floorPercent, 1)} to {pct(c.need.ceilingPercent, 1)}</span></div>}
          </div>
          <div className="space-y-2">
            {(aids || covOk) && <div className="text-xs font-medium text-muted">From the course pages</div>}
            {aids && <Quotes text={aids} label="Allowed aids" />}
            {covOk && cov && <Quotes text={cov} label="Coverage" />}
            {!aids && !covOk && <p className="text-sm text-muted">No aids or coverage notes found for this exam.</p>}
            {(aids || covOk) && <p className="text-xs text-muted">These are raw syllabus snippets and may be out of date. Check the latest announcement.</p>}
          </div>
        </div>
      </Section>
    );
  }
  if (c.need?.complete) {
    const fin = c.assessments.find((a) => /final/i.test(a.category ?? "") && inGrade(a)) ?? c.assessments.find((a) => /final/i.test(a.title) && inGrade(a));
    const p = fin ? assessmentPercent(fin) : null;
    return (
      <Section title="Final done" sub="Everything is graded">
        <div className="flex flex-wrap items-baseline gap-x-8 gap-y-2">
          <div><div className="text-xs text-muted">Course result</div><div className="text-2xl font-semibold tnum"><span className="grade-val">{pct(c.need.finalPercent ?? c.currentPercent)} {c.need.finalLetter ?? c.letter}</span>{c.cutoffsEstimated && <EstBadge />}</div></div>
          {fin && <div><div className="text-xs text-muted" title={fin.title}>{displayTitle(fin)}</div><div className="grade-val text-2xl font-semibold tnum">{num(fin.score)}/{num(fin.outOf)} <span className="text-base font-normal text-muted">{pct(p, 1)}</span></div>{rankLabel(fin) && <div className="text-xs text-muted"><span className="grade-val">{rankLabel(fin)}</span> in the class</div>}</div>}
        </div>
      </Section>
    );
  }
  return null;
}

// ---------- sparse-course marks list ----------
export function MarksList({ c }: { c: Course }) {
  const rows = c.assessments.filter(isGraded).sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
  return (
    <Section title="Marks" sub="Too few marks for a chart; here is the list" className="card-solid">
      {rows.length === 0 ? <Empty>No graded marks yet.</Empty> : (
        <ul>
          {rows.map((a, i) => (
            <li key={i} className="flex flex-wrap items-baseline justify-between gap-x-4 border-t border-hair py-2 first:border-t-0">
              <div><div className="text-sm font-medium" title={a.title}>{displayTitle(a)}{a.dropped && <DroppedBadge />}</div><div className="text-xs text-muted">{a.category} · {shortDate(a.date)}</div></div>
              <div className="text-right tnum"><div className={`grade-val text-lg font-semibold ${a.dropped ? "text-muted" : ""}`}>{pct(assessmentPercent(a), 1)} <span className="text-sm font-normal text-muted">{num(a.score)}/{num(a.outOf)}</span></div>
                <div className="text-xs text-muted">{a.class?.meanPercent != null ? `class avg ${pct(a.class.meanPercent, 1)}` : "no class data"}{rankLabel(a) && <> · <span title={rankTitle(a)} className={`grade-val ${a.standing?.top ? "text-good font-medium" : ""}`}>{rankLabel(a)}</span></>}</div></div>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

// ---------- box and whisker vs class spread ----------
function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(600);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, e.contentRect.width)));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

interface Box { a: Assessment; lo: number; q1: number; med: number; q3: number; hi: number; you: number }
export function boxItems(c: Course): Box[] {
  const out: Box[] = [];
  for (const a of c.assessments) {
    const k = a.class, y = assessmentPercent(a);
    if (!inGrade(a) || !a.date || y == null || !k || k.low == null || k.high == null || k.lowerQ == null || k.upperQ == null || k.median == null) continue;
    const f = (v: number) => (v / a.outOf) * 100;
    out.push({ a, lo: f(k.low), q1: f(k.lowerQ), med: f(k.median), q3: f(k.upperQ), hi: f(k.high), you: y });
  }
  return out.sort((x, y) => (x.a.date ?? "").localeCompare(y.a.date ?? ""));
}

/** Blur alone still shows where a dot sits, so privacy mode hides it until its column is hovered. */
const YOU_DOT = "grade-val [body[data-privacy='1']_g:not(:hover)>&]:opacity-0";

export function BoxChart({ items, color }: { items: Box[]; color: string }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  if (!items.length) return null;
  const H = 300, L = 46, R = 10, T = 12, B = 26;
  const all = items.flatMap((b) => [b.lo, b.hi, b.you]);
  const lo = Math.max(0, Math.floor((Math.min(...all) - 5) / 10) * 10), hi = Math.max(100, Math.ceil(Math.max(...all) / 10) * 10);
  const Y = (v: number) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const slot = (w - L - R) / items.length;
  const bw = Math.min(18, slot * 0.6);
  const ticks: number[] = [];
  for (let v = lo; v <= hi; v += (hi - lo) > 60 ? 25 : 10) ticks.push(v);
  const labelEvery = Math.max(1, Math.ceil(items.length / Math.max(3, Math.floor((w - L) / 70))));
  const hb = hover != null ? items[hover] : null;
  return (
    <div ref={ref} className="relative">
      <svg width={w} height={H} role="img" aria-label="Box and whisker chart of the class spread for each assessment, with your mark as a dot">
        {ticks.map((v) => (
          <g key={v}><line x1={L} x2={w - R} y1={Y(v)} y2={Y(v)} stroke="var(--grid)" /><text x={L - 8} y={Y(v) + 4} textAnchor="end" fontSize={12} fill="var(--muted)">{v}%</text></g>
        ))}
        <line x1={L} x2={w - R} y1={Y(lo)} y2={Y(lo)} stroke="var(--axis)" />
        {items.map((b, i) => {
          const x = L + slot * i + slot / 2;
          return (
            <g key={i} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
              <rect x={x - slot / 2} y={T} width={slot} height={H - T - B} fill="transparent" />
              <line x1={x} x2={x} y1={Y(b.hi)} y2={Y(b.lo)} stroke="var(--muted)" strokeWidth={1.5} />
              <rect x={x - bw / 2} y={Y(b.q3)} width={bw} height={Math.max(2, Y(b.q1) - Y(b.q3))} rx={3} fill="var(--muted)" fillOpacity={0.22} stroke="var(--muted)" strokeWidth={1.5} />
              <line x1={x - bw / 2} x2={x + bw / 2} y1={Y(b.med)} y2={Y(b.med)} stroke="var(--ink)" strokeWidth={2} />
              <circle className={YOU_DOT} cx={x} cy={Y(b.you)} r={5} fill={color} stroke="var(--surface)" strokeWidth={2} />
              {i % labelEvery === 0 && <text x={x} y={H - 6} textAnchor="middle" fontSize={11} fill="var(--muted)">{shortDate(b.a.date)}</text>}
            </g>
          );
        })}
      </svg>
      {hb && (
        <div className="pointer-events-none absolute z-10" style={{ left: Math.min(Math.max(8, L + slot * hover! - 60), w - 230), top: 8 }}>
          <ChartTooltipBox>
            <div className="font-medium">{hb.a.title}</div>
            <div className="text-muted">{longDate(hb.a.date)}</div>
            <div className="tnum mt-1">You: <span className="grade-val">{pct(hb.you, 1)}{rankLabel(hb.a) ? ` (${rankLabel(hb.a)})` : ""}</span></div>
            <div className="tnum text-muted">Class: low {pct(hb.lo, 0)} · Q1 {pct(hb.q1, 0)} · median {pct(hb.med, 0)} · Q3 {pct(hb.q3, 0)}</div>
            <div className="tnum text-muted">Class high: {num(hb.a.class?.high)}/{num(hb.a.outOf)} ({pct(hb.hi, 1)}){hb.a.class?.students != null && ` · ${hb.a.class.students} students`}</div>
          </ChartTooltipBox>
        </div>
      )}
      <div className="grade-rows"><TableView columns={["Assessment", "Date", "You %", "Low", "Q1", "Median", "Q3", "High"]}
        rows={items.map((b) => [b.a.title, b.a.date ?? "", +b.you.toFixed(1), +b.lo.toFixed(1), +b.q1.toFixed(1), +b.med.toFixed(1), +b.q3.toFixed(1), +b.hi.toFixed(1)])} /></div>
    </div>
  );
}
