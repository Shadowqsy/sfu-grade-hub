// Shared contract with the Python backend (data/site/*.json and /api). Change both sides together.

export interface TermRef { id: string; label: string; file: string }
export interface IndexFile { current: string; terms: TermRef[] }
export interface Warning { source: string; message: string; courseSlug?: string }
export interface Cutoff { letter: string; min: number }
/** Alternate weights for a best-of course: category name -> weight %. The higher final grade wins. */
export interface AltScheme { label: string; weights: Record<string, number> }
/** Something about a course's grading setup the student should check. */
export interface ReviewFlag { code: string; message: string }
/** `earned`, `possible` and `percent` are after `dropLowest` has been applied. */
export interface Category {
  id?: string;
  name: string; weight: number; earned: number; possible: number;
  percent: number | null;
  /** Titles in the grade right now. Never includes dropped ones. */
  counted: string[];
  /** How many of the lowest marks are dropped; 0 = none. */
  dropLowest: number;
  /** Titles left out by `dropLowest`. */
  dropped: string[];
}
export interface Target {
  letter: string; minPercent: number; neededPercent: number;
  status: "possible" | "locked" | "out_of_reach";
}
export interface Need {
  currentPercent: number; gradedWeight: number; remainingWeight: number; totalWeight: number;
  remaining: { name: string; weight: number }[];
  complete: boolean; finalPercent?: number; finalLetter?: string;
  floorPercent?: number; ceilingPercent?: number; floorLetter?: string; ceilingLetter?: string;
  targets?: Target[];
}
export interface ScoreBin { pct: number; count: number }
export interface ClassStats {
  mean?: number; median?: number; low?: number; high?: number; lowerQ?: number; upperQ?: number; students?: number;
  stdDev?: number; meanPercent?: number; highPercent?: number; bins?: ScoreBin[];
}
export interface Standing {
  percentile: number;
  method: "exact" | "quartiles" | "bell curve";
  top: boolean;
  z?: number;
  rank?: number;
  students?: number;
  tied?: number;
}
export interface Contribution { name: string; weight: number; earned: number; lost: number }
export interface Insights {
  countedMarks: number; averageMark: number | null; consistency: number | null; best: string | null; worst: string | null;
  aboveClass: number; comparedToClass: number; avgVsClass: number | null; avgPercentile: number | null; rankedMarks: number;
  trend?: number | null; contributions: Contribution[]; lostTotal: number | null; gradedWeight: number;
  submissions: { submitted: number; missing: number; tracked: number };
}
export interface Assessment {
  id?: string;
  title: string; score: number | null; outOf: number; percent?: number | null;
  category: string | null; date: string | null; dueOn: string | null; markedOn: string | null;
  source: "canvas" | "crowdmark" | "coursys" | "manual"; url?: string | null;
  standing?: Standing | null;
  missing: boolean; excused: boolean; class?: ClassStats | null; copyPath?: string | null;
  /** Graded, but left out of the grade by the category's `dropLowest`. Decided by the backend only. */
  dropped?: boolean;
  /** The score is a manual one the student entered. */
  overridden?: boolean;
}
export interface HistoryPoint { date: string; percent: number; kind: "rebuilt" | "synced" }
export interface Exam {
  id?: string; title: string; date: string; startTime?: string; endTime?: string;
  timeDisplay?: string; location?: string; weightPercent?: number;
}
/** Exam/category hurdle: fall below minPercent on these categories and the letter is capped at failCapLetter. */
export interface Hurdle {
  label: string;
  categories: string[];
  minPercent: number;
  failCapLetter: string;
  note?: string;
}
export interface ClassAverage { percent: number; yoursOnSame: number | null; coverage: number | null; items: number }
export interface Course {
  slug: string; code: string; title: string; accentColor: string; credits: number;
  note: string | null; currentPercent: number | null; letter: string | null; gpaPoints: number | null;
  cutoffs: Cutoff[]; cutoffSource: string; cutoffsEstimated: boolean;
  categories: Category[]; need: Need | null; assessments: Assessment[];
  classAverage?: ClassAverage | null;
  insights?: Insights | null;
  allowedAids?: string | null;
  coverageSummary?: string | null;
  history: HistoryPoint[]; exams: Exam[]; finalWeightPercent: number | null;
  hurdles?: Hurdle[];
  /** Pass/Fail course: left out of the GPA. */
  passFail?: boolean;
  hidden?: boolean;
  /** Empty when there is nothing to check. */
  needsReview: ReviewFlag[];
  /** Where the weights came from, for display; null when there are none. */
  schemeSource: string | null;
  /** Best-of courses: which scheme gives the current grade, and by how many percentage points it leads. */
  activeSchemeLabel?: string | null;
  altSchemes?: AltScheme[];
  altSchemeDelta?: number | null;
  /** No weights are known, so `currentPercent` is Canvas's own total. */
  fromCanvasFallback?: boolean;
}
export interface Deadline {
  id: string; courseSlug: string; courseCode: string; title: string; dueAt: string | null;
  dueDisplay: string; category: string; url?: string | null; pointsPossible: number | null;
  submitted: boolean;
  submissionState: "submitted" | "missing" | "pending" | "untracked" | "in_person";
  source: string;
}
export interface TermData {
  generatedAt: string; term: string; termId: string; lastSyncAt: string | null;
  /** When marks were last collected; newer than lastSyncAt after a quick grade sync. */
  dataCollectedAt?: string | null;
  warnings: Warning[]; gpa: number | null; gpaScale: Record<string, number>;
  courses: Course[]; deadlines: Deadline[];
  hiddenCourses?: { slug: string; code: string; title: string }[];
}

/* ---------------- grading schemes (course settings) ---------------- */

/** Weight for items whose title matches, inside one category. */
export interface ItemWeight { match: string; weight: number }
export interface SchemeCategory {
  name: string; weight: number; dropLowest: number;
  /** Case-insensitive regular expression on the title. The first category that matches wins. */
  match: string;
  /** Exact titles that belong here; checked before any `match`. */
  items?: string[];
  canvasGroupId?: number | null;
  itemWeights?: ItemWeight[];
}
/** `originalName` is the saved name this row was edited from; null for a new category. */
export type SchemeCategoryInput = SchemeCategory & { originalName: string | null };
/** One grading scheme found for a course. `id` stays the same between syncs. */
export interface SchemeCandidate {
  id: string; label: string;
  kind: "canvas_groups" | "canvas_syllabus" | "sfu_outline" | "manual";
  categories: SchemeCategory[]; weightTotal: number;
  cutoffs: Cutoff[] | null; hurdles: Hurdle[]; altSchemes?: AltScheme[]; credits: number | null;
}
