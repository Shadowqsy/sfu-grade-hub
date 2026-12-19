import { memo, useState } from "react";
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Scatter, ScatterChart, Tooltip, XAxis, YAxis, ZAxis } from "recharts";
import type { Assessment, Course } from "../types";
import { assessmentPercent, counts, dayMs, isGraded, longDate, msShort, num, pct, timeTicks } from "../lib";
import { BoxChart, boxItems } from "../stats";
import { ChartTooltipBox, Empty, Legend, Section, TableView } from "../ui";

const AXIS = { stroke: "var(--axis)" } as const;
const TICK = { fill: "var(--muted)", fontSize: 12 } as const;

interface Pt { x: number; y: number; title: string; date: string; score?: number | null; outOf: number; mean?: number | null; high?: number | null; highPercent?: number | null; standing?: Assessment["standing"]; kind: "you" | "class"; dropped?: boolean }

function AssessmentChart({ c, color }: { c: Course; color: string }) {
  const [view, setView] = useState<"time" | "spread">("time");
  const boxes = boxItems(c);
  const graded = c.assessments.filter((a) => isGraded(a) && a.date && assessmentPercent(a) != null);
  if (graded.length === 0) return <Section title="Marks over time"><Empty>No graded assessments yet.</Empty></Section>;
  const you: Pt[] = graded.map((a) => ({ x: dayMs(a.date!), y: assessmentPercent(a)!, title: a.title, date: a.date!, score: a.score, outOf: a.outOf, mean: a.class?.meanPercent ?? null, high: a.class?.high ?? null, highPercent: a.class?.highPercent ?? null, standing: a.standing, kind: "you", dropped: !!a.dropped }));
  const anyDropped = you.some((p) => p.dropped);
  const cls: Pt[] = graded.filter((a) => a.class?.meanPercent != null).map((a) => ({ x: dayMs(a.date!), y: a.class!.meanPercent!, title: a.title, date: a.date!, score: a.score, outOf: a.outOf, mean: a.class!.meanPercent, kind: "class" }));
  const all = [...you, ...cls];
  const xs = all.map((p) => p.x), ys = all.map((p) => p.y);
  const pad = Math.max(2, (Math.max(...xs) - Math.min(...xs)) * 0.04 / 864e5) * 864e5;
  const lo = Math.max(0, Math.floor((Math.min(...ys) - 5) / 10) * 10);
  const hi = Math.max(100, Math.ceil(Math.max(...ys) / 10) * 10);
  const notCounted = c.assessments.filter((a) => !counts(a)).length;
  const notGraded = c.assessments.filter((a) => counts(a) && a.score == null && !a.excused).length;
  const noDate = c.assessments.filter((a) => isGraded(a) && !a.date).length;
  const droppedBoxes = boxes.length >= 3 ? c.assessments.filter((a) => isGraded(a) && a.dropped).length : 0;
  const showSpread = view === "spread" && boxes.length >= 3;
  const hidden = [notCounted && `${notCounted} not counted`, notGraded && `${notGraded} not graded yet`, noDate && `${noDate} no date`].filter(Boolean).join(", ");
  return (
    <Section className="card-solid" title={!showSpread ? "Marks over time" : "Your marks vs the class spread"} sub={!showSpread ? "Each graded assessment as % of its total, by date marked" : "Box = middle half of the class, line = median, whiskers = lowest to highest; dot = you"}
      right={
        <div className="flex flex-wrap items-center gap-3">
          {showSpread && droppedBoxes > 0 && <span className="text-xs text-muted">{droppedBoxes} dropped mark{droppedBoxes === 1 ? "" : "s"} not shown</span>}
          {hidden && !showSpread && <span className="text-xs text-muted">Not shown: {hidden}</span>}
          {boxes.length >= 3 && (
            <div role="group" aria-label="Chart view" className="flex rounded-lg border border-hair p-0.5 text-xs">
              {([["time", "Over time"], ["spread", "vs class spread"]] as const).map(([k, l]) => (
                <button key={k} type="button" aria-pressed={view === k} onClick={() => setView(k)} className={`rounded-md px-2.5 py-1 ${view === k ? "bg-ink font-medium text-surface" : "text-muted hover:text-ink"}`}>{l}</button>
              ))}
            </div>
          )}
        </div>
      }>
      {showSpread ? <BoxChart items={boxes} color={color} /> : (<>
      <Legend items={[{ label: "Your mark", color, shape: "dot" }, ...(anyDropped ? [{ label: "Dropped (not in your grade)", color, shape: "ring" as const }] : []), ...(cls.length ? [{ label: "Class mean", color: "var(--muted)", shape: "ring" as const }] : [])]} />
      {cls.length === 0 && <p className="mb-1 text-xs text-muted">No class averages available for this course.</p>}
      <div className="marks-chart h-[280px]" role="img" aria-label={`Scatter chart of ${you.length} marks over time`}>
        <ResponsiveContainer>
          <ScatterChart margin={{ top: 8, right: 16, bottom: 4, left: 0 }}>
            <CartesianGrid stroke="var(--grid)" vertical={false} />
            <XAxis type="number" dataKey="x" domain={[Math.min(...xs) - pad, Math.max(...xs) + pad]} ticks={timeTicks(Math.min(...xs), Math.max(...xs), 5)} tickFormatter={msShort} tick={TICK} axisLine={AXIS} tickLine={false} />
            <YAxis type="number" dataKey="y" domain={[lo, hi]} tickFormatter={(v) => `${v}%`} tick={TICK} axisLine={false} tickLine={false} width={44} />
            <ZAxis range={[60, 60]} />
            <Tooltip cursor={false} content={({ active, payload }) => {
              const p = active && payload?.[0]?.payload as Pt | undefined;
              if (!p) return null;
              const mine = you.find((q) => q.title === p.title && q.date === p.date)!;
              return (
                <ChartTooltipBox>
                  <div className="font-medium">{p.title}</div>
                  <div className="text-muted">{longDate(p.date)}</div>
                  <div className="tnum mt-1">You: {num(mine.score)}/{num(mine.outOf)} ({pct(mine.y, 1)}){mine.dropped && " · dropped"}</div>
                  <div className="tnum">Class mean: {mine.mean != null ? pct(mine.mean, 1) : "n/a"}</div>
                  {mine.high != null && <div className="tnum">Class high: {num(mine.high)}/{num(mine.outOf)} ({pct(mine.highPercent ?? (mine.high / mine.outOf) * 100, 1)})</div>}
                </ChartTooltipBox>
              );
            }} />
            {cls.length > 0 && (
              <Scatter data={cls} isAnimationActive={false}
                shape={(p: { cx?: number; cy?: number }) => (
                  <g><circle cx={p.cx} cy={p.cy} r={11} fill="transparent" /><circle cx={p.cx} cy={p.cy} r={4} fill="var(--surface)" stroke="var(--muted)" strokeWidth={2} /></g>
                )} />
            )}
            <Scatter data={you} isAnimationActive={false}
              shape={(p: { cx?: number; cy?: number; payload?: Pt }) => (
                <g className="grade-val [body[data-privacy='1']_.marks-chart:not(:hover)_&]:opacity-0"><circle cx={p.cx} cy={p.cy} r={11} fill="transparent" /><circle cx={p.cx} cy={p.cy} r={p.payload?.dropped ? 4.5 : 5} fill={p.payload?.dropped ? "var(--surface)" : color} stroke={p.payload?.dropped ? color : "var(--surface)"} strokeWidth={2} /></g>
              )} />
          </ScatterChart>
        </ResponsiveContainer>
      </div>
      <div className="grade-rows"><TableView columns={["Assessment", "Date", "Your %", "Class mean %"]}
        rows={you.map((p) => [p.dropped ? `${p.title} (dropped)` : p.title, p.date, +p.y.toFixed(1), p.mean != null ? +p.mean.toFixed(1) : "n/a"])} /></div>
      </>)}
    </Section>
  );
}

