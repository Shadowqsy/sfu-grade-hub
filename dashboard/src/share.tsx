import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ImageDown } from "lucide-react";
import type { Course, TermData } from "./types";
import { computeCgpa } from "./cgpa";
import { coverageNote, gpaCourses, pct } from "./lib";
import { headline } from "./need";
import { courseTiles } from "./stats";

// ---------- clipboard plumbing ----------
type Ctx = { copy: (node: React.ReactNode, filename: string) => void; busy: boolean };
const ShareCtx = createContext<Ctx>({ copy: () => {}, busy: false });
export const useShare = () => useContext(ShareCtx);

const frame = () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));

export function ShareProvider({ children }: { children: React.ReactNode }) {
  const [node, setNode] = useState<React.ReactNode>(null);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const busyRef = useRef(false);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  const say = (m: string, ms = 3500) => {
    setToast(m);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setToast(null), ms);
  };

  const copy = useCallback((n: React.ReactNode, filename: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const privacyOn = document.body.dataset.privacy === "1";
    // The blob is produced by a promise handed straight to ClipboardItem (needed for Safari).
    const blobPromise = (async () => {
      flushSync(() => setNode(n));
      await frame();
      if (document.fonts?.ready) await document.fonts.ready;
      const el = ref.current?.firstElementChild as HTMLElement | null;
      if (!el) throw new Error("card not rendered");
      const { toBlob } = await import("html-to-image");
      const blob = await toBlob(el, { pixelRatio: 2, width: CARD_W, height: CARD_H, skipFonts: true, cacheBust: false });
      if (!blob) throw new Error("render failed");
      return blob;
    })();
    blobPromise.catch(() => {}).finally(() => setNode(null));
    (async () => {
      try {
        if (!navigator.clipboard || typeof ClipboardItem === "undefined") throw new Error("no clipboard");
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blobPromise })]);
        say(privacyOn ? "Copied — paste it anywhere. This image shows your grades." : "Copied — paste it anywhere", privacyOn ? 5000 : 3500);
      } catch {
        try {
          const blob = await blobPromise;
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url; a.download = filename; a.click();
          setTimeout(() => URL.revokeObjectURL(url), 2000);
          say(privacyOn ? "Couldn't copy to the clipboard, so the PNG was downloaded instead. This image shows your grades." : "Couldn't copy to the clipboard, so the PNG was downloaded instead", privacyOn ? 5000 : 3500);
        } catch {
          say("Couldn't create the image");
        }
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    })();
  }, []);

  return (
    <ShareCtx.Provider value={{ copy, busy }}>
      {children}
      <div aria-hidden ref={ref} style={{ position: "fixed", left: -20000, top: 0, pointerEvents: "none" }}>{node}</div>
      {toast && <div className="toast" role="status" aria-live="polite">{toast}</div>}
    </ShareCtx.Provider>
  );
}

export function CopyImageButton({ build, filename }: { build: () => React.ReactNode; filename: string }) {
  const { copy, busy } = useShare();
  return (
    <button type="button" className="btn" disabled={busy} onClick={() => copy(build(), filename)} title="Copy a shareable picture of this to the clipboard">
      <ImageDown size={15} aria-hidden /> {busy ? "Copying…" : "Copy as image"}
    </button>
  );
}

// ---------- card design ----------
export const CARD_W = 1080;
export const CARD_H = 1350;

const SERIES_L = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];
const SERIES_D = ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263"];

function isDark(): boolean {
  const t = document.documentElement.getAttribute("data-theme");
  return t ? t === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
}
function palette(dark: boolean) {
  return dark
    ? { bg: "radial-gradient(900px 700px at 0% 0%, #22346b 0%, transparent 62%), radial-gradient(800px 700px at 100% 8%, #44275e 0%, transparent 58%), radial-gradient(900px 800px at 60% 105%, #11413f 0%, transparent 62%), #0a0c13",
        ink: "#f2f2f2", muted: "#a9adb8", panel: "rgba(255,255,255,0.07)", border: "rgba(255,255,255,0.16)", track: "rgba(255,255,255,0.14)",
        good: "#53c556", warn: "#fbb315", crit: "#f07a7b", series: SERIES_D, line: "rgba(255,255,255,0.10)" }
    : { bg: "radial-gradient(900px 700px at 0% 0%, #cfe0ff 0%, transparent 62%), radial-gradient(800px 700px at 100% 8%, #fbd9ea 0%, transparent 58%), radial-gradient(900px 800px at 60% 105%, #cdf1e6 0%, transparent 62%), #f4f6fb",
        ink: "#16181d", muted: "#596070", panel: "rgba(255,255,255,0.72)", border: "rgba(255,255,255,0.95)", track: "rgba(30,40,70,0.10)",
        good: "#006c10", warn: "#8a5a00", crit: "#b3262a", series: SERIES_L, line: "rgba(30,40,70,0.08)" };
}
type P = ReturnType<typeof palette>;
const FONT = 'system-ui, -apple-system, "Segoe UI", sans-serif';

