"""Reads grading weights, drop rules, best-of schemes, letter cutoffs and exam hurdles from syllabi.

Everything here is pure except `gather_documents`, which downloads the syllabus from Canvas.
"""
from __future__ import annotations

import html
import io
import re
import urllib.parse
from dataclasses import dataclass, field
from html.parser import HTMLParser
from typing import Any, Iterable

from .common import CANVAS_BASE_URL, HEALTH, _num
from .courses import CourseSpec, extract_listings
from .http_client import CanvasClient

MAX_DOCUMENTS = 6
MAX_DOCUMENT_BYTES = 20_000_000
MAX_PDF_PAGES = 30

LETTERS = ["A+", "A", "A-", "B+", "B", "B-", "C+", "C", "C-", "D", "F"]
_LETTER_RANK = {letter: n for n, letter in enumerate(LETTERS)}

Category = dict[str, Any]  # {"name", "weight", "dropLowest"}


@dataclass
class Segment:
    """A run of text lines, or one table."""

    lines: list[str] = field(default_factory=list)
    rows: list[list[str]] | None = None


@dataclass
class Syllabus:
    categories: list[Category] = field(default_factory=list)
    alt_schemes: list[dict[str, Any]] = field(default_factory=list)  # AltScheme[] of types.ts
    cutoffs: list[list[Any]] | None = None  # [[letter, minimum], ...] best first
    text: str = ""
    unclear_drops: list[str] = field(default_factory=list)  # drop rules that fit no category

    @property
    def total(self) -> float:
        return weight_total(self.categories)


def weight_total(categories: Iterable[dict[str, Any]]) -> float:
    return round(sum(_num(c.get("weight")) or 0.0 for c in categories), 2)


def is_complete(categories: list[dict[str, Any]]) -> bool:
    return abs(weight_total(categories) - 100) <= 0.5


def tidy(number: float) -> int | float:
    number = round(float(number), 2)
    return int(number) if number.is_integer() else number


# ---------------------------------------------------------------- HTML and PDF to segments

_LINE_TAGS = {"p", "div", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "section", "dt", "dd"}


class _Table:
    def __init__(self) -> None:
        self.rows: list[list[str]] = []
        self.row: list[str] | None = None
        self.cell: list[str] | None = None
        self.span = (1, 1)  # columns, rows
        self.carry: dict[int, int] = {}  # column -> rows still covered from above

    def skip_covered(self) -> None:
        while self.row is not None and self.carry.get(len(self.row), 0) > 0:
            self.carry[len(self.row)] -= 1
            self.row.append("")

    def end_cell(self) -> None:
        if self.cell is None or self.row is None:
            return
        self.skip_covered()
        text = " ".join("".join(self.cell).split())
        columns, rows = self.span
        for _ in range(columns):
            if rows > 1:
                self.carry[len(self.row)] = rows - 1
            self.row.append(text)
        self.cell = None

    def end_row(self) -> None:
        self.end_cell()
        if self.row is not None:
            self.skip_covered()
            if any(self.row):
                self.rows.append(self.row)
        self.row = None


class _SegmentParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.segments: list[Segment] = []
        self.tables: list[_Table] = []
        self.text: list[str] = []
        self.ignore = 0

    def flush(self) -> None:
        line = " ".join("".join(self.text).split())
        self.text = []
        if line:
            if not self.segments or self.segments[-1].rows is not None:
                self.segments.append(Segment())
            self.segments[-1].lines.append(line)

    def _break(self) -> None:
        if self.tables and self.tables[-1].cell is not None:
            self.tables[-1].cell.append(" ")
        elif not self.tables:
            self.flush()

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in ("script", "style"):
            self.ignore += 1
        elif tag == "table":
            if not self.tables:
                self.flush()
            self.tables.append(_Table())
        elif tag == "tr" and self.tables:
            self.tables[-1].end_row()
            self.tables[-1].row = []
        elif tag in ("td", "th") and self.tables and self.tables[-1].row is not None:
            table = self.tables[-1]
            table.end_cell()

            def span(name: str) -> int:
                value = dict(attrs).get(name) or ""
                return min(max(int(value), 1), 20) if value.isdigit() else 1

            table.cell, table.span = [], (span("colspan"), span("rowspan"))
        elif tag == "br" or tag in _LINE_TAGS:
            self._break()

    def handle_endtag(self, tag: str) -> None:
        if tag in ("script", "style"):
            self.ignore = max(0, self.ignore - 1)
        elif tag == "table" and self.tables:
            table = self.tables.pop()
            table.end_row()
            if table.rows:
                self.segments.append(Segment(rows=table.rows))
        elif tag == "tr" and self.tables:
            self.tables[-1].end_row()
        elif tag in ("td", "th") and self.tables:
            self.tables[-1].end_cell()
        elif tag in _LINE_TAGS:
            self._break()

    def handle_data(self, data: str) -> None:
        if self.ignore:
            return
        if not self.tables:
            self.text.append(data)
        elif self.tables[-1].cell is not None:
            self.tables[-1].cell.append(data)


def html_segments(source: str) -> list[Segment]:
    """Lines and tables in page order. Plain text works too."""
    if not re.search(r"<[a-zA-Z/!]", source or ""):
        return text_segments(html.unescape(source or ""))
    parser = _SegmentParser()
    parser.feed(source)
    parser.close()
    while parser.tables:
        parser.handle_endtag("table")
    parser.flush()
    return parser.segments


def text_segments(text: str) -> list[Segment]:
    lines = [" ".join(line.split()) for line in text.splitlines()]
    return [Segment(lines=[line for line in lines if line])]


def html_to_text(source: Any) -> str:
    return segments_text(html_segments(str(source or "")))


def segments_text(segments: Iterable[Segment]) -> str:
    out: list[str] = []
    for segment in segments:
        out += segment.lines if segment.rows is None else [" | ".join(row) for row in segment.rows]
    return "\n".join(out)


_pdf_warning_given = False


def pdf_segments(data: bytes) -> list[Segment]:
    """Lines and tables of a PDF in reading order; empty when it cannot be read."""
    global _pdf_warning_given
    try:
        import pdfplumber
    except ImportError:
        if not _pdf_warning_given:
            _pdf_warning_given = True
            HEALTH.warn("syllabus", "PDF syllabi were skipped, because the PDF reader is not installed in token-only mode.")
        return []
    segments: list[Segment] = []
    try:
        with pdfplumber.open(io.BytesIO(data)) as pdf:
            for page in pdf.pages[:MAX_PDF_PAGES]:
                segments += _page_segments(page)
                page.close()
    except Exception as e:  # damaged or password-protected files raise many different errors
        HEALTH.warn("syllabus", f"A PDF syllabus could not be read ({type(e).__name__}).")
    return segments


