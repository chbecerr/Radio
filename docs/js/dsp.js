// Audio DSP in plain JS: decoding, filters, telephone EQ, loudness, turn alignment, SFX, WAV.
// All audio is Float32Array mono at SR (24 kHz), range [-1, 1].
export const SR = 24000;

// ---- decoding -----------------------------------------------------------------

export function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Decode a WAV (RIFF) container or raw 16-bit little-endian PCM into Float32 at SR. */
export function decodeAudio(bytes, mime = '', rate = null) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pcmOffset = 0, pcmLen = bytes.byteLength, channels = 1;
  if (bytes.byteLength > 12 && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF') {
    let p = 12;
    while (p + 8 <= bytes.byteLength) {
      const id = String.fromCharCode(...bytes.subarray(p, p + 4));
      const size = dv.getUint32(p + 4, true);
      if (id === 'fmt ') {
        channels = dv.getUint16(p + 10, true);
        rate = dv.getUint32(p + 12, true);
        const bits = dv.getUint16(p + 22, true);
        if (bits !== 16) throw new Error(`unsupported WAV bit depth ${bits}`);
      } else if (id === 'data') {
        pcmOffset = p + 8;
        pcmLen = Math.min(size, bytes.byteLength - pcmOffset);
        break;
      }
      p += 8 + size + (size & 1);
    }
  } else if (!rate) {
    const m = /rate=(\d+)/.exec(mime || '');
    rate = m ? +m[1] : SR;
  }
  const frames = Math.floor(pcmLen / 2 / channels);
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let s = 0;
    for (let c = 0; c < channels; c++) s += dv.getInt16(pcmOffset + (i * channels + c) * 2, true);
    out[i] = s / channels / 32768;
  }
  return resample(out, rate || SR);
}

export function resample(x, rate) {
  if (rate === SR || x.length === 0) return x;
  const n = Math.round(x.length * SR / rate);
  const out = new Float32Array(n);
  const step = rate / SR;
  for (let i = 0; i < n; i++) {
    const pos = i * step, j = Math.floor(pos), f = pos - j;
    out[i] = (x[j] || 0) * (1 - f) + (x[j + 1] ?? x[j] ?? 0) * f;
  }
  return out;
}

export const silence = sec => new Float32Array(Math.max(0, Math.round(SR * sec)));

export function concat(parts) {
  const n = parts.reduce((a, p) => a + p.length, 0);
  const out = new Float32Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export function fade(x, ms = 8) {
  const n = Math.min(x.length >> 1, Math.round(SR * ms / 1000));
  for (let i = 0; i < n; i++) { const g = i / n; x[i] *= g; x[x.length - 1 - i] *= g; }
  return x;
}

// ---- filters (RBJ biquads) ----------------------------------------------------------

function coeffs(type, f, q, gainDb = 0) {
  const w0 = 2 * Math.PI * f / SR, cos = Math.cos(w0), alpha = Math.sin(w0) / (2 * q);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'lowpass') { b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = b0; a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha; }
  else if (type === 'highpass') { b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = b0; a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha; }
  else if (type === 'bandpass') { b0 = alpha; b1 = 0; b2 = -alpha; a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha; }
  else { const A = 10 ** (gainDb / 40); b0 = 1 + alpha * A; b1 = -2 * cos; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * cos; a2 = 1 - alpha / A; }
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}

export function biquad(x, type, f, q = Math.SQRT1_2, gainDb = 0) {
  const [b0, b1, b2, a1, a2] = coeffs(type, f, q, gainDb);
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}

// Q values for an 8th-order Butterworth made of four biquads
const BUTTER8 = [0.5098, 0.6013, 0.9000, 2.5629];

export function bandpass(x, lo, hi, steep = true) {
  const qs = steep ? BUTTER8 : [Math.SQRT1_2];
  let y = x;
  for (const q of qs) y = biquad(y, 'highpass', lo, q);
  for (const q of qs) y = biquad(y, 'lowpass', hi, q);
  return y;
}

let seed = 12345;
const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
export function noise(n, amp = 1) {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 2) {  // Box–Muller
    const u = Math.max(rand(), 1e-9), v = rand(), r = Math.sqrt(-2 * Math.log(u)) * amp;
    out[i] = r * Math.cos(2 * Math.PI * v);
    if (i + 1 < n) out[i + 1] = r * Math.sin(2 * Math.PI * v);
  }
  return out;
}