function seriesHex(slug: string, courses: Course[], p: P) {
  const order = courses.map((c) => c.slug).sort();
  return p.series[Math.max(0, order.indexOf(slug)) % 8];
}

function Frame({ p, term, children }: { p: P; term: string; children: React.ReactNode }) {
  const date = new Date().toLocaleDateString("en-CA", { year: "numeric", month: "long", day: "numeric" });
  return (
    <div style={{ width: CARD_W, height: CARD_H, background: p.bg, color: p.ink, fontFamily: FONT, padding: 64, boxSizing: "border-box", display: "flex", flexDirection: "column", gap: 26, overflow: "hidden" }}>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 24, color: p.muted, letterSpacing: 0.3 }}>
        <span style={{ fontWeight: 600 }}>SFU Grade Hub · {term}</span>
        <span>{date}</span>
      </div>
      {children}
    </div>
  );
}

const panelStyle = (p: P): React.CSSProperties => ({ background: p.panel, border: `2px solid ${p.border}`, borderRadius: 32, padding: "28px 34px", boxSizing: "border-box" });

function Est({ p, size = 22 }: { p: P; size?: number }) {
  return <span style={{ fontSize: size, fontWeight: 600, letterSpacing: 1, textTransform: "uppercase", color: p.muted, border: `2px solid ${p.border}`, borderRadius: 10, padding: "2px 10px", marginLeft: 14, verticalAlign: "middle" }}>est.</span>;
}

function Bar({ value, color, p, h = 14 }: { value: number; color: string; p: P; h?: number }) {
  return (
    <div style={{ height: h, borderRadius: h, background: p.track, overflow: "hidden", flex: 1 }}>
      <div style={{ width: `${Math.max(0, Math.min(100, value))}%`, height: "100%", borderRadius: h, background: color }} />
    </div>
  );
}

function Sparkline({ c, color, p, W, H }: { c: Course; color: string; p: P; W: number; H: number }) {
  const h = [...c.history].sort((a, b) => a.date.localeCompare(b.date));
  if (h.length < 2) return null;
  const ys = h.map((x) => x.percent);
  let lo = Math.max(0, Math.floor((Math.min(...ys) - 2) / 5) * 5), hi = Math.ceil(Math.max(...ys) / 5) * 5;
  if (hi - lo < 10) hi = lo + 10;
  const ts = h.map((x) => new Date(x.date + "T00:00:00").getTime());
  const t0 = ts[0], t1 = ts[ts.length - 1];
  const padX = 62, padY = 12;
  const X = (t: number) => padX + (t1 === t0 ? 0 : ((t - t0) / (t1 - t0)) * (W - padX - 14));
  const Y = (v: number) => padY + (1 - (v - lo) / (hi - lo)) * (H - 2 * padY);
  const pts = h.map((x, i) => `${X(ts[i])},${Y(x.percent)}`);
  const last = h[h.length - 1];
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} style={{ display: "block", flexShrink: 0 }}>
      {[lo, hi].map((v) => (
        <g key={v}><line x1={padX} x2={W - 8} y1={Y(v)} y2={Y(v)} stroke={p.line} strokeWidth={2} /><text x={padX - 10} y={Y(v) + 7} textAnchor="end" fontSize={20} fill={p.muted} fontFamily={FONT}>{v}%</text></g>
      ))}
      <polyline points={pts.join(" ")} fill="none" stroke={color} strokeWidth={4.5} strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={X(ts[ts.length - 1])} cy={Y(last.percent)} r={8} fill={color} />
    </svg>
  );
}

