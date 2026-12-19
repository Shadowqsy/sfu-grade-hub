import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { TermData } from "./types";
import { buildSpotlightSlides, type SpotlightSlide } from "./spotlight";

const INTERVAL_MS = 6000;
const EXIT_MS = 380;

function SlideBody({ s, className }: { s: SpotlightSlide; className: string }) {
  const valTone = s.tone === "good" ? "text-good" : s.tone === "warn" ? "text-warn" : "";
  // Blur links that show a figure ("90%", "2 courses"), not course codes ("DEMO 100").
  const secretLink = s.secret && s.link != null && /%|^\d/.test(s.link.text);
  return (
    <div className={className}>
      <div className={`font-num text-5xl font-semibold leading-none ${valTone} ${s.secret ? "grade-val" : ""}`}>
        {s.value}
      </div>
      <div className="spotlight-sub mt-2 text-sm">
        {s.link && (
          <>
            <Link to={s.link.to} className={`link font-medium ${secretLink ? "grade-val" : ""}`}>{s.link.text}</Link>{" "}
          </>
        )}
        <span className={`text-muted ${s.secret ? "grade-val" : ""}`}>{s.detail}</span>
      </div>
    </div>
  );
}

export function SpotlightCard({ data }: { data: TermData }) {
  const slides = useMemo(() => buildSpotlightSlides(data), [data]);
  const [idx, setIdx] = useState(0);
  const [leaving, setLeaving] = useState<{ slide: SpotlightSlide; dir: 1 | -1; seq: number } | null>(null);
  const [dir, setDir] = useState<1 | -1>(1);
  const [seq, setSeq] = useState(0);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;
  const [reduced, setReduced] = useState(() =>
    typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  const exitTimer = useRef<number | undefined>(undefined);
  const idxRef = useRef(idx);
  idxRef.current = idx;

  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReduced(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => () => window.clearTimeout(exitTimer.current), []);

  useEffect(() => {
    window.clearTimeout(exitTimer.current);
    setIdx(0);
    setLeaving(null);
  }, [data.termId]);

  useEffect(() => {
    if (idx >= slides.length) setIdx(0);
  }, [idx, slides.length]);

  const goTo = (nextIdx: number, moveDir: 1 | -1) => {
    if (slides.length <= 1) return;
    const curIdx = idxRef.current % slides.length;
    const target = ((nextIdx % slides.length) + slides.length) % slides.length;
    if (target === curIdx) return;
    const nextSeq = seq + 1;
    if (!reduced) {
      setLeaving({ slide: slides[curIdx], dir: moveDir, seq: nextSeq });
      window.clearTimeout(exitTimer.current);
      exitTimer.current = window.setTimeout(() => setLeaving(null), EXIT_MS);
    }
    setDir(moveDir);
    setSeq(nextSeq);
    setIdx(target);
  };

  useEffect(() => {
    if (slides.length <= 1 || paused || reduced) return;
    const t = window.setInterval(() => {
      const curIdx = idxRef.current % slides.length;
      const target = (curIdx + 1) % slides.length;
      setSeq((prev) => {
        const nextSeq = prev + 1;
        setLeaving({ slide: slides[curIdx], dir: 1, seq: nextSeq });
        window.clearTimeout(exitTimer.current);
        exitTimer.current = window.setTimeout(() => setLeaving(null), EXIT_MS);
        return nextSeq;
      });
      setDir(1);
      setIdx(target);
    }, INTERVAL_MS);
    return () => window.clearInterval(t);
  }, [slides, paused, reduced]);

  if (slides.length === 0) {
    return (
      <section className="card col-span-12 p-6 sm:col-span-6 lg:col-span-5">
        <div className="text-sm text-muted">Highlights</div>
        <div className="mt-2 text-sm text-muted">Stats will appear here once marks are posted.</div>
      </section>
    );
  }

  const curIdx = idx % slides.length;
  const s = slides[curIdx];

  return (
    <section
      className="card spotlight-card col-span-12 flex flex-col justify-between overflow-hidden p-6 sm:col-span-6 lg:col-span-5"
      aria-label="Term highlights"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false); }}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") { e.preventDefault(); goTo(curIdx - 1, -1); }
        else if (e.key === "ArrowRight") { e.preventDefault(); goTo(curIdx + 1, 1); }
      }}
    >
      {seq > 0 && !reduced && <span key={`sheen-${seq}`} aria-hidden className="spotlight-sheen" />}
      <div>
        <div className="flex items-center justify-between gap-2">
          <div key={`lbl-${s.id}-${seq}`} className={`text-sm text-muted ${seq > 0 ? "spotlight-label-in" : ""}`}>{s.label}</div>
          {slides.length > 1 && (
            <div className="flex items-center gap-1">
              <div className="mr-1 flex items-center gap-1" role="tablist" aria-label="Choose highlight">
                {slides.map((item, i) => (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={i === curIdx}
                    aria-label={item.label}
                    onClick={() => goTo(i, i >= curIdx ? 1 : -1)}
                    className={`h-1.5 rounded-full transition-all duration-300 ${i === curIdx ? "w-4 bg-[var(--accent)]" : "w-1.5 bg-[var(--axis)] hover:bg-[var(--muted)]"}`}
                  />
                ))}
              </div>
              <button
                type="button"
                onClick={() => goTo(curIdx - 1, -1)}
                aria-label="Previous highlight"
                className="inline-flex h-6 w-6 items-center justify-center rounded-lg text-muted transition-colors hover:bg-[var(--accent-soft)] hover:text-ink"
              >
                <ChevronLeft size={14} aria-hidden />
              </button>
              <button
                type="button"
                onClick={() => goTo(curIdx + 1, 1)}
                aria-label="Next highlight"
                className="inline-flex h-6 w-6 items-center justify-center rounded-lg text-muted transition-colors hover:bg-[var(--accent-soft)] hover:text-ink"
              >
                <ChevronRight size={14} aria-hidden />
              </button>
            </div>
          )}
        </div>

        <div className="spotlight-stage relative mt-1.5 min-h-[82px]">
          {leaving && (
            <SlideBody
              key={`out-${leaving.slide.id}-${leaving.seq}`}
              s={leaving.slide}
              className={`pointer-events-none absolute inset-0 ${leaving.dir === 1 ? "spotlight-out-up" : "spotlight-out-down"}`}
            />
          )}
          <SlideBody
            key={`in-${s.id}-${seq}`}
            s={s}
            className={seq > 0 ? (dir === 1 ? "spotlight-in-up" : "spotlight-in-down") : ""}
          />
        </div>
      </div>

      {slides.length > 1 && !reduced && (
        <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-transparent">
          <div
            key={`bar-${s.id}-${seq}`}
            className="spotlight-bar h-full bg-[var(--accent)] opacity-55"
            style={{ animationDuration: `${INTERVAL_MS}ms`, animationPlayState: paused ? "paused" : "running" }}
          />
        </div>
      )}
    </section>
  );
}

