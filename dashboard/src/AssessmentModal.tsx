import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { ArrowLeft, ArrowRight, ExternalLink, FileText, Trophy, X } from "lucide-react";
import type { Assessment, Course } from "./types";
import { assessmentPercent, counts, displayTitle, fileHref, longDate, num, pct, rankLabel, rankTitle, webUrl } from "./lib";
import { isTypingTarget } from "./syncTypes";
import { ChartTooltipBox, Dot, Empty, StatusTag, TableView } from "./ui";

interface AssessmentModalProps {
  assessment: Assessment;
  course: Course;
  color: string;
  index: number;
  total: number;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
}

const SOURCE_NAME: Record<Assessment["source"], string> = { canvas: "Canvas", crowdmark: "Crowdmark", coursys: "CourSys", manual: "Manual" };

// ---------- chart helpers ----------
const W = 520, H = 180;
// A blurred marker still gives its position away, so privacy mode hides it until the chart is hovered.
const YOU_CLS = "grade-val [body[data-privacy='1']_.dist:not(:hover)_&]:opacity-0";
const HALO = { paintOrder: "stroke", stroke: "var(--surface)", strokeWidth: 4, strokeLinejoin: "round" } as const;

const NARROW = "(max-width: 639px)";
const subscribeNarrow = (cb: () => void) => {
  const m = window.matchMedia(NARROW);
  m.addEventListener("change", cb);
  return () => m.removeEventListener("change", cb);
};
/** The drawing shrinks with the screen, so its lettering grows on phones to stay readable. */
const useFontSize = () => (useSyncExternalStore(subscribeNarrow, () => window.matchMedia(NARROW).matches) ? 17 : 11.5);

const textWidth = (s: string, fs: number) => s.length * fs * 0.66;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function axisTicks(lo: number, hi: number, minStep = 0.1): number[] {
  const step = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 25, 50].find((s) => s >= minStep && (hi - lo) / s <= 6) ?? 100;
  const out: number[] = [];
  for (let i = Math.ceil(lo / step - 1e-9); i * step <= hi + 1e-9; i++) out.push(+(i * step).toFixed(1));
  return out;
}

/** Your % at full precision: the stored percent is rounded, which could shift a mark into the next bin. */
const exactPercent = (a: Assessment) => (a.score != null && a.outOf > 0 ? (a.score / a.outOf) * 100 : assessmentPercent(a));

function Axis({ ticks, x, y, fs, x1, x2 }: { ticks: number[]; x: (v: number) => number; y: number; fs: number; x1: number; x2: number }) {
  return (
    <g>
      <line x1={x1} x2={x2} y1={y} y2={y} stroke="var(--axis)" />
      {ticks.map((t) => (
        <text key={t} x={clamp(x(t), textWidth(`${t}%`, fs) / 2, W - textWidth(`${t}%`, fs) / 2)} y={y + fs + 4} textAnchor="middle" fontSize={fs} fill="var(--muted)">{t}%</text>
      ))}
    </g>
  );
}

/** Dashed class-mean line with its label on the top row, above every other mark. */
function MeanLine({ at, bottom, fs }: { at: number; bottom: number; fs: number }) {
  const half = textWidth("Mean", fs) / 2;
  return (
    <g>
      <line x1={at} x2={at} y1={fs + 6} y2={bottom} stroke="var(--ink)" strokeOpacity={0.65} strokeWidth={1.5} strokeDasharray="4 3" />
      <text x={clamp(at, half, W - half)} y={fs + 1} textAnchor="middle" fontSize={fs} fill="var(--muted)">Mean</text>
    </g>
  );
}

function YouLabel({ at, y, fs }: { at: number; y: number; fs: number }) {
  const half = textWidth("You", fs) / 2;
  return <text x={clamp(at, half, W - half)} y={y} textAnchor="middle" fontSize={fs} fontWeight={600} fill="var(--ink)" {...HALO}>You</text>;
}

const svgProps = { viewBox: `0 0 ${W} ${H}`, className: "block h-auto w-full", role: "img" } as const;