function ContribBar({ c, p, compact }: { c: Course; p: P; compact: boolean }) {
  const ins = c.insights;
  if (!ins || !ins.contributions.length) return null;
  const earned = ins.contributions.reduce((a, k) => a + k.earned, 0);
  const lost = ins.contributions.reduce((a, k) => a + k.lost, 0);
  const ungraded = Math.max(0, 100 - earned - lost);
  const f = (n: number) => +n.toFixed(1);
  return (
    <div>
      <div style={{ fontSize: 22, color: p.muted, marginBottom: 8 }}>Where your grade comes from · {f(earned)} earned, {f(lost)} lost{ungraded > 0.05 ? `, ${f(ungraded)} not graded yet` : ""}</div>
      <div style={{ display: "flex", gap: 3, height: compact ? 26 : 32 }}>
        {ins.contributions.map((k, i) => <div key={k.name} style={{ width: `${k.earned}%`, background: p.series[i % 8], borderRadius: 6 }} />)}
        {lost > 0 && <div style={{ width: `${lost}%`, minWidth: 3, borderRadius: 6, background: `repeating-linear-gradient(135deg, ${p.muted} 0 2px, transparent 2px 6px)`, opacity: 0.6 }} />}
        {ungraded > 0.05 && <div style={{ width: `${ungraded}%`, borderRadius: 6, background: p.track }} />}
      </div>
    </div>
  );
}

