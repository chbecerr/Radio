"""Turn a parsed script into a chunk plan, render it, and stream it through ffmpeg to MP3."""
from __future__ import annotations

import asyncio
import json
import logging
import random
import secrets
import time
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

import numpy as np

from . import audio, config, tts
from .parser import Script, CastMember, convert_delivery_tags, strip_tags
from .voices import PACES, assign_voices, load_settings

log = logging.getLogger("radio.engine")

FRAME_SAMPLES = 576  # MPEG-2 Layer III frame at 24 kHz
FRAME_BYTES = 72 * config.MP3_BITRATE_K * 1000 // config.SAMPLE_RATE  # CBR, no padding at 24 kHz
FRAME_SECONDS = FRAME_SAMPLES / config.SAMPLE_RATE


# ---- planning ---------------------------------------------------------------

@dataclass
class PlanItem:
    type: str                       # segment | chunk | sfx | pause
    title: str = ""
    seg_type: str = "talk"
    seg_index: int = 0
    name: str = ""                  # sfx name
    seconds: float = 0.0            # pause length
    chunk_id: int = -1
    kind: str = ""                  # dialogue | jingle | solo
    req: tts.TTSRequest | None = None
    callers: list[str] = field(default_factory=list)


def _style_for(seg_type: str, settings: dict, extra: list[str]) -> str:
    parts = [settings["segment_styles"].get(seg_type) or settings["segment_styles"]["talk"]]
    pace = PACES.get(settings["pace"], "")
    if pace:
        parts.append(pace)
    parts += [e for e in extra if e]
    return ". ".join(p.rstrip(". ") for p in parts if p)


def build_plan(script: Script, voices: dict, settings: dict) -> list[PlanItem]:
    api = config.resolved_api()
    cast = script.cast
    plan: list[PlanItem] = []
    seg_index = -1
    seg_type = "talk"
    run: list = []  # pending dialogue events
    chunk_counter = 0

    announcer = next((n for n, c in cast.items() if c.role == "announcer"), None)
    if announcer is None and any(e.kind == "jingle" for e in script.events):
        announcer = "ANNOUNCER"
        cast[announcer] = CastMember(name=announcer, gender="male", role="announcer", declared=False)
        voices.update(assign_voices(script))

    def make_turn(speaker: str, text: str, first_for_speaker: bool) -> tts.Turn:
        send, hints = convert_delivery_tags(text, api)
        notes = []
        if first_for_speaker and cast.get(speaker) and cast[speaker].style:
            notes.append(f"{speaker.title()}: {cast[speaker].style}")
        if hints:
            notes.append(", ".join(hints))
        return tts.Turn(speaker=speaker, text=send or strip_tags(text) or "...",
                        display=text, style="; ".join(notes))

    def flush_run():
        nonlocal chunk_counter, run
        if not run:
            return
        chunks: list[list] = []
        cur: list = []
        spk: set[str] = set()
        for i, ev in enumerate(run):
            new_spk = spk | {ev.speaker}
            cur_chars = sum(len(e.text) for e in cur)
            # how many more lines continue with the current speaker set?
            tail = 0
            for nxt in run[i:]:
                if nxt.speaker in new_spk and len(new_spk) <= config.MAX_SPEAKERS:
                    tail += 1
                else:
                    break
            too_many_turns = len(cur) >= config.CHUNK_MAX_TURNS or (
                len(cur) >= config.CHUNK_MIN_TURNS + 2 and tail > 2)
            if cur and (len(new_spk) > config.MAX_SPEAKERS or too_many_turns
                        or cur_chars + len(ev.text) > config.CHUNK_MAX_CHARS):
                chunks.append(cur)
                cur, spk = [], set()
                new_spk = {ev.speaker}
            cur.append(ev)
            spk = new_spk
        if cur:
            chunks.append(cur)
        for ch in chunks:
            seen: set[str] = set()
            turns = []
            for ev in ch:
                turns.append(make_turn(ev.speaker, ev.text, ev.speaker not in seen))
                seen.add(ev.speaker)
            callers = [s for s in seen if cast.get(s) and cast[s].role == "caller"]
            extra = []
            if callers:
                extra.append(f"{', '.join(c.title() for c in callers)} is calling in on a phone line")
            req = tts.TTSRequest(turns=turns, voices={s: voices[s]["voice"] for s in seen},
                                 style=_style_for(seg_type, settings, extra))
            req.chars_sent = tts.chars_for(req)
            plan.append(PlanItem(type="chunk", seg_type=seg_type, seg_index=seg_index,
                                 chunk_id=chunk_counter, kind="dialogue" if len(seen) > 1 else "solo",
                                 req=req, callers=callers))
            chunk_counter += 1
        run = []

    for ev in script.events:
        if ev.kind == "line":
            run.append(ev)
            continue
        flush_run()
        if ev.kind == "segment":
            seg_index += 1
            seg_type = ev.segment_type or "talk"
            plan.append(PlanItem(type="segment", title=ev.text, seg_type=seg_type, seg_index=seg_index))
        elif ev.kind == "jingle":
            turn = make_turn(announcer, ev.text, True)
            req = tts.TTSRequest(turns=[turn], voices={announcer: voices[announcer]["voice"]},
                                 style=_style_for("jingle", settings, []))
            req.chars_sent = tts.chars_for(req)
            plan.append(PlanItem(type="chunk", seg_type="jingle", seg_index=seg_index,
                                 chunk_id=chunk_counter, kind="jingle", req=req))
            chunk_counter += 1
        elif ev.kind == "sfx":
            plan.append(PlanItem(type="sfx", name=ev.text, seg_index=seg_index))
        elif ev.kind == "pause":
            plan.append(PlanItem(type="pause", seconds=ev.seconds, seg_index=seg_index))
    flush_run()
    return plan


