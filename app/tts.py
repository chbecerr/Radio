"""Gemini TTS client: request building, rate limiting, retries, and an offline mock."""
from __future__ import annotations

import asyncio
import base64
import heapq
import logging
import random
import re
import time
from dataclasses import dataclass, field

import numpy as np

from . import audio, config

log = logging.getLogger("radio.tts")


@dataclass
class Turn:
    speaker: str
    text: str          # text sent to TTS (delivery tags converted)
    display: str       # text shown in the transcript
    style: str = ""    # per-turn style direction


@dataclass
class TTSRequest:
    turns: list[Turn]
    voices: dict[str, str]          # speaker -> prebuilt voice
    style: str                      # chunk-level style direction
    chars_sent: int = 0
    meta: dict = field(default_factory=dict)

    @property
    def speakers(self) -> list[str]:
        seen: list[str] = []
        for t in self.turns:
            if t.speaker not in seen:
                seen.append(t.speaker)
        return seen


class TTSError(Exception):
    def __init__(self, msg: str, retryable: bool = True, retry_after: float | None = None):
        super().__init__(msg)
        self.retryable = retryable
        self.retry_after = retry_after


class RateLimiter:
    """Spaces request starts to stay under TTS_RPM and caps requests in flight.

    Waiting requests start in priority order (show order), so a retry of an early chunk
    goes ahead of later chunks instead of to the back of the queue.
    """

    def __init__(self, rpm: int, concurrency: int):
        self.interval = 60.0 / rpm
        self.slots = concurrency
        self.active = 0
        self.waiters: list[tuple[int, int, asyncio.Future]] = []
        self.seq = 0
        self._next = 0.0
        self.cooldown_until = 0.0
        self._timer: asyncio.TimerHandle | None = None

    async def acquire(self, priority: int = 0) -> None:
        fut = asyncio.get_running_loop().create_future()
        heapq.heappush(self.waiters, (priority, self.seq, fut))
        self.seq += 1
        self._pump()
        try:
            await fut
        except asyncio.CancelledError:
            if fut.done() and not fut.cancelled():
                self.release()  # granted just as we were cancelled
            else:
                self.waiters = [w for w in self.waiters if w[2] is not fut]
                heapq.heapify(self.waiters)
            raise

    def _pump(self) -> None:
        if self._timer:
            self._timer.cancel()
            self._timer = None
        while self.waiters and self.active < self.slots:
            now = time.monotonic()
            start = max(self._next, self.cooldown_until)
            if start > now:
                self._timer = asyncio.get_running_loop().call_later(start - now, self._pump)
                return
            _, _, fut = heapq.heappop(self.waiters)
            if fut.cancelled():
                continue
            self.active += 1
            self._next = now + self.interval
            fut.set_result(None)

    def release(self) -> None:
        self.active -= 1
        self._pump()

    def backoff(self, seconds: float) -> None:
        self.cooldown_until = max(self.cooldown_until, time.monotonic() + seconds)


_limiter: RateLimiter | None = None
_client = None


def limiter() -> RateLimiter:
    """One shared limiter per event loop (asyncio primitives are loop-bound)."""
    global _limiter
    loop = asyncio.get_running_loop()
    if _limiter is None or getattr(_limiter, "loop", None) is not loop:
        _limiter = RateLimiter(config.TTS_RPM, config.TTS_CONCURRENCY)
        _limiter.loop = loop
    return _limiter


def _get_client():
    global _client
    if _client is None:
        from google import genai
        opts = {"api_version": "v1beta"}
        if config.GEMINI_BASE_URL:
            opts["base_url"] = config.GEMINI_BASE_URL
        _client = genai.Client(api_key=config.GEMINI_API_KEY, http_options=opts)
    return _client


# ---- request builders -------------------------------------------------------

def build_interactions_body(req: TTSRequest) -> dict:
    """Body for client.interactions.create (Gemini 3.8 TTS)."""
    speakers = req.speakers
    if len(speakers) == 1:
        text = " ".join(t.text for t in req.turns)
        style = "; ".join(s for s in [req.style] + [t.style for t in req.turns[:1]] if s)
        ann = [{"type": "speech_metadata", "style": style}] if style else []
        return {
            "model": config.GEMINI_TTS_MODEL,
            "input": [{"type": "text", "text": text, "annotations": ann}],
            "response_format": {"type": "audio"},
            "generation_config": {"speech_config": [{"voice": req.voices[speakers[0]]}]},
        }
    turns = []
    for i, t in enumerate(req.turns):
        style = "; ".join(s for s in ([req.style] if i == 0 else []) + [t.style] if s)
        ann = {"type": "speech_metadata", "speaker": _spk_id(t.speaker)}
        if style:
            ann["style"] = style
        turns.append({"type": "text", "text": t.text, "annotations": [ann]})
    return {
        "model": config.GEMINI_TTS_MODEL,
        "input": turns,
        "response_format": {"type": "audio"},
        "generation_config": {
            "speech_config": [{"speaker": _spk_id(s), "voice": req.voices[s]} for s in speakers]
        },
    }


def build_generate_content_prompt(req: TTSRequest) -> str:
    """Prompt for the older generateContent TTS models (style lives in the prompt)."""
    speakers = req.speakers
    if len(speakers) == 1:
        return f"{req.style}. Read this aloud:\n{' '.join(t.text for t in req.turns)}"
    lines = [f"{req.style}. TTS the following radio conversation between "
             f"{' and '.join(_spk_id(s) for s in speakers)}:"]
    for t in req.turns:
        hint = f" ({t.style})" if t.style else ""
        lines.append(f"{_spk_id(t.speaker)}{hint}: {t.text}")
    return "\n".join(lines)


