# Radio Player for the phone (GitHub Pages)

This folder is a browser-only version of Radio Player. It needs no server and no Python: the page
calls Gemini TTS directly from your phone, processes the audio in the browser, and keeps your
episodes on the device. It is plain HTML and JavaScript with no build step, so GitHub Pages can
serve this folder as it is.

## Publish it

1. Merge this branch into `main`, or use the branch as it is.
2. On GitHub, open the repository and go to **Settings → Pages**.
3. Under **Build and deployment**, choose **Deploy from a branch**. Pick the branch and the
   **/docs** folder, then **Save**.
4. After a minute the page is live at `https://<your-user>.github.io/<repo>/`.

GitHub Pages on a private repository needs a paid GitHub plan, and the published site is public
either way. That's fine here: the site contains no key and no episodes. Those live only in each
visitor's own browser.

## Set it up on your iPhone

1. Open the page in Safari. Tap **Share → Add to Home Screen** to get an app-style icon that
   opens full screen.
2. Go to **Settings**. Paste your Gemini API key from
   [aistudio.google.com/apikey](https://aistudio.google.com/apikey), then tap **Test key**. A green
   ✓ means the key, the model and the connection to Google all work. Turn on **Remember the key
   on this device** if you want it kept, then tap **Save settings**.
3. On **Studio**, paste a script (or tap **Load sample**), then tap **● GO ON AIR**.

Without a key you can turn on **Demo mode**, which uses placeholder buzz voices and makes no API
calls.

## About the API key

- The key is stored only in this browser: localStorage if **Remember** is on, otherwise
  sessionStorage, which is cleared when the tab closes. It is sent only to
  `generativelanguage.googleapis.com`, in a request header. GitHub and anyone else hosting the
  page never see it.
- Anyone who can use your unlocked phone's browser could read it, as with any saved password. To
  limit the damage if it leaks, open Google Cloud Console → **APIs & Services → Credentials**,
  restrict the key to the **Generative Language API**, and set a budget alert.
- **Forget key** in Settings removes it from the device.

## How it differs from the Python version

| | Python server (`app/`) | Phone page (`docs/`) |
|---|---|---|
| Runs on | A computer you leave on | Just the phone |
| Saved format | MP3 (via ffmpeg) | **WAV**, about 2.9 MB per minute |
| Where episodes live | `episodes/` folder | The browser's storage (IndexedDB) on that phone |
| Live playback | One continuous MP3 stream | Back-to-back WAV pieces in one `<audio>` element |

Everything else works the same way: the script format, 2-speaker chunking, style direction,
`[laughs]` → `<laugh>` tags, caller telephone EQ, synthesized SFX, loudness normalization, retries
and skipping, the cost estimate, chapters, transcript highlighting, ±15 s, and jumping to a
segment.

**Save / share** opens the iPhone share sheet, so you can **Save to Files**, AirDrop the WAV,
and so on.

## Things to know on iPhone

- **Keep the screen on while an episode renders.** Rendering runs in the page, and iOS pauses
  pages in the background or when the screen locks. The app asks iOS to keep the screen awake
  while rendering, which needs iOS 16.4 or later. Once an episode is saved, it plays fine with the
  screen locked.
- **Live playback with the screen locked is not guaranteed.** Moving from one audio piece to the
  next with the screen locked depends on Safari allowing it. If playback stops, unlock and tap ▶.
- **Episodes are tied to this browser.** Clearing Safari's website data deletes them, so use
  **Save / share** for any you want to keep. The Library shows how much storage is used.
- **Rate limits.** The default is 10 requests per minute. If Google still rate-limits you, the
  app pauses everything for at least 20 seconds and then spaces requests further apart for the
  rest of the show. If the **daily** limit is used up, it stops right away, keeps what has
  rendered, and says so. Daily limits reset at midnight Pacific time.

## Fewer API calls

**Settings → Model → Request size** controls how many script lines go into each request:

| Request size | Lines per request | Requests for a ~30-min show* |
|---|---|---|
| Standard | up to 12 | ~29 |
| Large | up to 24 | ~17 |
| Extra large | up to 40 | ~11 |

\*Measured on a test script with 2 hosts and 3 callers. **Check script** shows the count for
yours. Bigger requests mean a longer wait before playback starts, and very long requests may
drift a little in pacing, so try **Large** first. The cost is about the same either way, because
you pay for the audio, not for each request.

Other ways to need fewer requests:
- **Write long stretches between the same two people.** A new chunk starts whenever a third voice
  joins, at every `[SEGMENT]`, `[SFX]`, `(pause)` and `[JINGLE]`, and every jingle is a request
  of its own.
- **Lower Requests / minute** under Advanced to your key's actual limit, which AI Studio shows
  per model, so requests are never rejected in the first place.

## Models and cost

The default is **Gemini 3.8 Flash-Lite TTS**: $0.50 per 1M input tokens and $6.00 per 1M audio
tokens, roughly 1 h 50 min of show per $1. **Gemini 3.8 Flash TTS** is more expressive: $9.00
per 1M audio tokens, roughly 1 h 15 min per $1. These are preview prices through 2026, and
Google's pricing page lists them doubling on 1 January 2027. Choose the model in Settings; prices
can be overridden under **Advanced**.

## Tests

```bash
node --test docs/tests/engine.test.mjs
```

These cover the parser, chunk planning, the exact request body, audio decoding, the telephone
filter, a full demo render, retry-then-skip, and rate-limiter ordering.