/** Mode A: every student's mark, in 5%-wide bins. */
function Histogram({ a, you, mean, color }: { a: Assessment; you: number | null; mean: number | null; color: string }) {
  const fs = useFontSize();
  const [hover, setHover] = useState<number | null>(null);
  const bins = a.class!.bins!;
  const yourBin = you == null ? null : Math.max(0, Math.floor(+(you / 5).toFixed(6)) * 5);
  const starts = [...bins.map((b) => b.pct), ...(yourBin != null ? [yourBin] : []), ...(mean != null ? [mean] : [])];
  const lo = Math.max(0, Math.floor(Math.min(...starts, 90) / 10) * 10);
  const hi = Math.max(100, ...bins.map((b) => b.pct + 5), (yourBin ?? 0) + 5, mean ?? 0);
  const L = fs * 2.2, R = 8, T = fs * 2 + 16, B = H - fs - 12;
  const x = (v: number) => L + ((v - lo) / (hi - lo)) * (W - L - R);
  const max = Math.max(1, ...bins.map((b) => b.count));
  const y = (n: number) => B - (n / max) * (B - T);
  const yStep = [1, 2, 5, 10, 20, 50, 100, 200].find((s) => max / s <= 3) ?? 500;
  const yTicks = Array.from({ length: Math.floor(max / yStep) }, (_, i) => (i + 1) * yStep);
  const bar = (p: number, n: number) => {
    const x0 = x(p) + 1, w = Math.max(2, x(p + 5) - x(p) - 2), r = Math.max(0, Math.min(4, w / 2, B - y(n)));
    return `M${x0},${B}V${y(n) + r}q0,${-r} ${r},${-r}h${w - 2 * r}q${r},0 ${r},${r}V${B}Z`;
  };
  const hasBonus = bins.some((b) => b.pct > 100);
  const range = (p: number) => (p === 100 && !hasBonus ? "100%" : `${p}%–${p + 5}%`);
  const students = (n: number) => `${n} student${n === 1 ? "" : "s"}`;
  const mine = bins.find((b) => b.pct === yourBin);
  const hb = bins.find((b) => b.pct === hover);
  return (
    <>
      <div className="dist relative" onMouseLeave={() => setHover(null)}>
        <svg {...svgProps} aria-label={`Histogram of class marks in 5% bins${mean != null ? `, class mean ${pct(mean, 1)}` : ""}`}>
          {yTicks.map((n) => (
            <g key={n}>
              <line x1={L} x2={W - R} y1={y(n)} y2={y(n)} stroke="var(--grid)" />
              <text x={L - 6} y={y(n) + fs * 0.35} textAnchor="end" fontSize={fs} fill="var(--muted)">{n}</text>
            </g>
          ))}
          {bins.map((b) => b.count > 0 && <path key={b.pct} d={bar(b.pct, b.count)} fill="var(--muted)" fillOpacity={hover === b.pct ? 0.65 : 0.4} />)}
          <Axis ticks={axisTicks(lo, hasBonus ? hi : 100, 5)} x={x} y={B} fs={fs} x1={L} x2={W - R} />
          {mean != null && <MeanLine at={x(mean)} bottom={B} fs={fs} />}
          {yourBin != null && (
            <g className={YOU_CLS}>
              {mine && mine.count > 0 && <path d={bar(yourBin, mine.count)} fill="var(--surface)" />}
              {mine && mine.count > 0 && <path d={bar(yourBin, mine.count)} fill={color} />}
              <YouLabel at={x(yourBin + 2.5)} y={y(mine?.count ?? 0) - 6} fs={fs} />
            </g>
          )}
          {bins.map((b) => <rect key={b.pct} x={x(b.pct)} y={T} width={x(b.pct + 5) - x(b.pct)} height={B - T} fill="transparent" onMouseEnter={() => setHover(b.pct)} />)}
        </svg>
        {hb && (
          <div className="pointer-events-none absolute top-0 z-10 -translate-x-1/2 whitespace-nowrap" style={{ left: `clamp(80px, ${(x(hb.pct + 2.5) / W) * 100}%, calc(100% - 80px))` }}>
            <ChartTooltipBox><span className="tnum">{range(hb.pct)}: <span className="font-medium">{students(hb.count)}</span></span></ChartTooltipBox>
          </div>
        )}
      </div>
      <TableView columns={["Mark", "Students"]} rows={bins.map((b) => [range(b.pct), b.count])} />
    </>
  );
}