def estimate(plan: list[PlanItem]) -> dict:
    chars = sum(p.req.chars_sent for p in plan if p.req)
    words = sum(len(strip_tags(t.display).split()) for p in plan if p.req for t in p.req.turns)
    seconds = words / 2.6 + sum(p.seconds for p in plan if p.type == "pause") \
        + sum(4.0 if p.name == "phone_ring" else 1.5 for p in plan if p.type == "sfx")
    return {
        "chars": chars,
        "requests": sum(1 for p in plan if p.req),
        "est_seconds": round(seconds, 1),
        "est_cost_usd": round(cost_usd(chars, words / 2.6), 4),
    }


def cost_usd(chars: int, speech_seconds: float) -> float:
    in_tok = chars / config.CHARS_PER_INPUT_TOKEN
    out_tok = speech_seconds * config.AUDIO_TOKENS_PER_SEC
    return in_tok * config.PRICE_INPUT_PER_M / 1e6 + out_tok * config.PRICE_OUTPUT_PER_M / 1e6


# ---- episodes ---------------------------------------------------------------

class Episode:
    def __init__(self, script: Script, plan: list[PlanItem], script_text: str):
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        self.id = f"{stamp}-{secrets.token_hex(2)}"
        self.title = script.title or "Radio Show"
        self.created = time.time()
        self.script_text = script_text
        self.plan = plan
        self.status = "rendering"
        self.error = ""
        self.est = estimate(plan)
        self.chars_sent = 0
        self.speech_seconds = 0.0
        self.samples_written = 0
        self.bytes_written = 0
        self.chunks_total = sum(1 for p in plan if p.type == "chunk")
        self.chunks_done = 0
        self.chunks_failed = 0
        self.ready = asyncio.Event()  # first audio available to stream
        self.done = asyncio.Event()
        self.task: asyncio.Task | None = None
        self.chapters: list[dict] = []
        self.chunks: dict[int, dict] = {}
        self.log: list[str] = []
        for p in plan:
            if p.type == "chunk":
                self.chunks[p.chunk_id] = {
                    "id": p.chunk_id, "seg_index": p.seg_index, "kind": p.kind,
                    "status": "pending", "attempts": 0, "start": None, "end": None,
                    "lines": [{"speaker": t.speaker, "text": t.display, "start": None, "end": None,
                               "phone": t.speaker in p.callers} for t in p.req.turns],
                }
        self.segments = [{"index": p.seg_index, "title": p.title, "type": p.seg_type, "start": None}
                         for p in plan if p.type == "segment"]

    @property
    def mp3_path(self) -> Path:
        return config.EPISODES_DIR / f"{self.id}.mp3"

    @property
    def json_path(self) -> Path:
        return config.EPISODES_DIR / f"{self.id}.json"

    @property
    def duration(self) -> float:
        return self.samples_written / config.SAMPLE_RATE

    def cost(self) -> float:
        return cost_usd(self.chars_sent, self.speech_seconds)

    def to_dict(self, full: bool = True) -> dict:
        d = {
            "id": self.id, "title": self.title, "created": self.created, "status": self.status,
            "error": self.error, "duration": round(self.duration, 2),
            "chunks_total": self.chunks_total, "chunks_done": self.chunks_done,
            "chunks_failed": self.chunks_failed, "chars_sent": self.chars_sent,
            "cost_usd": round(self.cost(), 4), "estimate": self.est,
            "chapters": [{"title": s["title"], "type": s["type"], "start": s["start"]}
                         for s in self.segments if s["start"] is not None],
            "model": config.GEMINI_TTS_MODEL, "mock": config.MOCK_TTS,
            "audio_url": f"/api/episodes/{self.id}/audio",
            "stream_url": f"/stream/{self.id}",
        }
        if full:
            d["segments"] = self.segments
            d["chunks"] = [self.chunks[k] for k in sorted(self.chunks)]
            d["log"] = self.log[-30:]
        return d

    def save(self) -> None:
        d = self.to_dict(full=True)
        d["script"] = self.script_text
        tmp = self.json_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(d, indent=1))
        tmp.replace(self.json_path)


