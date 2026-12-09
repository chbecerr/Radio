"""Voice catalog, character->voice mapping (voices.json) and app settings (settings.json)."""
from __future__ import annotations

import json
import threading

from . import config
from .parser import Script

# Gemini's 30 prebuilt voices: (name, gender lean, character)
CATALOG = [
    ("Zephyr", "female", "Bright"), ("Puck", "male", "Upbeat"), ("Charon", "male", "Informative"),
    ("Kore", "female", "Firm"), ("Fenrir", "male", "Excitable"), ("Leda", "female", "Youthful"),
    ("Orus", "male", "Firm"), ("Aoede", "female", "Breezy"), ("Callirrhoe", "female", "Easy-going"),
    ("Autonoe", "female", "Bright"), ("Enceladus", "male", "Breathy"), ("Iapetus", "male", "Clear"),
    ("Umbriel", "male", "Easy-going"), ("Algieba", "male", "Smooth"), ("Despina", "female", "Smooth"),
    ("Erinome", "female", "Clear"), ("Algenib", "male", "Gravelly"), ("Rasalgethi", "male", "Informative"),
    ("Laomedeia", "female", "Upbeat"), ("Achernar", "female", "Soft"), ("Alnilam", "male", "Firm"),
    ("Schedar", "male", "Even"), ("Gacrux", "female", "Mature"), ("Pulcherrima", "female", "Forward"),
    ("Achird", "male", "Friendly"), ("Zubenelgenubi", "male", "Casual"), ("Vindemiatrix", "female", "Gentle"),
    ("Sadachbia", "male", "Lively"), ("Sadaltager", "male", "Knowledgeable"), ("Sulafat", "female", "Warm"),
]
VOICE_NAMES = [v[0] for v in CATALOG]
_GENDER = {v[0]: v[1] for v in CATALOG}

# Preferred voices per (role, gender), best first.
_ROLE_PREFS = {
    ("host", "male"): ["Puck", "Sadachbia", "Achird", "Fenrir", "Iapetus"],
    ("host", "female"): ["Zephyr", "Laomedeia", "Autonoe", "Sulafat", "Aoede"],
    ("cohost", "male"): ["Achird", "Umbriel", "Zubenelgenubi", "Algieba", "Puck"],
    ("cohost", "female"): ["Aoede", "Callirrhoe", "Leda", "Despina", "Sulafat"],
    ("caller", "male"): ["Zubenelgenubi", "Algenib", "Umbriel", "Enceladus", "Schedar", "Orus"],
    ("caller", "female"): ["Leda", "Callirrhoe", "Vindemiatrix", "Gacrux", "Achernar", "Erinome"],
    ("announcer", "male"): ["Charon", "Alnilam", "Orus", "Rasalgethi"],
    ("announcer", "female"): ["Kore", "Pulcherrima", "Erinome", "Gacrux"],
    ("guest", "male"): ["Sadaltager", "Rasalgethi", "Iapetus", "Schedar", "Algieba"],
    ("guest", "female"): ["Erinome", "Despina", "Gacrux", "Kore", "Vindemiatrix"],
}

DEFAULT_SEGMENT_STYLES = {
    "intro": "Lively talk radio opening, warm and energetic, big smile in the voice",
    "talk": "Lively talk radio, warm and conversational, quick natural back-and-forth",
    "interview": "Relaxed radio interview, curious and engaged, natural back-and-forth",
    "calls": "Call-in radio show, friendly host, natural phone conversation with real reactions",
    "news": "Crisp radio news read, authoritative and clear, measured pace",
    "ad": "Upbeat radio commercial read, punchy and persuasive",
    "outro": "Warm radio sign-off, relaxed and friendly",
    "jingle": "Punchy radio station ID, big announcer voice, energetic",
}
PACES = {
    "slow": "Speak at a slow, unhurried pace.",
    "normal": "",
    "brisk": "Speak at a brisk pace.",
    "fast": "Speak fast, like a high-energy radio show.",
}

_lock = threading.Lock()


def _load(path, default):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return default


def _save(path, data) -> None:
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2))
    tmp.replace(path)


def load_voices() -> dict:
    with _lock:
        return _load(config.VOICES_FILE, {})


def save_voices(data: dict) -> dict:
    clean = {}
    for name, v in (data or {}).items():
        if not isinstance(v, dict):
            continue
        voice = v.get("voice") if v.get("voice") in VOICE_NAMES else None
        if voice:
            clean[str(name).upper()[:60]] = {
                "voice": voice,
                "gender": v.get("gender", "unknown"),
                "role": v.get("role", "guest"),
            }
    with _lock:
        _save(config.VOICES_FILE, clean)
    return clean


def load_settings() -> dict:
    with _lock:
        s = _load(config.SETTINGS_FILE, {})
    styles = dict(DEFAULT_SEGMENT_STYLES)
    styles.update({k: v for k, v in (s.get("segment_styles") or {}).items() if isinstance(v, str)})
    pace = s.get("pace") if s.get("pace") in PACES else "normal"
    eq = s.get("caller_eq") if s.get("caller_eq") in ("split", "whole", "off") else "split"
    return {"segment_styles": styles, "pace": pace, "caller_eq": eq}


def save_settings(data: dict) -> dict:
    cur = load_settings()
    if isinstance(data.get("segment_styles"), dict):
        for k, v in data["segment_styles"].items():
            if k in DEFAULT_SEGMENT_STYLES and isinstance(v, str):
                cur["segment_styles"][k] = v.strip()[:400]
    if data.get("pace") in PACES:
        cur["pace"] = data["pace"]
    if data.get("caller_eq") in ("split", "whole", "off"):
        cur["caller_eq"] = data["caller_eq"]
    with _lock:
        _save(config.SETTINGS_FILE, cur)
    return cur


def assign_voices(script: Script) -> dict:
    """Make sure every character in the script has a voice; persist new assignments."""
    voices = load_voices()
    used = {v["voice"] for v in voices.values()}
    in_show: set[str] = {voices[n]["voice"] for n in script.cast if n in voices}
    changed = False
    alt = 0
    for name, cm in script.cast.items():
        if name in voices:
            continue
        gender = cm.gender
        if gender == "unknown":
            # Alternate genders for undeclared characters so voices stay distinct.
            gender = "female" if alt % 2 == 0 else "male"
            alt += 1
        role = cm.role if cm.role in ("host", "cohost", "caller", "announcer") else "guest"
        prefs = _ROLE_PREFS.get((role, gender), [])
        pool = prefs + [v for v in VOICE_NAMES if _GENDER[v] == gender and v not in prefs]
        choice = (next((v for v in pool if v not in in_show and v not in used), None)
                  or next((v for v in pool if v not in in_show), None)
                  or pool[0])
        voices[name] = {"voice": choice, "gender": cm.gender, "role": cm.role}
        in_show.add(choice)
        used.add(choice)
        changed = True
    if changed:
        with _lock:
            _save(config.VOICES_FILE, voices)
    return voices
