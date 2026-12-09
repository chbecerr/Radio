// Node tests for the browser modules: node --test docs/tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import {parseScript, convertDeliveryTags, SAMPLE_SCRIPT} from '../js/parser.js';
import {buildPlan, Episode, estimate} from '../js/engine.js';
import {DEFAULT_SETTINGS, assignVoices, loadSettings} from '../js/store.js';
import {interactionsBody, extractAudio} from '../js/gemini.js';
import * as dsp from '../js/dsp.js';

const S = () => ({...loadSettings(), demo: true, rpm: 6000});

test('parser tolerates mistakes', () => {
  const sc = parseScript('#CAST Max, male, host, warm, dry\n\n  max : hi [laughs]\nZED: who? (pause 2) me\n[sfx] Phone Ring\n( pause 1.5 )\n[Segment]: Late News\nnonsense');
  assert.equal(sc.cast.MAX.style, 'warm, dry');
  assert.equal(sc.cast.ZED.declared, false);
  assert.deepEqual(sc.events.map(e => e.kind), ['segment', 'line', 'line', 'pause', 'line', 'sfx', 'pause', 'segment']);
  assert.equal(sc.events.at(-1).segmentType, 'news');
});

test('delivery tags', () => {
  const r = convertDeliveryTags('Ha [laughs] well [whispering] ok [sighs]', 'interactions');
  assert.equal(r.text, 'Ha <laugh> well ok <sigh>');
  assert.deepEqual(r.hints, ['whispering']);
});

test('plan respects speaker and turn limits', () => {
  const lines = Array.from({length: 30}, (_, i) => `${i % 2 ? 'ROSA' : 'MAX'}: line ${i}`).concat(['DEB: a', 'MAX: b', 'DEB: c']);
  const sc = parseScript('#CAST DEB | female | caller\n' + lines.join('\n'));
  const s = S();
  const plan = buildPlan(sc, assignVoices(sc), s, assignVoices).filter(p => p.type === 'chunk');
  assert.ok(plan.every(p => new Set(p.req.turns.map(t => t.speaker)).size <= 2 && p.req.turns.length <= 12));
  assert.equal(plan.reduce((a, p) => a + p.req.turns.length, 0), 33);
  assert.deepEqual(plan.at(-1).callers, ['DEB']);
});

test('request body matches the SDK shape', () => {
  const sc = parseScript(SAMPLE_SCRIPT), s = S();
  const plan = buildPlan(sc, assignVoices(sc), s, assignVoices);
  const calls = plan.find(p => p.callers?.length);
  const body = interactionsBody(calls.req, s.model);
  assert.equal(body.model, 'gemini-3.8-flash-lite-tts');
  assert.equal(body.input[0].type, 'user_input');
  assert.deepEqual(body.generation_config.speech_config.map(x => x.speaker), ['Max', 'Deb']);
  assert.ok(body.input[0].content[0].annotations[0].style.includes('Deb is calling in on a phone line'));
  assert.ok(body.input[0].content.some(c => c.text.startsWith('<gasp>')));
});

test('audio extraction and WAV decoding', () => {
  const pcm = dsp.toInt16(dsp.mockVoice('hello there friend', 'Puck', true));
  const wav = new Uint8Array([...dsp.wavHeader(pcm.byteLength, 48000), ...new Uint8Array(pcm.buffer)]);
  const b64 = Buffer.from(wav).toString('base64');
  const a = extractAudio({steps: [{type: 'model_output', content: [{type: 'audio', mime_type: 'audio/wav', data: b64}]}]});
  const out = dsp.decodeAudio(dsp.base64ToBytes(a.data), a.mime);
  assert.equal(out.length, Math.round(pcm.length / 2));  // 48 kHz -> 24 kHz
  const raw = extractAudio({candidates: [{content: {parts: [{inlineData: {mimeType: 'audio/L16;rate=24000', data: Buffer.from(pcm.buffer).toString('base64')}}]}}]});
  assert.equal(dsp.decodeAudio(dsp.base64ToBytes(raw.data), raw.mime).length, pcm.length);
});