/** Mode B: low, quartiles, median and high as one horizontal box and whisker. */
function BoxStrip({ a, you, mean, color }: { a: Assessment; you: number | null; mean: number | null; color: string }) {
  const fs = useFontSize();
  const k = a.class!;
  const p = (v: number) => (v / a.outOf) * 100;
  const low = p(k.low!), q1 = p(k.lowerQ!), med = p(k.median!), q3 = p(k.upperQ!), high = p(k.high!);
  const all = [low, high, ...(you != null ? [you] : []), ...(mean != null ? [mean] : [])];
  const lo = clamp(Math.floor(Math.min(...all) / 10) * 10, 0, 80), hi = Math.max(100, Math.ceil(Math.max(...all) / 10) * 10);
  const M = 18;
  const x = (v: number) => M + ((v - lo) / (hi - lo)) * (W - 2 * M);
  const top = fs * 2 + 18, bottom = top + 34, mid = (top + bottom) / 2, axisY = H - fs - 8;
  const labelY = axisY - 12, leaderEnd = labelY - fs;

  // Equal values share one label; close ones are pushed apart and keep a leader line to their true position.
  const labels: { text: string; v: number; at: number; half: number }[] = [];
  for (const [text, v] of [["Low", low], ["Q1", q1], ["Med", med], ["Q3", q3], ["High", high]] as const) {
    const prev = labels[labels.length - 1];
    if (prev && Math.abs(prev.v - v) < 0.05) prev.text += ` = ${text}`;
    else labels.push({ text, v, at: x(v), half: 0 });
  }
  labels.forEach((l) => { l.half = textWidth(l.text, fs) / 2 + 3; });
  labels.forEach((l, i) => { l.at = Math.max(l.at, i ? labels[i - 1].at + labels[i - 1].half + l.half : l.half); });
  for (let i = labels.length - 1; i >= 0; i--) {
    const next = labels[i + 1];
    labels[i].at = Math.min(labels[i].at, next ? next.at - next.half - labels[i].half : W - labels[i].half);
  }
  return (
    <div className="dist">
      <svg {...svgProps} aria-label={`Box plot of class marks: low ${pct(low, 1)}, lower quartile ${pct(q1, 1)}, median ${pct(med, 1)}, upper quartile ${pct(q3, 1)}, high ${pct(high, 1)}`}>
        <line x1={x(low)} x2={x(high)} y1={mid} y2={mid} stroke="var(--muted)" strokeWidth={1.5} />
        {[low, high].map((v, i) => <line key={i} x1={x(v)} x2={x(v)} y1={mid - 8} y2={mid + 8} stroke="var(--muted)" strokeWidth={1.5} />)}
        <rect x={x(q1)} y={top} width={Math.max(2, x(q3) - x(q1))} height={bottom - top} rx={4} fill="var(--surface)" />
        <rect x={x(q1)} y={top} width={Math.max(2, x(q3) - x(q1))} height={bottom - top} rx={4} fill="var(--muted)" fillOpacity={0.22} stroke="var(--muted)" strokeWidth={1.5} />
        <line x1={x(med)} x2={x(med)} y1={top} y2={bottom} stroke="var(--ink)" strokeWidth={2} />
        {labels.map((l) => (
          <g key={l.text}>
            <title>{`${l.text}: ${pct(l.v, 1)}`}</title>
            <polyline points={`${x(l.v)},${bottom + 3} ${x(l.v)},${bottom + 8} ${l.at},${leaderEnd}`} fill="none" stroke="var(--axis)" />
            <text x={l.at} y={labelY} textAnchor="middle" fontSize={fs} fill="var(--muted)">{l.text}</text>
          </g>
        ))}
        <Axis ticks={axisTicks(lo, hi)} x={x} y={axisY} fs={fs} x1={M} x2={W - M} />
        {mean != null && (
          <>
            <MeanLine at={x(mean)} bottom={top - 5} fs={fs} />
            <path d={`M${x(mean)},${top - 6}l5,6l-5,6l-5,-6Z`} fill="var(--ink)" stroke="var(--surface)" strokeWidth={1.5} />
          </>
        )}
        {you != null && (
          <g className={YOU_CLS}>
            <circle cx={x(you)} cy={mid} r={6.5} fill={color} stroke="var(--surface)" strokeWidth={2} />
            <YouLabel at={x(you)} y={top - 9} fs={fs} />
          </g>
        )}
      </svg>
    </div>
  );
}

