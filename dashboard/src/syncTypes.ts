// Shared contract with the Python server's /api endpoints. Change both sides together.
import type { AltScheme, Course, Cutoff, Hurdle, ReviewFlag, SchemeCandidate, SchemeCategory, SchemeCategoryInput } from "./types";

export type SyncMode = "stats" | "full" | "offline" | "login";
export type SyncStageId =
  | "starting"
  | "login"
  | "canvas"
  | "syllabus"
  | "coursys"
  | "crowdmark"
  | "copies"
  | "stats"
  | "done";

export interface SyncDiff {
  termId: string | null;
  gpaBefore: number | null;
  gpaAfter: number | null;
  gpaDelta: number | null;
  newMarks: { courseSlug: string; courseCode: string; title: string; score: number; outOf: number; percent: number | null }[];
  updatedMarks: { courseSlug: string; courseCode: string; title: string; oldScore: number; newScore: number; outOf: number }[];
  courseDeltas: { slug: string; code: string; before: number | null; after: number | null; delta: number | null; letterBefore: string | null; letterAfter: string | null }[];
  newDeadlines: { courseCode: string; title: string; dueDisplay: string }[];
  newExams: { courseCode: string; title: string; date: string }[];
  warnings: { source: string; courseSlug?: string; message: string }[];
}

export interface SyncEvent {
  id: number;
  ts: string;
  kind: "stage" | "item" | "warning" | "log" | "complete" | "auth";
  stage?: SyncStageId;
  label?: string;
  detail?: string;
  stream?: "stdout" | "stderr";
  exitCode?: number;
  durationMs?: number;
  sessionExpired?: boolean;
  captchaBlocked?: boolean;
  diff?: SyncDiff | null;
  count?: number;
  unit?: "assignment" | "activity" | "assessment" | "file" | "deadline";
  /** `label` or `detail` shows a mark, so privacy mode must blur it. */
  sensitive?: boolean;
  source?: "canvas" | "coursys" | "crowdmark" | "cache";
  /** On "auth" events: sign-in progress for `source`. */
  authState?: "waiting" | "connected" | "skipped";
}

export interface SyncStatusResponse {
  running: boolean;
  mode: SyncMode | null;
  stage: SyncStageId | null;
  startedAt: string | null;
  events: SyncEvent[];
  lastResult: {
    mode: SyncMode;
    exitCode: number;
    durationMs: number;
    finishedAt: string;
    sessionExpired: boolean;
    captchaBlocked: boolean;
    diff: SyncDiff | null;
  } | null;
}

export type SyncResult = NonNullable<SyncStatusResponse["lastResult"]>;

/** `copies` and `syllabus` apply to full syncs: save Crowdmark PDFs, and check syllabi for weights. */
export interface SyncStartBody { mode: SyncMode; copies?: boolean; syllabus?: boolean }
export interface SyncStartResponse { ok: true; mode: SyncMode; startedAt: string }
export interface SyncCancelResponse { ok: true; cancelled: boolean }

/* ---------------- sign-in ---------------- */

export type AuthState = "connected" | "expired" | "missing" | "unchecked";
export interface SourceAuth { state: AuthState; checkedAt: string | null }
export interface AuthStatus {
  setup: { python: boolean; chromium: boolean };
  method: "browser" | "token" | "both" | null;
  canvas: SourceAuth;
  coursys: SourceAuth;
  crowdmark: SourceAuth;
  /** At least one term with a course has been synced. */
  hasData: boolean;
}

/* ---------------- course settings ---------------- */

export interface CourseSettings {
  slug: string;
  code: string;
  title: string;
  termId: string;
  /** Send back unchanged when saving; a 409 means the settings changed in the meantime. */
  revision: string;
  credits: number;
  note: string | null;
  passFail: boolean;
  hidden: boolean;
  /** Where the current weights came from, for display. */
  source: string | null;
  categories: SchemeCategory[];
  candidates: SchemeCandidate[];
  activeCandidateId: string | null;
  altSchemes: AltScheme[];
  cutoffs: Cutoff[];
  cutoffSource: string;
  cutoffsEstimated: boolean;
  /** The student edited the scheme, so a sync must not replace it. */
  lockedByUser: boolean;
  /** Manual scores in percent, by assessment or category title. */
  scores: Record<string, number>;
  hurdles: Hurdle[];
  needsReview: ReviewFlag[];
  /** Every known assessment title, for match previews. */
  items: { title: string; graded: boolean }[];
}

/** A missing key leaves that part alone; [] or {} clears it. `cutoffs: null` goes back to the estimated scale. */
export interface CourseSettingsPatch {
  revision: string;
  credits?: number;
  note?: string | null;
  passFail?: boolean;
  hidden?: boolean;
  categories?: SchemeCategoryInput[];
  activeCandidateId?: string | null;
  altSchemes?: AltScheme[];
  cutoffs?: Cutoff[] | null;
  scores?: Record<string, number>;
  hurdles?: Hurdle[];
  /** Clears `needsReview`. */
  markReviewed?: boolean;
}