test('telephone filter band-limits', () => {
  const y = dsp.telephone(dsp.noise(24000 * 2, 0.1));
  const band = (lo, hi) => { let e = 0; const N = 4096; for (let f = lo; f < hi; f += 50) { let re = 0, im = 0; for (let i = 0; i < N; i++) { const w = 2 * Math.PI * f * i / 24000; re += y[i + 8000] * Math.cos(w); im += y[i + 8000] * Math.sin(w); } e += re * re + im * im; } return e / ((hi - lo) / 50); };
  const mid = band(800, 2000);
  assert.ok(10 * Math.log10(band(50, 150) / mid) < -25, 'lows cut');
  assert.ok(10 * Math.log10(band(6000, 9000) / mid) < -25, 'highs cut');
});

test('full demo render produces ordered pieces and a WAV file', async () => {
  const sc = parseScript(SAMPLE_SCRIPT), s = S();
  const plan = buildPlan(sc, assignVoices(sc), s, assignVoices);
  const ep = new Episode(sc, plan, s, '', SAMPLE_SCRIPT);
  const pieces = [];
  ep.onPiece = p => pieces.push(p);
  await ep.run();
  assert.equal(ep.status, 'done');
  assert.equal(ep.chunksDone, 6); assert.equal(ep.chunksFailed, 0);
  assert.deepEqual(ep.chapters.map(c => c.title), ['Opening', 'Welcome to the Show', 'Calls', 'Sign Off']);
  let t = 0;
  for (const p of pieces) { assert.ok(Math.abs(p.start - t) < 1e-6); t += p.dur; }
  assert.ok(Math.abs(t - ep.duration) < 1e-3);
  const file = ep.fileBlob();
  assert.equal(file.size, 44 + ep.samples * 2);
  const calls = Object.values(ep.chunks).find(c => c.lines.some(l => l.phone));
  assert.ok(['split', 'whole'].includes(calls.eq));
  assert.ok(estimate(plan, s).estCost > 0);
});

test('failing chunk is retried then skipped', async () => {
  const sc = parseScript(SAMPLE_SCRIPT), s = {...S(), demo: false, maxAttempts: 3};
  const plan = buildPlan(sc, assignVoices(sc), s, assignVoices);
  const realFetch = globalThis.fetch, realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms) => realTimeout(fn, Math.min(ms, 5));
  let calls = 0;
  globalThis.fetch = async (url, opts) => {
    calls++;
    const body = JSON.parse(opts.body);
    assert.equal(opts.headers['x-goog-api-key'], 'k');
    if (JSON.stringify(body).includes('wedding dress')) return new Response(JSON.stringify({error: {code: 503, message: 'overloaded'}}), {status: 503});
    const pcm = dsp.toInt16(dsp.mockVoice('a b c d e f', 'Puck', true));
    const wav = new Uint8Array([...dsp.wavHeader(pcm.byteLength), ...new Uint8Array(pcm.buffer)]);
    return new Response(JSON.stringify({steps: [{type: 'model_output', content: [{type: 'audio', mime_type: 'audio/wav', data: Buffer.from(wav).toString('base64')}]}]}));
  };
  try {
    const ep = new Episode(sc, plan, s, 'k', SAMPLE_SCRIPT);
    await ep.run();
    assert.equal(ep.status, 'done');
    assert.equal(ep.chunksFailed, 1);
    assert.equal(Object.values(ep.chunks).find(c => c.status === 'skipped').attempts, 3);
    assert.equal(calls, 5 + 3);
  } finally { globalThis.fetch = realFetch; globalThis.setTimeout = realTimeout; }
});

test('rate limiter serves earlier chunks first', async () => {
  const {RateLimiter} = await import('../js/gemini.js');
  const lim = new RateLimiter(60000, 1), order = [];
  await lim.acquire(0);
  const ws = [5, 3, 1, 4].map(p => lim.acquire(p).then(async () => { order.push(p); await new Promise(r => setTimeout(r, 2)); lim.release(); }));
  await new Promise(r => setTimeout(r, 10));
  lim.release();
  await Promise.all(ws);
  assert.deepEqual(order, [1, 3, 4, 5]);
});