/** Mode C: only a mean and standard deviation are known, so this is the bell curve they imply, not real marks. */
function BellCurve({ a, you, color }: { a: Assessment; you: number | null; color: string }) {
  const fs = useFontSize();
  const clip = useId();
  const k = a.class!;
  const mean = (k.mean! / a.outOf) * 100, sd = (k.stdDev! / a.outOf) * 100;
  const cap = Math.max(100, you ?? 0, mean);
  const lo = Math.max(0, Math.min(mean - 3 * sd, you ?? Infinity)), hi = Math.min(cap, Math.max(mean + 3 * sd, you ?? 0));
  const M = 18, T = fs * 2 + 18, B = H - fs - 12;
  const x = (v: number) => M + ((v - lo) / (hi - lo)) * (W - 2 * M);
  const y = (v: number) => B - Math.exp(-(((v - mean) / sd) ** 2) / 2) * (B - T);
  const n = 120;
  const line = Array.from({ length: n + 1 }, (_, i) => lo + ((hi - lo) * i) / n).map((v, i) => `${i ? "L" : "M"}${x(v).toFixed(2)},${y(v).toFixed(2)}`).join("");
  const area = `${line}L${x(hi)},${B}L${x(lo)},${B}Z`;
  const b0 = x(Math.max(lo, mean - sd)), b1 = x(Math.min(hi, mean + sd));
  return (
    <div className="dist">
      <svg {...svgProps} aria-label={`Approximate bell curve from the class mean ${pct(mean, 1)} and standard deviation ${pct(sd, 1)}`}>
        <clipPath id={clip}><rect x={b0} y={0} width={Math.max(0, b1 - b0)} height={H} /></clipPath>
        <path d={area} fill="var(--muted)" fillOpacity={0.1} />
        <path d={area} fill="var(--muted)" fillOpacity={0.22} clipPath={`url(#${clip})`} />
        <path d={line} fill="none" stroke="var(--muted)" strokeWidth={2} strokeLinejoin="round" />
        <Axis ticks={axisTicks(lo, hi)} x={x} y={B} fs={fs} x1={M} x2={W - M} />
        <MeanLine at={x(mean)} bottom={B} fs={fs} />
        {you != null && (
          <g className={YOU_CLS}>
            <line x1={x(you)} x2={x(you)} y1={B} y2={y(you)} stroke={color} strokeWidth={2} />
            <circle cx={x(you)} cy={y(you)} r={6} fill={color} stroke="var(--surface)" strokeWidth={2} />
            <YouLabel at={x(you)} y={y(you) - 11} fs={fs} />
          </g>
        )}
      </svg>
    </div>
  );
}

/** Mode D: only the class mean is known. */
function MeanBars({ you, mean, color }: { you: number | null; mean: number; color: string }) {
  const fs = useFontSize();
  const max = Math.max(100, you ?? 0, mean);
  const L = textWidth("Class mean", fs) + 12, R = textWidth("100.0%", fs) + 12;
  const w = (v: number) => Math.max(2, (v / max) * (W - L - R));
  const row = (label: string, v: number, y: number, fill: string, opacity: number, valueCls?: string) => (
    <g>
      <text x={0} y={y + 10 + fs * 0.35} fontSize={fs} fill="var(--ink)">{label}</text>
      <rect x={L} y={y} width={W - L - R} height={20} rx={4} fill="var(--muted)" fillOpacity={0.1} />
      <g className={valueCls}>
        <rect x={L} y={y} width={w(v)} height={20} rx={4} fill={fill} fillOpacity={opacity} />
        <text x={W} y={y + 10 + fs * 0.35} textAnchor="end" fontSize={fs} fontWeight={600} fill="var(--ink)">{pct(v, 1)}</text>
      </g>
    </g>
  );
  return (
    <div className="dist">
      <svg {...svgProps} viewBox={`0 0 ${W} ${you != null ? 88 : 44}`} aria-label={`Bar for the class mean, ${pct(mean, 1)}${you != null ? ", next to your score" : ""}`}>
        {you != null && row("You", you, 12, color, 1, YOU_CLS)}
        {row("Class mean", mean, you != null ? 52 : 12, "var(--muted)", 0.5)}
      </svg>
    </div>
  );
}

