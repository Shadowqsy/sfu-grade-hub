import { useCallback, useEffect, useRef, useState } from "react";
import { Route, Routes, useLocation } from "react-router-dom";
import { CircleAlert, Power } from "lucide-react";
import { storage, useData } from "./lib";
import { Nav } from "./Nav";
import { ConnectDialog, Onboarding } from "./Onboarding";
import { Palette } from "./Palette";
import { StatusStrip } from "./StatusStrip";
import { SyncModal, type SyncRequest } from "./SyncModal";
import { ApiUnavailableError, shutdownServer, syncApi, type SyncMode } from "./syncTypes";
import { Home } from "./pages/Home";
import { CoursePage } from "./pages/Course";
import { SimulatePage } from "./pages/Simulate";
import { ChunkErrorBoundary, deferred } from "./ui";

const TermPage = deferred(() => import("./pages/Term").then((m) => ({ default: m.TermPage })));
const CgpaPage = deferred(() => import("./pages/Cgpa").then((m) => ({ default: m.CgpaPage })));

const PRIVACY_KEY = "cs:privacy";

function Stopped() {
  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <section className="card max-w-md p-8 text-center" role="status">
        <Power size={28} aria-hidden className="mx-auto text-muted" />
        <h1 className="mt-4 text-xl font-semibold">SFU Grade Hub stopped — you can close this tab.</h1>
        <p className="mt-2 text-sm text-muted">Your marks and settings are saved on this computer. Open the launcher again whenever you want to come back.</p>
      </section>
    </main>
  );
}

function LoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <section className="card mb-4 flex flex-wrap items-center gap-3 p-4 text-sm" role="alert">
      <CircleAlert size={16} aria-hidden className="shrink-0 text-crit" />
      <p className="min-w-0 flex-1"><span className="font-medium">Your data could not be loaded.</span> <span className="text-muted">{message}</span></p>
      <button type="button" className="btn" onClick={onRetry}>Retry</button>
    </section>
  );
}