def _page_segments(page: Any) -> list[Segment]:
    left, top, right, bottom = page.bbox
    out: list[Segment] = []

    def add_text(y0: float, y1: float) -> None:
        if y1 - y0 > 1:
            out.extend(s for s in text_segments(page.crop((left, y0, right, y1)).extract_text() or "") if s.lines)

    y = top
    for table in sorted(page.find_tables(), key=lambda t: (t.bbox[1], t.bbox[0])):
        rows = [[" ".join((cell or "").split()) for cell in row] for row in table.extract()]
        rows = [row for row in rows if any(row)]
        # A single box around text is not a table.
        if not rows or max(len(row) for row in rows) < 2:
            continue
        add_text(y, min(table.bbox[1], bottom))
        out.append(Segment(rows=rows))
        y = max(y, min(table.bbox[3], bottom))
    add_text(y, bottom)
    return out


# ---------------------------------------------------------------- numbers and drop rules

_NUMBER_WORDS = {
    "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6,
    "seven": 7, "eight": 8, "nine": 9, "ten": 10, "eleven": 11, "twelve": 12,
}
_N = rf"(?:\d{{1,2}}|{'|'.join(_NUMBER_WORDS)})"
_GAP = r"(?:\s+(?!of\b|out\b)[a-z][a-z'’\-]*){0,3}"
_TOTAL_GAP = r"(?:the\s+|your\s+|all\s+)?"


def _count(word: str | None) -> int | None:
    if not word:
        return None
    return int(word) if word.isdigit() else _NUMBER_WORDS.get(word.lower())


_WORK = r"(?:quiz(?:zes)?|assignments?|homeworks?|labs?|reports?|midterms?|tests?|tutorials?|worksheets?|activit(?:y|ies)|exams?)"
_GONE = (
    r"(?:dropped|ignored|excluded|discarded|omitted|removed|disregarded|not\s+(?:be\s+)?(?:count(?:ed)?|included|used)|"
    r"(?:do|does|will)\s+not\s+count)"
)
_BEST_RES = [
    re.compile(rf"\b(?:best|top|highest)\s+(?P<best>{_N}){_GAP}\s+(?:out\s+)?of\s+{_TOTAL_GAP}(?P<total>{_N})\b{_GAP}", re.I),
    re.compile(rf"\b(?P<best>{_N})\s+(?:best|highest){_GAP}\s+(?:out\s+)?of\s+{_TOTAL_GAP}(?P<total>{_N})\b{_GAP}", re.I),
]
_BETTER_OF_RE = re.compile(rf"\b(?:best|better|higher|highest)\s+of\s+{_TOTAL_GAP}(?P<total>{_N})\s+{_WORK}\b", re.I)
_BEST_ONLY_RE = re.compile(rf"\b(?:best|top)\s+(?P<best>{_N})\b{_GAP}", re.I)
_DROP_RES = [
    re.compile(rf"\bdrop(?:s|ped|ping)?\s+(?:(?:the|your|their|each)\s+)?(?:(?P<a>{_N})\s+)?(?:lowest|worst)(?:\s+(?P<b>{_N})\b)?(?:\s+{_WORK})?", re.I),
    re.compile(
        rf"(?:\b(?P<a>{_N})\s+)?\b(?:lowest|worst)(?:\s+(?P<b>{_N})\b)?(?:\s+[a-z][a-z'’\-]*){{0,6}}?\s+{_GONE}\b", re.I),
    re.compile(rf"\b(?:all\s+but|excluding|without|except|minus|less)\s+(?:the\s+|your\s+)?(?:(?P<a>{_N})\s+)?(?:lowest|worst)(?:\s+(?P<b>{_N})\b)?", re.I),
]
_NOT_DROPPED_RE = re.compile(r"\b(?:no|not|never|none)\b[^.;]{0,40}\bdrop(?:ped)?\b", re.I)


@dataclass
class Drop:
    count: int | None  # None: "best 8" without a total
    best: int | None = None


def extract_drop_lowest(text: str) -> tuple[Drop | None, str]:
    """(the drop rule, the text without it).

    "best 8 of 10" and "lowest two dropped" both give 2; "drop the lowest" gives 1.
    """

    def without(match: re.Match[str]) -> str:
        rest = f"{text[:match.start()]} {text[match.end():]}"
        rest = re.sub(r"[(\[]\s*[,;:\-–—.]*\s*[)\]]", " ", rest)
        rest = re.sub(r"\s*[,;]\s*([)\]])", r"\1", rest)
        return " ".join(rest.split())

    for pattern in _BEST_RES:
        if m := pattern.search(text):
            best, total = _count(m["best"]), _count(m["total"])
            if best and total and total >= best:
                return Drop(total - best, best), without(m)
    if m := _BETTER_OF_RE.search(text):
        total = _count(m["total"])
        if total and total > 1:
            return Drop(total - 1, 1), without(m)
    if _NOT_DROPPED_RE.search(text):
        return None, text
    for pattern in _DROP_RES:
        if m := pattern.search(text):
            return Drop(_count(m["a"]) or _count(m["b"]) or 1), without(m)
    if m := _BEST_ONLY_RE.search(text):
        best = _count(m["best"])
        total = max((_count(t) or 0 for t in re.findall(rf"\b({_N})\s+(?:[a-z\-]+\s+)?{_WORK}\b", text, re.I)), default=0)
        return Drop(total - best if best and total > best else None, best), without(m)
    return None, text


# ---------------------------------------------------------------- kinds of work

# (kind, how a category names it, how an assessment title names it)
_KINDS: list[tuple[str, re.Pattern[str], str]] = [
    ("midterm", re.compile(r"\bmid[\s-]*terms?\b|\bterm\s+tests?\b", re.I), r"\bmid[\s-]*term|\bterm\s+test"),
    ("final", re.compile(
        r"\bfinals?\b(?!\s+(?:project|paper|report|presentation|essay|assignment|portfolio|reflection))", re.I),
     r"\bfinals?\b(?!\s+(?:project|paper|report|presentation|essay|assignment|portfolio|reflection|grade|mark))"),
    ("quiz", re.compile(r"\bquiz(?:zes)?\b", re.I), r"\bquiz"),
    ("lab", re.compile(r"\blab(?:s|orator(?:y|ies))?\b", re.I), r"\blab(?:s|oratory|oratories)?(?![a-z])"),
    ("project", re.compile(r"\bprojects?\b", re.I), r"\bproject"),
    ("assignment", re.compile(r"\b(?:assignments?|home\s?works?|hw|problem\s+sets?|psets?)\b", re.I),
     r"\b(?:assignment|home\s?work|hw|problem\s+set|pset)"),
    ("participation", re.compile(r"\b(?:participation|attendance|i?clickers?|engagement)\b", re.I),
     r"\b(?:participat|attend|i?clicker|engagement)"),
    ("tutorial", re.compile(r"\b(?:tutorials?|seminars?|workshops?|recitations?)\b", re.I), r"\b(?:tutorial|seminar|workshop|recitation)"),
    ("presentation", re.compile(r"\bpresentations?\b", re.I), r"\bpresentation"),
    ("paper", re.compile(r"\b(?:papers?|essays?)\b", re.I), r"\b(?:paper|essay)"),
]
_EXAM_RE = re.compile(r"\bexam(?:ination)?s?\b|\btests?\b", re.I)
_STOPWORDS = {
    "and", "the", "for", "of", "in", "on", "with", "an", "to", "or", "your", "course", "exam", "exams", "examination",
    "examinations", "test", "tests", "weekly", "final", "total", "grade", "other", "each", "class",
}