function Distribution({ a, color }: { a: Assessment; color: string }) {
  const k = a.class;
  const you = a.excused ? null : exactPercent(a);
  const mean = k?.meanPercent ?? (k?.mean != null && a.outOf > 0 ? (k.mean / a.outOf) * 100 : null);
  let chart: React.ReactNode, note: string;
  if (k?.bins && k.bins.length > 0) {
    chart = <Histogram a={a} you={you} mean={mean} color={color} />;
    note = "Number of students in each 5% range";
  } else if (k && k.low != null && k.lowerQ != null && k.median != null && k.upperQ != null && k.high != null && a.outOf > 0) {
    chart = <BoxStrip a={a} you={you} mean={mean} color={color} />;
    note = "Box = middle half of the class, whiskers = lowest to highest";
  } else if (k && k.mean != null && k.stdDev != null && k.stdDev > 0 && a.outOf > 0) {
    chart = <BellCurve a={a} you={you} color={color} />;
    note = "Approximate: a bell curve drawn from the class mean and standard deviation, not actual marks. Darker band = within 1 std. dev.";
  } else if (mean != null) {
    chart = <MeanBars you={you} mean={mean} color={color} />;
    note = "Only class averages were published for this assessment";
  } else if (statCells(a).length > 0) {
    return null;
  } else {
    return <Empty>No class statistics published for this assessment.</Empty>;
  }
  return (
    <section>
      <h3 className="text-sm font-semibold">Class distribution</h3>
      <p className="mb-3 mt-0.5 text-xs text-muted">{note}</p>
      {chart}
    </section>
  );
}

// ---------- stats grid ----------
function statCells(a: Assessment): { label: string; value: string; sub?: string }[] {
  const k = a.class;
  if (!k) return [];
  const points = (label: string, v: number | undefined, percent?: number) => {
    const p = percent ?? (v != null && a.outOf > 0 ? (v / a.outOf) * 100 : null);
    if (v == null) return p == null ? [] : [{ label, value: pct(p, 1) }];
    return [{ label, value: a.outOf > 0 ? `${num(v)}/${num(a.outOf)}` : num(v), sub: p != null ? pct(p, 1) : undefined }];
  };
  return [
    ...points("Class high", k.high, k.highPercent),
    ...points("Upper quartile (Q3)", k.upperQ),
    ...points("Median", k.median),
    ...points("Class mean", k.mean, k.meanPercent),
    ...points("Lower quartile (Q1)", k.lowerQ),
    ...points("Class low", k.low),
    ...(k.stdDev != null ? [{ label: "Std. dev.", value: `${num(k.stdDev)} pts`, sub: a.outOf > 0 ? pct((k.stdDev / a.outOf) * 100, 1) : undefined }] : []),
    ...(k.students != null ? [{ label: "Students", value: num(k.students) }] : []),
  ];
}

function StatsGrid({ a }: { a: Assessment }) {
  const cells = statCells(a);
  if (cells.length === 0) return null;
  return (
    <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
      {cells.map((s) => (
        <div key={s.label} className="rounded-xl border border-hair px-3 py-2">
          <dt className="text-xs text-muted">{s.label}</dt>
          <dd className="tnum mt-0.5 text-sm font-medium">{s.value}{s.sub && <span className="font-normal text-muted"> · {s.sub}</span>}</dd>
        </div>
      ))}
    </dl>
  );
}