export function CourseCard({ c, data, target }: { c: Course; data: TermData; target: string }) {
  const p = palette(isDark());
  const color = seriesHex(c.slug, data.courses, p);
  const n = c.need;
  const ca = c.classAverage;
  const head = headline(c, target);
  const tone = { good: p.good, warn: p.warn, crit: p.crit, neutral: p.ink }[head.tone];
  const compact = c.categories.length > 5;
  const mid = c.categories.length > 3;
  const order = ["standing", "letter", "lost", "beat", "trend"];
  const all = courseTiles(c);
  const tiles = order.map((id) => all.find((t) => t.id === id)).filter((t): t is NonNullable<typeof t> => !!t).slice(0, 3);
  const rowH = compact ? 28 : mid ? 38 : 46;
  return (
    <Frame p={p} term={data.term}>
      <div>
        <div style={{ display: "flex", alignItems: "center", gap: 18 }}>
          <span style={{ width: 22, height: 22, borderRadius: 22, background: color }} />
          <span style={{ fontSize: compact ? 52 : 60, fontWeight: 700, letterSpacing: -1 }}>{c.code}</span>
        </div>
        <div style={{ fontSize: 28, color: p.muted, marginTop: 4 }}>{c.title} · {c.credits} credits{c.passFail ? " · Pass/Fail" : ""}</div>
      </div>
      <div style={{ ...panelStyle(p), ...(compact ? { padding: "14px 34px" } : {}), display: "flex", alignItems: "baseline", gap: 24 }}>
        <span style={{ fontSize: compact ? 100 : 120, fontWeight: 700, letterSpacing: -3, lineHeight: 1 }}>{pct(c.currentPercent)}</span>
        <span style={{ fontSize: compact ? 52 : 68, fontWeight: 700 }}>{c.letter ?? ""}</span>
        {c.letter && c.cutoffsEstimated && <Est p={p} size={26} />}
        <div style={{ marginLeft: "auto", alignSelf: "center" }}>
          <div style={{ fontSize: 20, color: p.muted, textAlign: "right", marginBottom: 2 }}>Running grade</div>
          <Sparkline c={c} color={color} p={p} W={compact ? 330 : 360} H={compact ? 70 : 90} />
        </div>
      </div>
      {tiles.length > 0 && (
        <div style={{ display: "flex", gap: 18 }}>
          {tiles.map((t) => (
            <div key={t.id} style={{ ...panelStyle(p), flex: 1, padding: compact ? "14px 22px" : "20px 24px", minWidth: 0 }}>
              <div style={{ fontSize: compact ? 19 : 21, color: p.muted, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{t.label}</div>
              <div style={{ fontSize: compact ? 38 : 46, fontWeight: 700, lineHeight: 1.15, marginTop: 2, whiteSpace: "nowrap", color: t.tone === "good" ? p.good : t.tone === "warn" ? p.warn : p.ink }}>{t.value}</div>
              {!compact && !mid && <div style={{ fontSize: 19, color: p.muted, marginTop: 2, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{t.sub}</div>}
            </div>
          ))}
        </div>
      )}
      <div style={{ ...panelStyle(p), flex: 1, minHeight: 0, display: "flex", flexDirection: "column", gap: compact ? 4 : 10, ...(compact ? { padding: "16px 34px" } : {}) }}>
        <div style={{ fontSize: 26, fontWeight: 600, color: p.muted, display: "flex" }}>
          <span style={{ flex: 1 }}>Category</span><span style={{ width: 110, textAlign: "right" }}>Weight</span><span style={{ width: 260 }} /><span style={{ width: 130, textAlign: "right" }}>You</span>
        </div>
        {c.categories.map((k) => (
          <div key={k.name} style={{ display: "flex", alignItems: "center", height: rowH, fontSize: compact ? 26 : 30 }}>
            <span style={{ flex: 1, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", paddingRight: 12 }}>{k.name}</span>
            <span style={{ width: 110, textAlign: "right", color: p.muted }}>{+k.weight.toFixed(2)}%</span>
            <span style={{ width: 260, display: "flex", paddingLeft: 28 }}>{k.percent != null && <Bar value={k.percent} color={color} p={p} />}</span>
            <span style={{ width: 130, textAlign: "right", fontWeight: 600 }}>{k.percent == null ? <span style={{ color: p.muted, fontWeight: 400 }}>—</span> : pct(k.percent, 1)}</span>
          </div>
        ))}
        <div style={{ marginTop: "auto", paddingTop: 12 }}>
          <ContribBar c={c} p={p} compact={compact} />
        </div>
      </div>
      <div style={{ display: "flex", gap: 22 }}>
        <div style={{ ...panelStyle(p), flex: 1 }}>
          <div style={{ fontSize: 24, color: p.muted }}>{n?.complete ? "Final result" : `Target ${target}`}</div>
          <div style={{ fontSize: compact ? 32 : 36, fontWeight: 700, color: tone, marginTop: 6, lineHeight: 1.2 }}>{head.text}</div>
          {n && !n.complete && n.floorPercent != null && (
            <div style={{ fontSize: 24, color: p.muted, marginTop: 8 }}>
              Range {pct(n.floorPercent, 1)} – {pct(n.ceilingPercent, 1)}
            </div>
          )}
        </div>
        {ca && (
          <div style={{ ...panelStyle(p), width: 370 }}>
            <div style={{ fontSize: 24, color: p.muted }}>Class average</div>
            <div style={{ fontSize: 56, fontWeight: 700, marginTop: 4, lineHeight: 1.1 }}>≈ {pct(ca.percent, 1)}</div>
            <div style={{ fontSize: 22, color: p.muted, marginTop: 6 }}>you {pct(ca.yoursOnSame, 1)} on the same items{coverageNote(ca) ? ` · ${coverageNote(ca)}` : ""}</div>
          </div>
        )}
      </div>
      {c.cutoffsEstimated && <div style={{ fontSize: 21, color: p.muted }}>Letter grade is an estimate: this course publishes no letter scale.</div>}
    </Frame>
  );
}

export function TermCard({ data }: { data: TermData }) {
  const p = palette(isDark());
  const anyEst = data.courses.some((c) => c.letter && c.cutoffsEstimated);
  const credits = gpaCourses(data.courses).reduce((s, c) => s + c.credits, 0);
  return (
    <Frame p={p} term={data.term}>
      <div style={{ ...panelStyle(p), display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <div>
          <div style={{ fontSize: 30, color: p.muted }}>GPA estimate · SFU 4.33 scale</div>
          <div style={{ fontSize: 160, fontWeight: 700, letterSpacing: -4, lineHeight: 1.05 }}>{data.gpa != null ? data.gpa.toFixed(2) : "—"}</div>
        </div>
        <div style={{ fontSize: 26, color: p.muted, textAlign: "right", lineHeight: 1.4 }}>{credits} credit{credits === 1 ? "" : "s"}<br />{data.courses.length} course{data.courses.length === 1 ? "" : "s"}</div>
      </div>
      <div style={{ ...panelStyle(p), flex: 1, minHeight: 0, display: "flex", flexDirection: "column", justifyContent: "space-between", padding: "22px 34px" }}>
        <div style={{ fontSize: 24, fontWeight: 600, color: p.muted, display: "flex" }}>
          <span style={{ flex: 1 }}>Course</span><span style={{ width: 190, textAlign: "right" }}>Grade</span><span style={{ width: 150, textAlign: "right" }}>Letter</span><span style={{ width: 180, textAlign: "right" }}>Class avg</span>
        </div>
        {data.courses.map((c) => {
          const color = seriesHex(c.slug, data.courses, p);
          const ca = c.classAverage;
          return (
            <div key={c.slug} style={{ display: "flex", alignItems: "center", gap: 0 }}>
              <div style={{ flex: 1, display: "flex", alignItems: "center", gap: 16, minWidth: 0 }}>
                <span style={{ width: 20, height: 20, borderRadius: 20, background: color, flexShrink: 0 }} />
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 36, fontWeight: 700 }}>{c.code}</div>
                  <div style={{ fontSize: 21, color: p.muted, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: 380 }}>{c.title}</div>
                </div>
              </div>
              <span style={{ width: 190, textAlign: "right", fontSize: 38, fontWeight: 600 }}>{pct(c.currentPercent)}</span>
              <span style={{ width: 150, textAlign: "right", fontSize: 38, fontWeight: 700 }}>{c.letter ?? "—"}{c.letter && c.cutoffsEstimated && <span style={{ fontSize: 20, color: p.muted, fontWeight: 600 }}>*</span>}</span>
              <span style={{ width: 180, textAlign: "right", fontSize: 32, color: ca ? p.ink : p.muted }}>{ca ? pct(ca.percent, 1) : "—"}</span>
            </div>
          );
        })}
      </div>
      <div style={{ fontSize: 21, color: p.muted, lineHeight: 1.4 }}>
        {anyEst && "* Letter is an estimate: the syllabus publishes no letter scale. "}
        Class avg is the class's grade under the syllabus weights, from assessments that publish a class mean; — means no class data.
      </div>
    </Frame>
  );
}

export function CgpaCard({ terms, currentTermId }: { terms: TermData[]; currentTermId: string }) {
  const p = palette(isDark());
  const summary = computeCgpa(terms, currentTermId);
  const latest = summary.terms.find((t) => t.termId === currentTermId) ?? summary.terms[summary.terms.length - 1] ?? null;
  const roll = latest?.honourRoll;
  const rollColor = !roll ? p.muted : roll.tier === "presidents" || roll.tier === "deans" ? p.good : roll.tier === "below" ? p.crit : p.muted;
  const singleTerm = terms.length === 1 ? terms[0] : null;
  const shownTerms = summary.terms.slice(-8);
  const hiddenTerms = summary.terms.length - shownTerms.length;
  const compactTerms = shownTerms.length > 5;
  const totalCourses = summary.terms.reduce((s, t) => s + t.courseCount, 0);

  return (
    <Frame p={p} term="Cumulative GPA">
      <div style={{ ...panelStyle(p), display: "flex", alignItems: "center", justifyContent: "space-between", gap: 24 }}>
        <div>
          <div style={{ fontSize: 30, color: p.muted }}>Cumulative GPA · SFU 4.33 scale</div>
          <div style={{ fontSize: 160, fontWeight: 700, letterSpacing: -4, lineHeight: 1.05 }}>{summary.cgpa != null ? summary.cgpa.toFixed(2) : "—"}</div>
        </div>
        <div style={{ textAlign: "right", lineHeight: 1.45 }}>
          <div style={{ fontSize: 26, color: p.muted }}>
            {summary.totalGradedCredits} graded credit{summary.totalGradedCredits === 1 ? "" : "s"}
            <br />
            {summary.terms.length} term{summary.terms.length === 1 ? "" : "s"} · {totalCourses} course{totalCourses === 1 ? "" : "s"}
          </div>
          {roll && roll.tier !== "incomplete" && (
            <div style={{ marginTop: 12, display: "inline-block", fontSize: 22, fontWeight: 600, color: rollColor, border: `2px solid ${p.border}`, borderRadius: 14, padding: "4px 14px" }}>
              {roll.label}
            </div>
          )}
        </div>
      </div>

      {singleTerm ? (
        <div style={{ ...panelStyle(p), flex: 1, minHeight: 0, display: "flex", flexDirection: "column", justifyContent: "space-between", padding: "22px 34px" }}>
          <div style={{ fontSize: 24, fontWeight: 600, color: p.muted, display: "flex" }}>
            <span style={{ flex: 1 }}>{singleTerm.term}</span>
            <span style={{ width: 170, textAlign: "right" }}>Grade</span>
            <span style={{ width: 130, textAlign: "right" }}>Letter</span>
            <span style={{ width: 130, textAlign: "right" }}>Credits</span>
            <span style={{ width: 130, textAlign: "right" }}>Points</span>
          </div>
          {singleTerm.courses.map((c) => {
            const color = seriesHex(c.slug, singleTerm.courses, p);
            return (
              <div key={c.slug} style={{ display: "flex", alignItems: "center" }}>
                <div style={{ flex: 1, display: "flex", alignItems: "center", gap: 16, minWidth: 0 }}>
                  <span style={{ width: 20, height: 20, borderRadius: 20, background: color, flexShrink: 0 }} />
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 34, fontWeight: 700 }}>{c.code}</div>
                    <div style={{ fontSize: 20, color: p.muted, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: 320 }}>{c.title}</div>
                  </div>
                </div>
                <span style={{ width: 170, textAlign: "right", fontSize: 34, fontWeight: 600 }}>{pct(c.currentPercent)}</span>
                <span style={{ width: 130, textAlign: "right", fontSize: 34, fontWeight: 700 }}>{c.letter ?? "—"}{c.letter && c.cutoffsEstimated && <span style={{ fontSize: 20, color: p.muted, fontWeight: 600 }}>*</span>}</span>
                <span style={{ width: 130, textAlign: "right", fontSize: 30, color: p.muted }}>{c.credits}</span>
                <span style={{ width: 130, textAlign: "right", fontSize: 30, color: p.ink }}>{c.passFail ? "P/F" : c.gpaPoints != null ? c.gpaPoints.toFixed(2) : "—"}</span>
              </div>
            );
          })}
        </div>
      ) : (
        <div style={{ ...panelStyle(p), flex: 1, minHeight: 0, display: "flex", flexDirection: "column", justifyContent: "space-between", padding: "22px 34px" }}>
          <div style={{ fontSize: 24, fontWeight: 600, color: p.muted, display: "flex" }}>
            <span style={{ flex: 1 }}>Term</span>
            <span style={{ width: 130, textAlign: "right" }}>Credits</span>
            <span style={{ width: 170, textAlign: "right" }}>Term GPA</span>
            <span style={{ width: 180, textAlign: "right" }}>CGPA</span>
          </div>
          {shownTerms.map((t, i) => (
            <div key={t.termId} style={{ display: "flex", alignItems: "center" }}>
              <div style={{ flex: 1, display: "flex", alignItems: "center", gap: 14, minWidth: 0 }}>
                <span style={{ width: 18, height: 18, borderRadius: 18, background: p.series[i % 8], flexShrink: 0 }} />
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: compactTerms ? 30 : 36, fontWeight: 700 }}>{t.label}</div>
                  <div style={{ fontSize: compactTerms ? 18 : 21, color: p.muted }}>{t.courseCount} course{t.courseCount === 1 ? "" : "s"} · {t.honourRoll.label}</div>
                </div>
              </div>
              <span style={{ width: 130, textAlign: "right", fontSize: compactTerms ? 28 : 32, color: p.muted }}>{t.gradedCredits}</span>
              <span style={{ width: 170, textAlign: "right", fontSize: compactTerms ? 32 : 38, fontWeight: 700 }}>{t.gpa != null ? t.gpa.toFixed(2) : "—"}</span>
              <span style={{ width: 180, textAlign: "right", fontSize: compactTerms ? 30 : 34, fontWeight: 600, color: p.muted }}>{t.runningCgpa != null ? t.runningCgpa.toFixed(2) : "—"}</span>
            </div>
          ))}
          {hiddenTerms > 0 && (
            <div style={{ fontSize: 20, color: p.muted }}>+ {hiddenTerms} earlier term{hiddenTerms === 1 ? "" : "s"} included in the cumulative total</div>
          )}
        </div>
      )}

      <div style={{ fontSize: 21, color: p.muted, lineHeight: 1.4 }}>
        {summary.anyEstimated && "* Some letters are estimates: the syllabus publishes no letter scale. "}
        SFU Honour Roll requires ≥ 3.50 (Dean&apos;s) or ≥ 4.00 (President&apos;s) over at least 12 graded credits in a term.
      </div>
    </Frame>
  );
}