def kinds_of(name: str) -> list[str]:
    """What a category holds, e.g. ["lab", "quiz"] for "Lab Quizzes"."""
    found = [kind for kind, in_name, _ in _KINDS if in_name.search(name)]
    return found or (["exam"] if _EXAM_RE.search(name) else [])


def bucket_of(name: str) -> str:
    """Categories with the same bucket mean the same thing in two sources."""
    return "+".join(sorted(kinds_of(name))) or " ".join(re.findall(r"[a-z0-9]+", name.lower()))


# ---------------------------------------------------------------- one line or cell

_PCT = r"(?P<pct>\d{1,3}(?:\.\d+)?)\s*%"
_BULLET_RE = re.compile(r"^(?:[\s◼●•▪▫◦‣∙·*–—\-\uf0b7\uf0a7]+|\(?(?:\d{1,2}|[a-z])[.)]\s+)+", re.I)
_CODE_PREFIX_RE = re.compile(r"^[A-Z]{2,5}\s?\d{3}[A-Z]?\s*[:\-–]\s*")
_WORTH_RE = re.compile(
    r"\s*,?\s*\b(?:(?:is|are|will\s+be|will)\s+)?(?:worth|weighted(?:\s+at)?|counts?\s+(?:for|as)|counted\s+(?:for|as)|"
    r"accounts?\s+for|contributes?|makes?\s+up)\s+(?:a\s+total\s+of\s+)?(?=\d)", re.I)
_POLICY_RE = re.compile(
    r"\b(?:at\s+least|minimum|min\.|pass(?:ing|ed)?|penalt\w*|late|deduct\w*|or\s+higher|or\s+better|above|below|out\s+of|"
    r"less\s+than|more\s+than|up\s+to|max(?:imum)?|attempt|curved?|grade\s+of|cap(?:ped)?|unless|receive|earn|obtain|achieve|"
    r"per\s+day|each\s+day|reduc\w*|lose|loss|if|you|must|should|students?|who|missed|discount|off|chance|plagiari\w*|"
    r"average\s+of|bonus\s+of|increase\w*|similar\w*|accommodat\w*)\b", re.I)
_BAD_REST_RE = re.compile(
    r"^\W*(?:(?:or|and)\s+(?:higher|above|better|more|over|below|lower)|(?:is|are)\s+(?:required|needed|the)|per\s+(?:day|hour|late)|"
    r"(?:of\s+the\s+)?(?:penalty|deduct\w*|off|late|minimum|required|threshold)|to\s+pass|(?:-|–|—|to)\s*\d)", re.I)
_NOT_A_CATEGORY_RE = re.compile(
    r"^(?:[A-D][+\-]?|F|N|P|total|sum|overall|grade|grades|weight|weights|weighting|percentage|percent|marks?|subtotal|"
    r"(?:course|final|class|overall|letter)\s+(?:grade|mark|total|average|score)s?|class|grading(?:\s+\w+)?|evaluation|"
    r"component|assessment|grand\s+total)$", re.I)
_DATE_RE = re.compile(
    r"^(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,?\s*)?(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d|"
    r"\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)|\d{4}-\d|\d{1,2}/\d|week\s+\d|weeks?\b|weekly$|ongoing$|daily$|throughout\b|tba\b|tbd\b)", re.I)
_RANGE_RE = re.compile(r"\d\s*%?\s*(?:-|–|—|\bto\b)\s*\d{1,3}(?:\.\d+)?\s*%")
_LEADING_COUNT_RE = re.compile(rf"^(?:(?:the|your|all|approximately|about)\s+)*(?P<n>{_N})\s*[x×@]?\s+(?=[A-Za-z])", re.I)


def _normalize(text: str) -> str:
    text = text.replace("\xa0", " ").replace("−", "-").replace("‑", "-")
    text = re.sub(r"(\d)\s*(?:percent|per\s+cent)\b", r"\1%", text, flags=re.I)
    return " ".join(text.split())


def clean_category_name(name: str) -> str:
    name = re.sub(r"\([^)]*\)?|\[[^\]]*\]?", " ", _BULLET_RE.sub("", _normalize(name)))
    name = _LEADING_COUNT_RE.sub("", " ".join(name.split()))
    name = re.sub(r"^(?:the|your|all|a|an)\s+", "", name, flags=re.I)
    name = re.sub(r"\s+(?:is|are|of|for|worth|average|scores?|marks?|total)$", "", name.strip(" :-–—*.,;=|@x×+"), flags=re.I)
    name = name.strip(" :-–—*.,;=|@+")
    return name[:1].upper() + name[1:]


def _name_ok(name: str) -> bool:
    return (
        2 <= len(name) <= 60 and len(name.split()) <= 8 and bool(re.match(r"[A-Za-z]", name))
        and not _NOT_A_CATEGORY_RE.match(name) and not _POLICY_RE.search(name) and not _DATE_RE.match(name)
        and not re.search(r"[<>=≥≤%?]", name)
    )


def _entry(name: str, weight: float, drop: Drop | None = None) -> Category | None:
    name = clean_category_name(name)
    if not _name_ok(name) or not 0 < weight <= 100:
        return None
    out: Category = {"name": name, "weight": tidy(weight), "dropLowest": (drop.count or 0) if drop else 0}
    if drop and drop.count is None:
        out["unclearDrop"] = True
    return out


def split_bundle(text: str, weight: float | None = None) -> list[Category]:
    """"3 Midterm Exams (15% + 20% + 20%)" -> three numbered categories.

    Empty when it is not a bundle, or when the values do not add up to `weight`.
    """
    m = re.search(r"[(\[]([^)\]]*\d[^)\]]*)[)\]]", text)
    if not m or not re.fullmatch(r"\s*\d+(?:\.\d+)?\s*%?(?:\s*(?:\+|,|/|&|and)\s*(?:and\s+)?\d+(?:\.\d+)?\s*%?)+\s*", m[1], re.I):
        return []
    values = [float(v) for v in re.findall(r"\d+(?:\.\d+)?", m[1])]
    if weight is None and "%" not in m[1] or weight is not None and abs(sum(values) - weight) > 0.01:
        return []
    name = clean_category_name(f"{text[:m.start()]} {re.sub(_PCT, ' ', text[m.end():])}")
    name = re.sub(r"\b(midterm|exam|test|quiz|project|paper|essay|assignment|lab)(?:ze)?s\b", r"\1", name, flags=re.I)
    entries = [_entry(f"{name} {n}", value) for n, value in enumerate(values, 1)]
    return [e for e in entries if e] if all(entries) else []


