import { useState } from "react";
import { ChevronDown, Eye, EyeOff, Power, RefreshCw } from "lucide-react";
import { modKey, syncedLabel, useData } from "./lib";
import { WarningsIcon } from "./ui";

/** Epoch ms, or -Infinity when there is no usable timestamp. */
const at = (iso: string | null | undefined) => { const t = iso ? Date.parse(iso) : NaN; return Number.isNaN(t) ? -Infinity : t; };

interface Props { onSync: () => void; syncRunning: boolean; privacy: boolean; onTogglePrivacy: () => void; onStop: () => void }

/** Term picker, sync trigger, sync time and warnings. Sits quietly above the page content (no top bar). */
export function StatusStrip({ onSync, syncRunning, privacy, onTogglePrivacy, onStop }: Props) {
  const { index, termId, setTermId, data, status } = useData();
  const empty = status === "empty";
  const [open, setOpen] = useState(false);
  const warnings = data?.warnings ?? [];
  const full = data?.lastSyncAt ?? null;
  const quick = data?.dataCollectedAt ?? null;
  const synced = at(quick) > at(full) ? quick : full;
  const syncedTitle = at(quick) !== at(full) ? `Full sync: ${syncedLabel(full)}\nQuick grade sync: ${syncedLabel(quick)}` : undefined;
  const PrivacyIcon = privacy ? EyeOff : Eye;
  return (
    <div className="mb-4">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-sm">
        <span className="font-semibold md:invisible">SFU Grade Hub</span>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          {data && <span className="text-muted" title={syncedTitle}>Synced <span className="text-ink">{syncedLabel(synced)}</span></span>}
          {(!empty || syncRunning) && <button type="button" onClick={onSync} className="btn !px-2.5 !py-1 text-xs" style={syncRunning ? { color: "var(--accent)", borderColor: "var(--accent)" } : undefined}
            title={syncRunning ? "Sync in progress (click for details)" : "Sync grades and deadlines from Canvas, CourSys and Crowdmark"}>
            <RefreshCw size={13} className={syncRunning ? "animate-spin" : ""} aria-hidden /> {syncRunning ? "Syncing…" : "Sync"}
          </button>}
          {!empty && <button type="button" onClick={onTogglePrivacy} aria-pressed={privacy} aria-label="Hide grades" title={`Hide grades (${modKey()}.)`} className="btn !px-2 !py-1.5"
            style={privacy ? { color: "var(--accent)", borderColor: "var(--accent)" } : undefined}>
            <PrivacyIcon size={14} aria-hidden />
          </button>}
          {warnings.length > 0 && (
            <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="btn !px-2 !py-1 text-warn">
              <WarningsIcon /> {warnings.length} warning{warnings.length === 1 ? "" : "s"}
              <ChevronDown size={14} className={open ? "rotate-180" : ""} aria-hidden />
            </button>
          )}
          {!empty && index && termId && (
            <select value={termId} onChange={(e) => setTermId(e.target.value)} aria-label="Term" className="rounded-xl border border-hair bg-[var(--glass-solid)] px-2 py-1">
              {index.terms.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
            </select>
          )}
          <button type="button" onClick={onStop} className="btn !px-2 !py-1.5 text-muted" aria-label="Stop server" title="Stop SFU Grade Hub on this computer">
            <Power size={14} aria-hidden />
          </button>
        </div>
      </div>
      {open && warnings.length > 0 && (
        <ul className="mt-2 space-y-1 text-sm">
          {warnings.map((w, i) => (
            <li key={i} className="card px-3 py-1.5"><span className="font-medium">{w.source}</span>{w.courseSlug && <span className="text-muted"> · {w.courseSlug}</span>}<span className="text-muted"> — {w.message}</span></li>
          ))}
        </ul>
      )}
    </div>
  );
}
