// Chunk planning and the in-browser render pipeline (port of app/engine.py).
import * as dsp from './dsp.js';
import {SR} from './dsp.js';
import {convertDeliveryTags, stripTags} from './parser.js';
import {charsFor, RateLimiter, speakersOf, synthesize, TTSError} from './gemini.js';
import {PACES, prices, resolvedApi} from './store.js';

const rand = (a, b) => a + Math.random() * (b - a);

function styleFor(segType, s, extra) {
  const parts = [s.segmentStyles[segType] || s.segmentStyles.talk, PACES[s.pace] || '', ...extra];
  return parts.filter(Boolean).map(p => p.replace(/[.\s]+$/, '')).join('. ');
}

/** Group dialogue into multi-speaker chunks; jingles/SFX/pauses/segments break chunks. */
export function buildPlan(script, voices, s, assign) {
  const api = resolvedApi(s), cast = script.cast, plan = [];
  let segIndex = -1, segType = 'talk', run = [], chunkId = 0;

  let announcer = Object.keys(cast).find(n => cast[n].role === 'announcer');
  if (!announcer && script.events.some(e => e.kind === 'jingle')) {
    announcer = 'ANNOUNCER';
    cast[announcer] = {name: announcer, gender: 'male', role: 'announcer', style: '', declared: false};
    Object.assign(voices, assign(script));
  }

  const makeTurn = (speaker, text, first) => {
    const {text: send, hints} = convertDeliveryTags(text, api);
    const notes = [];
    if (first && cast[speaker]?.style) notes.push(`${speaker[0] + speaker.slice(1).toLowerCase()}: ${cast[speaker].style}`);
    if (hints.length) notes.push(hints.join(', '));
    return {speaker, text: send || stripTags(text) || '...', display: text, style: notes.join('; ')};
  };

  const flush = () => {
    if (!run.length) return;
    // 1) Split into stretches that use at most maxSpeakers voices.
    const groups = [];
    let g = [], spk = new Set();
    for (const ev of run) {
      if (g.length && !spk.has(ev.speaker) && spk.size >= s.maxSpeakers) { groups.push(g); g = []; spk = new Set(); }
      g.push(ev); spk.add(ev.speaker);
    }
    if (g.length) groups.push(g);
    // 2) Cut each stretch into as few, evenly sized chunks as the turn and character limits allow.
    const chunks = [];
    for (const grp of groups) {
      const chars = grp.reduce((a, e) => a + e.text.length, 0);
      const k = Math.max(1, Math.ceil(grp.length / s.maxTurns), Math.ceil(chars / s.maxChars));
      const lineLimit = Math.ceil(grp.length / k);
      const charLimit = Math.min(s.maxChars, Math.ceil(chars / k * 1.15));
      let cur = [], curChars = 0;
      for (const ev of grp) {
        if (cur.length && (cur.length >= lineLimit || curChars + ev.text.length > charLimit)) { chunks.push(cur); cur = []; curChars = 0; }
        cur.push(ev); curChars += ev.text.length;
      }
      if (cur.length) chunks.push(cur);
    }
    for (const ch of chunks) {
      const seen = new Set();
      const turns = ch.map(ev => { const t = makeTurn(ev.speaker, ev.text, !seen.has(ev.speaker)); seen.add(ev.speaker); return t; });
      const callers = [...seen].filter(n => cast[n]?.role === 'caller');
      const extra = callers.length ? [`${callers.map(c => c[0] + c.slice(1).toLowerCase()).join(', ')} is calling in on a phone line`] : [];
      const req = {turns, voices: Object.fromEntries([...seen].map(n => [n, voices[n].voice])), style: styleFor(segType, s, extra)};
      req.chars = charsFor(req, s);
      plan.push({type: 'chunk', segType, segIndex, chunkId: chunkId++, kind: seen.size > 1 ? 'dialogue' : 'solo', req, callers});
    }
    run = [];
  };

  for (const ev of script.events) {
    if (ev.kind === 'line') { run.push(ev); continue; }
    flush();
    if (ev.kind === 'segment') {
      segIndex++; segType = ev.segmentType || 'talk';
      plan.push({type: 'segment', title: ev.text, segType, segIndex});
    } else if (ev.kind === 'jingle') {
      const req = {turns: [makeTurn(announcer, ev.text, true)], voices: {[announcer]: voices[announcer].voice}, style: styleFor('jingle', s, [])};
      req.chars = charsFor(req, s);
      plan.push({type: 'chunk', segType: 'jingle', segIndex, chunkId: chunkId++, kind: 'jingle', req, callers: []});
    } else if (ev.kind === 'sfx') plan.push({type: 'sfx', name: ev.text, segIndex});
    else if (ev.kind === 'pause') plan.push({type: 'pause', seconds: ev.seconds, segIndex});
  }
  flush();
  return plan;
}

