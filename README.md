# Radio Player

A local web app that turns a pasted talk-radio script into one continuous, realistic audio stream
using Google's Gemini TTS, plays it in your (phone) browser while it renders, and saves every
episode as an MP3 with a chapter list.

- **Backend:** Python + FastAPI. The Gemini API key stays in `.env` on the server.
- **TTS:** `gemini-3.8-flash-lite-tts` by default (the cheaper Gemini 3.8 TTS model, with
  multi-speaker support), through Google's Interactions API. Set `gemini-3.8-flash-tts` for the
  more expressive Flash model. Older models (`gemini-3.1-flash-tts-preview`,
  `gemini-2.5-flash-preview-tts`) also work; the app switches to `generateContent` for them.
- **Audio:** numpy post-processing (telephone EQ for callers, synthesized SFX, gaps, loudness
  normalization) and one continuous ffmpeg MP3 encoder per episode.
- **Frontend:** one dark "studio" page with big touch targets, served by the backend.

> **Want it on your phone with no computer?** See [`docs/README.md`](docs/README.md). The
> `docs/` folder is a browser-only version for GitHub Pages: you enter your API key in the page,
> and it renders, plays and saves episodes on the phone itself.

## Setup

### 1. Install ffmpeg

| OS | Command |
|---|---|
| macOS | `brew install ffmpeg` |
| Ubuntu / Debian | `sudo apt install ffmpeg` |
| Windows | `winget install Gyan.FFmpeg` (or `choco install ffmpeg`), then reopen the terminal |

Check that `ffmpeg -version` works. ffmpeg must include `libmp3lame` (all the packages above do).

### 2. Install Python packages (Python 3.10+)

```bash
python3 -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install -r requirements.txt
```

### 3. Create `.env`

```bash
cp .env.example .env
```

Then set at least:

```ini
GEMINI_API_KEY=your-key-from-https://aistudio.google.com/apikey
GEMINI_TTS_MODEL=gemini-3.8-flash-lite-tts
```

Without a key, the app runs in **mock mode**: it renders placeholder buzz "voices" locally so you
can try the whole flow without calling Google. The header shows `MOCK MODE` when this is on.

Useful optional settings (all are listed in `.env.example`):