function HistoryChart({ c, color }: { c: Course; color: string }) {
  const h = [...c.history].sort((a, b) => a.date.localeCompare(b.date));
  if (h.length === 0) return <Section title="Running grade"><Empty>No grade history yet.</Empty></Section>;
  const data = h.map((p) => ({ x: dayMs(p.date), y: p.percent, date: p.date, kind: p.kind }));
  const ys = data.map((d) => d.y);
  const lo = Math.max(0, Math.floor((Math.min(...ys) - 6) / 5) * 5);
  // Leave headroom above the highest point so the end label (drawn 12px above it) isn't clipped.
  const hi = Math.max(Math.ceil((Math.max(...ys) + 3) / 5) * 5, 20);
  const step = hi - lo > 40 ? 10 : 5;
  const yTicks: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) yTicks.push(v);
  const lines = c.cutoffs.filter((k) => k.min >= lo && k.min <= hi);
  const xmin = data[0].x, xmax = data[data.length - 1].x;
  const pad = Math.max(3 * 864e5, (xmax - xmin) * 0.03);
  const last = data.length - 1;
  return (
    <Section className="card-solid" title="Running grade" sub={`Your course grade after each mark${c.cutoffsEstimated ? "; dashed lines are estimated letter cutoffs" : "; dashed lines are letter cutoffs"}`}>
      <div className="grade-val h-[280px]" role="img" aria-label={`Line chart of running grade, ending at ${pct(data[last].y)}`}>
        <ResponsiveContainer>
          <LineChart data={data} margin={{ top: 20, right: 92, bottom: 4, left: 0 }}>
            <CartesianGrid stroke="var(--grid)" vertical={false} />
            <XAxis type="number" dataKey="x" domain={[xmin - pad, xmax + pad]} ticks={timeTicks(xmin, xmax, 5)} tickFormatter={msShort} tick={TICK} axisLine={AXIS} tickLine={false} />
            <YAxis domain={[lo, hi]} ticks={yTicks} tickFormatter={(v) => `${v}%`} tick={TICK} axisLine={false} tickLine={false} width={44} />
            {lines.map((k) => (
              <ReferenceLine key={k.letter} y={k.min} stroke="var(--muted)" strokeWidth={1.5} strokeDasharray="6 4"
                label={{ value: `${k.letter} ${k.min}%${c.cutoffsEstimated ? " est." : ""}`, position: "right", fill: "var(--muted)", fontSize: 11 }} />
            ))}
            <Tooltip cursor={{ stroke: "var(--axis)" }} content={({ active, payload }) => {
              const p = active && payload?.[0]?.payload as (typeof data)[number] | undefined;
              if (!p) return null;
              return <ChartTooltipBox><div className="text-muted">{longDate(p.date)}</div><div className="tnum font-medium">{pct(p.y)}</div><div className="text-muted">{p.kind === "synced" ? "From a sync" : "Rebuilt from marks"}</div></ChartTooltipBox>;
            }} />
            <Line type="linear" dataKey="y" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" isAnimationActive={false}
              dot={(p: { cx?: number; cy?: number; index?: number }) => {
                const isLast = p.index === last;
                return (
                  <g key={p.index}>
                    <circle cx={p.cx} cy={p.cy} r={isLast ? 5 : 4} fill={color} stroke="var(--surface)" strokeWidth={2} />
                    {isLast && <text x={(p.cx ?? 0)} y={(p.cy ?? 0) - 12} textAnchor="end" fontSize={12} fontWeight={600} fill="var(--ink)">{pct(data[last].y)}</text>}
                  </g>
                );
              }}
              activeDot={{ r: 6, stroke: "var(--surface)", strokeWidth: 2 }} />
          </LineChart>
        </ResponsiveContainer>
      </div>
      <div className="grade-rows"><TableView columns={["Date", "Running grade %", "Source"]} rows={data.map((d) => [d.date, +d.y.toFixed(2), d.kind])} /></div>
    </Section>
  );
}

export const CourseCharts = memo(function CourseCharts({ c, color }: { c: Course; color: string }) {
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <AssessmentChart c={c} color={color} />
      <HistoryChart c={c} color={color} />
    </div>
  );
});
