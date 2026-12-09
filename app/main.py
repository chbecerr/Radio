"""Radio Player: FastAPI backend."""
from __future__ import annotations

import asyncio
import logging
import shutil
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, StreamingResponse
from pydantic import BaseModel, Field

from . import config, engine
from .parser import SEGMENT_TYPES, parse_script
from .voices import (CATALOG, DEFAULT_SEGMENT_STYLES, PACES, assign_voices, load_settings,
                     load_voices, save_settings, save_voices)

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("radio")

STATIC = Path(__file__).parent / "static"
SAMPLE = config.ROOT / "sample_script.txt"
MAX_SCRIPT_CHARS = 200_000

@asynccontextmanager
async def lifespan(_app):
    if not shutil.which(config.FFMPEG):
        log.error("ffmpeg not found (FFMPEG_BIN=%s). Install it; see README.", config.FFMPEG)
    if config.MOCK_TTS:
        log.warning("MOCK_TTS is on (no GEMINI_API_KEY or MOCK_TTS=1): placeholder audio, no API calls.")
    log.info("TTS model %s via %s API, max %d speakers/request", config.GEMINI_TTS_MODEL,
             config.resolved_api(), config.MAX_SPEAKERS)
    yield


app = FastAPI(title="Radio Player", lifespan=lifespan)


class ScriptIn(BaseModel):
    script: str = Field(..., max_length=MAX_SCRIPT_CHARS)
    title: str | None = None


@app.get("/", response_class=HTMLResponse)
async def index():
    return FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-cache"})


@app.get("/api/config")
async def get_config():
    # Non-secret info only; the API key never leaves the server.
    return {
        "model": config.GEMINI_TTS_MODEL, "api": config.resolved_api(), "mock": config.MOCK_TTS,
        "max_speakers": config.MAX_SPEAKERS, "voices": [{"name": n, "gender": g, "trait": t} for n, g, t in CATALOG],
        "segment_types": list(DEFAULT_SEGMENT_STYLES), "paces": list(PACES),
        "price_input_per_m": config.PRICE_INPUT_PER_M, "price_output_per_m": config.PRICE_OUTPUT_PER_M,
    }


@app.get("/api/sample", response_class=HTMLResponse)
async def sample():
    return SAMPLE.read_text() if SAMPLE.exists() else ""


@app.post("/api/parse")
async def parse(body: ScriptIn):
    sc = parse_script(body.script)
    voices = assign_voices(sc)
    plan = engine.build_plan(sc, voices, load_settings())
    return {
        "title": sc.title,
        "cast": [{"name": n, "gender": c.gender, "role": c.role, "style": c.style, "declared": c.declared,
                  "voice": voices.get(n, {}).get("voice")} for n, c in sc.cast.items()],
        "segments": [{"title": p.title, "type": p.seg_type} for p in plan if p.type == "segment"],
        "chunks": [{"id": p.chunk_id, "kind": p.kind, "speakers": p.req.speakers, "turns": len(p.req.turns)}
                   for p in plan if p.type == "chunk"],
        "estimate": engine.estimate(plan),
        "warnings": sc.warnings,
    }


@app.post("/render")
async def render(body: ScriptIn):
    sc = parse_script(body.script)
    if not any(e.kind in ("line", "jingle") for e in sc.events):
        raise HTTPException(400, "The script has no dialogue or jingles to read.")
    if body.title:
        sc.title = body.title.strip()[:120]
    ep = engine.new_episode(sc, body.script)
    return {"episode_id": ep.id, "stream_url": f"/stream/{ep.id}", "status_url": f"/api/episodes/{ep.id}",
            "estimate": ep.est, "warnings": sc.warnings}