export interface CourseSettingsSaveResponse {
  ok: true;
  gpa: number | null;
  /** The recomputed course; null when it is hidden. */
  course: Course | null;
  settings: CourseSettings;
}

/** `path` points into the patch, e.g. "categories.2.weight". */
export interface SettingsFieldError { path: string; message: string }

/* ---------------- tiny API client ---------------- */

export const API_UNAVAILABLE_MESSAGE =
  "Can't reach SFU Grade Hub on this computer. Start it again with Launch-Mac.command or Launch-Windows.bat.";

/** Thrown when the local API isn't there at all (server stopped, static hosting, HTML fallback). */
export class ApiUnavailableError extends Error {
  constructor() { super(API_UNAVAILABLE_MESSAGE); this.name = "ApiUnavailableError"; }
}

/** Thrown when the API answered with an error status (e.g. 400 validation, 404 unknown course, 409 already running). */
export class ApiError extends Error {
  status: number;
  /** Per-field problems on a 400 from course settings; otherwise empty. */
  fields: SettingsFieldError[];
  constructor(status: number, message: string, fields: SettingsFieldError[] = []) {
    super(message); this.name = "ApiError"; this.status = status; this.fields = fields;
  }
}

export async function apiJson<T>(url: string, init?: { method?: "GET" | "POST" | "DELETE"; body?: unknown; signal?: AbortSignal }): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: init?.method ?? "GET",
      cache: "no-store",
      headers: init?.body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: init?.signal,
    });
  } catch (e) {
    if ((e as Error)?.name === "AbortError") throw e;
    throw new ApiUnavailableError();
  }
  const isJson = (res.headers.get("content-type") ?? "").includes("application/json");
  if (!isJson) {
    // Our API always answers in JSON. A static host answers with its own 404 page (405 or 501 for POST), or with index.html.
    if (res.ok || res.status === 404 || res.status === 405 || res.status === 501) throw new ApiUnavailableError();
    throw new ApiError(res.status, `Request failed (${res.status})`);
  }
  const body = (await res.json().catch(() => null)) as (T & { error?: string; message?: string; fields?: SettingsFieldError[] }) | null;
  if (!res.ok) throw new ApiError(res.status, body?.error ?? body?.message ?? `Request failed (${res.status})`, body?.fields);
  if (body == null) throw new ApiUnavailableError();
  return body;
}

const jsonPost = (body: unknown = {}) => ({ method: "POST", body }) as const;

export const syncApi = {
  status: (signal?: AbortSignal) => apiJson<SyncStatusResponse>("/api/sync/status", { signal }),
  start: (body: SyncStartBody) => apiJson<SyncStartResponse>("/api/sync/start", jsonPost(body)),
  cancel: () => apiJson<SyncCancelResponse>("/api/sync/cancel", jsonPost()),
  streamUrl: "/api/sync/stream",
};

export const authApi = {
  /** Reads local files only, so it is instant. */
  status: (signal?: AbortSignal) => apiJson<AuthStatus>("/api/auth/status", { signal }),
  /** 400: Canvas rejected the token. 502: Canvas could not be reached. */
  saveToken: (token: string) => apiJson<AuthStatus>("/api/auth/token", jsonPost({ token })),
  deleteToken: () => apiJson<AuthStatus>("/api/auth/token", { method: "DELETE", body: {} }),
  /** "Continue" during SFU sign-in: stop waiting for CourSys and Crowdmark. 409 when no sign-in is running. */
  finishLogin: () => apiJson<{ ok: true }>("/api/auth/login/finish", jsonPost()),
  /** Removes the saved SFU browser session. A Canvas token is kept. */
  signOut: () => apiJson<AuthStatus>("/api/auth/session", { method: "DELETE", body: {} }),
};

/** Without a termId the server uses the current term. */
const settingsUrl = (slug: string, termId?: string, action = "") =>
  `/api/course-settings/${encodeURIComponent(slug)}${action}${termId ? `?termId=${encodeURIComponent(termId)}` : ""}`;

export const settingsApi = {
  get: (slug: string, termId?: string, signal?: AbortSignal) => apiJson<CourseSettings>(settingsUrl(slug, termId), { signal }),
  /** 400: see ApiError.fields. 409: a sync is running, or `revision` is out of date. */
  save: (slug: string, patch: CourseSettingsPatch, termId?: string) =>
    apiJson<CourseSettingsSaveResponse>(settingsUrl(slug, termId), jsonPost(patch)),
  /** Needs no revision, so it works from a list of hidden courses. */
  unhide: (slug: string, termId?: string) =>
    apiJson<CourseSettingsSaveResponse>(settingsUrl(slug, termId, "/unhide"), jsonPost()),
};

/** Stops the local server. The page stays open but can no longer load anything. */
export const shutdownServer = () => apiJson<{ ok: true }>("/api/shutdown", jsonPost());

/** True when a keyboard event originates from a text field (so Escape etc. shouldn't close a modal). */
export function isTypingTarget(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  const tag = t.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t.isContentEditable;
}
