"""Parse a talk-radio script into a flat list of events.

Script format (forgiving):
    #CAST NAME | male/female | role | optional style note
    [SEGMENT] title            (optionally "[SEGMENT] title | type")
    [JINGLE] text
    [SFX] phone_ring | chime | whoosh
    NAME: dialogue with optional [laughs] tags
    (pause N)
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field, asdict

ROLES = ("host", "cohost", "caller", "announcer", "guest")
SEGMENT_TYPES = ("intro", "talk", "interview", "calls", "news", "ad", "outro")

_CAST_RE = re.compile(r"^\s*#\s*cast\b[\s:]*(.*)$", re.I)
_TAG_LINE_RE = re.compile(r"^\s*[\[{(<]\s*(segment|jingle|sfx|sound|fx)\s*[\]})>]\s*[:\-–]?\s*(.*)$", re.I)
_PAUSE_RE = re.compile(r"^\s*[\[(]\s*pause\s*[:=]?\s*([\d.]+)?\s*(s|sec|secs|seconds)?\s*[\])]\s*$", re.I)
_INLINE_PAUSE_RE = re.compile(r"[\[(]\s*pause\s*[:=]?\s*([\d.]+)?\s*(?:s|sec|secs|seconds)?\s*[\])]", re.I)
# NAME: text  — tolerate **NAME**:, NAME -, "NAME (on phone):"
_SPEAKER_RE = re.compile(
    r"^\s*[*_]{0,2}([A-Za-z][A-Za-z0-9 .'\-]{0,40}?)[*_]{0,2}\s*(?:\(([^)]{0,40})\))?\s*[*_]{0,2}\s*[:：]\s*(.+)$"
)
_DELIVERY_TAG_RE = re.compile(r"\[([a-zA-Z][a-zA-Z \-]{0,30})\]")


@dataclass
class CastMember:
    name: str
    gender: str = "unknown"  # male | female | unknown
    role: str = "guest"
    style: str = ""
    declared: bool = True


@dataclass
class Event:
    kind: str  # segment | jingle | sfx | line | pause
    text: str = ""
    speaker: str = ""
    seconds: float = 0.0
    segment_type: str = ""
    index: int = 0


@dataclass
class Script:
    cast: dict[str, CastMember] = field(default_factory=dict)
    events: list[Event] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    title: str = ""

    def to_dict(self) -> dict:
        return {
            "title": self.title,
            "cast": {k: asdict(v) for k, v in self.cast.items()},
            "events": [asdict(e) for e in self.events],
            "warnings": self.warnings,
        }


def norm_name(name: str) -> str:
    name = re.sub(r"[*_]", "", name).strip()
    name = re.sub(r"\s+", " ", name)
    return name.upper()


def _norm_gender(s: str) -> str:
    s = s.strip().lower()
    if s.startswith(("f", "w")) or s in ("she", "her", "girl", "lady"):
        return "female"
    if s.startswith("m") or s in ("he", "him", "guy", "boy"):
        return "male"
    return "unknown"


def _norm_role(s: str) -> str:
    s = s.strip().lower().replace("-", "").replace(" ", "")
    if not s:
        return ""
    if s.startswith("co"):
        return "cohost"
    for r in ROLES:
        if s.startswith(r[:4]):
            return r
    if "phone" in s or "listener" in s:
        return "caller"
    if "anchor" in s or "dj" in s or "presenter" in s:
        return "host"
    if "voice" in s or "narr" in s:
        return "announcer"
    return "guest"


def infer_segment_type(title: str) -> str:
    t = title.lower()
    rules = [
        ("calls", ("call", "phone", "line", "listener", "caller", "mailbag")),
        ("news", ("news", "headline", "weather", "traffic", "sports")),
        ("ad", ("ad ", "ads", "advert", "sponsor", "commercial", "promo")),
        ("intro", ("intro", "open", "welcome", "cold open", "top of")),
        ("outro", ("outro", "close", "sign off", "sign-off", "goodbye", "wrap")),
        ("interview", ("interview", "guest", "conversation with", "sit down")),
    ]
    for typ, kws in rules:
        if any(k in t for k in kws):
            return typ
    return "talk"


def _normalize_sfx(name: str) -> str:
    n = re.sub(r"[^a-z]", "", name.lower())
    if "ring" in n or "phone" in n:
        return "phone_ring"
    if "chime" in n or "bell" in n or "ding" in n:
        return "chime"
    if "whoosh" in n or "swoosh" in n or "swish" in n or "transition" in n:
        return "whoosh"
    return n or "whoosh"


def parse_script(text: str) -> Script:
    sc = Script()
    seg_type = "talk"
    for lineno, raw in enumerate(text.replace("\r\n", "\n").split("\n"), 1):
        line = raw.strip().strip("﻿")
        if not line:
            continue

        m = _CAST_RE.match(line)
        if m:
            body = m.group(1)
            sep = r"\s*\|\s*" if "|" in body else r"\s*[,;]\s*"
            parts = [p.strip() for p in re.split(sep, body)]
            if "|" not in body and len(parts) > 4:  # commas inside the style note
                parts = parts[:3] + [", ".join(parts[3:])]
            if not parts or not parts[0]:
                sc.warnings.append(f"line {lineno}: empty #CAST line ignored")
                continue
            name = norm_name(parts[0])
            gender = _norm_gender(parts[1]) if len(parts) > 1 else "unknown"
            role = _norm_role(parts[2]) if len(parts) > 2 else "guest"
            style = " ".join(p for p in parts[3:] if p) if len(parts) > 3 else ""
            # Tolerate swapped fields (role before gender)
            if gender == "unknown" and len(parts) > 2 and _norm_gender(parts[2]) != "unknown" and _norm_role(parts[1]) in ROLES:
                gender, role = _norm_gender(parts[2]), _norm_role(parts[1])
            sc.cast[name] = CastMember(name=name, gender=gender, role=role or "guest", style=style)
            continue

        if line.startswith("#"):
            # A "# Title" comment at the very top names the show
            if not sc.title and not sc.events:
                sc.title = line.lstrip("#").strip()
            continue

        m = _PAUSE_RE.match(line)
        if m:
            secs = float(m.group(1)) if m.group(1) else 1.0
            sc.events.append(Event(kind="pause", seconds=max(0.0, min(secs, 30.0))))
            continue

        m = _TAG_LINE_RE.match(line)
        if m:
            tag, rest = m.group(1).lower(), m.group(2).strip()
            if tag == "segment":
                title, _, typ = rest.partition("|")
                title = title.strip() or "Untitled segment"
                typ = typ.strip().lower()
                seg_type = typ if typ in SEGMENT_TYPES else infer_segment_type(title)
                sc.events.append(Event(kind="segment", text=title, segment_type=seg_type))
            elif tag == "jingle":
                if rest:
                    sc.events.append(Event(kind="jingle", text=rest, segment_type="jingle"))
            else:
                for s in re.split(r"\s*[|,]\s*", rest) or ["whoosh"]:
                    if s:
                        sc.events.append(Event(kind="sfx", text=_normalize_sfx(s)))
            continue

        m = _SPEAKER_RE.match(line)
        if m and not line.lower().startswith(("http:", "https:")):
            name = norm_name(m.group(1))
            body = m.group(3).strip()
            if name not in sc.cast:
                sc.cast[name] = CastMember(name=name, declared=False,
                                           role="caller" if m.group(2) and "phone" in m.group(2).lower() else "guest")
                sc.warnings.append(f"line {lineno}: '{name}' is not in #CAST; added with an auto-assigned voice")
            _append_line(sc, name, body, seg_type)
            continue

        # Continuation of the previous dialogue line, or stray text
        if sc.events and sc.events[-1].kind == "line":
            sc.events[-1].text += " " + line
        else:
            sc.warnings.append(f"line {lineno}: could not parse, ignored: {line[:60]}")

    if not sc.events or sc.events[0].kind != "segment":
        sc.events.insert(0, Event(kind="segment", text="Opening", segment_type="intro"))
    for i, e in enumerate(sc.events):
        e.index = i
    if not sc.title:
        sc.title = next((e.text for e in sc.events if e.kind == "segment"), "Radio Show")
    return sc


def _append_line(sc: Script, name: str, body: str, seg_type: str) -> None:
    """Split inline (pause N) markers into separate pause events."""
    pos = 0
    for m in _INLINE_PAUSE_RE.finditer(body):
        before = body[pos:m.start()].strip()
        if before:
            sc.events.append(Event(kind="line", speaker=name, text=before, segment_type=seg_type))
        secs = float(m.group(1)) if m.group(1) else 1.0
        sc.events.append(Event(kind="pause", seconds=max(0.0, min(secs, 30.0))))
        pos = m.end()
    rest = body[pos:].strip()
    if rest:
        sc.events.append(Event(kind="line", speaker=name, text=rest, segment_type=seg_type))


# ---- delivery tags -------------------------------------------------------

# Script tag -> Gemini 3.8 inline vocal tag
_TAG_MAP_38 = {
    "laugh": "<laugh>", "laughs": "<laugh>", "laughing": "<laugh>",
    "chuckle": "<chuckle>", "chuckles": "<chuckle>", "giggles": "<chuckle>",
    "sigh": "<sigh>", "sighs": "<sigh>",
    "gasp": "<gasp>", "gasps": "<gasp>",
    "pause": "<short pause>", "short pause": "<short pause>", "beat": "<short pause>",
    "long pause": "<long pause>",
    "uh-huh": "|uh-huh|", "mm-hmm": "|mm-hmm|", "mhm": "|mm-hmm|",
}


def convert_delivery_tags(text: str, api: str) -> tuple[str, list[str]]:
    """Return (text for TTS, list of tags turned into style hints).

    interactions API (Gemini 3.8 TTS) supports <laugh>, <chuckle>, <sigh>, <gasp>,
    <short pause>, <long pause>, |uh-huh|, |mm-hmm|. Other tags (e.g. [whispering])
    become style direction. The legacy generateContent models accept [bracket] tags as-is.
    """
    hints: list[str] = []
    if api != "interactions":
        return text, hints

    def repl(m: re.Match) -> str:
        tag = m.group(1).strip().lower()
        if tag in _TAG_MAP_38:
            return _TAG_MAP_38[tag]
        hints.append(tag)
        return ""

    out = _DELIVERY_TAG_RE.sub(repl, text)
    return re.sub(r"\s{2,}", " ", out).strip(), hints


def strip_tags(text: str) -> str:
    return re.sub(r"\s{2,}", " ", _DELIVERY_TAG_RE.sub("", text)).strip()