def _clauses(line: str) -> list[str]:
    """Parts of a line that can each hold one weight, split outside parentheses."""
    parts, depth, start = [], 0, 0
    for n, ch in enumerate(line):
        if ch in "([":
            depth += 1
        elif ch in ")]":
            depth = max(0, depth - 1)
        elif depth == 0 and (ch in ";," or ch == "+" and line[n + 1 : n + 2] == " "):
            parts.append(line[start:n])
            start = n + 1
    parts.append(line[start:])
    parts = [p.strip() for p in parts if p.strip()]
    if sum("%" in p for p in parts) < 2:
        return [line]
    return [re.sub(r"^(?:and|plus)\s+", "", p, flags=re.I) for p in parts]


def _clause_entries(clause: str) -> list[Category]:
    if split := split_bundle(clause):
        return split
    outside = re.sub(r"\([^)]*\)", " ", clause)
    if bundle := split_bundle(clause, _first_pct(outside)):
        return bundle
    drop, clause = extract_drop_lowest(clause)
    if "%" in re.sub(r"\([^)]*\)", " ", clause):
        clause = re.sub(r"\([^)]*%[^)]*\)", " ", clause)  # "Midterms 40% (20% each)"
    if _RANGE_RE.search(clause):
        return []

    each = re.search(rf"(?:(?P<n>{_N})\s*[x×@]\s*)?{_PCT}\s*(?P<each>each\b|apiece\b|per\s+(?:quiz|midterm|exam|assignment|lab|test|report)\b)?", clause, re.I)
    if each and (each["each"] or each["n"]):
        leading = _LEADING_COUNT_RE.match(_BULLET_RE.sub("", clause))
        count = (drop.best if drop else None) or _count(each["n"]) or (_count(leading["n"]) if leading else None)
        if not count:
            return []
        entry = _entry(f"{clause[:each.start()]} {clause[each.end():]}", count * float(each["pct"]), drop)
        return [entry] if entry else []

    if len(re.findall(_PCT.replace("?P<pct>", "?:"), clause)) > 1:
        pairs = re.findall(r"([A-Za-z][^%]*?)\s*[:\-–—=(]*\s*(\d{1,3}(?:\.\d+)?)\s*%\)?", clause)
        entries = [_entry(name, float(weight)) for name, weight in pairs]
        return [e for e in entries if e] if len(pairs) > 1 and all(entries) else []
    m = re.search(_PCT, clause)
    if not m:
        return []
    weight, before, after = float(m["pct"]), clause[:m.start()].rstrip(" ("), clause[m.end():].lstrip(" )")
    if re.search(r"[A-Za-z]", before):
        if _BAD_REST_RE.match(after) or re.search(r"[<>≥≤]", before):
            return []
        entry = _entry(before, weight, drop)
    else:
        after = re.sub(r"^\W*(?:of\s+(?:the\s+|your\s+)?(?:(?:final|course|total|overall)\s+)*(?:grade|mark)s?\b)?\W*(?:for|from|on|is)?\s*", "", after, count=1, flags=re.I)
        entry = _entry(re.split(r"[.;]", after)[0], weight, drop) if after else None
    return [entry] if entry else []


def _first_pct(text: str) -> float | None:
    m = re.search(_PCT, text)
    return float(m["pct"]) if m else None


def parse_weight_line(line: str) -> list[Category]:
    """The categories a line defines, e.g. "Quizzes (best 8 of 10): 20%"."""
    line = _CODE_PREFIX_RE.sub("", _BULLET_RE.sub("", _normalize(line)))
    if "%" not in line or len(line) > 400:
        return []
    line = _WORTH_RE.sub(": ", line)
    out: list[Category] = []
    for clause in _clauses(line):
        if "%" in clause:
            out += _clause_entries(clause)
        elif out and (drop := extract_drop_lowest(clause)[0]):  # "Quizzes 10%, lowest two dropped, ..."
            out[-1]["dropLowest"] = max(out[-1]["dropLowest"], drop.count or 0)
    return out


# ---------------------------------------------------------------- tables and columns

_SCHEME_RE = re.compile(
    r"\b(?:scheme|option|method|plan|formula|alternative|version|calculation)\s*#?\s*(?P<id>[A-D]|[1-4]|I{1,3}|one|two|three)\b", re.I)
_WEIGHT_HEADER_RE = re.compile(r"%|\bweight|\bpercent|\bvalue\b|\bworth\b|\bmarks?\b|\bpoints?\b|\bof\s+(?:final\s+)?grade", re.I)
_NAME_HEADER_RE = re.compile(r"\b(?:component|assessment|activity|item|category|type|task|name|evaluation|requirement|description)s?\b", re.I)
_CELL_NUMBER_RE = re.compile(r"\(?\s*(\d{1,3}(?:\.\d+)?)\s*(%?)\s*\)?\*?")


def course_codes(text: str) -> list[str]:
    """Every course code; "DEMO 100/101" gives both."""
    text = re.sub(
        r"\b([A-Z]{2,5})\s*-?\s*(\d{3}[A-Z]?)((?:\s*(?:/|&|and|or|,)\s*\d{3}[A-Z]?\b)+)",
        lambda m: " / ".join(f"{m[1]} {n}" for n in [m[2], *re.findall(r"\d{3}[A-Z]?", m[3])]), text,
    )
    return list(dict.fromkeys(f"{dept} {num}" for dept, num, _ in extract_listings(text)))


def _scheme_id(text: str) -> str | None:
    m = _SCHEME_RE.search(text)
    if not m:
        return None
    key = m["id"].upper()
    return {"1": "A", "2": "B", "3": "C", "4": "D", "I": "A", "II": "B", "III": "C", "ONE": "A", "TWO": "B", "THREE": "C"}.get(key, key)


@dataclass
class _TableWeights:
    categories: list[Category] = field(default_factory=list)
    schemes: dict[str, list[Category]] = field(default_factory=dict)


def _parse_table(rows: list[list[str]], code: str) -> _TableWeights:
    """Weights of a table. A column headed with another course's code is never used."""
    width = max(len(row) for row in rows)
    rows = [[_normalize(cell) for cell in row] + [""] * (width - len(row)) for row in rows]

    head = 0
    while head < min(3, len(rows)) and not any(_CELL_NUMBER_RE.fullmatch(cell) for cell in rows[head]):
        # A row with the weight inside a cell is data, not a heading.
        if any(_clause_entries(cell) for cell in rows[head] if "%" in cell):
            break
        head += 1
    titles = [" ".join(dict.fromkeys(row[n] for row in rows[:head] if row[n])) for n in range(width)]
    # A heading across the whole table says nothing about one column.
    codes = [course_codes(title) for title in titles]
    if width > 1 and all(c == codes[0] for c in codes):
        if codes[0] and code not in codes[0]:
            return _TableWeights()
        codes = [[] for _ in titles]

    foreign = {n for n, found in enumerate(codes) if found and code not in found}
    own = [n for n, found in enumerate(codes) if code in found]
    schemes = {n: key for n, title in enumerate(titles) if n not in foreign and (key := _scheme_id(title))}
    if foreign and not own:
        return _TableWeights()

    name_first = sorted(range(width), key=lambda n: not _NAME_HEADER_RE.search(titles[n]))

    def column(n: int) -> list[Category]:
        out = []
        plain = bool(_WEIGHT_HEADER_RE.search(titles[n])) or n in own or n in schemes or any(
            re.match(r"total\b", " ".join(row[:n]).strip(), re.I) and row[n].strip(" %") in ("100", "100.0") for row in rows[head:])
        for row in rows[head:]:
            m = _CELL_NUMBER_RE.fullmatch(row[n])
            if not m or not (m[2] or plain):
                continue
            others = [row[k] for k in name_first if k != n and row[k] and k not in foreign]
            weight = float(m[1])
            bundle = next((b for cell in others if (b := split_bundle(cell, weight))), [])
            if bundle:
                out += bundle
                continue
            drops, names = [], []
            for cell in others:
                if _CELL_NUMBER_RE.fullmatch(cell):
                    continue
                drop, rest = extract_drop_lowest(cell)
                if drop:
                    drops.append(drop)
                names.append(rest)
            drop = max(drops, key=lambda d: d.count or 0, default=None)
            entry = next((e for name in names if (e := _entry(name, weight, drop))), None)
            if entry:
                out.append(entry)
        return out

    if len(schemes) >= 2:
        return _TableWeights(schemes={key: column(n) for n, key in schemes.items()})
    options = [column(n) for n in (own or [n for n in range(width) if n not in foreign])]
    if not any(options) and not own:
        options = [[e for row in rows for e in parse_weight_line(" ".join(c for n, c in enumerate(row) if c and n not in foreign))]]
    return _TableWeights(_best([_combined(o) for o in options]))