// A ~30-minute show: 2 hosts, 3 call-in blocks, ~4,500 words.
function longScript() {
  const words = n => Array.from({length: n}, (_, i) => ['radio', 'coffee', 'really', 'story', 'night', 'listen'][i % 6]).join(' ');
  const out = ['# Long show', '#CAST MAX | male | host', '#CAST ROSA | female | cohost', '#CAST VOICE | male | announcer',
    '#CAST DEB | female | caller', '#CAST AL | male | caller', '#CAST JO | female | caller', '[JINGLE] Station ID'];
  for (let seg = 0; seg < 6; seg++) {
    out.push(`[SEGMENT] Part ${seg + 1}`);
    const caller = seg % 2 ? ['DEB', 'AL', 'JO'][seg >> 1] : null;
    if (caller) out.push('[SFX] phone_ring');
    for (let i = 0; i < 40; i++) {
      const who = caller ? (i % 2 ? caller : 'MAX') : (i % 2 ? 'ROSA' : 'MAX');
      out.push(`${who}: ${words(i % 3 === 0 ? 34 : 14)}`);
    }
    if (caller) out.push('ROSA: Thanks for calling!');
  }
  out.push('[JINGLE] Goodnight');
  return out.join('\n');
}

test('larger request sizes cut the number of API calls', async () => {
  const {REQUEST_SIZES} = await import('../js/store.js');
  const text = longScript(), counts = {};
  let est;
  for (const [k, p] of Object.entries(REQUEST_SIZES)) {
    const sc = parseScript(text), s = {...S(), ...p};
    const plan = buildPlan(sc, assignVoices(sc), s, assignVoices);
    counts[k] = plan.filter(x => x.type === 'chunk').length;
    est = estimate(plan, s);
    assert.ok(plan.filter(x => x.type === 'chunk').every(x => new Set(x.req.turns.map(t => t.speaker)).size <= 2));
  }
  console.log('requests for a', Math.round(est.estSeconds / 60), 'min show:', counts);
  assert.ok(counts.large <= counts.standard * 0.6 && counts.xl < counts.large);
});

test('daily quota 429 stops the render instead of retrying every chunk', async () => {
  const sc = parseScript(SAMPLE_SCRIPT), s = {...S(), demo: false};
  const plan = buildPlan(sc, assignVoices(sc), s, assignVoices);
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(JSON.stringify({error: {code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota',
      details: [{'@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{quotaMetric: 'generativelanguage.googleapis.com/generate_requests_per_model_per_day', quotaId: 'GenerateRequestsPerDayPerProjectPerModel'}]},
        {'@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '30s'}]}}), {status: 429});
  };
  try {
    const ep = new Episode(sc, plan, s, 'k', SAMPLE_SCRIPT);
    await ep.run();
    assert.equal(ep.status, 'error');
    assert.match(ep.error, /Daily request limit/);
    assert.ok(calls <= 2, `sent ${calls} requests`);
  } finally { globalThis.fetch = realFetch; }
});

test('per-minute 429 pauses and slows the whole renderer, then recovers', async () => {
  const sc = parseScript(SAMPLE_SCRIPT), s = {...S(), demo: false, rpm: 600};
  const plan = buildPlan(sc, assignVoices(sc), s, assignVoices);
  const realFetch = globalThis.fetch, realTimeout = globalThis.setTimeout;
  const waits = [];
  globalThis.setTimeout = (fn, ms) => { if (ms >= 1000) waits.push(ms); return realTimeout(fn, Math.min(ms, 5)); };
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 2) return new Response(JSON.stringify({error: {code: 429, message: 'Resource exhausted (requests per minute)'}}), {status: 429});
    const pcm = dsp.toInt16(dsp.mockVoice('a b c d e f', 'Puck', true));
    const wav = new Uint8Array([...dsp.wavHeader(pcm.byteLength), ...new Uint8Array(pcm.buffer)]);
    return new Response(JSON.stringify({steps: [{type: 'model_output', content: [{type: 'audio', mime_type: 'audio/wav', data: Buffer.from(wav).toString('base64')}]}]}));
  };
  try {
    const ep = new Episode(sc, plan, s, 'k', SAMPLE_SCRIPT);
    await ep.run();
    assert.equal(ep.status, 'done');
    assert.equal(ep.chunksFailed, 0);
    assert.ok(waits.some(ms => ms >= 20000), 'cooled down for at least 20 s after the 429');
  } finally { globalThis.fetch = realFetch; globalThis.setTimeout = realTimeout; }
});