/** Phone-line voice: 300–3400 Hz band-pass, nasal mid boost, light saturation, line hiss. */
export function telephone(x) {
  if (!x.length) return x;
  let y = bandpass(x, 300, 3400);
  y = biquad(y, 'peaking', 1700, 0.9, 5);
  let peak = 0;
  for (const v of y) peak = Math.max(peak, Math.abs(v));
  peak = peak || 1;
  const k = Math.tanh(2.2);
  for (let i = 0; i < y.length; i++) y[i] = Math.tanh(2.2 * y[i] / peak) / k * peak;
  y = bandpass(y, 300, 3400);  // remove harmonics the clipping added
  const hiss = bandpass(noise(y.length, 0.0025), 300, 3400);
  for (let i = 0; i < y.length; i++) y[i] += hiss[i];
  return y;
}

// ---- loudness ----------------------------------------------------------------

function blockRms(x, win) {
  const n = Math.floor(x.length / win), r = new Float32Array(n);
  for (let b = 0; b < n; b++) {
    let s = 0;
    for (let i = b * win; i < (b + 1) * win; i++) s += x[i] * x[i];
    r[b] = Math.sqrt(s / win);
  }
  return r;
}

export function gatedRms(x, win = 1200) {
  const r = Array.from(blockRms(x, win)).filter(v => v > 10 ** (-50 / 20));
  if (!r.length) return 0;
  const mean = Math.sqrt(r.reduce((a, v) => a + v * v, 0) / r.length);
  const rel = r.filter(v => v > mean * 10 ** (-10 / 20));
  return rel.length ? Math.sqrt(rel.reduce((a, v) => a + v * v, 0) / rel.length) : 0;
}

/** Normalize speech loudness (gated RMS) with a soft peak limiter. Returns a new array. */
export function normalize(x, targetDb = -19, peakDb = -1) {
  const r = gatedRms(x);
  const y = new Float32Array(x);
  if (r <= 0) return y;
  const g = 10 ** (targetDb / 20) / r, ceil = 10 ** (peakDb / 20), knee = ceil * 0.8;
  for (let i = 0; i < y.length; i++) {
    let v = y[i] * g;
    const a = Math.abs(v);
    if (a > knee) v = Math.sign(v) * (knee + (ceil - knee) * Math.tanh((a - knee) / (ceil - knee)));
    y[i] = v;
  }
  return y;
}

export function trimSilence(x, threshDb = -45, keepMs = 60) {
  const win = SR / 100, r = blockRms(x, win), th = 10 ** (threshDb / 20);
  let a = -1, b = -1;
  for (let i = 0; i < r.length; i++) if (r[i] > th) { if (a < 0) a = i; b = i; }
  if (a < 0) return x.subarray(0, 0);
  const keep = Math.round(SR * keepMs / 1000);
  return x.subarray(Math.max(0, a * win - keep), Math.min(x.length, (b + 1) * win + keep));
}

// ---- turn alignment ----------------------------------------------------------------

/**
 * Estimate where each dialogue turn ends in a multi-speaker render. Turns are separated
 * by short pauses, so pick silent gaps near the positions predicted from each turn's
 * share of the text. Returns {bounds: [0, ..., x.length], confident}.
 */
export function findTurnBoundaries(x, weights) {
  const nTurns = weights.length, total = x.length;
  if (nTurns <= 1 || !total) return {bounds: [0, total], confident: true};
  const hop = SR / 100, r = blockRms(x, hop), n = r.length;
  const db = Array.from(r, v => 20 * Math.log10(v + 1e-9));
  const sorted = [...db].sort((a, b) => a - b);
  const speech = sorted[Math.floor(0.9 * (n - 1))];
  const quiet = db.map(v => v < speech - 28);
  const gaps = [];
  for (let i = 0; i < n;) {
    if (quiet[i]) {
      let j = i;
      while (j < n && quiet[j]) j++;
      if (j - i >= 8 && i > 0 && j < n) gaps.push([(i + j) >> 1, j - i]);
      i = j;
    } else i++;
  }
  const sum = weights.reduce((a, b) => a + b, 0);
  let acc = 0;
  const expected = weights.slice(0, -1).map(w => Math.round((acc += w) / sum * n));
  const bounds = [0];
  let confident = gaps.length >= nTurns - 1, prev = 0;
  const window = Math.max(30, Math.round(n * 0.25 / nTurns) + 40);
  expected.forEach((e, k) => {
    const remaining = nTurns - 1 - k;
    const cands = gaps.filter(g => g[0] > prev + 15 && Math.abs(g[0] - e) <= window
      && gaps.filter(h => h[0] > g[0]).length >= remaining - 1);
    let pos;
    if (cands.length) pos = cands.reduce((b, g) => (g[1] - Math.abs(g[0] - e) * 0.15 > b[1] - Math.abs(b[0] - e) * 0.15 ? g : b))[0];
    else { confident = false; pos = Math.max(e, prev + 1); }
    bounds.push(Math.min(pos * hop, total));
    prev = pos;
  });
  bounds.push(total);
  bounds.sort((a, b) => a - b);
  return {bounds, confident};
}