def _columns_as_tables(segments: list[Segment]) -> list[Segment]:
    """PDF tables without lines come out as text: a heading with several course codes (or schemes),
    then rows with that many percentages. They become real tables here."""
    out: list[Segment] = []
    for segment in segments:
        if segment.rows is not None:
            out.append(segment)
            continue
        lines: list[str] = []
        rows: list[list[str]] = []
        heads: list[str] = []
        for line in segment.lines:
            text = _normalize(line)
            if "%" not in text:
                found = course_codes(text)
                if len(found) < 2:
                    found = [m[0] for m in _SCHEME_RE.finditer(text)]
                if len(found) >= 2 and len(text) <= 120:
                    if rows:
                        out.append(Segment(rows=[["", *heads], *rows]))
                        rows = []
                    heads = found
            numbers = re.findall(r"(?:\d{1,3}(?:\.\d+)?\s*%|(?<=\s)[-–—](?=\s|$))", text)
            m = (
                heads and len(numbers) == len(heads) and len(text) <= 400
                and re.match(r"^(.*?[A-Za-z].*?)\s+(?=(?:\d{1,3}(?:\.\d+)?\s*%|[-–—]\s))", text)
            )
            if m:
                if lines:
                    out.append(Segment(lines=lines))
                    lines = []
                rows.append([m[1], *numbers])
            else:
                if rows:
                    out.append(Segment(rows=[["", *heads], *rows]))
                    rows, heads = [], []
                lines.append(line)
        if lines:
            out.append(Segment(lines=lines))
        if rows:
            out.append(Segment(rows=[["", *heads], *rows]))
    return out


# ---------------------------------------------------------------- choosing between parts of a document


def _without_parents(entries: list[Category]) -> list[Category]:
    """"Exams 60%" followed by "Midterm 20%" and "Final 40%" counts only once."""
    out = list(entries)
    n = 0
    while n < len(out) and weight_total(out) > 100.5:
        running = 0.0
        for end in range(n + 1, len(out)):
            running += out[end]["weight"]
            if end > n + 1 and abs(running - out[n]["weight"]) < 0.01:
                del out[n]
                n -= 1
                break
            if running > out[n]["weight"]:
                break
        n += 1
    return out


def _numbered(entries: list[Category]) -> list[Category]:
    """Two rows called "Midterm" become "Midterm 1" and "Midterm 2"."""
    names = [e["name"].lower() for e in entries]
    seen: dict[str, int] = {}
    out = []
    for entry, name in zip(entries, names):
        if names.count(name) > 1:
            seen[name] = seen.get(name, 0) + 1
            entry = {**entry, "name": f"{entry['name']} {seen[name]}"}
        out.append(entry)
    return out


def _combined(entries: list[Category]) -> list[Category]:
    """Repeated names are either the same category said twice, or several with one name."""
    once: dict[str, Category] = {}
    for entry in entries:
        key = entry["name"].lower()
        if key not in once:
            once[key] = dict(entry)
        else:
            once[key]["dropLowest"] = max(once[key]["dropLowest"], entry["dropLowest"])
    options = [list(once.values())]
    if len(once) < len(entries):
        options.append(_numbered(entries))
    return _best([o for option in options for o in (option, _without_parents(option))])


def _best(options: list[list[Category]]) -> list[Category]:
    """The option whose weights are closest to 100%; the first one on a tie."""
    options = [o for o in options if o]
    return min(options, key=lambda o: abs(weight_total(o) - 100) if not is_complete(o) else 0) if options else []


_HEADING_SKIP_RE = re.compile(r"prereq|coreq|credit\s+for|may\s+not|transfer|equivalent|students?\b", re.I)


def _own_segments(segments: list[Segment], code: str, listings: Iterable[str]) -> list[Segment]:
    """Without the parts under a heading for another course that shares this syllabus."""

    def heading(line: str) -> list[str]:
        text = _normalize(line)
        if len(text) > 80 or "%" in text or _HEADING_SKIP_RE.search(text):
            return []
        return course_codes(text)

    headings = [found for s in segments if s.rows is None for line in s.lines if (found := heading(line))]
    shared = set(listings) | ({c for found in headings for c in found} if any(code in f for f in headings) else set())
    out: list[Segment] = []
    foreign = False
    for segment in segments:
        if segment.rows is not None:
            if not foreign:
                out.append(segment)
            continue
        kept = []
        for line in segment.lines:
            found = heading(line)
            if found and code in found:
                foreign = False
            elif found and len(shared) > 1 and set(found) <= shared:
                foreign = True
            if not foreign:
                kept.append(line)
        if kept:
            out.append(Segment(lines=kept))
    return out


_SCHEME_LINE_RE = re.compile(rf"^\W*(?:(?:grading|marking|grade|weighting)\s+)?{_SCHEME_RE.pattern}\W*(?P<rest>.*)$", re.I)
_SCHEME_INLINE_RE = re.compile(rf"(?<=[\s;,.(/])(?={_SCHEME_RE.pattern.replace('?P<id>', '?:')}\s*[:(=\-–—])", re.I)