EPISODES: dict[str, Episode] = {}


def new_episode(script: Script, script_text: str) -> Episode:
    settings = load_settings()
    voices = assign_voices(script)
    plan = build_plan(script, voices, settings)
    ep = Episode(script, plan, script_text)
    ep.settings = settings
    EPISODES[ep.id] = ep
    ep.save()
    ep.task = asyncio.create_task(_run(ep))
    return ep


# ---- rendering pipeline -----------------------------------------------------

class Encoder:
    """One continuous ffmpeg process: s16le PCM in, CBR MP3 out (appended to a file)."""

    def __init__(self, ep: Episode):
        self.ep = ep
        self.proc: asyncio.subprocess.Process | None = None
        self.reader: asyncio.Task | None = None

    async def start(self):
        self.proc = await asyncio.create_subprocess_exec(
            config.FFMPEG, "-hide_banner", "-loglevel", "error",
            "-f", "s16le", "-ar", str(config.SAMPLE_RATE), "-ac", "1", "-i", "pipe:0",
            "-c:a", "libmp3lame", "-b:a", f"{config.MP3_BITRATE_K}k",
            "-id3v2_version", "0", "-write_xing", "0", "-flush_packets", "1",
            "-f", "mp3", "pipe:1",
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE)
        self.reader = asyncio.create_task(self._read())

    async def _read(self):
        with open(self.ep.mp3_path, "wb") as f:
            while True:
                data = await self.proc.stdout.read(8192)
                if not data:
                    break
                f.write(data)
                f.flush()
                self.ep.bytes_written += len(data)
                if not self.ep.ready.is_set():
                    self.ep.ready.set()

    async def write(self, pcm: np.ndarray):
        if len(pcm) == 0:
            return
        self.proc.stdin.write(audio.to_pcm16(pcm))
        await self.proc.stdin.drain()
        self.ep.samples_written += len(pcm)

    async def close(self):
        if self.proc and self.proc.stdin and not self.proc.stdin.is_closing():
            self.proc.stdin.close()
        if self.reader:
            await self.reader
        if self.proc:
            err = (await self.proc.stderr.read()).decode(errors="replace").strip()
            await self.proc.wait()
            if self.proc.returncode not in (0, None) and err:
                log.error("ffmpeg: %s", err)


