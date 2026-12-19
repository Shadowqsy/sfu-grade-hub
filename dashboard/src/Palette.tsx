import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Award, CalendarClock, Eye, EyeOff, FileText, GraduationCap, House, ImageDown, LogIn, Moon, PenLine, Power, RefreshCw, Settings2, SlidersHorizontal, type LucideIcon } from "lucide-react";
import type { TermData } from "./types";
import { assessmentPercent, courseColor, displayTitle, modKey, pct, shortDate, storage, useData, webUrl } from "./lib";
import { CgpaCard, CourseCard, TermCard, useShare } from "./share";
import { DEFAULT_TARGET } from "./need";
import { cycleTheme } from "./ui";

interface Item { id: string; label: string; hint?: string; icon?: LucideIcon; color?: string; /** hint shows a grade, so privacy mode blurs it */ grade?: boolean; run: () => void }

const MAX_HITS = 8;

interface Hit { id: string; code: string; slug: string; title: string; text: string; hint: string; grade?: boolean; date: number | null; icon: LucideIcon; url?: string | null }

/** Exams, deadlines and assessments matching every token: whole-word matches, then soonest upcoming, then most recent. */
function searchTerm(data: TermData, toks: string[]): Hit[] {
  const day = (s: string | null) => (s ? Date.parse(`${s}T23:59:59`) : null);
  const assessments: Hit[] = data.courses.flatMap((c) => c.assessments.map((a, i) => {
    const p = a.excused || a.score == null ? null : assessmentPercent(a);
    return {
      id: `assessment:${c.slug}:${i}`, code: c.code, slug: c.slug, title: displayTitle(a), text: `${c.code} ${displayTitle(a)} ${a.title} ${a.category ?? ""}`,
      hint: [a.excused ? "excused" : p != null ? pct(p, 1) : "not graded yet", a.dropped && "dropped", a.date && shortDate(a.date)].filter(Boolean).join(" · "), grade: p != null, date: day(a.date), icon: FileText,
    };
  }));
  const exams: Hit[] = data.courses.flatMap((c) => c.exams.map((e, i) => ({
    id: `exam:${c.slug}:${i}`, code: c.code, slug: c.slug, title: e.title, text: `${c.code} ${e.title} exam`, hint: `exam · ${shortDate(e.date)}`, date: day(e.date), icon: PenLine,
  })));
  const deadlines: Hit[] = data.deadlines.map((d) => ({
    id: `deadline:${d.id}`, code: d.courseCode, slug: d.courseSlug, title: displayTitle(d), text: `${d.courseCode} ${displayTitle(d)} ${d.title} ${d.category}`,
    hint: d.dueAt ? `due ${d.dueDisplay}` : d.dueDisplay, date: d.dueAt ? Date.parse(d.dueAt) : null, icon: CalendarClock, url: d.url,
  }));

  // The same item is often an assessment, an exam and a deadline: keep the most informative one.
  const seen = new Set<string>();
  const now = Date.now();
  return [...assessments.filter((a) => a.grade), ...exams, ...deadlines, ...assessments.filter((a) => !a.grade)]
    .filter((h) => {
      const text = h.text.toLowerCase();
      if (!toks.every((t) => text.includes(t))) return false;
      const key = `${h.slug}|${h.title.toLowerCase()}`;
      return !seen.has(key) && !!seen.add(key);
    })
    .map((h) => {
      const words = new Set(h.text.toLowerCase().split(/[^\p{L}\p{N}]+/u));
      const when = h.date == null || Number.isNaN(h.date) ? 2 : h.date >= now ? 0 : 1;
      return { h, partial: toks.every((t) => words.has(t)) ? 0 : 1, when, gap: when === 2 ? 0 : Math.abs(h.date! - now) };
    })
    .sort((a, b) => a.partial - b.partial || a.when - b.when || a.gap - b.gap)
    .slice(0, MAX_HITS)
    .map(({ h }) => h);
}

interface Props { open: boolean; onClose: () => void; onSync: () => void; onConnect: () => void; onStop: () => void; privacy?: boolean; onTogglePrivacy?: () => void }