def _find_schemes(segments: list[Segment], tables: dict[int, _TableWeights]) -> dict[str, list[Category]]:
    """{"A": [...], "B": [...]} when the syllabus gives two or more complete weight schemes."""
    for table in tables.values():
        good = {key: entries for key, entries in table.schemes.items() if is_complete(entries)}
        if len(good) >= 2:
            return good

    schemes: dict[str, list[Category]] = {}
    common: list[Category] = []
    current: str | None = None
    quiet = 0  # lines since the last weight
    for n, segment in enumerate(segments):
        if segment.rows is not None:
            found = tables[n].categories
            if current:
                schemes[current] += found
            elif not schemes:
                common += found
            quiet = 0
            continue
        for line in "\n".join(_SCHEME_INLINE_RE.sub("\n", _normalize(x)) for x in segment.lines).split("\n"):
            m = _SCHEME_LINE_RE.match(_BULLET_RE.sub("", line.strip()))
            if m and (key := _scheme_id(line)):
                current = None if schemes.get(key) else key
                if current:
                    schemes[current] = []
                line, quiet = m["rest"], 0
            entries = parse_weight_line(line)
            if entries:
                quiet = 0
                if current:
                    schemes[current] += entries
                elif not schemes:
                    common += entries
            else:
                quiet += 1
                if quiet > 5:
                    current = None
    schemes = {key: _combined(entries) for key, entries in schemes.items() if entries}
    if len(schemes) < 2:
        return {}
    shared = _combined(common)
    if shared and not any(is_complete(e) for e in schemes.values()):
        joined = {key: shared + entries for key, entries in schemes.items()}
        if all(is_complete(entries) for entries in joined.values()):
            schemes = joined
    good = {key: entries for key, entries in schemes.items() if is_complete(entries)}
    return good if len(good) >= 2 else {}


def _merge_schemes(schemes: dict[str, list[Category]]) -> tuple[list[Category], list[dict[str, Any]]]:
    """The first scheme as categories, the others as AltScheme. A category missing from one counts 0% there."""
    categories: list[Category] = []
    weights: dict[str, dict[str, float]] = {}

    def same(name: str, taken: set[str]) -> str | None:
        options = [c["name"] for c in categories if c["name"] not in taken]
        exact = next((o for o in options if o.lower() == name.lower()), None)
        if exact:
            return exact
        close = [o for o in options if bucket_of(o) == bucket_of(name) and _number_of(o) == _number_of(name)]
        return close[0] if len(close) == 1 else None

    for n, (key, entries) in enumerate(sorted(schemes.items())):
        taken: set[str] = set()
        for entry in entries:
            name = same(entry["name"], taken)
            if name is None:
                name = entry["name"]
                categories.append({**entry, "weight": entry["weight"] if n == 0 else 0})
            else:
                known = next(c for c in categories if c["name"] == name)
                known["dropLowest"] = max(known["dropLowest"], entry["dropLowest"])
            taken.add(name)
            weights.setdefault(key, {})[name] = entry["weight"]
    _, *others = sorted(schemes)
    names = [c["name"] for c in categories]
    alts = [
        {"label": f"Scheme {chr(66 + n)}", "weights": {name: weights[key].get(name, 0) for name in names}}
        for n, key in enumerate(others)
    ]
    primary = {c["name"]: c["weight"] for c in categories}
    return categories, [alt for alt in alts if alt["weights"] != primary]


def _apply_drop_sentences(categories: list[Category], segments: list[Segment]) -> list[str]:
    """Rules in their own sentence, e.g. "The lowest two quizzes are dropped". Returns those that fit no category."""
    unclear = [f"{c['name']}: the syllabus does not say how many are dropped" for c in categories if c.pop("unclearDrop", False)]
    previous: Category | None = None
    for line in _sentences(segments):
        mine = parse_weight_line(line)
        if mine:
            names = {e["name"].lower() for e in mine}
            previous = next((c for c in categories if c["name"].lower() in names), None)
            continue
        drop, _ = extract_drop_lowest(line)
        if not drop or re.search(r"\bscheme|\boption\s+[A-D12]\b", line, re.I):
            continue
        kinds = set(kinds_of(line)) - {"final"}
        fits = [c for c in categories if kinds & set(kinds_of(c["name"]))]
        fits = fits or [c for c in categories if c["name"].lower().rstrip("s") in line.lower()]
        if not fits and not kinds and previous is not None and len(line) <= 120:
            fits = [previous]
        if len(fits) == 1 and drop.count is not None:
            # Dropping everything in a category can only be a misread sentence.
            fits[0]["dropLowest"] = max(fits[0]["dropLowest"], drop.count)
        elif fits or kinds:
            unclear.append(line[:160])
    return list(dict.fromkeys(unclear))


def _sentences(segments: list[Segment]) -> list[str]:
    """Sentences, with lines that a PDF wrapped put back together. Table rows stay separate."""
    out: list[str] = []
    for segment in segments:
        if segment.rows is not None:
            out += [" ".join(c for c in row if c) for row in segment.rows]
            continue
        joined: list[str] = []
        for line in segment.lines:
            wrapped = joined and not re.search(r"[.;:!?%)]\s*$", joined[-1]) and re.match(r"[a-z(]", line)
            if wrapped:
                joined[-1] += f" {line}"
            else:
                joined.append(line)
        for line in joined:
            out += [s.strip() for s in re.split(r"(?<=[a-z)%][.!?])\s+(?=[A-Z])", _normalize(line)) if s.strip()]
    return out


# ---------------------------------------------------------------- letter cutoffs

_LETTER = r"(?P<letter>[ABCD][+\-]?)"
_LOW = r"(?P<low>\d{1,3}(?:\.\d+)?)"
_HIGH = r"(?P<high>\d{1,3}(?:\.\d+)?)"
_LETTER_FIRST_RE = re.compile(
    rf"(?<![A-Za-z0-9+\-]){_LETTER}(?=[\s:|=(≥>\d])\s*[:|=(\-–—]*\s*(?:>=|≥|>|from|at\s+least)?\s*{_LOW}\s*%?\s*\+?"
    rf"(?:\s*(?:-|–|—|to)\s*(?:<\s*)?{_HIGH}\s*%?)?\)?")
_LETTER_LAST_RE = re.compile(
    rf"(?<![\d.]){_LOW}\s*%?\s*(?:(?:-|–|—|to)\s*(?:<\s*)?{_HIGH}\s*%?|\+|and\s+(?:above|up|over))?\s*[:|=)\-–—]*\s*{_LETTER}(?![A-Za-z0-9+])")


def _scale(matches: list[re.Match[str]]) -> list[list[Any]] | None:
    runs: list[list[re.Match[str]]] = []
    for m in matches:
        if runs and m.start() - runs[-1][-1].end() <= 40:
            runs[-1].append(m)
        else:
            runs.append([m])
    best: list[list[Any]] | None = None
    for run in runs:
        scale: dict[str, float] = {}
        for m in run:
            low, high = float(m["low"]), float(m["high"]) if m["high"] else None
            scale.setdefault(m["letter"], low if high is None else min(low, high))
        rows = sorted(scale.items(), key=lambda row: _LETTER_RANK[row[0]])
        values = [value for _, value in rows]
        falling = all(a > b for a, b in zip(values, values[1:]))
        if len(rows) < 4 or not falling or not 60 <= values[0] <= 100:
            continue
        if best is None or len(rows) > len(best):
            best = [[letter, tidy(value)] for letter, value in rows]
    return best