async def _render_chunk(ep: Episode, item: PlanItem) -> np.ndarray | None:
    info = ep.chunks[item.chunk_id]
    info["status"] = "rendering"

    def on_attempt(n):
        info["attempts"] = n

    try:
        pcm = await tts.synthesize(item.req, on_attempt, priority=item.chunk_id)
    except tts.TTSError as e:
        info["status"] = "skipped"
        info["error"] = str(e)[:300]
        ep.chunks_failed += 1
        ep.log.append(f"chunk {item.chunk_id} skipped after {info['attempts']} attempt(s): {e}")
        log.error("chunk %s skipped: %s", item.chunk_id, e)
        return None
    ep.chars_sent += item.req.chars_sent
    ep.speech_seconds += len(pcm) / config.SAMPLE_RATE
    info["status"] = "rendered"
    return pcm


def _post_process(ep: Episode, item: PlanItem, pcm: np.ndarray) -> tuple[np.ndarray, list[tuple[int, int]]]:
    """Trim, normalize, telephone-EQ callers. Returns (audio, per-line sample spans)."""
    pcm = audio.trim_silence(pcm)
    pcm = audio.normalize(pcm, -19.0)
    turns = item.req.turns
    weights = [max(8, len(strip_tags(t.display))) for t in turns]
    if len(item.req.speakers) > 1:
        bounds, confident = audio.find_turn_boundaries(pcm, weights)
    else:
        cum = np.concatenate([[0], np.cumsum(weights)]) / sum(weights)
        bounds, confident = [int(c * len(pcm)) for c in cum], True
    spans = list(zip(bounds[:-1], bounds[1:]))

    mode = ep.settings.get("caller_eq", "split")
    if item.callers and mode != "off":
        caller_chars = sum(w for w, t in zip(weights, turns) if t.speaker in item.callers)
        if len(item.req.speakers) == 1 or mode == "whole" or not confident:
            if len(item.req.speakers) == 1 or caller_chars >= sum(weights) / 2 or mode == "whole":
                pcm = audio.normalize(audio.telephone(pcm), -20.0)
                ep.chunks[item.chunk_id]["eq"] = "whole"
        else:
            pcm = pcm.copy()
            xf = int(config.SAMPLE_RATE * 0.012)
            for (a, b), t in zip(spans, turns):
                if t.speaker not in item.callers or b - a < xf * 3:
                    continue
                seg = audio.normalize(audio.telephone(pcm[a:b]), -20.0)
                ramp = np.linspace(0, 1, xf, dtype=np.float32)
                mix = np.ones(b - a, dtype=np.float32)
                mix[:xf] = ramp
                mix[-xf:] = ramp[::-1]
                pcm[a:b] = seg * mix + pcm[a:b] * (1 - mix)
            ep.chunks[item.chunk_id]["eq"] = "split"
    ep.chunks[item.chunk_id]["aligned"] = confident
    return pcm, spans