export function costUsd(chars, speechSec, s) {
  const p = prices(s);
  return chars / s.charsPerToken * p.input / 1e6 + speechSec * s.audioTokensPerSec * p.output / 1e6;
}

export function estimate(plan, s) {
  const chunks = plan.filter(p => p.req);
  const chars = chunks.reduce((a, p) => a + p.req.chars, 0);
  const words = chunks.reduce((a, p) => a + p.req.turns.reduce((b, t) => b + stripTags(t.display).split(/\s+/).filter(Boolean).length, 0), 0);
  const speech = words / 2.6;
  const seconds = speech + plan.filter(p => p.type === 'pause').reduce((a, p) => a + p.seconds, 0)
    + plan.filter(p => p.type === 'sfx').reduce((a, p) => a + (p.name === 'phone_ring' ? 4 : 1.5), 0);
  return {chars, requests: chunks.length, estSeconds: Math.round(seconds * 10) / 10, estCost: costUsd(chars, speech, s)};
}

/** One rendered show. Produces playable WAV "pieces" in order while rendering. */
export class Episode {
  constructor(script, plan, s, key, scriptText) {
    const d = new Date(), pad = n => String(n).padStart(2, '0');
    this.id = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${Math.random().toString(16).slice(2, 6)}`;
    Object.assign(this, {title: script.title || 'Radio Show', created: Date.now(), plan, settings: s, key, scriptText});
    this.status = 'rendering'; this.error = '';
    this.est = estimate(plan, s);
    this.charsSent = 0; this.speechSec = 0; this.samples = 0;
    this.chunksTotal = plan.filter(p => p.type === 'chunk').length;
    this.chunksDone = 0; this.chunksFailed = 0;
    this.pieces = [];         // {start, dur, blob, url}
    this.log = [];
    this.abort = new AbortController();
    this.onUpdate = () => {}; this.onPiece = () => {};
    this.chunks = {};
    for (const p of plan) if (p.type === 'chunk') {
      this.chunks[p.chunkId] = {id: p.chunkId, segIndex: p.segIndex, kind: p.kind, status: 'pending', attempts: 0, start: null, end: null,
        lines: p.req.turns.map(t => ({speaker: t.speaker, text: t.display, start: null, end: null, phone: p.callers.includes(t.speaker)}))};
    }
    this.segments = plan.filter(p => p.type === 'segment').map(p => ({index: p.segIndex, title: p.title, type: p.segType, start: null}));
  }

  get duration() { return this.samples / SR; }
  get cost() { return costUsd(this.charsSent, this.speechSec, this.settings); }
  get chapters() { return this.segments.filter(x => x.start !== null).map(x => ({title: x.title, type: x.type, start: x.start})); }
  stop() { this.abort.abort(); }

  meta() {
    return {id: this.id, title: this.title, created: this.created, status: this.status, error: this.error,
      duration: +this.duration.toFixed(2), chunksTotal: this.chunksTotal, chunksDone: this.chunksDone, chunksFailed: this.chunksFailed,
      charsSent: this.charsSent, cost: this.cost, estimate: this.est, chapters: this.chapters, segments: this.segments,
      chunks: Object.values(this.chunks), model: this.settings.model, demo: this.settings.demo, script: this.scriptText,
      format: 'wav'};
  }

  async renderChunk(item, limiter) {
    const info = this.chunks[item.chunkId];
    info.status = 'rendering'; this.onUpdate();
    try {
      const pcm = await synthesize(item.req, this.settings, this.key, limiter,
        {signal: this.abort.signal, priority: item.chunkId, onAttempt: n => { info.attempts = n; }});
      this.charsSent += item.req.chars;
      this.speechSec += pcm.length / SR;
      info.status = 'rendered'; this.onUpdate();
      return pcm;
    } catch (e) {
      info.status = 'skipped'; info.error = String(e.message).slice(0, 300);
      if (e.daily && !this.abort.signal.aborted) {
        // No point sending the rest today: stop and keep what has rendered so far.
        this.quotaError = e.message;
        this.log.push(e.message);
        this.abort.abort();
      } else if (!this.abort.signal.aborted) {
        this.chunksFailed++;
        this.log.push(`chunk ${item.chunkId + 1} skipped after ${info.attempts} attempt(s): ${e.message}`);
      }
      this.onUpdate();
      return null;
    }
  }

  postProcess(item, pcm) {
    pcm = dsp.normalize(dsp.trimSilence(pcm), -19);
    const turns = item.req.turns;
    const weights = turns.map(t => Math.max(8, stripTags(t.display).length));
    const multi = speakersOf(item.req).length > 1;
    let bounds, confident = true;
    if (multi) ({bounds, confident} = dsp.findTurnBoundaries(pcm, weights));
    else {
      const sum = weights.reduce((a, b) => a + b, 0);
      let acc = 0;
      bounds = [0, ...weights.map(w => Math.round((acc += w) / sum * pcm.length))];
    }
    const spans = bounds.slice(0, -1).map((a, i) => [a, bounds[i + 1]]);
    const mode = this.settings.callerEq, info = this.chunks[item.chunkId];
    if (item.callers.length && mode !== 'off') {
      const callerChars = weights.reduce((a, w, i) => a + (item.callers.includes(turns[i].speaker) ? w : 0), 0);
      const total = weights.reduce((a, b) => a + b, 0);
      if (!multi || mode === 'whole' || !confident) {
        if (!multi || mode === 'whole' || callerChars >= total / 2) { pcm = dsp.normalize(dsp.telephone(pcm), -20); info.eq = 'whole'; }
      } else {
        const xf = Math.round(SR * 0.012);
        spans.forEach(([a, b], i) => {
          if (!item.callers.includes(turns[i].speaker) || b - a < xf * 3) return;
          const seg = dsp.normalize(dsp.telephone(pcm.slice(a, b)), -20);
          for (let k = 0; k < b - a; k++) {
            const m = k < xf ? k / xf : k >= b - a - xf ? (b - a - 1 - k) / xf : 1;
            pcm[a + k] = seg[k] * m + pcm[a + k] * (1 - m);
          }
        });
        info.eq = 'split';
      }
    }
    info.aligned = confident;
    return {pcm, spans};
  }

  async run() {
    const s = this.settings, limiter = new RateLimiter(s.rpm, s.concurrency);
    const tasks = {};
    let pending = [];
    const write = x => { if (x.length) { pending.push(x); this.samples += x.length; } };
    const flushPiece = () => {
      if (!pending.length) return;
      const pcm = dsp.toInt16(dsp.concat(pending));
      pending = [];
      const start = this.pieces.length ? this.pieces.at(-1).start + this.pieces.at(-1).dur : 0;
      const blob = new Blob([dsp.wavHeader(pcm.byteLength), pcm], {type: 'audio/wav'});
      const piece = {start, dur: pcm.length / SR, blob, url: URL.createObjectURL(blob)};
      this.pieces.push(piece);
      this.onPiece(piece);
    };
    try {
      for (const it of this.plan) if (it.type === 'chunk') tasks[it.chunkId] = this.renderChunk(it, limiter);
      const first = Object.keys(tasks).map(Number).sort((a, b) => a - b).slice(0, s.prebuffer);
      await Promise.all(first.map(k => tasks[k]));
      let prev = null;
      for (const it of this.plan) {
        if (this.abort.signal.aborted) throw new TTSError('stopped');
        if (it.type === 'segment') {
          if (this.samples > 0) write(dsp.silence(rand(0.9, 1.4)));
          this.segments.find(x => x.index === it.segIndex).start = +this.duration.toFixed(3);
        } else if (it.type === 'pause') write(dsp.silence(it.seconds));
        else if (it.type === 'sfx') {
          if (prev === 'chunk') write(dsp.silence(rand(0.15, 0.3)));
          write(dsp.sfx(it.name)); write(dsp.silence(0.25));
        } else if (it.type === 'chunk') {
          const raw = await tasks[it.chunkId];
          const info = this.chunks[it.chunkId];
          if (raw) {
            const {pcm, spans} = this.postProcess(it, raw);
            if (prev === 'chunk' && this.samples > 0) write(dsp.silence(rand(0.15, 0.4)));
            const start = this.samples;
            info.lines.forEach((ln, i) => {
              ln.start = +((start + spans[i][0]) / SR).toFixed(3); ln.end = +((start + spans[i][1]) / SR).toFixed(3);
            });
            write(pcm);
            info.start = +(start / SR).toFixed(3); info.end = +(this.samples / SR).toFixed(3); info.status = 'done';
          }
          this.chunksDone++;
          flushPiece();
          this.onUpdate();
        }
        prev = it.type;
      }
      write(dsp.silence(1));
      flushPiece();
      if (this.chunksTotal && this.chunksFailed === this.chunksTotal) {
        this.status = 'error';
        this.error = this.log.at(-1) || 'every chunk failed to render; check your API key and model in Settings';
      } else this.status = 'done';
    } catch (e) {
      flushPiece();
      this.status = this.abort.signal.aborted && !this.quotaError ? 'stopped' : 'error';
      if (this.quotaError) this.error = this.quotaError;
      else if (this.status === 'error') { this.error = String(e.message || e); console.error(e); }
    }
    this.onUpdate();
    return this;
  }

  /** The whole show as one WAV file, built from the pieces without copying audio into memory. */
  fileBlob() {
    const bytes = this.pieces.reduce((a, p) => a + p.blob.size - 44, 0);
    return new Blob([dsp.wavHeader(bytes), ...this.pieces.map(p => p.blob.slice(44))], {type: 'audio/wav'});
  }
}