def parse_letter_cutoffs(text: str) -> list[list[Any]] | None:
    """[[letter, minimum], ...] best first, or None.

    Needs at least four letters whose minimums fall in order, so stray text like "A 3" is ignored.
    """
    flat = re.sub(r"([ABCD])[−–](?=[\s:|=(≥>\d])", r"\1-", text or "").replace("−", "-")
    flat = " ".join(flat.split())
    first = list(_LETTER_FIRST_RE.finditer(flat))
    last = list(_LETTER_LAST_RE.finditer(flat))
    # "95-100 A+ 90-94 A" would also fit letter-first, one row off. What comes first decides.
    orders = [last, first] if last and (not first or last[0].start() < first[0].start()) else [first, last]
    return next((scale for matches in orders if (scale := _scale(matches))), None)


# ---------------------------------------------------------------- exam hurdles

_MUST_RE = re.compile(r"\b(?:must|need(?:s|ed)?|required?|have\s+to|has\s+to|in\s+order\s+to|cannot|can\s+not|will\s+(?:fail|not\s+pass|receive)|necessary)\b", re.I)
_EXAM_WORD = r"(?:exam(?:ination)?s?|mid[\s-]*terms?|finals?)"
_PASS_EXAM_RE = re.compile(
    rf"\bpass(?:ing)?\b(?:\s+(?:grade|mark|average|score))?(?:\s+(?:on|in|the|a|an|of|both|all|each|their|weighted|average|combined|total|overall|your)\b)*"
    rf"[^.;]{{0,30}}?\b{_EXAM_WORD}\b", re.I)
_PERCENT_EXAM_RE = re.compile(
    rf"(?:at\s+least|minimum(?:\s+\w+){{0,3}}|or\s+(?:higher|better|more)|less\s+than|below)[^.;]*?\b{_EXAM_WORD}\b|"
    rf"\b{_EXAM_WORD}\b[^.;]*?(?:at\s+least|minimum|less\s+than|below)", re.I)
_PROTECTED_RE = re.compile(r"(?<![A-Za-z])([A-D][+\-]?)\s+(?:grade\s+)?or\s+(?:higher|better|above)")


def parse_exam_hurdles(text: str | list[str], category_names: list[str]) -> list[dict[str, Any]]:
    """Rules such as "must pass the weighted exam average to get a D or higher", as Hurdle of types.ts."""
    exams = [n for n in category_names if {"midterm", "final", "exam"} & set(kinds_of(n))]
    if not exams:
        return []
    sentences = text if isinstance(text, list) else _sentences(text_segments(text))
    out: list[dict[str, Any]] = []
    for sentence in sentences:
        if len(sentence) > 600 or not _MUST_RE.search(sentence):
            continue
        percent = _first_pct(sentence)
        if not (_PASS_EXAM_RE.search(sentence) or percent and _PERCENT_EXAM_RE.search(sentence)):
            continue
        together = re.search(r"\b(?:average|combined|weighted|total|overall|exams)\b", sentence, re.I)
        named = {kind for kind in ("midterm", "final") if kind in kinds_of(sentence)}
        if named == {"final"} and not together:
            label, used = "Final exam", [n for n in exams if "final" in kinds_of(n)]
        elif named == {"midterm"} and not together:
            label, used = "Midterm exams", [n for n in exams if "midterm" in kinds_of(n)]
        else:
            label, used = "Weighted exam average", exams
        minimum = tidy(percent) if percent and 20 <= percent <= 90 else 50
        if not used or any(h["categories"] == used for h in out):
            continue
        m = _PROTECTED_RE.search(sentence)
        protected = m[1] if m else "D"
        cap = LETTERS[min(_LETTER_RANK[protected] + 1, len(LETTERS) - 1)]
        out.append({
            "label": label, "categories": used, "minPercent": minimum, "failCapLetter": cap,
            "note": f"You need at least {minimum}% on this to get {protected} or higher.",
        })
    return out


# ---------------------------------------------------------------- matching titles

# The same list as DIVERGENT in scheme.ts: syntax that Python and JavaScript read differently.
_DIVERGENT_RE = re.compile(r"\(\?P|\(\?[aiLmsux-]+[:)]|\(\?<[A-Za-z_]|\\[AZzkpPuU]|\(\?\(|\(\?#|\(\?>|[*+?}]\+")


def _escape(text: str) -> str:
    return re.sub(r"([.*+?^${}()|\[\]\\])", r"\\\1", text)


def match_is_portable(match: str) -> bool:
    """Whether scheme.ts accepts the pattern too."""
    if not match.strip() or len(match) > 300 or _DIVERGENT_RE.search(match):
        return False
    try:
        re.compile(match, re.IGNORECASE)
    except re.error:
        return False
    return True


def _extra_words(name: str) -> list[str]:
    """Words that tell apart two categories of the same kind, e.g. "reading" in "Reading Quizzes"."""
    for _, in_name, _ in _KINDS:
        name = in_name.sub(" ", name)
    words = [w for w in re.findall(r"[a-z]+", name.lower()) if len(w) > 2 and w not in _STOPWORDS]
    return [re.sub(r"ies$|(?<!s)s$", "", w) if len(w) > 4 else w for w in words][:3]


def _number_of(name: str) -> int | None:
    """2 for "Midterm 2" and "Midterm II"."""
    m = re.search(r"\b(?:(\d{1,2})|(i{1,3}|iv))\s*(?:exam|test)?$", name.strip(), re.I)
    if not m:
        return None
    return int(m[1]) if m[1] else ["i", "ii", "iii", "iv"].index(m[2].lower()) + 1


def _is_list(name: str) -> bool:
    return bool(re.search(r"\band\b|&|/|,|\+|\bor\b", name, re.I))


def synthesize_match(name: str, all_names: Iterable[str] = (), titles: Iterable[str] = ()) -> str:
    """A pattern for the titles of a category, readable by both Python and JavaScript.

    `all_names` are the course's categories: "Quizzes" must not take "Lab Quiz 1" when there is a
    category "Lab Quizzes". `titles` are known members, used when the name fits none of them.
    """
    kinds, words = kinds_of(name), _extra_words(name)
    others = [n for n in all_names if n.lower() != name.lower()]
    number = _number_of(name)
    # "Tests" next to a "Final Exam" must not take the final.
    other_kinds = {kind for other in others for kind in kinds_of(other)}
    exams = [word for kind, word in (("midterm", r"mid[\s-]*term"), ("final", "final")) if kind not in other_kinds]
    not_final = r"(?!.*\bfinal)" if "final" in other_kinds else ""
    patterns = {kind: pattern for kind, _, pattern in _KINDS}
    patterns["exam"] = rf"^{not_final}.*\b(?:{'|'.join(['exam', 'test', *exams])})"

    unwanted: list[str] = []
    if not _is_list(name):
        for other in others:
            extra = set(kinds_of(other)) - set(kinds)
            if _is_list(other) or not set(kinds) <= set(kinds_of(other)):
                continue
            if extra:
                unwanted += [patterns[kind] for kind in sorted(extra)]
            elif kinds and not words and _extra_words(other):
                unwanted.append(".*".join(rf"\b{w}" for w in _extra_words(other)))
    shares_kind = any(set(kinds_of(o)) == set(kinds) and _extra_words(o) != words for o in others)
    wanted = [patterns[kind] for kind in kinds]
    if not kinds or shares_kind:
        wanted += [rf"\b{w}" for w in words]

    if not wanted:
        match = _escape(name.strip())
    elif len(wanted) == 1 or _is_list(name):
        match = "|".join(wanted)
        if number and len(wanted) == 1:
            n = number
            roman = {1: "i", 2: "ii", 3: "iii", 4: "iv"}.get(n)
            match = rf"(?:{match})\D{{0,15}}(?:0?{n}\b{rf'|\b{roman}\b' if roman else ''})"
    else:
        match = "".join(f"(?=.*(?:{w}))" for w in wanted)
    if unwanted:
        block = "".join(f"(?!.*(?:{u}))" for u in dict.fromkeys(unwanted))
        match = f"^{block}{match}" if match.startswith("(?=") else f"^{block}.*(?:{match})"
    elif match.startswith("(?="):
        match = f"^{match}"

    titles = [t for t in titles if t]
    if titles and not any(re.search(match, t, re.I) for t in titles):
        first = {m[0].lower() for t in titles if (m := re.match(r"[A-Za-z]+", t.strip()))}
        if len(first) == 1:
            match = rf"^{first.pop()}"
    return match if match_is_portable(match) else _escape(name.strip())[:300]