| Variable | Default | Meaning |
|---|---|---|
| `TTS_MAX_SPEAKERS` | `2` | Speakers per multi-speaker request (Gemini's current limit) |
| `TTS_RPM` / `TTS_CONCURRENCY` | `20` / `2` | Request rate and parallel requests. Lower `TTS_RPM` on the free tier |
| `TTS_MAX_ATTEMPTS` | `3` | Attempts before a chunk is skipped |
| `CHUNK_MIN_TURNS` / `CHUNK_MAX_TURNS` | `8` / `12` | Dialogue turns per request |
| `PREBUFFER_CHUNKS` | `2` | Chunks rendered before audio starts flowing |
| `TTS_PRICE_INPUT_PER_M` / `TTS_PRICE_OUTPUT_PER_M` | set by model | USD per 1M tokens, for the cost estimate. Flash-Lite: 0.50 / 6.00; Flash: 0.50 / 9.00 |
| `MP3_BITRATE_K` | `96` | MP3 bitrate (32–160 for 24 kHz audio) |

### 4. Run

```bash
uvicorn app.main:app --host 0.0.0.0 --port 8000
```

Open <http://localhost:8000>. To use it from your phone on the same Wi-Fi, open
`http://<your-computer's-LAN-IP>:8000`. `--host 0.0.0.0` makes it reachable on your network,
so only do that on a network you trust: the app has no login.

## Using it

1. **Studio:** paste a script (or tap **Load sample**), tap **Check script** to see the cast, voices,
   number of TTS requests and the estimated cost, then tap **● GO ON AIR**.
2. Playback starts as soon as the first 1–2 chunks are ready, and rendering keeps going ahead of
   you. The now-playing card shows the ON AIR light, the current segment, render progress,
   estimated and spent cost, and the transcript with the current chunk and line highlighted.
   Tap any transcript line to jump to it.
3. **Controls:** play/pause, back/forward 15 s, and segment chips to jump between segments. While
   an episode is still rendering, you can only seek up to what has been rendered so far. Phone
   lock-screen controls work too, through the Media Session API.
4. **Library:** every episode is saved in `episodes/` as `<id>.mp3`, with `<id>.json` holding the
   chapters, chunk and line timestamps, cost, and the original script. Replay, download or delete
   episodes here.
5. **Settings:** a voice per character (from Gemini's 30 prebuilt voices), a style direction per
   segment type, speaking pace, and caller telephone-EQ mode. These apply to the next episode.

## Script format

```text
# Night Owls with Max & Rosa            ← optional show title (first line starting with #)
#CAST MAX | male | host | warm late-night baritone, dry humor
#CAST DEB | female | caller | nervous at first
#CAST VOICE | male | announcer

[JINGLE] You're listening to Night Owls!   ← read by the announcer voice
[SFX] whoosh                               ← phone_ring | chime | whoosh
[SEGMENT] Calls | calls                    ← optional "| type": intro, talk, interview, calls, news, ad, outro
MAX: Deb, you're on the air. [laughs]
DEB: Hi! (pause 1) Wow.
(pause 2)
```

The parser is forgiving:

- Blank lines are ignored, and case doesn't matter (`[sfx]`, `#cast`).
- `#CAST` fields can be separated by commas when there are no pipes.
- Speakers may be written `**MAX**:` or `Max :`.
- A line without a speaker continues the previous line.
- `(pause N)` works on its own line or inside dialogue.
- Speakers not listed in `#CAST` become new characters with an auto-assigned voice. The Check
  view warns about them.
- If no segment type is given, it is guessed from the title ("Calls", "News", "Sign off"…).
- Lines that can't be parsed are skipped with a warning.

**Delivery tags.** Gemini 3.8 TTS supports these inline tags: `<laugh>`, `<chuckle>`, `<sigh>`,
`<gasp>`, `<short pause>`, `<long pause>`, `|uh-huh|` and `|mm-hmm|`. The app converts script tags
such as `[laughs]`, `[sighs]`, `[gasps]`, `[chuckles]` and `[pause]` into them. Any other tag, such
as `[whispering]`, is removed from the spoken text and added to that turn's style direction
instead. With the older `generateContent` models, bracket tags are sent unchanged.

## How rendering works

1. **Chunking.** Consecutive dialogue lines are grouped into chunks of at most `TTS_MAX_SPEAKERS`
   speakers (2) and about 8–12 turns. Each chunk is sent as one multi-speaker request, so the
   back-and-forth sounds natural; a host talking to a caller is a normal 2-speaker chunk.
   Jingles and solo lines use single-speaker requests. Segments, SFX and pauses split chunks.
2. **Style direction.** Each chunk carries a short natural-language direction built from the
   segment type's style, the pace setting, "X is calling in on a phone line" for callers, and each
   character's `#CAST` style note. With Gemini 3.8 this goes in each turn's
   `speech_metadata.style` (the text itself is spoken verbatim).
3. **Audio format.** Gemini returns 24 kHz, 16-bit, mono audio: a WAV container from the
   Interactions API, raw PCM from `generateContent`. Both are decoded, and anything that isn't
   24 kHz is resampled.
4. **Caller EQ.** A host–caller chunk comes back as a single mixed recording. The app finds each
   turn boundary by looking for the pause closest to where that turn should end, based on the
   turn's share of the text. It then applies a 300–3400 Hz telephone band-pass, light distortion
   and line hiss to the caller's turns only. If the boundaries can't be found confidently, or the
   setting is **Whole chunks**, the filter is applied to the whole chunk when the caller does most
   of the talking. The same boundaries give per-line transcript timestamps.
5. **Post-processing.** Leading and trailing silence is trimmed. Each chunk is normalized to the
   same gated-RMS loudness with a soft peak limiter. Gaps of 150–400 ms are added between chunks,
   and 0.9–1.4 s at segment breaks. SFX (two-tone phone ring, bell chime, noise whoosh) are
   synthesized with numpy.
6. **Reliability.** Requests are spaced to stay under `TTS_RPM` and limited to `TTS_CONCURRENCY`
   at a time. Failures are retried with exponential backoff, and a 429's suggested retry delay is
   honored. Waiting requests go out in show order, so a retry of an early chunk is not stuck
   behind later chunks. After 3 failed attempts the chunk is skipped and shown as skipped in the transcript;
   the show continues.
7. **Streaming.** One ffmpeg process encodes the whole show to constant-bitrate MP3 and appends it
   to `episodes/<id>.mp3`. `GET /stream/<id>` follows that growing file, so the browser plays one
   continuous MP3 in a single `<audio>` element. Because the bitrate is constant, every MP3 frame
   has the same size, so `/stream/<id>?t=SECONDS` can jump straight to a time. Seeking during a
   live render uses this. Once the episode is finished, the player switches to the complete file,
   which the browser can seek natively.

## API

| Method & path | Purpose |
|---|---|
| `POST /render` `{script}` | Starts rendering; returns `episode_id`, `stream_url` and `status_url` right away |
| `GET /stream/{id}?t=0` | Continuous MP3 stream, optionally starting at a time offset |
| `GET /api/episodes/{id}` | Status, progress, cost, chapters, chunk and line timestamps |
| `GET /api/episodes/{id}/chapters` | Chapter list |
| `GET /api/episodes/{id}/audio[?download=1]` | Saved MP3 (supports range requests) |
| `POST /api/episodes/{id}/stop` · `DELETE /api/episodes/{id}` | Stop a render · delete an episode |
| `GET /api/episodes` | Library |
| `POST /api/parse` | Parse and estimate without rendering |
| `GET/PUT /api/voices`, `GET/PUT /api/settings` | `voices.json` and `settings.json` |

## Cost estimate

The estimate uses the characters actually sent (text plus style direction) at about 4 characters
per input token, and about 25 audio tokens per second of speech. Prices follow the model
(preview pricing through 2026, per Google Cloud's pricing page):

| Model | Input (per 1M text tokens) | Output (per 1M audio tokens) | Roughly, per $1 |
|---|---|---|---|
| `gemini-3.8-flash-lite-tts` (default) | $0.50 | $6.00 | ~1 h 50 min of show |
| `gemini-3.8-flash-tts` | $0.50 | $9.00 | ~1 h 15 min of show |

Set `TTS_PRICE_INPUT_PER_M` / `TTS_PRICE_OUTPUT_PER_M` in `.env` to override them. The **Spent**
figure counts successful requests only. Check
[Google's pricing page](https://ai.google.dev/gemini-api/docs/pricing) for current rates.
According to Google Cloud's pricing page, both models' rates double on 1 January 2027.

## Tests

```bash
pip install pytest
MOCK_TTS=1 python -m pytest -q
```

The tests run in mock mode, so they need no API key or network. They cover:

- parsing messy scripts and converting delivery tags
- the chunking limits and distinct voice assignment
- a full render → stream → save run, checking chapters and timestamps, that the streamed bytes
  match the saved MP3, that the duration matches, seeking, and download
- a failing chunk being retried 3 times, then skipped without stopping the show

## Files

```text
app/main.py        FastAPI routes
app/parser.py      script parser and delivery-tag conversion
app/engine.py      chunk planning, render pipeline, ffmpeg encoder, episode store
app/tts.py         Gemini requests, rate limiter, retries, mock voice
app/audio.py       decoding, telephone EQ, SFX, loudness, turn alignment
app/voices.py      voice catalog, auto-assignment, voices.json / settings.json
app/static/index.html  the whole frontend
sample_script.txt  short sample show
episodes/          saved MP3s and chapter JSON
docs/              browser-only phone version for GitHub Pages (see docs/README.md)
```