export function Palette({ open, onClose, onSync, onConnect, onStop, privacy = false, onTogglePrivacy }: Props) {
  const { index, data, allTerms } = useData();
  const nav = useNavigate();
  const loc = useLocation();
  const { copy } = useShare();
  const [q, setQ] = useState("");
  const [idx, setIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { if (open) { setQ(""); setIdx(0); setTimeout(() => inputRef.current?.focus(), 0); } }, [open]);

  const items: Item[] = useMemo(() => {
    const act = (f: () => void) => () => { onClose(); f(); };
    const connect: Item = { id: "connect", label: "Connect SFU (sign in or token)", hint: "action", icon: LogIn, run: act(onConnect) };
    const sync: Item = { id: "sync", label: "Sync grades now", hint: "action", icon: RefreshCw, run: act(onSync) };
    const theme: Item = { id: "theme", label: "Toggle theme (auto / light / dark)", hint: "action", icon: Moon, run: act(cycleTheme) };
    const stop: Item = { id: "stop", label: "Stop server", hint: "action", icon: Power, run: act(onStop) };
    if (!data) return [connect, sync, theme, stop];
    const go = (to: string) => () => { nav(to); onClose(); };
    const slug = /^\/course\/([^/]+)/.exec(loc.pathname)?.[1];
    const cur = data.courses.find((c) => c.slug === slug);
    const list: Item[] = [
      { id: "home", label: "Go to Home", hint: "screen", icon: House, run: go("/") },
      { id: "term", label: "Go to Term and GPA", hint: "screen", icon: GraduationCap, run: go("/term") },
      { id: "cgpa", label: "Go to Cumulative GPA & Honour Roll", hint: "screen", icon: Award, run: go("/cgpa") },
      { id: "simulate", label: "Open What-If Simulator", hint: "screen", icon: SlidersHorizontal, run: go("/simulate") },
      sync,
      ...(cur ? [{ id: "course-settings", label: `Edit ${cur.code} settings`, hint: "action", icon: Settings2, run: () => { onClose(); window.dispatchEvent(new Event("cs:open-course-settings")); } }] : []),
      ...data.courses.map((c) => ({ id: c.slug, label: `${c.code}  ${c.title}`, hint: c.currentPercent != null ? `${pct(c.currentPercent)} ${c.letter ?? ""}`.trim() : "not graded yet", grade: c.currentPercent != null, color: courseColor(c.slug, data.courses), run: go(`/course/${c.slug}`) })),
      theme,
      ...(onTogglePrivacy ? [{ id: "privacy", label: "Toggle privacy mode (hide grades)", hint: `${modKey()}.`, icon: privacy ? EyeOff : Eye, run: () => { onTogglePrivacy(); onClose(); } }] : []),
      cur
        ? { id: "share", label: `Copy ${cur.code} share card as image`, hint: "action", icon: ImageDown, run: () => { onClose(); copy(<CourseCard c={cur} data={data} target={storage.get(`cs:target:${cur.slug}`) ?? DEFAULT_TARGET} />, `${cur.slug}-grades.png`); } }
        : loc.pathname === "/cgpa"
          ? { id: "share", label: "Copy CGPA share card as image", hint: "action", icon: ImageDown, run: () => { onClose(); copy(<CgpaCard terms={allTerms.length ? allTerms : [data]} currentTermId={index?.current ?? data.termId} />, "cumulative-gpa.png"); } }
          : { id: "share", label: "Copy term share card as image", hint: "action", icon: ImageDown, run: () => { onClose(); copy(<TermCard data={data} />, `${data.termId}-grades.png`); } },
      connect,
      stop,
    ];
    return list;
  }, [index, data, allTerms, loc.pathname, nav, onClose, onSync, onConnect, onStop, copy, privacy, onTogglePrivacy]);

  const shown = useMemo(() => {
    const toks = q.toLowerCase().split(/\s+/).filter(Boolean);
    const matched = items.filter((i) => {
      const hay = (privacy && i.grade ? i.label : `${i.label} ${i.hint ?? ""}`).toLowerCase();
      return toks.every((t) => hay.includes(t));
    });
    if (!data || toks.length === 0) return matched;
    return [...matched, ...searchTerm(data, toks).map((h): Item => ({
      id: h.id, label: `${h.code} · ${h.title}`, hint: h.hint, icon: h.icon, grade: h.grade,
      run: () => {
        onClose();
        const url = webUrl(h.url);
        if (url) window.open(url, "_blank", "noopener,noreferrer");
        else nav(`/course/${h.slug}`);
      },
    }))];
  }, [items, q, data, nav, onClose, privacy]);

  useEffect(() => setIdx(0), [q]);

  // Escape closes only the palette, wherever focus is. Capture phase: modals underneath registered their window
  // listeners earlier, so a bubble listener here would run after they had already closed.
  useEffect(() => {
    if (!open) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onEsc, true);
    return () => window.removeEventListener("keydown", onEsc, true);
  }, [open, onClose]);

  if (!open) return null;

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setIdx((i) => Math.max(0, Math.min(shown.length - 1, i + 1))); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setIdx((i) => Math.max(0, i - 1)); }
    else if (e.key === "Enter") { e.preventDefault(); shown[idx]?.run(); }
  };

  return (
    <div className="palette-overlay" style={{ zIndex: 90 }} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Command palette" onKeyDown={onKey}>
        <input ref={inputRef} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Jump to a course or screen, or run an action…"
          aria-label="Search" className="w-full border-b border-hair bg-transparent px-4 py-3.5 text-[15px] outline-none placeholder:text-muted" />
        <div role="listbox" className="overflow-y-auto p-2">
          {shown.length === 0 && <p className="px-3 py-6 text-center text-sm text-muted">Nothing matches “{q}”.</p>}
          {shown.map((it, i) => {
            const Icon = it.icon;
            return (
              <button key={it.id} type="button" role="option" aria-selected={i === idx} className="palette-item" onMouseEnter={() => setIdx(i)} onClick={it.run}>
                {Icon ? <Icon size={16} aria-hidden className="text-muted" /> : <span aria-hidden className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: it.color }} />}
                <span className="flex-1 truncate">{it.label}</span>
                {it.hint && <span className={`text-xs text-muted tnum ${it.grade ? "grade-val" : ""}`}>{it.hint}</span>}
              </button>
            );
          })}
        </div>
        <div className="flex items-center gap-3 border-t border-hair px-4 py-2 text-xs text-muted"><span><span className="kbd">↑↓</span> move</span><span><span className="kbd">↵</span> select</span><span><span className="kbd">esc</span> close</span></div>
      </div>
    </div>
  );
}