# ---------------------------------------------------------------- a whole document


def parse_segments(segments: list[Segment], code: str = "", listings: Iterable[str] = ()) -> Syllabus:
    """Everything about grading in one document, for the course `code` only."""
    segments = _columns_as_tables(_own_segments(segments, code, listings) if code else segments)
    tables = {n: _parse_table(s.rows, code) for n, s in enumerate(segments) if s.rows}
    out = Syllabus(text=segments_text(segments), cutoffs=parse_letter_cutoffs(segments_text(segments)))

    schemes = _find_schemes(segments, tables)
    if schemes:
        out.categories, out.alt_schemes = _merge_schemes(schemes)
    else:
        out.categories = _best_block(segments, tables)
    out.categories = [dict(c) for c in out.categories]
    out.unclear_drops = _apply_drop_sentences(out.categories, segments)
    return out


def _best_block(segments: list[Segment], tables: dict[int, _TableWeights]) -> list[Category]:
    """Weights that stand together. Separate parts are only added up when no part reaches 100%."""
    blocks: list[list[Category]] = []
    for n, segment in enumerate(segments):
        if segment.rows is not None:
            blocks.append(tables[n].categories)
            continue
        block: list[Category] = []
        quiet, name = 0, ""
        for line in segment.lines:
            entries = parse_weight_line(line)
            if not entries and name and re.fullmatch(rf"\W*{_PCT}\W*", _normalize(line)):
                entries = parse_weight_line(f"{name}: {line}")  # the name on one line, its weight on the next
            if entries:
                block += entries
                quiet = 0
            else:
                quiet += 1
                if quiet > 8 and block:
                    blocks.append(block)
                    block = []
            name = "" if "%" in line or len(line) > 80 else line
        blocks.append(block)
    blocks = [_combined(b) for b in blocks if b]
    complete = [b for b in blocks if is_complete(b) and len(b) > 1]
    if complete:
        return complete[0]
    return _best([*blocks, _combined([e for b in blocks for e in b])])


# ---------------------------------------------------------------- documents on Canvas

SYLLABUS_NAME_RE = re.compile(
    r"syllab|outline|course[-_ ]?info|grading|evaluation|marking[-_ ]scheme|grade[-_ ]breakdown|assessment[-_ ]plan", re.I)
_NOT_SYLLABUS_RE = re.compile(r"rubric|solution|lecture|slides|example|sample|essay\s+outline|draft", re.I)
_FILE_LINK_RE = re.compile(r"/files/(\d+)")


@dataclass
class Document:
    label: str
    segments: list[Segment]


def _looks_like_syllabus(name: Any) -> bool:
    return bool(SYLLABUS_NAME_RE.search(str(name or ""))) and not _NOT_SYLLABUS_RE.search(str(name or ""))


def gather_documents(client: CanvasClient, spec: CourseSpec) -> tuple[list[Document], bool]:
    """(the syllabus page, grading pages and syllabus PDFs, whether Canvas answered).

    At most MAX_DOCUMENTS in all. Files linked from the syllabus page come before those found by name.
    """
    base = f"/api/v1/courses/{spec.canvas_id}"
    documents: list[Document] = []
    file_ids: list[str] = []
    if spec.syllabus_body:
        documents.append(Document("Canvas syllabus", html_segments(spec.syllabus_body)))
        file_ids += _FILE_LINK_RE.findall(spec.syllabus_body)

    pages = client.get_all(f"{base}/pages", {"per_page": 100})
    for page in pages or []:
        if not isinstance(page, dict) or not _looks_like_syllabus(page.get("title")) or not page.get("url"):
            continue
        if len(documents) >= MAX_DOCUMENTS:
            break
        full = client.get_json(f"{base}/pages/{urllib.parse.quote(str(page['url']), safe='')}")
        body = full.get("body") if isinstance(full, dict) else None
        if body:
            documents.append(Document(f"Canvas page “{page['title']}”", html_segments(str(body))))
            file_ids += _FILE_LINK_RE.findall(str(body))

    known: dict[str, dict] = {}
    for word in ("syllabus", "outline"):
        for row in client.get_all(f"{base}/files", {"search_term": word, "per_page": 50}) or []:
            if isinstance(row, dict) and row.get("id") and _looks_like_syllabus(row.get("display_name")):
                known[str(row["id"])] = row
    # Courses often hide the Files page, but a file listed in a module can still be opened.
    modules = client.get_all(f"{base}/modules", {"include[]": "items", "per_page": 100})
    for module in modules or []:
        for item in (module.get("items") if isinstance(module, dict) else None) or []:
            if isinstance(item, dict) and item.get("type") == "File" and _looks_like_syllabus(item.get("title")):
                known.setdefault(str(item.get("content_id")), {})

    for file_id in dict.fromkeys([*file_ids, *known]):
        if len(documents) >= MAX_DOCUMENTS:
            break
        row = known.get(file_id) or client.get_json(f"{base}/files/{file_id}")
        if not isinstance(row, dict) or not row.get("url"):
            continue
        name = str(row.get("display_name") or "syllabus.pdf")
        if not name.lower().endswith(".pdf") and row.get("content-type") != "application/pdf":
            continue
        if (_num(row.get("size")) or 0) > MAX_DOCUMENT_BYTES:
            HEALTH.warn("syllabus", f"{name} is too large to read.", spec.slug)
            continue
        data = client.get_bytes(urllib.parse.urljoin(CANVAS_BASE_URL, str(row["url"])), max_bytes=MAX_DOCUMENT_BYTES)
        segments = pdf_segments(data) if data else []
        if segments:
            documents.append(Document(f"Canvas file “{name}”", segments))
    return documents, not (pages is None and modules is None and not documents)