export function App() {
  const { status, index, data, allTerms, reload, error } = useData();
  const [palette, setPalette] = useState(false);
  const [syncOpen, setSyncOpen] = useState(false);
  const [syncRequest, setSyncRequest] = useState<SyncRequest | null>(null);
  const [connectOpen, setConnectOpen] = useState(false);
  const [syncRunning, setSyncRunning] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const [privacy, setPrivacy] = useState(() => storage.get(PRIVACY_KEY) === "1");
  const requestId = useRef(0);
  const { pathname, search } = useLocation();
  const togglePrivacy = useCallback(() => setPrivacy((p) => !p), []);
  const closePalette = useCallback(() => setPalette(false), []);
  const closeSync = useCallback(() => setSyncOpen(false), []);
  const openSync = useCallback(() => { setSyncRequest(null); setSyncOpen(true); }, []);
  const closeConnect = useCallback(() => setConnectOpen(false), []);
  /** Opens the sync screen and starts that mode at once. */
  const runSync = useCallback((mode: SyncMode) => {
    setConnectOpen(false);
    setSyncRequest({ id: ++requestId.current, mode });
    setSyncOpen(true);
  }, []);
  const startLogin = useCallback(() => runSync("login"), [runSync]);
  const startFull = useCallback(() => runSync("full"), [runSync]);
  // While there is no data the welcome screen already is the connect panel.
  const openConnect = useCallback(() => { setSyncOpen(false); if (status !== "empty") setConnectOpen(true); }, [status]);

  const stopServer = useCallback(async () => {
    setStopError(null);
    try {
      // Asks the server, because a sync may have been started in another tab.
      const { running } = await syncApi.status();
      if (running && !window.confirm("A sync is running. Stop SFU Grade Hub anyway? The sync will be cancelled.")) return;
      await shutdownServer();
      setStopped(true);
    } catch (e) {
      // No answer means the server is already gone.
      if (e instanceof ApiUnavailableError) setStopped(true);
      else setStopError((e as Error).message || "The server could not be stopped.");
    }
  }, []);

  useEffect(() => {
    storage.set(PRIVACY_KEY, privacy ? "1" : "0");
    document.body.dataset.privacy = privacy ? "1" : "0";
  }, [privacy]);

  useEffect(() => {
    // /simulate?course=… scrolls to that course's card itself
    if (pathname === "/simulate" && new URLSearchParams(search).has("course")) return;
    window.scrollTo(0, 0);
    // only a new page resets the scroll, not a query change on the same page
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setPalette((o) => !o); }
      else if ((e.metaKey || e.ctrlKey) && e.key === ".") { e.preventDefault(); if (!e.repeat) togglePrivacy(); }
    };
    // cursor-following sheen on cards, coalesced to one layout read + style write per frame
    let raf = 0;
    let pending: { el: HTMLElement; x: number; y: number } | null = null;
    const flush = () => {
      raf = 0;
      if (!pending) return;
      const { el, x, y } = pending;
      pending = null;
      if (!el.isConnected) return;
      const r = el.getBoundingClientRect();
      el.style.setProperty("--mx", `${x - r.left}px`);
      el.style.setProperty("--my", `${y - r.top}px`);
    };
    const move = (e: PointerEvent) => {
      const el = (e.target as HTMLElement | null)?.closest?.(".card") as HTMLElement | null;
      if (!el) return;
      pending = { el, x: e.clientX, y: e.clientY };
      if (!raf) raf = requestAnimationFrame(flush);
    };
    window.addEventListener("keydown", key);
    document.addEventListener("pointermove", move, { passive: true });
    return () => {
      window.removeEventListener("keydown", key);
      document.removeEventListener("pointermove", move);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [togglePrivacy]);

  if (stopped) return <Stopped />;

  return (
    <div className="min-h-screen">
      <Nav onPalette={() => setPalette(true)} />
      <SyncModal open={syncOpen} onClose={closeSync} onSynced={reload} onRunningChange={setSyncRunning} onConnect={openConnect} request={syncRequest} courses={data?.courses ?? []} />
      <ConnectDialog open={connectOpen} onClose={closeConnect} onStartLogin={startLogin} onStartFull={startFull} />
      <Palette open={palette} onClose={closePalette} onSync={openSync} onConnect={openConnect} onStop={stopServer} privacy={privacy} onTogglePrivacy={togglePrivacy} />
      <div className="px-4 pb-28 pt-5 sm:px-6 md:pb-10 md:pl-[104px]">
        <main className="mx-auto max-w-6xl">
          <StatusStrip onSync={openSync} syncRunning={syncRunning} privacy={privacy} onTogglePrivacy={togglePrivacy} onStop={stopServer} />
          {stopError && <p className="card mb-4 p-4 text-sm text-crit" role="alert">{stopError}</p>}
          {error && <LoadError message={error} onRetry={reload} />}
          {status === "loading" && <p className="text-muted">Loading…</p>}
          {status === "empty" && <Onboarding onStartLogin={startLogin} onStartFull={startFull} refreshKey={syncRunning} />}
          {data && (
            <ChunkErrorBoundary resetKey={pathname}>
              <Routes>
                <Route path="/" element={<Home data={data} />} />
                <Route path="/course/:slug" element={<CoursePage data={data} />} />
                <Route path="/term" element={<TermPage data={data} />} />
                <Route path="/cgpa" element={<CgpaPage terms={allTerms.length ? allTerms : [data]} currentTermId={index?.current ?? data.termId} />} />
                <Route path="/simulate" element={<SimulatePage data={data} />} />
                <Route path="*" element={<p className="text-muted">Page not found.</p>} />
              </Routes>
            </ChunkErrorBoundary>
          )}
        </main>
      </div>
    </div>
  );
}
