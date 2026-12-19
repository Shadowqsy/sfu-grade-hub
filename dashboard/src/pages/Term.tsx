import { Link } from "react-router-dom";
import { Bar, BarChart, CartesianGrid, LabelList, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Award, SlidersHorizontal } from "lucide-react";
import type { TermData } from "../types";
import { coverageNote, courseColor, gpaCourses, msShort, pct, useData, EMPTY_NOTE } from "../lib";
import { CopyImageButton, TermCard } from "../share";
import { ChartTooltipBox, Empty, EstBadge, HiddenCourses, Legend, PassFailBadge, Section, Stat, TableView } from "../ui";

const TICK = { fill: "var(--muted)", fontSize: 12 } as const;

function Gpa({ data }: { data: TermData }) {
  const credits = gpaCourses(data.courses).reduce((s, c) => s + c.credits, 0);
  const anyEst = gpaCourses(data.courses).some((c) => c.cutoffsEstimated);
  return (
    <Section title="GPA estimate" sub="Credit-weighted on the SFU 4.33 scale">
      <div className="grid gap-4 md:grid-cols-[200px_1fr]">
        <Stat label="Term GPA (estimate)" value={<span className="grade-val tnum">{data.gpa != null ? data.gpa.toFixed(2) : "—"}</span>} sub={`${credits} credits${anyEst ? " · some letters are estimates" : ""}`} />
        <div className="overflow-x-auto">
          <table className="w-full min-w-[420px] tnum text-sm">
            <thead className="text-left text-xs text-muted"><tr><th className="py-1 font-medium">Course</th><th className="text-right font-medium">Grade</th><th className="px-3 font-medium">Letter</th><th className="text-right font-medium">Credits</th><th className="text-right font-medium">Points</th></tr></thead>
            <tbody>
              {data.courses.map((c) => (
                <tr key={c.slug} className="border-t border-hair">
                  <td className="py-1.5"><Link to={`/course/${c.slug}`} className="link">{c.code}</Link>{c.passFail && <PassFailBadge />}</td>
                  <td className="text-right"><span className="grade-val">{pct(c.currentPercent)}</span></td>
                  <td className="px-3 font-medium"><span className="grade-val">{c.letter ?? "—"}</span>{c.letter && c.cutoffsEstimated && <EstBadge />}</td>
                  <td className="text-right">{c.credits}</td>
                  <td className="text-right">{c.passFail ? <span className="text-muted" title="Not counted in your GPA">P/F</span> : <span className="grade-val">{c.gpaPoints != null ? c.gpaPoints.toFixed(2) : "—"}</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </Section>
  );
}

function Tick({ x, y, payload, noData, notes }: { x?: number; y?: number; payload?: { value: string }; noData: Set<string>; notes: Record<string, string | null> }) {
  return (
    <g transform={`translate(${x},${y})`}>
      <text dy={14} textAnchor="middle" fontSize={12} fill="var(--ink)">{payload?.value}</text>
      {payload && (noData.has(payload.value) ? ["no class data"] : notes[payload.value] ? ["class data for", notes[payload.value]!.replace("class data for ", "")] : []).map((t, i) => (
        <text key={i} dy={28 + i * 13} textAnchor="middle" fontSize={11} fill="var(--muted)">{t}</text>
      ))}
    </g>
  );
}

function VsClass({ data }: { data: TermData }) {
  const rows = data.courses.flatMap((c) => {
    const you = c.classAverage?.yoursOnSame ?? c.currentPercent;
    return you == null ? [] : [{ c, you }];
  }).map(({ c, you }) => ({
    code: c.code,
    you: +you.toFixed(2),
    cls: c.classAverage ? +c.classAverage.percent.toFixed(1) : null,
    note: c.classAverage ? coverageNote(c.classAverage) : null,
  }));
  const noData = new Set(rows.filter((r) => r.cls == null).map((r) => r.code));
  if (!rows.length) return <Section title="Your grade vs class average"><Empty>No graded courses yet.</Empty></Section>;
  // Bonus marks can push a course past 100%.
  const maxY = Math.max(100, Math.ceil(Math.max(...rows.flatMap((r) => [r.you, r.cls ?? 0])) / 10) * 10);
  const SERIES = [{ label: "Your grade (same items)", color: "var(--s1)", shape: "square" as const }, { label: "Class average", color: "var(--s2)", shape: "square" as const }];
  return (
    <Section className="card-solid" title="Your grade vs class average" sub="The class's grade under the syllabus weights, computed from the assessments that publish a class mean, next to your grade on exactly those items.">
      <Legend items={SERIES} />
      <div className="grade-val h-[300px]" role="img" aria-label="Grouped bar chart of your grade against class average per course">
        <ResponsiveContainer>
          <BarChart data={rows} margin={{ top: 20, right: 8, bottom: 16, left: 0 }} barGap={2} barCategoryGap="22%">
            <CartesianGrid stroke="var(--grid)" vertical={false} />
            <XAxis dataKey="code" tick={<Tick noData={noData} notes={Object.fromEntries(rows.map((r) => [r.code, r.note]))} />} axisLine={{ stroke: "var(--axis)" }} tickLine={false} interval={0} height={64} />
            <YAxis domain={[0, maxY]} ticks={[0, 25, 50, 75, 100]} tickFormatter={(v) => `${v}%`} tick={TICK} axisLine={false} tickLine={false} width={44} />
            <Tooltip cursor={{ fill: "var(--grid)", opacity: 0.5 }} content={({ active, payload, label }) => active && payload?.length ? (
              <ChartTooltipBox><div className="font-medium">{label}</div>
                <div className="tnum">You: {pct(payload[0]?.payload.you, 1)}</div>
                <div className="tnum">Class average: {payload[0]?.payload.cls == null ? "no class data" : pct(payload[0].payload.cls, 1)}</div></ChartTooltipBox>) : null} />
            <Bar dataKey="you" fill="var(--s1)" maxBarSize={24} radius={[4, 4, 0, 0]} isAnimationActive={false}>
              <LabelList dataKey="you" position="top" fontSize={11} fill="var(--ink)" formatter={(v: unknown) => (typeof v === "number" ? v.toFixed(1) : "")} />
            </Bar>
            <Bar dataKey="cls" fill="var(--s2)" maxBarSize={24} radius={[4, 4, 0, 0]} isAnimationActive={false}>
              <LabelList dataKey="cls" position="top" fontSize={11} fill="var(--ink)" formatter={(v: unknown) => (typeof v === "number" ? v.toFixed(1) : "")} />
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>
      <div className="grade-rows"><TableView columns={["Course", "Your %", "Class average %"]} rows={rows.map((r) => [r.code, r.you, r.cls ?? EMPTY_NOTE])} /></div>
    </Section>
  );
}

function weekStart(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); // Monday
  return d.getTime();
}

function Workload({ data }: { data: TermData }) {
  const ds = data.deadlines.filter((d) => d.dueAt && Number.isFinite(Date.parse(d.dueAt)));
  if (ds.length === 0) return <Section title="Workload"><p className="text-sm text-muted">No deadlines in this term.</p></Section>;
  const times = ds.map((d) => +new Date(d.dueAt!));
  const first = weekStart(Math.min(...times)), last = weekStart(Math.max(...times));
  const slugs = [...data.courses.map((c) => c.slug)];
  const weeks: Record<string, number | string>[] = [];
  for (let w = first; w <= last; ) {
    const row: Record<string, number | string> = { w, label: msShort(w), total: 0 };
    for (const s of slugs) row[s] = 0;
    weeks.push(row);
    const nd = new Date(w); nd.setDate(nd.getDate() + 7); w = nd.getTime();
  }
  const idx = new Map(weeks.map((r, i) => [r.w as number, i]));
  for (const d of ds) {
    const r = weeks[idx.get(weekStart(+new Date(d.dueAt!))) ?? -1];
    if (r && d.courseSlug in r) { r[d.courseSlug] = (r[d.courseSlug] as number) + 1; r.total = (r.total as number) + 1; }
  }
  const nowWeek = weekStart(Date.now());
  const nowRow = weeks.find((r) => r.w === nowWeek);
  const peak = Math.max(...weeks.map((r) => r.total as number));
  const tickEvery = Math.max(1, Math.ceil(weeks.length / 9)) - 1;
  return (
    <Section className="card-solid" title="Workload" sub={`Deadlines per week (Monday start), ${ds.length} with a due date${data.deadlines.length > ds.length ? `; ${data.deadlines.length - ds.length} without one not shown` : ""}`}>
      <Legend items={data.courses.map((c) => ({ label: c.code, color: courseColor(c.slug, data.courses), shape: "square" as const }))} />
      <div className="h-[300px]" role="img" aria-label="Stacked bar chart of deadlines per week by course">
        <ResponsiveContainer>
          <BarChart data={weeks} margin={{ top: 12, right: 8, bottom: 4, left: 0 }} barCategoryGap="18%">
            <CartesianGrid stroke="var(--grid)" vertical={false} />
            <XAxis dataKey="label" tick={TICK} axisLine={{ stroke: "var(--axis)" }} tickLine={false} interval={tickEvery} />
            <YAxis allowDecimals={false} domain={[0, Math.max(4, peak)]} tick={TICK} axisLine={false} tickLine={false} width={32} />
            {nowRow && <ReferenceLine x={nowRow.label as string} stroke="var(--muted)" strokeWidth={1.5} strokeDasharray="6 4" label={{ value: "this week", position: "top", fill: "var(--muted)", fontSize: 11 }} />}
            <Tooltip cursor={{ fill: "var(--grid)", opacity: 0.5 }} content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const r = payload[0].payload as Record<string, number | string>;
              return (
                <ChartTooltipBox>
                  <div className="font-medium">Week of {r.label}</div>
                  <div className="tnum text-muted">{r.total} deadline{r.total === 1 ? "" : "s"}</div>
                  {data.courses.filter((c) => (r[c.slug] as number) > 0).map((c) => (
                    <div key={c.slug} className="tnum flex items-center gap-1.5"><span aria-hidden className="inline-block h-2 w-2 rounded-sm" style={{ background: courseColor(c.slug, data.courses) }} />{c.code}: {r[c.slug]}</div>
                  ))}
                </ChartTooltipBox>
              );
            }} />
            {slugs.map((s) => (
              <Bar key={s} dataKey={s} stackId="w" fill={courseColor(s, data.courses)} stroke="var(--surface)" strokeWidth={2} maxBarSize={24} isAnimationActive={false} />
            ))}
          </BarChart>
        </ResponsiveContainer>
      </div>
      <TableView columns={["Week of", ...data.courses.map((c) => c.code), "Total"]} rows={weeks.map((r) => [r.label as string, ...slugs.map((s) => r[s] as number), r.total as number])} />
    </Section>
  );
}

export function TermPage({ data }: { data: TermData }) {
  const { reload } = useData();
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-2xl font-semibold">{data.term}</h2>
        <div className="flex flex-wrap items-center gap-2">
          <Link to="/cgpa" className="btn"><Award size={14} aria-hidden /> Cumulative GPA</Link>
          <Link to="/simulate" className="btn"><SlidersHorizontal size={14} aria-hidden /> What-if simulator</Link>
          <CopyImageButton filename={`${data.termId}-grades.png`} build={() => <TermCard data={data} />} />
        </div>
      </div>
      <Gpa data={data} />
      <div className="grid gap-4 xl:grid-cols-2">
        <VsClass data={data} />
        <Workload data={data} />
      </div>
      <HiddenCourses data={data} onChanged={reload} />
    </div>
  );
}
