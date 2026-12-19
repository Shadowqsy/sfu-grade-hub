import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, CloudOff, ExternalLink, KeyRound, Loader2, LogIn, RefreshCw, ShieldCheck, X } from "lucide-react";
import { ApiUnavailableError, API_UNAVAILABLE_MESSAGE, authApi, type AuthStatus, type SourceAuth } from "./syncTypes";
import { dialogPanelStyle, inputCls, useDialog } from "./ui";

const TOKEN_PAGE = "https://canvas.sfu.ca/profile/settings";
const LAUNCHERS = "Launch-Mac.command or Launch-Windows.bat";

interface StartProps { onStartLogin: () => void; onStartFull: () => void }

type Check = { state: "checking" } | { state: "ok"; auth: AuthStatus } | { state: "failed"; message: string; gone: boolean };

/** What is set up on this computer. Reads local files only, so it is quick. */
function useAuthStatus(refreshKey: unknown) {
  const [check, setCheck] = useState<Check>({ state: "checking" });
  const [tries, setTries] = useState(0);
  useEffect(() => {
    const ctrl = new AbortController();
    authApi.status(ctrl.signal)
      .then((auth) => setCheck({ state: "ok", auth }))
      .catch((e: unknown) => {
        if (ctrl.signal.aborted) return;
        setCheck({ state: "failed", message: (e as Error).message || "The sign-in status could not be read.", gone: e instanceof ApiUnavailableError });
      });
    return () => ctrl.abort();
  }, [refreshKey, tries]);
  const retry = useCallback(() => { setCheck({ state: "checking" }); setTries((n) => n + 1); }, []);
  const set = useCallback((auth: AuthStatus) => setCheck({ state: "ok", auth }), []);
  return { check, retry, set };
}

function Notice({ icon, title, children, action }: { icon: ReactNode; title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div role="status" className="flex items-start gap-3 rounded-2xl border border-hair p-4 text-sm" style={{ background: "var(--glass-solid)" }}>
      <span className="mt-0.5 shrink-0" aria-hidden>{icon}</span>
      <div className="min-w-0 flex-1">
        <p className="font-medium">{title}</p>
        <div className="mt-0.5 text-muted">{children}</div>
        {action && <div className="mt-3">{action}</div>}
      </div>
    </div>
  );
}

