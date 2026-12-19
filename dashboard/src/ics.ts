// Pure RFC 5545 calendar export: exams and outstanding deadlines -> one .ics file.
import type { Course, Deadline, Exam, TermData } from "./types.ts";

const CRLF = "\r\n";
const MAX_OCTETS = 75;
const DEFAULT_EXAM_MIN = 120;
const DEADLINE_MS = 30 * 60_000;

/** Escape a TEXT value (backslash first, so the escapes added after it are not doubled). */
function escapeText(s: string): string {
  return s
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n|\r|\n/g, "\\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

const utf8Length = (ch: string): number => {
  const cp = ch.codePointAt(0)!;
  return cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
};

/** Fold to at most 75 octets per physical line, never splitting a UTF-8 character. */
function foldLine(line: string): string {
  let out = "";
  let octets = 0;
  for (const ch of line) {
    const n = utf8Length(ch);
    if (octets + n > MAX_OCTETS) { out += `${CRLF} `; octets = 1; }
    out += ch;
    octets += n;
  }
  return out;
}

const pad = (n: number) => String(n).padStart(2, "0");
const utcStamp = (d: Date) => d.toISOString().replace(/\.\d{3}/, "").replace(/[-:]/g, "");

/**
 * Exam wall-clock times are written as RFC 5545 "floating" local times (no Z, no TZID).
 * A Date's UTC fields carry the wall clock here, so the sums never hit a DST shift.
 */
const wallDate = (d: Date) => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
const wallStamp = (d: Date) => `${wallDate(d)}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}00`;

type Time = [hour: number, minute: number];
function parseTime(s: string | undefined): Time | null {
  const m = /^(\d{1,2}):(\d{2})/.exec(s ?? "");
  return m && +m[1] < 24 && +m[2] < 60 ? [+m[1], +m[2]] : null;
}
function parseDate(s: string): [number, number, number] | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? [+m[1], +m[2] - 1, +m[3]] : null;
}

function alarm(trigger: string, description: string): string[] {
  return ["BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${escapeText(description)}`, `TRIGGER:${trigger}`, "END:VALARM"];
}

interface Entry { upcoming: boolean; lines: string[] }

function examEntry(data: TermData, course: Course, exam: Exam, idx: number, now: Date, stamp: string): Entry | null {
  const day = parseDate(exam.date);
  if (!day) return null;
  const [y, m, d] = day;
  const start = parseTime(exam.startTime);
  const times: string[] = [];
  let upcoming: boolean;
  if (start) {
    const from = new Date(Date.UTC(y, m, d, ...start));
    const end = parseTime(exam.endTime);
    const given = end ? new Date(Date.UTC(y, m, d, ...end)) : null;
    // an end at or before the start is bad data, and would make the event invalid
    const to = given && given > from ? given : new Date(from.getTime() + DEFAULT_EXAM_MIN * 60_000);
    times.push(`DTSTART:${wallStamp(from)}`, `DTEND:${wallStamp(to)}`);
    upcoming = new Date(y, m, d, ...start) >= now;
  } else {
    // DTEND is exclusive for all-day events; the exam still counts as upcoming on its own day
    times.push(`DTSTART;VALUE=DATE:${wallDate(new Date(Date.UTC(y, m, d)))}`, `DTEND;VALUE=DATE:${wallDate(new Date(Date.UTC(y, m, d + 1)))}`);
    upcoming = new Date(y, m, d + 1) > now;
  }
  const summary = `${course.code} ${exam.title}`;
  const description = [
    exam.weightPercent != null && `Weight: ${exam.weightPercent}%`,
    course.allowedAids && `Allowed aids: ${course.allowedAids}`,
    course.coverageSummary && `Coverage: ${course.coverageSummary}`,
  ].filter(Boolean).join("\n");
  return {
    upcoming,
    lines: [
      "BEGIN:VEVENT",
      `UID:exam-${data.termId}-${course.slug}-${idx}@sfu-grade-hub.local`,
      `DTSTAMP:${stamp}`,
      ...times,
      `SUMMARY:${escapeText(summary)}`,
      ...(exam.location ? [`LOCATION:${escapeText(exam.location)}`] : []),
      ...(description ? [`DESCRIPTION:${escapeText(description)}`] : []),
      ...alarm("-P1D", `${summary} is tomorrow`),
      ...alarm("-PT2H", `${summary} is in 2 hours`),
      "END:VEVENT",
    ],
  };
}

function deadlineEntry(data: TermData, d: Deadline, now: Date, stamp: string): Entry | null {
  if (!d.dueAt || d.submitted || d.submissionState === "submitted") return null;
  const due = new Date(d.dueAt);
  if (Number.isNaN(due.getTime())) return null;
  const summary = `${d.courseCode}: ${d.title}`;
  const description = [
    d.category && `Category: ${d.category}`,
    d.pointsPossible != null && `Points: ${d.pointsPossible}`,
  ].filter(Boolean).join("\n");
  return {
    upcoming: due >= now,
    lines: [
      "BEGIN:VEVENT",
      `UID:deadline-${data.termId}-${d.id}@sfu-grade-hub.local`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${utcStamp(new Date(due.getTime() - DEADLINE_MS))}`,
      `DTEND:${utcStamp(due)}`,
      `SUMMARY:${escapeText(summary)}`,
      // URL is a URI, not TEXT: no escaping, but whitespace could break out of the line
      ...(d.url ? [`URL:${d.url.replace(/\s/g, "")}`] : []),
      ...(description ? [`DESCRIPTION:${escapeText(description)}`] : []),
      ...alarm("-P1D", `${summary} is due tomorrow`),
      "END:VEVENT",
    ],
  };
}

/** Upcoming exams and unsubmitted deadlines; once nothing is upcoming, all of them. */
export function buildCalendarIcs(data: TermData, now: Date = new Date()): string {
  const stamp = utcStamp(now);
  const entries = [
    ...data.courses.flatMap((c) => c.exams.map((e, i) => examEntry(data, c, e, i, now, stamp))),
    ...data.deadlines.map((d) => deadlineEntry(data, d, now, stamp)),
  ].filter((e): e is Entry => e != null);
  const upcoming = entries.filter((e) => e.upcoming);
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//SFU Grade Hub//Term Calendar//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeText(`${data.term} exams and deadlines`)}`,
    ...(upcoming.length ? upcoming : entries).flatMap((e) => e.lines),
    "END:VCALENDAR",
  ];
  return lines.map((l) => foldLine(l) + CRLF).join("");
}

export function downloadCalendarIcs(data: TermData): void {
  const href = URL.createObjectURL(new Blob([buildCalendarIcs(data)], { type: "text/calendar;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = href;
  a.download = `${data.termId}-calendar.ics`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}
