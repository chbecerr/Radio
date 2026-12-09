"""Audio helpers: PCM decoding, SFX synthesis, telephone EQ, loudness, turn alignment.

All internal audio is float32 mono at config.SAMPLE_RATE (24 kHz), range [-1, 1].
"""
from __future__ import annotations

import io
import re
import wave

import numpy as np

from .config import SAMPLE_RATE as SR

_rng = np.random.default_rng()


# ---- decoding ------------------------------------------------------------

def decode_audio(data: bytes, mime: str | None = None, rate: int | None = None) -> np.ndarray:
    """Decode WAV (RIFF) or raw 16-bit little-endian PCM into float32 at SR."""
    if data[:4] == b"RIFF":
        with wave.open(io.BytesIO(data), "rb") as w:
            rate = w.getframerate()
            ch = w.getnchannels()
            width = w.getsampwidth()
            frames = w.readframes(w.getnframes())
        if width != 2:
            raise ValueError(f"unsupported WAV sample width {width}")
        pcm = np.frombuffer(frames, dtype="<i2").astype(np.float32) / 32768.0
        if ch > 1:
            pcm = pcm.reshape(-1, ch).mean(axis=1)
    else:
        if rate is None and mime:
            m = re.search(r"rate=(\d+)", mime)
            rate = int(m.group(1)) if m else None
        rate = rate or SR
        n = len(data) // 2 * 2
        pcm = np.frombuffer(data[:n], dtype="<i2").astype(np.float32) / 32768.0
    return resample(pcm, rate)


def resample(x: np.ndarray, rate: int) -> np.ndarray:
    if rate == SR or len(x) == 0:
        return x.astype(np.float32)
    n = int(round(len(x) * SR / rate))
    t_old = np.linspace(0, 1, len(x), endpoint=False)
    t_new = np.linspace(0, 1, n, endpoint=False)
    return np.interp(t_new, t_old, x).astype(np.float32)


def to_pcm16(x: np.ndarray) -> bytes:
    return (np.clip(x, -1, 1) * 32767).astype("<i2").tobytes()


def silence(seconds: float) -> np.ndarray:
    return np.zeros(int(SR * max(0.0, seconds)), dtype=np.float32)


