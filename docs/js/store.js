// Settings, voices and the episode library, all kept on this device.
// Settings/voices: localStorage. API key: localStorage only if "remember" is on, else sessionStorage.
// Episodes (audio + metadata): IndexedDB.

export const CATALOG = [
  ['Zephyr', 'female', 'Bright'], ['Puck', 'male', 'Upbeat'], ['Charon', 'male', 'Informative'],
  ['Kore', 'female', 'Firm'], ['Fenrir', 'male', 'Excitable'], ['Leda', 'female', 'Youthful'],
  ['Orus', 'male', 'Firm'], ['Aoede', 'female', 'Breezy'], ['Callirrhoe', 'female', 'Easy-going'],
  ['Autonoe', 'female', 'Bright'], ['Enceladus', 'male', 'Breathy'], ['Iapetus', 'male', 'Clear'],
  ['Umbriel', 'male', 'Easy-going'], ['Algieba', 'male', 'Smooth'], ['Despina', 'female', 'Smooth'],
  ['Erinome', 'female', 'Clear'], ['Algenib', 'male', 'Gravelly'], ['Rasalgethi', 'male', 'Informative'],
  ['Laomedeia', 'female', 'Upbeat'], ['Achernar', 'female', 'Soft'], ['Alnilam', 'male', 'Firm'],
  ['Schedar', 'male', 'Even'], ['Gacrux', 'female', 'Mature'], ['Pulcherrima', 'female', 'Forward'],
  ['Achird', 'male', 'Friendly'], ['Zubenelgenubi', 'male', 'Casual'], ['Vindemiatrix', 'female', 'Gentle'],
  ['Sadachbia', 'male', 'Lively'], ['Sadaltager', 'male', 'Knowledgeable'], ['Sulafat', 'female', 'Warm'],
];
export const VOICE_GENDER = Object.fromEntries(CATALOG.map(([n, g]) => [n, g]));

const ROLE_PREFS = {
  'host/male': ['Puck', 'Sadachbia', 'Achird', 'Fenrir', 'Iapetus'],
  'host/female': ['Zephyr', 'Laomedeia', 'Autonoe', 'Sulafat', 'Aoede'],
  'cohost/male': ['Achird', 'Umbriel', 'Zubenelgenubi', 'Algieba', 'Puck'],
  'cohost/female': ['Aoede', 'Callirrhoe', 'Leda', 'Despina', 'Sulafat'],
  'caller/male': ['Zubenelgenubi', 'Algenib', 'Umbriel', 'Enceladus', 'Schedar', 'Orus'],
  'caller/female': ['Leda', 'Callirrhoe', 'Vindemiatrix', 'Gacrux', 'Achernar', 'Erinome'],
  'announcer/male': ['Charon', 'Alnilam', 'Orus', 'Rasalgethi'],
  'announcer/female': ['Kore', 'Pulcherrima', 'Erinome', 'Gacrux'],
  'guest/male': ['Sadaltager', 'Rasalgethi', 'Iapetus', 'Schedar', 'Algieba'],
  'guest/female': ['Erinome', 'Despina', 'Gacrux', 'Kore', 'Vindemiatrix'],
};

export const MODELS = {
  'gemini-3.8-flash-lite-tts': {label: 'Gemini 3.8 Flash-Lite TTS (cheapest)', input: 0.50, output: 6.00},
  'gemini-3.8-flash-tts': {label: 'Gemini 3.8 Flash TTS (more expressive)', input: 0.50, output: 9.00},
};

export const DEFAULT_SEGMENT_STYLES = {
  intro: 'Lively talk radio opening, warm and energetic, big smile in the voice',
  talk: 'Lively talk radio, warm and conversational, quick natural back-and-forth',
  interview: 'Relaxed radio interview, curious and engaged, natural back-and-forth',
  calls: 'Call-in radio show, friendly host, natural phone conversation with real reactions',
  news: 'Crisp radio news read, authoritative and clear, measured pace',
  ad: 'Upbeat radio commercial read, punchy and persuasive',
  outro: 'Warm radio sign-off, relaxed and friendly',
  jingle: 'Punchy radio station ID, big announcer voice, energetic',
};
// Bigger requests = fewer API calls per show, but a longer wait before playback starts.
export const REQUEST_SIZES = {
  standard: {label: 'Standard: up to 12 lines per request (best pacing)', maxTurns: 12, maxChars: 1800},
  large: {label: 'Large: up to 24 lines (about half the requests)', maxTurns: 24, maxChars: 3600},
  xl: {label: 'Extra large: up to 40 lines (fewest requests)', maxTurns: 40, maxChars: 6000},
};
export const PACES = {slow: 'Speak at a slow, unhurried pace.', normal: '', brisk: 'Speak at a brisk pace.', fast: 'Speak fast, like a high-energy radio show.'};

