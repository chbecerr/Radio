"""Settings loaded from .env (never sent to the browser except non-secret fields)."""
from __future__ import annotations

import os
from pathlib import Path

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
load_dotenv(ROOT / ".env")


def _f(name: str, default: float) -> float:
    try:
        return float(os.getenv(name, default))
    except ValueError:
        return default


def _i(name: str, default: int) -> int:
    try:
        return int(os.getenv(name, default))
    except ValueError:
        return default


GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "").strip()
# Newest Flash TTS model with multi-speaker support (Gemini 3.8 Flash TTS, Interactions API, v1beta).
GEMINI_TTS_MODEL = os.getenv("GEMINI_TTS_MODEL", "gemini-3.8-flash-tts").strip()
# Optional API endpoint override (e.g. a corporate proxy); leave empty for Google's default.
GEMINI_BASE_URL = os.getenv("GEMINI_BASE_URL", "").strip()
# "auto" picks the Interactions API for gemini-3.8+ models and generateContent for older
# models such as gemini-2.5-flash-preview-tts / gemini-3.1-flash-tts-preview.
GEMINI_TTS_API = os.getenv("GEMINI_TTS_API", "auto").strip().lower()
# Mock mode renders placeholder audio locally without calling Google (for testing).
MOCK_TTS = os.getenv("MOCK_TTS", "").strip().lower() in ("1", "true", "yes") or not GEMINI_API_KEY

MAX_SPEAKERS = max(1, _i("TTS_MAX_SPEAKERS", 2))
CHUNK_MIN_TURNS = _i("CHUNK_MIN_TURNS", 8)
CHUNK_MAX_TURNS = _i("CHUNK_MAX_TURNS", 12)
CHUNK_MAX_CHARS = _i("CHUNK_MAX_CHARS", 1800)

TTS_CONCURRENCY = max(1, _i("TTS_CONCURRENCY", 2))
TTS_RPM = max(1, _i("TTS_RPM", 20))  # requests per minute budget
TTS_MAX_ATTEMPTS = max(1, _i("TTS_MAX_ATTEMPTS", 3))
TTS_TIMEOUT = _f("TTS_TIMEOUT", 120.0)
PREBUFFER_CHUNKS = max(1, _i("PREBUFFER_CHUNKS", 2))

SAMPLE_RATE = 24000  # Gemini TTS outputs 24 kHz, 16-bit, mono PCM
MP3_BITRATE_K = _i("MP3_BITRATE_K", 96)

# Pricing for the cost estimate (USD per 1M tokens). Check Google's pricing page.
PRICE_INPUT_PER_M = _f("TTS_PRICE_INPUT_PER_M", 0.50)
PRICE_OUTPUT_PER_M = _f("TTS_PRICE_OUTPUT_PER_M", 9.00)
CHARS_PER_INPUT_TOKEN = _f("TTS_CHARS_PER_TOKEN", 4.0)
AUDIO_TOKENS_PER_SEC = _f("TTS_AUDIO_TOKENS_PER_SEC", 25.0)

EPISODES_DIR = Path(os.getenv("EPISODES_DIR", ROOT / "episodes"))
VOICES_FILE = Path(os.getenv("VOICES_FILE", ROOT / "voices.json"))
SETTINGS_FILE = Path(os.getenv("SETTINGS_FILE", ROOT / "settings.json"))
FFMPEG = os.getenv("FFMPEG_BIN", "ffmpeg")

EPISODES_DIR.mkdir(parents=True, exist_ok=True)


def resolved_api() -> str:
    if GEMINI_TTS_API in ("interactions", "generate_content"):
        return GEMINI_TTS_API
    m = GEMINI_TTS_MODEL.lower()
    legacy = ("2.5" in m) or ("3.1" in m) or ("preview-tts" in m)
    return "generate_content" if legacy else "interactions"
