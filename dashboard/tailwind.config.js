/** @type {import('tailwindcss').Config} */
export default {
  // Relative to this file, so it works from any folder and with Windows paths.
  content: { relative: true, files: ["./index.html", "./src/**/*.{ts,tsx}"] },
  theme: {
    extend: {
      fontFamily: { sans: ["Geist", "system-ui", "-apple-system", "Segoe UI", "sans-serif"], mono: ["Geist Mono", "ui-monospace", "Menlo", "monospace"] },
      colors: {
        page: "var(--page)",
        surface: "var(--surface)",
        ink: "var(--ink)",
        muted: "var(--muted)",
        hair: "var(--hair)",
        grid: "var(--grid)",
        good: "var(--good-text)",
        warn: "var(--warn-text)",
        crit: "var(--crit-text)",
      },
    },
  },
  plugins: [],
};