async def _run(ep: Episode):
    enc = Encoder(ep)
    await enc.start()
    sr = config.SAMPLE_RATE
    tasks: dict[int, asyncio.Task] = {}
    try:
        # Kick off every chunk; the rate limiter's FIFO semaphore renders them in order,
        # so rendering keeps running ahead of playback.
        for item in ep.plan:
            if item.type == "chunk":
                tasks[item.chunk_id] = asyncio.create_task(_render_chunk(ep, item))

        # Pre-buffer: wait for the first chunks before any audio goes out.
        first = [tasks[k] for k in sorted(tasks)[: config.PREBUFFER_CHUNKS]]
        if first:
            await asyncio.wait(first)

        prev_type = None
        for idx, item in enumerate(ep.plan):
            if item.type == "segment":
                if ep.samples_written > 0:
                    await enc.write(audio.silence(random.uniform(0.9, 1.4)))
                seg = next(s for s in ep.segments if s["index"] == item.seg_index)
                seg["start"] = round(ep.duration, 3)
            elif item.type == "pause":
                await enc.write(audio.silence(item.seconds))
            elif item.type == "sfx":
                if prev_type == "chunk":
                    await enc.write(audio.silence(random.uniform(0.15, 0.3)))
                await enc.write(audio.sfx(item.name))
                await enc.write(audio.silence(0.25))
            elif item.type == "chunk":
                pcm = await tasks[item.chunk_id]
                info = ep.chunks[item.chunk_id]
                if pcm is not None:
                    pcm, spans = _post_process(ep, item, pcm)
                    if prev_type == "chunk" and ep.samples_written > 0:
                        await enc.write(audio.silence(random.uniform(0.15, 0.40)))
                    start = ep.samples_written
                    for line, (a, b) in zip(info["lines"], spans):
                        line["start"] = round((start + a) / sr, 3)
                        line["end"] = round((start + b) / sr, 3)
                    await enc.write(pcm)
                    info["start"] = round(start / sr, 3)
                    info["end"] = round(ep.samples_written / sr, 3)
                    info["status"] = "done"
                ep.chunks_done += 1
                if ep.chunks_done % 3 == 0:
                    ep.save()
            prev_type = item.type
        await enc.write(audio.silence(1.0))
        if ep.chunks_total and ep.chunks_failed == ep.chunks_total:
            ep.status = "error"
            ep.error = "every chunk failed to render; check GEMINI_API_KEY and model"
        else:
            ep.status = "done"
    except asyncio.CancelledError:
        ep.status = "stopped"
        for t in tasks.values():
            t.cancel()
    except Exception as e:  # keep the server alive, record the failure
        log.exception("render failed")
        ep.status = "error"
        ep.error = f"{type(e).__name__}: {e}"
        for t in tasks.values():
            t.cancel()
    finally:
        await enc.close()
        ep.ready.set()
        ep.done.set()
        ep.save()
        log.info("episode %s %s: %.1fs, %d/%d chunks, %d chars, est $%.4f", ep.id, ep.status,
                 ep.duration, ep.chunks_done - ep.chunks_failed, ep.chunks_total, ep.chars_sent, ep.cost())


# ---- library ----------------------------------------------------------------

def load_episode_meta(ep_id: str) -> dict | None:
    if ep_id in EPISODES:
        return EPISODES[ep_id].to_dict(full=True)
    p = config.EPISODES_DIR / f"{ep_id}.json"
    try:
        d = json.loads(p.read_text())
    except (OSError, ValueError):
        return None
    if d.get("status") == "rendering":  # server restarted mid-render
        d["status"] = "interrupted"
    return d


def list_episodes() -> list[dict]:
    out = []
    for p in sorted(config.EPISODES_DIR.glob("*.json"), reverse=True):
        d = load_episode_meta(p.stem)
        if d and (config.EPISODES_DIR / f"{p.stem}.mp3").exists():
            d.pop("chunks", None)
            d.pop("script", None)
            d.pop("segments", None)
            d.pop("log", None)
            out.append(d)
    return out


def byte_offset_for(seconds: float) -> tuple[int, float]:
    """CBR seek: map a time to an MP3 frame boundary. Returns (byte offset, actual time)."""
    frame = max(0, int(seconds / FRAME_SECONDS))
    return frame * FRAME_BYTES, frame * FRAME_SECONDS