export const DEFAULT_SETTINGS = {
  model: 'gemini-3.8-flash-lite-tts',
  api: 'auto',            // auto | interactions | generate_content
  baseUrl: 'https://generativelanguage.googleapis.com',
  maxSpeakers: 2,
  rpm: 10, concurrency: 2, maxAttempts: 3, timeoutSec: 120,
  requestSize: 'standard', maxTurns: 12, maxChars: 1800, prebuffer: 2,
  priceInput: null, priceOutput: null, audioTokensPerSec: 25, charsPerToken: 4,
  pace: 'normal', callerEq: 'split', demo: false,
  segmentStyles: {...DEFAULT_SEGMENT_STYLES},
};

const LS = typeof localStorage !== 'undefined' ? localStorage : null;
const SS = typeof sessionStorage !== 'undefined' ? sessionStorage : null;
const read = (k, d) => { try { return JSON.parse(LS?.getItem(k)) ?? d; } catch { return d; } };

export function loadSettings() {
  const s = {...DEFAULT_SETTINGS, ...read('radio.settings', {})};
  s.segmentStyles = {...DEFAULT_SEGMENT_STYLES, ...(s.segmentStyles || {})};
  return s;
}
export function saveSettings(s) { LS?.setItem('radio.settings', JSON.stringify(s)); }

export function prices(s) {
  const m = MODELS[s.model] || {input: 0.5, output: 9};
  return {input: s.priceInput ?? m.input, output: s.priceOutput ?? m.output};
}

export function resolvedApi(s) {
  if (s.api === 'interactions' || s.api === 'generate_content') return s.api;
  const m = s.model.toLowerCase();
  return (m.includes('2.5') || m.includes('3.1') || m.includes('preview-tts')) ? 'generate_content' : 'interactions';
}

// API key
export function getKey() { return SS?.getItem('radio.key') || LS?.getItem('radio.key') || ''; }
export function keyRemembered() { return !!LS?.getItem('radio.key'); }
export function setKey(key, remember) {
  LS?.removeItem('radio.key'); SS?.removeItem('radio.key');
  if (!key) return;
  (remember ? LS : SS)?.setItem('radio.key', key);
}

// Voices
export function loadVoices() { return read('radio.voices', {}); }
export function saveVoices(v) { LS?.setItem('radio.voices', JSON.stringify(v)); }

/** Give every character a voice, distinct within the show, by role and gender; persist. */
export function assignVoices(script) {
  const voices = loadVoices();
  const used = new Set(Object.values(voices).map(v => v.voice));
  const inShow = new Set(Object.keys(script.cast).filter(n => voices[n]).map(n => voices[n].voice));
  let alt = 0, changed = false;
  for (const [name, cm] of Object.entries(script.cast)) {
    if (voices[name]) continue;
    let g = cm.gender;
    if (g === 'unknown') g = alt++ % 2 === 0 ? 'female' : 'male';
    const role = ['host', 'cohost', 'caller', 'announcer'].includes(cm.role) ? cm.role : 'guest';
    const prefs = ROLE_PREFS[`${role}/${g}`] || [];
    const pool = [...prefs, ...CATALOG.filter(([n, gg]) => gg === g && !prefs.includes(n)).map(([n]) => n)];
    const choice = pool.find(v => !inShow.has(v) && !used.has(v)) || pool.find(v => !inShow.has(v)) || pool[0];
    voices[name] = {voice: choice, gender: cm.gender, role: cm.role};
    inShow.add(choice); used.add(choice); changed = true;
  }
  if (changed) saveVoices(voices);
  return voices;
}

// ---- IndexedDB episode library ------------------------------------------------------

let dbp = null;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open('radio-player', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('meta', {keyPath: 'id'});
      r.result.createObjectStore('audio');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
const tx = async (stores, mode, fn) => {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(stores, mode);
    const out = fn(t);
    t.oncomplete = () => res(out?.result ?? out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('storage transaction aborted (storage full?)'));
  });
};

export const saveEpisode = (meta, blob) => tx(['meta', 'audio'], 'readwrite', t => {
  t.objectStore('meta').put(meta);
  if (blob) t.objectStore('audio').put(blob, meta.id);
});
export const listEpisodes = async () => {
  const all = await tx(['meta'], 'readonly', t => t.objectStore('meta').getAll());
  return all.sort((a, b) => b.created - a.created);
};
export const getEpisodeAudio = id => tx(['audio'], 'readonly', t => t.objectStore('audio').get(id));
export const deleteEpisode = id => tx(['meta', 'audio'], 'readwrite', t => {
  t.objectStore('meta').delete(id); t.objectStore('audio').delete(id);
});