def _spk_id(name: str) -> str:
    """Speaker labels sent to Gemini: plain words only."""
    s = re.sub(r"[^A-Za-z0-9 ]", "", name).strip().title()
    return s or "Speaker"


def chars_for(req: TTSRequest) -> int:
    if config.resolved_api() == "interactions":
        body = build_interactions_body(req)
        n = 0
        for item in body["input"]:
            n += len(item["text"]) + sum(len(a.get("style", "")) + len(a.get("speaker", "")) for a in item["annotations"])
        return n
    return len(build_generate_content_prompt(req))


# ---- calling ----------------------------------------------------------------

def _classify(exc: Exception) -> TTSError:
    code = None
    for attr in ("code", "status_code", "status"):
        v = getattr(exc, attr, None)
        if isinstance(v, int):
            code = v
            break
    if code is None:
        resp = getattr(exc, "response", None)
        code = getattr(resp, "status_code", None)
    msg = f"{type(exc).__name__}: {str(exc)[:300]}"
    retry_after = None
    m = re.search(r"retry(?:Delay| in)[\"': ]*([\d.]+)s", str(exc), re.I)
    if m:
        retry_after = float(m.group(1))
    if code in (400, 401, 403, 404):
        return TTSError(f"HTTP {code} {msg}", retryable=False)
    return TTSError(f"HTTP {code} {msg}" if code else msg, retryable=True,
                    retry_after=retry_after if code == 429 or retry_after else None)


def _call_interactions(req: TTSRequest) -> np.ndarray:
    client = _get_client()
    body = build_interactions_body(req)
    interaction = client.interactions.create(**body)
    out = getattr(interaction, "output_audio", None)
    if out is None or not getattr(out, "data", None):
        raise TTSError("response contained no audio", retryable=True)
    data = out.data
    raw = base64.b64decode(data) if isinstance(data, str) else bytes(data)
    mime = str(getattr(out, "mime_type", "") or "")
    return audio.decode_audio(raw, mime, getattr(out, "sample_rate", None))


def _call_generate_content(req: TTSRequest) -> np.ndarray:
    from google.genai import types
    client = _get_client()
    speakers = req.speakers
    if len(speakers) == 1:
        speech = types.SpeechConfig(voice_config=types.VoiceConfig(
            prebuilt_voice_config=types.PrebuiltVoiceConfig(voice_name=req.voices[speakers[0]])))
    else:
        speech = types.SpeechConfig(multi_speaker_voice_config=types.MultiSpeakerVoiceConfig(
            speaker_voice_configs=[types.SpeakerVoiceConfig(
                speaker=_spk_id(s),
                voice_config=types.VoiceConfig(prebuilt_voice_config=types.PrebuiltVoiceConfig(
                    voice_name=req.voices[s]))) for s in speakers]))
    resp = client.models.generate_content(
        model=config.GEMINI_TTS_MODEL,
        contents=build_generate_content_prompt(req),
        config=types.GenerateContentConfig(response_modalities=["AUDIO"], speech_config=speech),
    )
    try:
        part = resp.candidates[0].content.parts[0].inline_data
    except (AttributeError, IndexError, TypeError):
        raise TTSError("response contained no audio", retryable=True)
    raw = part.data if isinstance(part.data, bytes) else base64.b64decode(part.data)
    return audio.decode_audio(raw, part.mime_type or "audio/L16;rate=24000")


def _mock(req: TTSRequest) -> np.ndarray:
    parts = []
    for t in req.turns:
        parts.append(audio.mock_voice(t.text, req.voices[t.speaker]))
        parts.append(audio.silence(0.35))
    return np.concatenate(parts[:-1]) if parts else audio.silence(0.5)


async def synthesize(req: TTSRequest, on_attempt=None, priority: int = 0) -> np.ndarray:
    """Render one request with retries and exponential backoff. Raises TTSError on give-up."""
    lim = limiter()
    last: TTSError | None = None
    for attempt in range(1, config.TTS_MAX_ATTEMPTS + 1):
        if on_attempt:
            on_attempt(attempt)
        await lim.acquire(priority)
        try:
            if config.MOCK_TTS:
                await asyncio.sleep(random.uniform(0.2, 0.6))
                return _mock(req)
            fn = _call_interactions if config.resolved_api() == "interactions" else _call_generate_content
            pcm = await asyncio.wait_for(asyncio.to_thread(fn, req), timeout=config.TTS_TIMEOUT)
            if len(pcm) < audio.SR * 0.2:
                raise TTSError("audio too short", retryable=True)
            return pcm
        except TTSError as e:
            last = e
        except asyncio.TimeoutError:
            last = TTSError(f"timed out after {config.TTS_TIMEOUT:.0f}s")
        except Exception as e:  # SDK / network errors
            last = _classify(e)
        finally:
            lim.release()
        log.warning("TTS attempt %d/%d failed: %s", attempt, config.TTS_MAX_ATTEMPTS, last)
        if not last.retryable or attempt == config.TTS_MAX_ATTEMPTS:
            break
        wait = last.retry_after or min(30.0, 2.0 * 2 ** (attempt - 1)) + random.uniform(0, 1)
        if last.retry_after:
            lim.backoff(wait)
        await asyncio.sleep(wait)
    raise last or TTSError("unknown failure")