@app.get("/stream/{ep_id}")
async def stream(ep_id: str, request: Request, t: float = 0.0):
    """One continuous MP3. While rendering, it tails the growing file; `t` starts at a time offset."""
    ep_id = _safe(ep_id)
    path = config.EPISODES_DIR / f"{ep_id}.mp3"
    ep = engine.EPISODES.get(ep_id)
    if ep is None and not path.exists():
        raise HTTPException(404, "episode not found")
    if ep is not None:
        try:
            await asyncio.wait_for(ep.ready.wait(), timeout=600)
        except asyncio.TimeoutError:
            raise HTTPException(504, "rendering has not produced audio yet")
    offset, actual = engine.byte_offset_for(max(0.0, t))
    size_now = path.stat().st_size if path.exists() else 0
    if ep is None or ep.done.is_set():
        offset = min(offset, max(0, size_now - engine.FRAME_BYTES * 10) // engine.FRAME_BYTES * engine.FRAME_BYTES)
    else:
        # Can't seek past what has been rendered; clamp to ~1s before the live edge.
        edge = max(0, ep.bytes_written - engine.FRAME_BYTES * 42)
        offset = min(offset, edge // engine.FRAME_BYTES * engine.FRAME_BYTES)
    actual = offset // engine.FRAME_BYTES * engine.FRAME_SECONDS

    async def gen():
        with open(path, "rb") as f:
            f.seek(offset)
            while True:
                data = f.read(32768)
                if data:
                    yield data
                    continue
                live = engine.EPISODES.get(ep_id)
                if live is None or live.done.is_set():
                    rest = f.read()
                    if rest:
                        yield rest
                    break
                if await request.is_disconnected():
                    break
                await asyncio.sleep(0.15)

    return StreamingResponse(gen(), media_type="audio/mpeg", headers={
        "Cache-Control": "no-store", "X-Stream-Offset": f"{actual:.3f}", "Accept-Ranges": "none"})


@app.get("/api/episodes")
async def episodes():
    return engine.list_episodes()


@app.get("/api/episodes/{ep_id}")
async def episode(ep_id: str):
    d = engine.load_episode_meta(_safe(ep_id))
    if d is None:
        raise HTTPException(404, "episode not found")
    return d


@app.post("/api/episodes/{ep_id}/stop")
async def stop(ep_id: str):
    ep = engine.EPISODES.get(ep_id)
    if ep and ep.task and not ep.task.done():
        ep.task.cancel()
    return {"ok": True}


@app.delete("/api/episodes/{ep_id}")
async def delete(ep_id: str):
    ep_id = _safe(ep_id)
    ep = engine.EPISODES.get(ep_id)
    if ep and not ep.done.is_set():
        raise HTTPException(409, "episode is still rendering")
    engine.EPISODES.pop(ep_id, None)
    for ext in ("mp3", "json"):
        (config.EPISODES_DIR / f"{ep_id}.{ext}").unlink(missing_ok=True)
    return {"ok": True}


@app.get("/api/episodes/{ep_id}/audio")
async def episode_audio(ep_id: str, download: int = 0):
    ep_id = _safe(ep_id)
    path = config.EPISODES_DIR / f"{ep_id}.mp3"
    if not path.exists():
        raise HTTPException(404, "audio not found")
    meta = engine.load_episode_meta(ep_id) or {}
    name = "".join(c if c.isalnum() or c in " -_" else "" for c in meta.get("title", "episode")).strip() or "episode"
    return FileResponse(path, media_type="audio/mpeg",
                        filename=f"{name} {ep_id}.mp3" if download else None,
                        content_disposition_type="attachment" if download else "inline")


@app.get("/api/episodes/{ep_id}/chapters")
async def chapters(ep_id: str):
    d = engine.load_episode_meta(_safe(ep_id))
    if d is None:
        raise HTTPException(404, "episode not found")
    return {"title": d["title"], "duration": d["duration"], "chapters": d["chapters"]}


@app.get("/api/voices")
async def get_voices():
    return load_voices()


@app.put("/api/voices")
async def put_voices(body: dict):
    return save_voices(body)


@app.get("/api/settings")
async def get_settings():
    return load_settings()


@app.put("/api/settings")
async def put_settings(body: dict):
    return save_settings(body)


def _safe(ep_id: str) -> str:
    if not ep_id or any(c not in "0123456789abcdef-" for c in ep_id) or len(ep_id) > 40:
        raise HTTPException(404, "episode not found")
    return ep_id


assert set(SEGMENT_TYPES) <= set(DEFAULT_SEGMENT_STYLES)