// ---- SFX --------------------------------------------------------------------

function env(n, attack, release) {
  const e = new Float32Array(n).fill(1), a = Math.max(1, SR * attack | 0), r = Math.max(1, SR * release | 0);
  for (let i = 0; i < Math.min(a, n); i++) e[i] = i / a;
  for (let i = 0; i < Math.min(r, n); i++) e[n - 1 - i] *= i / r;
  return e;
}

export function sfx(name) {
  if (name === 'phone_ring') {
    // North-American ring: 440 + 480 Hz with a 20 Hz trill, heard down a phone line
    const n = SR * 1.6 | 0, parts = [];
    for (let k = 0; k < 2; k++) {
      const ring = new Float32Array(n), e = env(n, 0.01, 0.05);
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const tone = 0.5 * Math.sin(2 * Math.PI * 440 * t) + 0.5 * Math.sin(2 * Math.PI * 480 * t);
        ring[i] = tone * (Math.sin(2 * Math.PI * 20 * t) > 0 ? 1 : 0.6) * e[i];
      }
      parts.push(ring);
      if (k === 0) parts.push(silence(0.9));
    }
    return normalize(telephone(concat(parts)), -22);
  }
  if (name === 'chime') {
    const notes = [880, 1108.73, 1318.51], dur = 1.8, n = SR * dur | 0;
    const x = new Float32Array(SR * (dur + 0.3 * notes.length) | 0);
    notes.forEach((f0, k) => {
      const e = env(n, 0.003, 0.2), s = SR * 0.22 * k | 0;
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        let v = 0;
        for (const h of [1, 2, 3, 4.2]) v += Math.sin(2 * Math.PI * f0 * h * t) * (0.6 / h ** 1.5) * Math.exp(-t * (2.5 + h));
        x[s + i] += v * e[i];
      }
    });
    return normalize(x, -24);
  }
  if (name === 'whoosh') {
    const n = SR * 0.9 | 0, src = noise(n), out = new Float32Array(n), block = 256;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let s = 0; s < n; s += block) {
      const p = s / n, fc = 300 + 4500 * Math.sin(Math.PI * p) ** 2;
      const [b0, b1, b2, a1, a2] = coeffs('bandpass', fc, 1.2);
      for (let i = s; i < Math.min(n, s + block); i++) {
        const v = b0 * src[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        x2 = x1; x1 = src[i]; y2 = y1; y1 = v;
        out[i] = v * Math.sin(Math.PI * i / n) ** 1.5;
      }
    }
    return normalize(out, -26);
  }
  return silence(0.3);
}

/** Placeholder "speech" for demo mode: syllable-like buzz with a pitch per voice. */
export function mockVoice(text, voice, male) {
  const words = Math.max(1, text.split(/\s+/).filter(Boolean).length);
  const n = Math.round(SR * Math.max(0.6, words / 2.7));
  let h = 0;
  for (const c of voice) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const base = (male ? 110 : 200) * (1 + (h % 7) / 25);
  const x = new Float32Array(n);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    phase += 2 * Math.PI * base * (1 + 0.08 * Math.sin(2 * Math.PI * 0.7 * t + h)) / SR;
    let v = 0;
    for (let k = 1; k < 12; k++) v += Math.sin(k * phase) / k;
    const syll = Math.max(0, Math.sin(2 * Math.PI * 3.8 * t + (h % 6))) ** 0.6;
    x[i] = v * syll;
  }
  return normalize(fade(bandpass(x, 200, 3800, false), 20), -20);
}

// ---- WAV -------------------------------------------------------------------

export function toInt16(x) {
  const out = new Int16Array(x.length);
  for (let i = 0; i < x.length; i++) out[i] = Math.max(-1, Math.min(1, x[i])) * 32767;
  return out;
}

export function wavHeader(dataBytes, rate = SR) {
  const b = new ArrayBuffer(44), v = new DataView(b);
  const w = (o, s) => { for (let i = 0; i < 4; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + dataBytes, true); w(8, 'WAVE');
  w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, dataBytes, true);
  return new Uint8Array(b);
}
