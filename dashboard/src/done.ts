// Deadlines the student has checked off (for items Canvas cannot track).
// The local server keeps them on disk. localStorage is an instant cache, and the only store when the server is away.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

const EVENT = "cs:done";
const API = "/api/done-deadlines";
const keyFor = (termId: string) => `cs:done:${termId}`;

/** Ids that localStorage refused (full or disabled), so a later toggle still starts from the full list. */
const unsaved = new Map<string, string[]>();

function read(termId: string): string[] {
  const kept = unsaved.get(termId);
  if (kept) return kept;
  try {
    const raw = localStorage.getItem(keyFor(termId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function write(termId: string, ids: string[]) {
  try {
    if (ids.length === 0) localStorage.removeItem(keyFor(termId));
    else localStorage.setItem(keyFor(termId), JSON.stringify(ids));
    unsaved.delete(termId);
  } catch {
    unsaved.set(termId, ids);
  }
  window.dispatchEvent(new CustomEvent(EVENT, { detail: termId }));
}

/** Saves run one at a time, so quick toggles reach the disk in the order they were made. */
let saves: Promise<void> = Promise.resolve();

function save(termId: string, ids: string[]) {
  const body = JSON.stringify({ termId, ids });
  saves = saves.then(async () => {
    try {
      await fetch(API, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        keepalive: body.length < 20_000, // finish even if the page closes; browsers cap these at 64 KB
        signal: AbortSignal.timeout(10_000),
      });
    } catch { /* no local server: localStorage still has it */ }
  });
}

export function useDoneDeadlines(termId: string) {
  const [state, setState] = useState(() => ({ termId, ids: read(termId) }));
  const ids = state.termId === termId ? state.ids : read(termId);
  // Goes up on every load and every change, so a slow load never overwrites a newer change
  const version = useRef(0);

  useEffect(() => {
    setState({ termId, ids: read(termId) });
    const sync = (e: Event) => {
      if (e instanceof StorageEvent ? e.key === keyFor(termId) : (e as CustomEvent<string>).detail === termId) {
        version.current++;
        setState({ termId, ids: read(termId) });
      }
    };
    window.addEventListener(EVENT, sync);
    window.addEventListener("storage", sync);

    const ctrl = new AbortController();
    const mine = ++version.current;
    const load = async () => {
      try {
        await saves; // a save still on its way would make this load stale
        if (ctrl.signal.aborted || version.current !== mine) return;
        const res = await fetch(`${API}?termId=${encodeURIComponent(termId)}`, { cache: "no-store", signal: ctrl.signal });
        if (res.status !== 200) return;
        const data = await res.json() as { ids?: unknown; exists?: unknown } | null;
        if (ctrl.signal.aborted || version.current !== mine || !Array.isArray(data?.ids)) return;
        if (data.exists === true) {
          const saved = data.ids.filter((x): x is string => typeof x === "string");
          setState({ termId, ids: saved });
          write(termId, saved);
        } else if (data.exists === false) {
          const local = read(termId);
          if (local.length > 0) save(termId, local); // first run with the disk store: move this browser's check-offs there
        }
      } catch { /* aborted, or no local server: keep what localStorage has */ }
    };
    void load();

    return () => {
      ctrl.abort();
      window.removeEventListener(EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, [termId]);

  const doneIds = useMemo(() => new Set(ids), [ids]);
  const isDone = useCallback((id: string) => doneIds.has(id), [doneIds]);
  const change = useCallback((next: string[]) => {
    version.current++;
    setState({ termId, ids: next });
    write(termId, next);
    save(termId, next);
  }, [termId]);
  const toggle = useCallback((id: string) => {
    const cur = read(termId);
    change(cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]);
  }, [termId, change]);
  const clear = useCallback(() => change([]), [change]);

  return { doneIds, isDone, toggle, clear };
}
