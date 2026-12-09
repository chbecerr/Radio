// Gemini TTS over REST, straight from the browser. The API key goes only to Google.
import {base64ToBytes, decodeAudio, mockVoice, silence, concat, SR} from './dsp.js';
import {resolvedApi, VOICE_GENDER} from './store.js';

export class TTSError extends Error {
  constructor(msg, {retryable = true, retryAfter = null, status = null, daily = false} = {}) {
    super(msg); this.retryable = retryable; this.retryAfter = retryAfter; this.status = status; this.daily = daily;
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
export const spkId = name => name.replace(/[^A-Za-z0-9 ]/g, '').trim().replace(/\w\S*/g, w => w[0].toUpperCase() + w.slice(1).toLowerCase()) || 'Speaker';
export const speakersOf = req => [...new Set(req.turns.map(t => t.speaker))];

/** Request body for POST /v1beta/interactions (Gemini 3.8 TTS), same shape as Google's SDK sends. */
export function interactionsBody(req, model) {
  const speakers = speakersOf(req);
  let content, speechConfig;
  if (speakers.length === 1) {
    const style = [req.style, req.turns[0].style].filter(Boolean).join('; ');
    content = [{type: 'text', text: req.turns.map(t => t.text).join(' '),
      annotations: style ? [{type: 'speech_metadata', style}] : []}];
    speechConfig = [{voice: req.voices[speakers[0]]}];
  } else {
    content = req.turns.map((t, i) => {
      const style = [i === 0 ? req.style : '', t.style].filter(Boolean).join('; ');
      const ann = {type: 'speech_metadata', speaker: spkId(t.speaker)};
      if (style) ann.style = style;
      return {type: 'text', text: t.text, annotations: [ann]};
    });
    speechConfig = speakers.map(s => ({speaker: spkId(s), voice: req.voices[s]}));
  }
  return {
    model,
    input: [{type: 'user_input', content}],
    response_format: {type: 'audio'},
    generation_config: {speech_config: speechConfig},
  };
}

/** Prompt + config for the older generateContent TTS models. */
export function generateContentBody(req) {
  const speakers = speakersOf(req);
  let prompt, speechConfig;
  if (speakers.length === 1) {
    prompt = `${req.style}. Read this aloud:\n${req.turns.map(t => t.text).join(' ')}`;
    speechConfig = {voiceConfig: {prebuiltVoiceConfig: {voiceName: req.voices[speakers[0]]}}};
  } else {
    prompt = [`${req.style}. TTS the following radio conversation between ${speakers.map(spkId).join(' and ')}:`,
      ...req.turns.map(t => `${spkId(t.speaker)}${t.style ? ` (${t.style})` : ''}: ${t.text}`)].join('\n');
    speechConfig = {multiSpeakerVoiceConfig: {speakerVoiceConfigs: speakers.map(s => ({
      speaker: spkId(s), voiceConfig: {prebuiltVoiceConfig: {voiceName: req.voices[s]}}}))}};
  }
  return {contents: [{parts: [{text: prompt}]}], generationConfig: {responseModalities: ['AUDIO'], speechConfig}};
}

/** Characters sent for a request (for the cost estimate). */
export function charsFor(req, settings) {
  if (resolvedApi(settings) === 'interactions') {
    return interactionsBody(req, '').input[0].content.reduce((n, c) =>
      n + c.text.length + c.annotations.reduce((a, x) => a + (x.style || '').length + (x.speaker || '').length, 0), 0);
  }
  return generateContentBody(req).contents[0].parts[0].text.length;
}

/** Find audio anywhere in a response: {type:'audio', data} or {inlineData:{data}}. */
export function extractAudio(json) {
  const stack = [json];
  while (stack.length) {
    const o = stack.pop();
    if (!o || typeof o !== 'object') continue;
    if (o.type === 'audio' && typeof o.data === 'string') return {data: o.data, mime: o.mime_type || o.mimeType || '', rate: o.sample_rate};
    const inl = o.inlineData || o.inline_data;
    if (inl && typeof inl.data === 'string') return {data: inl.data, mime: inl.mimeType || inl.mime_type || ''};
    for (const v of Object.values(o)) if (v && typeof v === 'object') stack.push(v);
  }
  return null;
}

function retryDelaySec(err) {
  for (const d of err?.error?.details || []) {
    const m = /([\d.]+)s/.exec(d.retryDelay || '');
    if (m) return +m[1];
  }
  const m = /retry (?:in|after) ([\d.]+)\s*s/i.exec(err?.error?.message || '');
  return m ? +m[1] : null;
}

/** A 429 can mean "too fast" (wait a bit) or "daily quota used up" (stop for today). */
export function isDailyQuota(json, text = '') {
  const ids = (json?.error?.details || []).flatMap(d => (d.violations || []).map(v => `${v.quotaId || ''} ${v.quotaMetric || ''}`));
  return /per.?day|_day\b|daily/i.test(ids.join(' ') || json?.error?.message || text);
}

async function callApi(req, s, key) {
  const api = resolvedApi(s);
  const base = (s.baseUrl || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
  const url = api === 'interactions' ? `${base}/v1beta/interactions`
    : `${base}/v1beta/models/${encodeURIComponent(s.model)}:generateContent`;
  const body = api === 'interactions' ? interactionsBody(req, s.model) : generateContentBody(req);
  const ctl = new AbortController();
  // Bigger requests take longer to generate, so the timeout grows with the text.
  const timeoutSec = Math.max(s.timeoutSec, 90 + (req.chars || 0) * 0.05);
  const timer = setTimeout(() => ctl.abort(), timeoutSec * 1000);
  let resp;
  try {
    resp = await fetch(url, {method: 'POST', signal: ctl.signal,
      headers: {'content-type': 'application/json', 'x-goog-api-key': key}, body: JSON.stringify(body)});
  } catch (e) {
    throw new TTSError(e.name === 'AbortError' ? `timed out after ${Math.round(timeoutSec)}s`
      : `network error (${e.message}). Check your connection, or that the browser can reach ${new URL(base).host}`);
  } finally { clearTimeout(timer); }
  const text = await resp.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!resp.ok) {
    const msg = json?.error?.message || text.slice(0, 200) || resp.statusText;
    const st = resp.status;
    if (st === 429 && isDailyQuota(json, text)) {
      throw new TTSError('Daily request limit for this model is used up. It resets at midnight Pacific time. '
        + 'Check your limits in Google AI Studio.', {status: st, retryable: false, daily: true});
    }
    throw new TTSError(`HTTP ${st}: ${msg}`, {status: st, retryable: ![400, 401, 403, 404].includes(st),
      retryAfter: st === 429 ? retryDelaySec(json) : null});
  }
  const a = extractAudio(json);
  if (!a) throw new TTSError('response contained no audio');
  const pcm = decodeAudio(base64ToBytes(a.data), a.mime, a.rate);
  if (pcm.length < SR * 0.2) throw new TTSError('audio too short');
  return pcm;
}

function mock(req) {
  const parts = [];
  req.turns.forEach((t, i) => {
    const v = req.voices[t.speaker];
    parts.push(mockVoice(t.text, v, VOICE_GENDER[v] === 'male'));
    if (i < req.turns.length - 1) parts.push(silence(0.35));
  });
  return concat(parts);
}

/**
 * Spaces request starts to stay under the RPM budget and caps requests in flight.
 * Waiting requests start in priority order (show order), so a retry of an early chunk
 * goes ahead of later chunks instead of to the back of the queue.
 */
export class RateLimiter {
  constructor(rpm, concurrency) {
    this.interval = 60000 / rpm; this.slots = concurrency; this.active = 0;
    this.waiters = []; this.seq = 0; this.next = 0; this.cooldownUntil = 0; this.timer = null;
  }
  acquire(priority = 0) {
    return new Promise(res => { this.waiters.push({priority, seq: this.seq++, res}); this.pump(); });
  }
  pump() {
    clearTimeout(this.timer); this.timer = null;
    while (this.waiters.length && this.active < this.slots) {
      const now = Date.now(), start = Math.max(this.next, this.cooldownUntil);
      if (start > now) { this.timer = setTimeout(() => this.pump(), start - now); return; }
      this.waiters.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
      const w = this.waiters.shift();
      this.active++; this.next = now + this.interval;
      w.res();
    }
  }
  release() { this.active--; this.pump(); }
  backoff(sec) { this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + sec * 1000); }
  /** After a rate-limit error, space all remaining requests further apart (up to 1 per minute). */
  slowDown() { this.interval = Math.min(60000, this.interval * 1.5); }
}

/** Render one request with retries and exponential backoff. Throws TTSError when giving up. */
export async function synthesize(req, s, key, limiter, {onAttempt, signal, priority = 0} = {}) {
  let last = null;
  for (let attempt = 1; attempt <= s.maxAttempts; attempt++) {
    if (signal?.aborted) throw new TTSError('stopped', {retryable: false});
    onAttempt?.(attempt);
    await limiter.acquire(priority);
    try {
      if (signal?.aborted) throw new TTSError('stopped', {retryable: false});
      if (s.demo) { await sleep(200 + Math.random() * 400); return mock(req); }
      return await callApi(req, s, key);
    } catch (e) {
      last = e instanceof TTSError ? e : new TTSError(String(e?.message || e));
    } finally { limiter.release(); }
    if (signal?.aborted && last.message === 'stopped') throw last;
    console.warn(`TTS attempt ${attempt}/${s.maxAttempts} failed:`, last.message);
    if (!last.retryable || attempt === s.maxAttempts) break;
    let wait = last.retryAfter ?? Math.min(30, 2 * 2 ** (attempt - 1)) + Math.random();
    if (last.status === 429) {
      // Too fast for this key's per-minute limit: pause everyone, then go slower for the rest of the show.
      wait = Math.max(wait, 20);
      limiter.backoff(wait);
      limiter.slowDown();
    } else if (last.retryAfter) limiter.backoff(wait);
    await sleep(wait * 1000);
  }
  throw last || new TTSError('unknown failure');
}

/** Small real request to check the key, model and that the browser can reach Google. */
export async function testKey(s, key) {
  const req = {turns: [{speaker: 'HOST', text: 'Testing, one two.', style: ''}], voices: {HOST: 'Puck'}, style: 'Radio host'};
  const t0 = Date.now();
  const pcm = await callApi(req, {...s, demo: false}, key);
  return {seconds: pcm.length / SR, ms: Date.now() - t0};
}