// ---------- hero ----------
function Hero({ a }: { a: Assessment }) {
  const p = a.excused ? null : assessmentPercent(a);
  const mean = a.class?.meanPercent ?? (a.class?.mean != null && a.outOf > 0 ? (a.class.mean / a.outOf) * 100 : null);
  const delta = p != null && mean != null ? Math.round((p - mean) * 10) / 10 : null; // sign and colour follow the number shown
  const rank = a.excused ? null : rankLabel(a);
  const others = (a.standing?.tied ?? 1) - 1;
  return (
    <section className="rounded-2xl border border-hair p-4">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div>
          <div className="text-xs text-muted">Your mark</div>
          {a.excused || a.score == null ? (
            <div className={`mt-0.5 text-xl font-semibold ${a.missing && !a.excused ? "text-crit" : "text-muted"}`}>{a.excused ? "Excused" : a.missing ? "Missing" : "Not graded yet"}</div>
          ) : (
            <div className="grade-val tnum mt-0.5 flex items-baseline gap-2">
              <span className="text-3xl font-semibold tracking-tight">{p != null ? pct(p, 1) : num(a.score)}</span>
              {a.outOf > 0 && <span className="text-sm text-muted">{num(a.score)} / {num(a.outOf)}</span>}
            </div>
          )}
        </div>
        {delta != null && (
          <div className="grade-val" title="Your mark minus the class mean, in percentage points">
            <div className={`tnum text-xl font-semibold ${delta >= 0 ? "text-good" : "text-warn"}`}>{delta >= 0 ? "+" : "−"}{Math.abs(delta).toFixed(1)}%</div>
            <div className="text-xs text-muted">vs class mean</div>
          </div>
        )}
        {rank && (
          <div className="grade-val sm:text-right">
            <span className={`tnum inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm font-semibold ${a.standing?.top ? "text-good" : "border-hair"}`}
              style={a.standing?.top ? { borderColor: "var(--good)", background: "color-mix(in srgb, var(--good) 12%, transparent)" } : undefined}>
              {a.standing?.top && <Trophy size={14} aria-hidden />}{a.standing?.top ? "Class high" : rank}
            </span>
            {others > 0 && <div className="mt-1 text-xs text-muted">tied with {others} other{others === 1 ? "" : "s"}</div>}
          </div>
        )}
      </div>
      {a.dropped && (
        <p className="mt-3 border-t border-hair pt-2 text-sm text-muted">
          <span className="font-medium text-ink">Dropped:</span> one of your lowest marks{a.category ? ` in ${a.category}` : ""}, so it does not count in your grade. A lower mark later could bring it back.
        </p>
      )}
      {rank && <p className="grade-val mt-3 border-t border-hair pt-2 text-xs text-muted">{rankTitle(a)}</p>}
    </section>
  );
}

// ---------- modal ----------
const iconBtn = "rounded-lg p-1.5 text-muted transition-colors hover:bg-[var(--accent-soft)] hover:text-ink disabled:pointer-events-none disabled:opacity-35";
const chip = "inline-flex items-center rounded-full border border-hair px-2 py-0.5";