def fade(x: np.ndarray, ms: float = 8) -> np.ndarray:
    n = min(len(x) // 2, int(SR * ms / 1000))
    if n > 0:
        x = x.copy()
        ramp = np.linspace(0, 1, n, dtype=np.float32)
        x[:n] *= ramp
        x[-n:] *= ramp[::-1]
    return x


# ---- filters -------------------------------------------------------------

def bandpass(x: np.ndarray, lo: float, hi: float, order: int = 4) -> np.ndarray:
    """Zero-phase Butterworth-shaped band-pass applied in the frequency domain."""
    if len(x) == 0:
        return x
    pad = 2048
    n = len(x) + pad
    X = np.fft.rfft(x, n)
    f = np.fft.rfftfreq(n, 1 / SR)
    f = np.maximum(f, 1e-3)
    gain = 1 / np.sqrt(1 + (lo / f) ** (2 * order)) / np.sqrt(1 + (f / hi) ** (2 * order))
    return np.fft.irfft(X * gain, n)[: len(x)].astype(np.float32)


def telephone(x: np.ndarray) -> np.ndarray:
    """Phone-line voice: 300–3400 Hz band-pass, mid boost, light saturation and line hiss."""
    if len(x) == 0:
        return x
    y = bandpass(x, 300, 3400, order=8)
    y = y + 0.35 * bandpass(x, 1000, 2500, order=2)  # nasal presence
    peak = np.max(np.abs(y)) or 1.0
    y = np.tanh(2.2 * y / peak) / np.tanh(2.2) * peak  # soft clipping (line distortion)
    y = bandpass(y, 300, 3400, order=8)  # remove harmonics the clipping added
    hiss = bandpass(_rng.normal(0, 1, len(y)).astype(np.float32), 300, 3400, order=8) * 0.0025
    return (y + hiss).astype(np.float32)


# ---- loudness ------------------------------------------------------------

def gated_rms(x: np.ndarray, win: int = 1200) -> float:
    if len(x) < win:
        return float(np.sqrt(np.mean(x ** 2))) if len(x) else 0.0
    n = len(x) // win
    blocks = x[: n * win].reshape(n, win)
    r = np.sqrt(np.mean(blocks ** 2, axis=1))
    abs_gate = r[r > 10 ** (-50 / 20)]
    if len(abs_gate) == 0:
        return 0.0
    rel = abs_gate[abs_gate > np.sqrt(np.mean(abs_gate ** 2)) * 10 ** (-10 / 20)]
    return float(np.sqrt(np.mean(rel ** 2))) if len(rel) else 0.0


def normalize(x: np.ndarray, target_db: float = -19.0, peak_db: float = -1.0) -> np.ndarray:
    """Normalize speech loudness (gated RMS, roughly LUFS-like) with a soft peak limiter."""
    r = gated_rms(x)
    if r <= 0:
        return x
    y = x * (10 ** (target_db / 20) / r)
    ceiling = 10 ** (peak_db / 20)
    over = np.abs(y) > ceiling * 0.8
    if np.any(over):
        knee = ceiling * 0.8
        s = np.sign(y)
        a = np.abs(y)
        a = np.where(a > knee, knee + (ceiling - knee) * np.tanh((a - knee) / (ceiling - knee)), a)
        y = s * a
    return y.astype(np.float32)


def trim_silence(x: np.ndarray, thresh_db: float = -45, keep_ms: float = 60) -> np.ndarray:
    """Trim leading/trailing silence so our own gaps control pacing."""
    if len(x) == 0:
        return x
    win = int(SR * 0.01)
    n = len(x) // win
    if n == 0:
        return x
    r = np.sqrt(np.mean(x[: n * win].reshape(n, win) ** 2, axis=1))
    loud = np.where(r > 10 ** (thresh_db / 20))[0]
    if len(loud) == 0:
        return x[:0]
    keep = int(SR * keep_ms / 1000)
    a = max(0, loud[0] * win - keep)
    b = min(len(x), (loud[-1] + 1) * win + keep)
    return x[a:b]


# ---- turn alignment ------------------------------------------------------

def find_turn_boundaries(x: np.ndarray, weights: list[float]) -> tuple[list[int], bool]:
    """Estimate sample positions where each dialogue turn ends.

    The chunk was rendered in one multi-speaker request, so we only get mixed audio.
    Turns are separated by short pauses, so we look for silent gaps near the positions
    predicted from each turn's share of the text, keeping boundaries in order.
    Returns (boundaries incl. 0 and len(x), confident).
    """
    n_turns = len(weights)
    total = len(x)
    if n_turns <= 1 or total == 0:
        return [0, total], True
    hop = int(SR * 0.01)
    n = total // hop
    r = np.sqrt(np.mean(x[: n * hop].reshape(n, hop) ** 2, axis=1)) + 1e-9
    db = 20 * np.log10(r)
    speech_level = np.percentile(db, 90)
    quiet = db < speech_level - 28

    # Candidate gaps: runs of quiet frames >= 80 ms
    gaps = []  # (center_frame, length_frames)
    i = 0
    while i < n:
        if quiet[i]:
            j = i
            while j < n and quiet[j]:
                j += 1
            if j - i >= 8 and i > 0 and j < n:
                gaps.append(((i + j) // 2, j - i))
            i = j
        else:
            i += 1

    cum = np.cumsum(weights) / sum(weights)
    expected = [int(c * n) for c in cum[:-1]]
    bounds = [0]
    confident = len(gaps) >= n_turns - 1
    prev = 0
    window = max(30, int(n * 0.25 / n_turns) + 40)
    for k, e in enumerate(expected):
        remaining = n_turns - 1 - k
        cands = [g for g in gaps if g[0] > prev + 15 and abs(g[0] - e) <= window]
        # leave enough gaps for the remaining boundaries
        cands = [g for g in cands if sum(1 for h in gaps if h[0] > g[0]) >= remaining - 1]
        if cands:
            best = max(cands, key=lambda g: g[1] * 1.0 - abs(g[0] - e) * 0.15)
            pos = best[0]
        else:
            confident = False
            pos = max(e, prev + 1)
        bounds.append(pos * hop)
        prev = pos
    bounds.append(total)
    bounds = sorted(min(max(b, 0), total) for b in bounds)
    return bounds, confident


# ---- SFX ------------------------------------------------------------------

def _env(n: int, attack: float, release: float) -> np.ndarray:
    a = max(1, int(SR * attack))
    r = max(1, int(SR * release))
    e = np.ones(n, dtype=np.float32)
    e[:a] = np.linspace(0, 1, min(a, n))[: min(a, n)]
    if r < n:
        e[-r:] *= np.linspace(1, 0, r)
    return e


def sfx(name: str) -> np.ndarray:
    t_ring = np.arange(int(SR * 1.6)) / SR
    if name == "phone_ring":
        # North-American ring: 440 + 480 Hz, 2 s on / gap; trill via 20 Hz amplitude modulation
        out = []
        for _ in range(2):
            tone = 0.5 * np.sin(2 * np.pi * 440 * t_ring) + 0.5 * np.sin(2 * np.pi * 480 * t_ring)
            trill = 0.6 + 0.4 * (np.sin(2 * np.pi * 20 * t_ring) > 0)
            out.append((tone * trill * _env(len(t_ring), 0.01, 0.05)).astype(np.float32))
            out.append(silence(0.9))
        x = np.concatenate(out[:-1])
        x = telephone(x) * 0.8
        return normalize(x, -22)
    if name == "chime":
        notes = [880.0, 1108.73, 1318.51]  # A5, C#6, E6
        dur = 1.8
        x = np.zeros(int(SR * (dur + 0.3 * len(notes))), dtype=np.float32)
        for k, f0 in enumerate(notes):
            t = np.arange(int(SR * dur)) / SR
            tone = sum(np.sin(2 * np.pi * f0 * h * t) * (0.6 / h ** 1.5) * np.exp(-t * (2.5 + h))
                       for h in (1, 2, 3, 4.2))
            tone *= _env(len(t), 0.003, 0.2)
            s = int(SR * 0.22 * k)
            x[s: s + len(t)] += tone.astype(np.float32)
        return normalize(x, -24)
    if name == "whoosh":
        dur = 0.9
        n = int(SR * dur)
        noise = _rng.normal(0, 1, n).astype(np.float32)
        # Sweep a band-pass by processing short overlapping windows
        out = np.zeros(n, dtype=np.float32)
        win = 1024
        hopn = 256
        w = np.hanning(win).astype(np.float32)
        for s in range(0, n - win, hopn):
            p = s / n
            fc = 300 + 4500 * np.sin(np.pi * p) ** 2
            seg = bandpass(noise[s: s + win] * w, fc * 0.6, fc * 1.6, order=2)
            out[s: s + win] += seg * w
        out *= np.sin(np.pi * np.linspace(0, 1, n)) ** 1.5
        return normalize(out, -26)
    return silence(0.3)


def mock_voice(text: str, voice: str, seconds: float | None = None) -> np.ndarray:
    """Placeholder 'speech' for mock mode: syllable-like formant buzz, pitch per voice."""
    from .voices import _GENDER  # local import to avoid cycle

    words = max(1, len(text.split()))
    seconds = seconds or max(0.6, words / 2.7)
    n = int(SR * seconds)
    seed = sum(map(ord, voice))
    rng = np.random.default_rng(seed + len(text))
    base = (110 if _GENDER.get(voice) == "male" else 200) * (1 + (seed % 7) / 25)
    t = np.arange(n) / SR
    f0 = base * (1 + 0.08 * np.sin(2 * np.pi * 0.7 * t + seed))
    phase = 2 * np.pi * np.cumsum(f0) / SR
    src = sum(np.sin(h * phase) / h for h in range(1, 12))
    syll = np.clip(np.sin(2 * np.pi * 3.8 * t + rng.uniform(0, 6)), 0, None) ** 0.6
    # small word gaps
    for _ in range(words // 4):
        s = int(rng.uniform(0.1, 0.9) * n)
        syll[s: s + int(SR * 0.08)] = 0
    x = bandpass(src.astype(np.float32), 200, 3800, order=2) * syll
    return normalize(fade(x.astype(np.float32), 20), -20)
