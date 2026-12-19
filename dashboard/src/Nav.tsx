import { NavLink } from "react-router-dom";
import { Award, GraduationCap, House, Search, SlidersHorizontal } from "lucide-react";
import { courseColor, modKey, useData } from "./lib";
import { cycleTheme, themeIcon, useTheme } from "./ui";

const LIGHT_TEXT_SLOTS = [0, 5, 6]; // blue, green, violet carry white initials; the rest near-black

const PAGES = [
  { to: "/", label: "Home", tip: "Home", Icon: House },
  { to: "/term", label: "Term", tip: "Term and GPA", Icon: GraduationCap },
  { to: "/cgpa", label: "Cumulative GPA", tip: "Cumulative GPA & Honour Roll", Icon: Award },
  { to: "/simulate", label: "What-if simulator", tip: "What-if simulator", Icon: SlidersHorizontal },
];

/** Site navigation. Desktop: floating glass rail. Narrow: floating bottom pill. */
export function Nav({ onPalette }: { onPalette: () => void }) {
  const { data, status } = useData();
  const theme = useTheme();
  const ThemeIcon = themeIcon(theme);
  const courses = data?.courses ?? [];
  const sorted = [...courses].map((c) => c.slug).sort();
  // Nothing to visit until the first sync, so only Home, search and theme stay.
  const pages = status === "empty" ? PAGES.slice(0, 1) : PAGES;
  const links = pages.map(({ to, label, tip, Icon }) => (
    <NavLink key={to} to={to} end={to === "/"} className="rail-btn" data-tip={tip} aria-label={label}><Icon size={18} aria-hidden /></NavLink>
  ));
  const tools = (
    <>
      <button type="button" className="rail-btn" onClick={onPalette} data-tip={`Search and actions  ${modKey()}K`} aria-label="Open command palette">
        <Search size={18} aria-hidden />
      </button>
      <button type="button" className="rail-btn" onClick={cycleTheme} data-tip={`Theme: ${theme}`} aria-label={`Theme: ${theme}. Click to change.`}>
        <ThemeIcon size={18} aria-hidden />
      </button>
    </>
  );
  return (
    <>
      <nav className="rail" aria-label="Main">
        <NavLink to="/" aria-label="SFU Grade Hub home" className="mb-2 flex h-10 w-10 items-center justify-center rounded-2xl text-sm font-bold tracking-tight"
          style={{ background: "linear-gradient(135deg, var(--accent-fill), #8f0a2c)", color: "var(--on-accent)" }}>GH</NavLink>
        {links}
        {courses.length > 0 && <div className="my-1 h-px w-8" style={{ background: "var(--hair)" }} />}
        {courses.map((c) => {
          const light = LIGHT_TEXT_SLOTS.includes(sorted.indexOf(c.slug) % 8);
          return (
            <NavLink key={c.slug} to={`/course/${c.slug}`} className="rail-btn" data-tip={`${c.code} · ${c.title}`} aria-label={c.code}>
              <span className="rail-dot" style={{ background: courseColor(c.slug, courses), color: light ? "#fff" : "#0b0b0b" }}>{c.code.replace(/\s+/g, "").slice(0, 2)}</span>
            </NavLink>
          );
        })}
        <div className="flex-1" />
        {tools}
      </nav>
      <nav className="pill" aria-label="Main">{links}{tools}</nav>
    </>
  );
}