function TokenForm({ disabled, onSaved }: { disabled: boolean; onSaved: (auth: AuthStatus) => void }) {
  const uid = useId();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const value = token.trim();
    if (!value) { setError("Paste a token first."); return; }
    setBusy(true);
    setError(null);
    try {
      const auth = await authApi.saveToken(value);
      setToken("");
      onSaved(auth);
    } catch (err) {
      setError(err instanceof ApiUnavailableError ? API_UNAVAILABLE_MESSAGE : (err as Error).message || "The token could not be saved.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="mt-4" autoComplete="off">
      <label htmlFor={`${uid}-token`} className="mb-1 block text-xs font-medium text-muted">Canvas access token</label>
      <div className="flex flex-wrap gap-2">
        <input id={`${uid}-token`} type="password" autoComplete="off" spellCheck={false} className={`${inputCls} min-w-0 flex-1 basis-48`} value={token} disabled={disabled || busy}
          aria-invalid={error != null} aria-describedby={error ? `${uid}-error` : undefined} onChange={(e) => { setToken(e.target.value); setError(null); }} />
        <button type="submit" className="btn" disabled={disabled || busy}>
          {busy && <Loader2 size={14} className="animate-spin" aria-hidden />}{busy ? "Checking…" : "Connect"}
        </button>
      </div>
      {error && <p id={`${uid}-error`} role="alert" className="mt-2 flex items-start gap-1.5 text-sm text-crit"><AlertTriangle size={14} aria-hidden className="mt-0.5 shrink-0" />{error}</p>}
      <p className="mt-3 text-sm text-muted">
        In <a href={TOKEN_PAGE} target="_blank" rel="noreferrer" className="link inline-flex items-center gap-1">Canvas settings<ExternalLink size={11} aria-hidden /></a>, choose <span className="text-ink">New Access Token</span> and paste it here. Treat it like a password.
      </p>
    </form>
  );
}

const STATE_TEXT: Record<SourceAuth["state"], string> = { connected: "Connected", expired: "Expired", missing: "Not connected", unchecked: "Not checked yet" };

/** The saved sign-in, with a way to remove it. */
function SavedSignIn({ auth, onChange }: { auth: AuthStatus; onChange: (a: AuthStatus) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (auth.method == null) return null;
  const remove = async (f: () => Promise<AuthStatus>) => {
    setBusy(true);
    setError(null);
    try { onChange(await f()); } catch (e) { setError((e as Error).message || "It could not be removed."); } finally { setBusy(false); }
  };
  return (
    <div className="rounded-2xl border border-hair p-4 text-sm">
      <dl className="flex flex-wrap gap-x-6 gap-y-1">
        {([["Canvas", auth.canvas], ["CourSys", auth.coursys], ["Crowdmark", auth.crowdmark]] as const).map(([name, s]) => (
          <div key={name} className="flex gap-1.5"><dt className="font-medium">{name}</dt><dd className={s.state === "connected" ? "text-good" : s.state === "expired" ? "text-warn" : "text-muted"}>{STATE_TEXT[s.state]}</dd></div>
        ))}
      </dl>
      <div className="mt-3 flex flex-wrap gap-2">
        {auth.method !== "token" && <button type="button" className="btn !py-1 text-xs" disabled={busy} onClick={() => remove(authApi.signOut)}>Sign out of SFU</button>}
        {auth.method !== "browser" && <button type="button" className="btn !py-1 text-xs" disabled={busy} onClick={() => remove(authApi.deleteToken)}>Remove Canvas token</button>}
      </div>
      {error && <p role="alert" className="mt-2 text-crit">{error}</p>}
    </div>
  );
}

function ConnectOptions({ onStartLogin, onStartFull, refreshKey, dialog = false }: StartProps & { refreshKey: unknown; dialog?: boolean }) {
  const { check, retry, set } = useAuthStatus(refreshKey);
  const auth = check.state === "ok" ? check.auth : null;
  const usable = auth?.setup.python ?? false;
  const canLogin = usable && auth!.setup.chromium;
  const signedIn = auth != null && auth.canvas.state === "connected" && !auth.hasData;
  return (
    <div className="space-y-4">
      {check.state === "failed" && (
        <Notice icon={<CloudOff size={18} className="text-muted" />} title={check.gone ? "SFU Grade Hub is not running" : "Something went wrong"}
          action={<button type="button" className="btn" onClick={retry}><RefreshCw size={14} aria-hidden /> Try again</button>}>
          {check.message}
        </Notice>
      )}
      {auth && !usable && (
        <Notice icon={<AlertTriangle size={18} className="text-warn" />} title="Setup is not finished"
          action={<button type="button" className="btn" onClick={retry}><RefreshCw size={14} aria-hidden /> Check again</button>}>
          Some Python packages are missing. Stop SFU Grade Hub, then open {LAUNCHERS} again while you are online. It installs what it needs.
        </Notice>
      )}
      {signedIn && usable && (
        <Notice icon={<CheckCircle2 size={18} className="text-good" />} title="Canvas is connected, but no courses are here yet"
          action={<button type="button" className="btn btn-primary" onClick={onStartFull}><RefreshCw size={14} aria-hidden /> Sync my courses</button>}>
          Run a sync to look for your courses. Only courses you are enrolled in on Canvas right now can appear.
        </Notice>
      )}
      {dialog && auth && <SavedSignIn auth={auth} onChange={set} />}

      <section className="rounded-2xl border p-5" style={{ borderColor: "var(--accent)", background: "var(--accent-soft)" }}>
        <h2 className="flex items-center gap-2 text-base font-semibold"><LogIn size={17} aria-hidden style={{ color: "var(--accent)" }} /> Sign in with SFU Browser</h2>
        <p className="mt-1 text-sm">Opens Chromium for SFU MFA. Covers Canvas, CourSys &amp; Crowdmark.</p>
        <button type="button" className="btn btn-primary mt-4 !px-5 !py-2.5" disabled={!canLogin} onClick={onStartLogin} aria-describedby={usable && !canLogin ? "no-chromium" : undefined}>
          {check.state === "checking" && <Loader2 size={15} className="animate-spin" aria-hidden />} Sign in with SFU
        </button>
        {usable && !canLogin && (
          <p id="no-chromium" className="mt-3 text-sm text-muted">
            The sign-in browser is not installed. Stop SFU Grade Hub, then open {LAUNCHERS} again without <code className="kbd">--token-only</code> to download it. You can use a Canvas token until then.
          </p>
        )}
      </section>

      <section className="rounded-2xl border border-hair p-5">
        <h2 className="flex items-center gap-2 text-base font-semibold"><KeyRound size={17} aria-hidden className="text-muted" /> Use a Canvas API Token</h2>
        <p className="mt-1 text-sm text-muted">Optional · Canvas only (CourSys &amp; Crowdmark won&apos;t appear).</p>
        <TokenForm disabled={!usable} onSaved={(a) => { set(a); onStartFull(); }} />
      </section>
    </div>
  );
}

const PRIVACY_LINE = "Your login and grades stay 100% local on this computer.";

/** Shown instead of every page until the first course has been synced. */
export function Onboarding({ onStartLogin, onStartFull, refreshKey }: StartProps & { refreshKey: unknown }) {
  return (
    <div className="mx-auto max-w-2xl py-4 sm:py-10">
      <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Connect SFU to sync your courses</h1>
      <p className="mb-6 mt-3 flex items-start gap-2 text-muted"><ShieldCheck size={18} aria-hidden className="mt-0.5 shrink-0" />{PRIVACY_LINE}</p>
      <div className="card p-4 sm:p-5"><ConnectOptions onStartLogin={onStartLogin} onStartFull={onStartFull} refreshKey={refreshKey} /></div>
    </div>
  );
}

/** The same choices later on, from the command palette or an expired session. */
export function ConnectDialog({ open, onClose, onStartLogin, onStartFull }: StartProps & { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useDialog(ref, open, onClose);
  if (!open) return null;
  return (
    <div className="palette-overlay" style={{ paddingTop: "6vh" }} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby="connect-title" tabIndex={-1}
        className="flex max-h-[88vh] w-[min(640px,100%)] flex-col overflow-hidden rounded-[20px] border outline-none" style={dialogPanelStyle}>
        <div className="flex items-start gap-3 border-b border-hair px-5 py-4">
          <div className="min-w-0 flex-1">
            <h2 id="connect-title" className="text-[16px] font-semibold">Connect SFU</h2>
            <p className="mt-0.5 text-sm text-muted">{PRIVACY_LINE}</p>
          </div>
          <button type="button" className="rounded-lg p-1.5 text-muted hover:bg-[var(--accent-soft)] hover:text-ink" onClick={onClose} aria-label="Close"><X size={18} aria-hidden /></button>
        </div>
        <div className="overflow-y-auto p-5"><ConnectOptions dialog onStartLogin={onStartLogin} onStartFull={onStartFull} refreshKey={open} /></div>
      </div>
    </div>
  );
}
