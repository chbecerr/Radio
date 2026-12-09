"""End-to-end and unit tests. Run with: MOCK_TTS=1 python -m pytest -q

Mock mode renders placeholder audio locally, so no API key or network is needed.
"""
import json
import os
import subprocess
import time

os.environ["MOCK_TTS"] = "1"
os.environ.setdefault("TTS_RPM", "600")

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import config, engine, voices  # noqa: E402
from app.main import app  # noqa: E402
from app.parser import convert_delivery_tags, parse_script  # noqa: E402

SAMPLE = (config.ROOT / "sample_script.txt").read_text()


@pytest.fixture(autouse=True)
def tmp_store(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "EPISODES_DIR", tmp_path)
    monkeypatch.setattr(config, "VOICES_FILE", tmp_path / "voices.json")
    monkeypatch.setattr(config, "SETTINGS_FILE", tmp_path / "settings.json")


def test_parser_tolerates_mistakes():
    sc = parse_script("#CAST Max, male, host, warm, dry\n\n  max : hi [laughs]\nZED: who? (pause 2) me\n"
                      "[sfx] Phone Ring\n( pause 1.5 )\n[Segment]: Late News\nnonsense")
    assert sc.cast["MAX"].style == "warm, dry"
    assert "ZED" in sc.cast and not sc.cast["ZED"].declared
    kinds = [e.kind for e in sc.events]
    assert kinds == ["segment", "line", "line", "pause", "line", "sfx", "pause", "segment"]
    assert sc.events[-1].segment_type == "news"
    assert any("not in #CAST" in w for w in sc.warnings)


def test_delivery_tags():
    text, hints = convert_delivery_tags("Ha [laughs] well [whispering] ok [sighs]", "interactions")
    assert text == "Ha <laugh> well ok <sigh>" and hints == ["whispering"]
    assert convert_delivery_tags("Ha [laughs]", "generate_content")[0] == "Ha [laughs]"


def test_chunking_respects_speaker_limit_and_turns():
    lines = []
    for i in range(30):
        lines.append(f"{'MAX' if i % 2 == 0 else 'ROSA'}: line {i}")
    lines += ["DEB: three-way", "MAX: reply", "DEB: again"]
    sc = parse_script("#CAST DEB | female | caller\n" + "\n".join(lines))
    plan = engine.build_plan(sc, voices.assign_voices(sc), voices.load_settings())
    chunks = [p for p in plan if p.type == "chunk"]
    assert all(len(p.req.speakers) <= config.MAX_SPEAKERS for p in chunks)
    assert all(len(p.req.turns) <= config.CHUNK_MAX_TURNS for p in chunks)
    assert sum(len(p.req.turns) for p in chunks) == 33
    assert chunks[-1].callers == ["DEB"]


def test_voice_assignment_is_distinct_and_persisted():
    sc = parse_script(SAMPLE)
    v = voices.assign_voices(sc)
    assigned = [v[n]["voice"] for n in sc.cast]
    assert len(set(assigned)) == len(assigned)
    assert json.loads(config.VOICES_FILE.read_text()) == v


def test_render_stream_and_save_end_to_end():
    with TestClient(app) as client:
        parsed = client.post("/api/parse", json={"script": SAMPLE}).json()
        assert parsed["estimate"]["est_cost_usd"] > 0
        r = client.post("/render", json={"script": SAMPLE}).json()
        ep_id = r["episode_id"]
        assert r["stream_url"] == f"/stream/{ep_id}"

        stream = client.get(r["stream_url"])
        assert stream.status_code == 200 and stream.headers["content-type"] == "audio/mpeg"
        assert len(stream.content) > 10_000

        for _ in range(100):
            meta = client.get(f"/api/episodes/{ep_id}").json()
            if meta["status"] != "rendering":
                break
            time.sleep(0.1)
        assert meta["status"] == "done"
        assert meta["chunks_done"] == meta["chunks_total"] == 6 and meta["chunks_failed"] == 0
        assert [c["title"] for c in meta["chapters"]] == ["Opening", "Welcome to the Show", "Calls", "Sign Off"]
        starts = [c["start"] for c in meta["chapters"]]
        assert starts == sorted(starts)
        for c in meta["chunks"]:
            assert c["start"] < c["end"]
            assert all(ln["start"] is not None for ln in c["lines"])
        caller_chunk = next(c for c in meta["chunks"] if any(ln["phone"] for ln in c["lines"]))
        assert caller_chunk.get("eq") in ("split", "whole")

        mp3 = config.EPISODES_DIR / f"{ep_id}.mp3"
        assert mp3.read_bytes() == stream.content  # the live stream is the saved file
        dur = float(subprocess.check_output(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(mp3)]))
        assert abs(dur - meta["duration"]) < 0.3

        seek = client.get(f"/stream/{ep_id}?t=30")
        assert abs(float(seek.headers["x-stream-offset"]) - 30) < 0.05
        assert len(seek.content) < len(stream.content)

        assert any(e["id"] == ep_id for e in client.get("/api/episodes").json())
        dl = client.get(f"/api/episodes/{ep_id}/audio?download=1")
        assert dl.status_code == 200 and "attachment" in dl.headers["content-disposition"]
        assert client.get(f"/api/episodes/{ep_id}/chapters").json()["chapters"] == meta["chapters"]


def test_failed_chunk_is_skipped_not_fatal(monkeypatch):
    from app import tts
    calls = {"n": 0}
    real = tts._mock

    def flaky(req):
        calls["n"] += 1
        if "wedding dress" in " ".join(t.text for t in req.turns):
            raise tts.TTSError("boom")
        return real(req)

    monkeypatch.setattr(tts, "_mock", flaky)
    monkeypatch.setattr(config, "TTS_MAX_ATTEMPTS", 3)
    monkeypatch.setattr(tts.random, "uniform", lambda a, b: 0.0)
    monkeypatch.setattr(tts.asyncio, "sleep", _fast_sleep)
    with TestClient(app) as client:
        ep_id = client.post("/render", json={"script": SAMPLE}).json()["episode_id"]
        for _ in range(200):
            meta = client.get(f"/api/episodes/{ep_id}").json()
            if meta["status"] != "rendering":
                break
            time.sleep(0.05)
    assert meta["status"] == "done"
    assert meta["chunks_failed"] == 1
    skipped = [c for c in meta["chunks"] if c["status"] == "skipped"]
    assert skipped and skipped[0]["attempts"] == 3


_real_sleep = __import__("asyncio").sleep


async def _fast_sleep(s, *a, **k):
    await _real_sleep(min(s, 0.01))


def test_no_api_key_leak():
    with TestClient(app) as client:
        cfg = client.get("/api/config").text
        page = client.get("/").text
    for secret in filter(None, [config.GEMINI_API_KEY]):
        assert secret not in cfg and secret not in page
    assert "api_key" not in cfg.lower()


def test_rate_limiter_serves_earlier_chunks_first():
    """A retry of an early chunk must not wait behind every later chunk."""
    import asyncio
    from app import tts

    async def run():
        lim = tts.RateLimiter(rpm=6000, concurrency=1)
        order = []
        await lim.acquire(0)  # hold the only slot
        waiters = [asyncio.create_task(_take(lim, p, order)) for p in (5, 3, 1, 4)]
        await asyncio.sleep(0.01)
        lim.release()
        await asyncio.gather(*waiters)
        return order

    async def _take(lim, p, order):
        await lim.acquire(p)
        order.append(p)
        await asyncio.sleep(0.001)
        lim.release()

    assert asyncio.run(run()) == [1, 3, 4, 5]