/** Full detail for one assessment. Render it outside any .card: a backdrop-filter ancestor would trap position: fixed. */
export function AssessmentModal({ assessment: a, course, color, index, total, onPrev, onNext, onClose }: AssessmentModalProps) {
  const uid = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const hasPrev = index > 0, hasNext = index < total - 1;

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    panelRef.current?.focus({ preventScroll: true });
    return () => {
      document.body.style.overflow = overflow;
      opener?.focus?.({ preventScroll: true });
    };
  }, []);

  useEffect(() => { bodyRef.current?.scrollTo(0, 0); }, [a]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // The command palette, sync and settings dialogs open above this one and own the keyboard while they do.
      if (e.defaultPrevented || document.querySelector(".palette-overlay")) return;
      if (e.key === "Escape") { e.preventDefault(); onClose(); return; }
      if (e.key === "Tab") {
        const panel = panelRef.current;
        const stops = panel ? [...panel.querySelectorAll<HTMLElement>("a[href], button:not(:disabled), summary")] : [];
        if (!panel || stops.length === 0) return;
        const at = document.activeElement, first = stops[0], last = stops[stops.length - 1];
        const outside = !panel.contains(at) || at === panel;
        if (e.shiftKey ? outside || at === first : !panel.contains(at) || at === last) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
        return;
      }
      // With a modifier the arrows belong to the browser (e.g. ⌘← goes back).
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || isTypingTarget(e.target)) return;
      if (e.key === "ArrowLeft" && hasPrev) { e.preventDefault(); onPrev(); }
      else if (e.key === "ArrowRight" && hasNext) { e.preventDefault(); onNext(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hasPrev, hasNext, onPrev, onNext, onClose]);

  const title = displayTitle(a);
  const category = course.categories.find((k) => k.name === a.category);
  const source = SOURCE_NAME[a.source];
  const href = webUrl(a.url);
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center px-4 pt-[6vh]"
      style={{ background: "rgba(10, 12, 24, 0.45)", backdropFilter: "blur(6px)", WebkitBackdropFilter: "blur(6px)", animation: "fade 0.15s ease both" }}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={panelRef} role="dialog" aria-modal="true" aria-labelledby={`${uid}-title`} tabIndex={-1}
        className="card card-solid flex max-h-[88vh] w-[min(640px,100%)] flex-col overflow-hidden outline-none"
        style={{ boxShadow: "0 24px 80px rgba(10,12,30,0.35), inset 0 1px 0 var(--glass-hi)" }}>

        <div className="flex items-start gap-3 border-b border-hair px-5 py-4">
          <div className="min-w-0 flex-1">
            <h2 id={`${uid}-title`} className="flex items-baseline gap-2 text-[16px] font-semibold"><Dot color={color} /><span className="min-w-0 break-words">{title}</span></h2>
            {title !== a.title && <p className="mt-0.5 break-words text-xs text-muted">{a.title}</p>}
            <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-muted">
              {a.category && <span className={chip}>{a.category}{category && ` · ${+category.weight.toFixed(2)}% of course`}</span>}
              {a.date && <span className={chip}>{longDate(a.date)}</span>}
              <span className={chip}>{source}</span>
              {a.excused ? <StatusTag tone="neutral" label="Excused" icon="minus" /> : a.missing && <StatusTag tone="crit" label="Missing" />}
              {!counts(a) && <StatusTag tone="neutral" label="Not counted" icon="minus" />}
              {a.dropped && <StatusTag tone="neutral" label="Dropped" icon="minus" />}
              {a.overridden && a.source !== "manual" && <StatusTag tone="neutral" label="Manual score" icon="minus" />}
            </div>
          </div>
          <div className="flex shrink-0 items-center">
            <button type="button" className={iconBtn} onClick={onPrev} disabled={!hasPrev} aria-label="Previous assessment"><ArrowLeft size={16} aria-hidden /></button>
            <span className="tnum whitespace-nowrap px-1 text-xs text-muted" aria-live="polite">{index + 1} / {total}</span>
            <button type="button" className={iconBtn} onClick={onNext} disabled={!hasNext} aria-label="Next assessment"><ArrowRight size={16} aria-hidden /></button>
            <button type="button" className={`${iconBtn} ml-1`} onClick={onClose} aria-label="Close"><X size={18} aria-hidden /></button>
          </div>
        </div>

        <div ref={bodyRef} className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-5">
          <Hero a={a} />
          <Distribution key={`${a.source}|${a.title}|${a.date}`} a={a} color={color} />
          <StatsGrid a={a} />
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-hair px-5 py-3">
          {href && <a href={href} target="_blank" rel="noreferrer" className="btn">{a.source === "manual" ? "Open link" : `Open on ${source}`} <ExternalLink size={13} aria-hidden /></a>}
          {a.copyPath && <a href={fileHref(a.copyPath)} target="_blank" rel="noreferrer" className="btn"><FileText size={14} aria-hidden /> Open my copy</a>}
          <span className="ml-auto text-xs text-muted">← → switch · Esc close</span>
        </div>
      </div>
    </div>
  );
}
