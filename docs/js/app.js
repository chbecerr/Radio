// Radio Player (browser-only): UI, playback, library and settings.
import {parseScript, SAMPLE_SCRIPT, SEGMENT_TYPES} from './parser.js';
import {buildPlan, Episode, estimate} from './engine.js';
import {testKey} from './gemini.js';
import * as store from './store.js';

const $ = s => document.querySelector(s);
const audio = $('#audio');
let S = store.loadSettings();

let ep = null;          // live Episode (while/after rendering in this session) or null
let view = null;        // metadata being shown (ep.meta() or a library entry)
let mode = 'pieces';    // 'pieces' = live WAV pieces, 'file' = the whole saved file
let idx = 0;            // current piece
let fileUrl = null;
let waiting = false;    // reached the end of rendered audio; resume when the next piece arrives
let wantPlay = false;
let lastChunk = -1, lastLine = null, userScrolled = 0, wakeLock = null;

const fmt = s => { s = Math.max(0, Math.floor(s || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const money = v => '$' + (v < 0.01 ? v.toFixed(4) : v.toFixed(3));
const esc = s => String(s).replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]));
function toast(msg, ms = 2800) {
  const d = document.createElement('div'); d.className = 'toast'; d.textContent = msg;
  document.body.appendChild(d); setTimeout(() => d.remove(), ms);
}

// ---- tabs ----------------------------------------------------------------
document.querySelectorAll('nav button').forEach(b => b.onclick = () => showTab(b.dataset.tab));
function showTab(t) {
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
  ['studio', 'library', 'settings'].forEach(x => $('#tab-' + x).classList.toggle('hidden', x !== t));
  if (t === 'library') loadLibrary();
  if (t === 'settings') loadSettingsForm();
  window.scrollTo(0, 0);
}

function refreshHeader() {
  const name = store.MODELS[S.model] ? S.model.replace('gemini-', '') : S.model;
  $('#model-info').innerHTML = esc(name) + (S.demo ? ' · <span style="color:var(--amber)">DEMO MODE</span>' : '');
  $('#keybanner').classList.toggle('hidden', !!(store.getKey() || S.demo));
}
$('#btn-gokey').onclick = () => { showTab('settings'); setTimeout(() => $('#key').focus(), 50); };
$('#btn-demo').onclick = () => { S.demo = true; store.saveSettings(S); refreshHeader(); toast('Demo mode on: placeholder voices, no API calls'); };

// ---- script editor ---------------------------------------------------------
$('#script').value = localStorage.getItem('radio.script') || '';
$('#script').addEventListener('input', () => localStorage.setItem('radio.script', $('#script').value));
$('#btn-sample').onclick = () => { $('#script').value = SAMPLE_SCRIPT; localStorage.setItem('radio.script', SAMPLE_SCRIPT); checkScript(); };
$('#btn-check').onclick = () => checkScript();
$('#btn-new').onclick = () => { $('#editor').classList.remove('hidden'); $('#editor').scrollIntoView({behavior: 'smooth'}); };

function prepare(text) {
  const sc = parseScript(text);
  const voices = store.assignVoices(sc);
  const plan = buildPlan(sc, voices, S, store.assignVoices);
  return {sc, voices, plan};
}

function checkScript() {
  const text = $('#script').value;
  if (!text.trim()) { $('#check').textContent = 'Paste a script first.'; return; }
  const {sc, voices, plan} = prepare(text);
  const e = estimate(plan, S);
  $('#check').innerHTML = `<b>${esc(sc.title)}</b><br>
    ${Object.values(sc.cast).map(c => `${esc(c.name)} <span class="badge">${esc(c.role)} · ${esc(voices[c.name]?.voice || '?')}</span>`).join(' ')}<br>
    ${plan.filter(p => p.type === 'segment').length} segments · ${e.requests} TTS requests · ~${fmt(e.estSeconds)} of audio<br>
    ${e.chars.toLocaleString()} characters sent · estimated cost <b>${S.demo ? '$0 (demo)' : money(e.estCost)}</b>
    ${sc.warnings.map(w => `<div class="warn">⚠ ${esc(w)}</div>`).join('')}`;
}

// A silent clip played inside the tap unlocks audio on iOS before the asynchronous rendering starts.
const SILENT = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';
function unlockAudio() {
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
  audio.src = SILENT;
  audio.play().catch(() => {});
}

$('#btn-air').onclick = async () => {
  const text = $('#script').value;
  if (!text.trim()) { toast('Paste a script first'); return; }
  const key = store.getKey();
  if (!key && !S.demo) { toast('Add your Gemini API key in Settings, or use demo mode', 4000); showTab('settings'); return; }
  const {sc, plan} = prepare(text);
  if (!plan.some(p => p.type === 'chunk')) { toast('The script has no dialogue or jingles to read'); return; }
  if (ep && ep.status === 'rendering') ep.stop();
  unlockAudio();
  ep = new Episode(sc, plan, {...S}, key, text);
  sc.warnings.forEach(w => console.warn(w));
  openView(ep.meta(), true);
  ep.onUpdate = () => { view = ep.meta(); scheduleUI(); };
  ep.onPiece = piece => onPiece(piece);
  keepAwake(true);
  navigator.storage?.persist?.().catch(() => {});
  await ep.run();
  keepAwake(false);
  await finishEpisode(ep);
};

async function keepAwake(on) {
  try {
    if (on && 'wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
    else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch {}
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && ep?.status === 'rendering') keepAwake(true);
});

async function finishEpisode(e) {
  view = e.meta();
  if (!e.pieces.length) { renderAll(); return; }
  const blob = e.fileBlob();
  if (e === ep) {
    fileUrl && URL.revokeObjectURL(fileUrl);
    fileUrl = URL.createObjectURL(blob);
    if (audio.paused && !waiting && mode === 'pieces') switchToFile(curTime(), false);
  }
  try {
    const m = e.meta();
    m.size = blob.size;
    await store.saveEpisode(m, blob);
    toast(e.status === 'done' ? 'Episode saved to your library' : `Episode ${e.status}; partial audio saved`);
  } catch (err) {
    toast('Could not save the episode (storage full?): ' + err.message, 6000);
  }
  if (waiting && e === ep) { waiting = false; updateUI(); }
  renderAll();
}

// ---- player ----------------------------------------------------------------
const pieces = () => (ep && view && ep.id === view.id) ? ep.pieces : [];
function curTime() {
  if (mode === 'file') return audio.currentTime || 0;
  const p = pieces()[idx];
  return p ? p.start + (audio.currentTime || 0) : 0;
}
const isRendering = () => view && view.status === 'rendering';

function loadSrc(url, offset, play) {
  audio.src = url;
  const go = () => {
    if (offset > 0.05) { try { audio.currentTime = offset; } catch {} }
    if (play) audio.play().catch(() => toast('Tap ▶ to start'));
  };
  if (offset > 0.05) audio.addEventListener('loadedmetadata', go, {once: true}); else go();
}

function loadPiece(i, offset, play) {
  const ps = pieces();
  if (!ps[i]) return;
  mode = 'pieces'; idx = i; waiting = false;
  loadSrc(ps[i].url, offset, play);
  updateUI();
}

function switchToFile(t, play) {
  if (!fileUrl) return;
  mode = 'file'; waiting = false;
  loadSrc(fileUrl, t, play);
  updateUI();
}

function onPiece(piece) {
  const ps = ep.pieces;
  if (ps.length === 1 && view.id === ep.id) loadPiece(0, 0, wantPlay);
  else if (waiting && view.id === ep.id && mode === 'pieces') loadPiece(idx + 1, 0, true);
  scheduleUI();
}

audio.addEventListener('ended', () => {
  if (!view || audio.src.startsWith('data:')) return;
  if (mode === 'pieces') {
    const ps = pieces();
    if (idx + 1 < ps.length) { loadPiece(idx + 1, 0, true); return; }
    if (fileUrl) { switchToFile(ps[idx].start + ps[idx].dur, false); return; }  // end of show
    if (isRendering()) { waiting = true; updateUI(); return; }
  }
  updateUI();
});

function seekTo(t) {
  if (!view) return;
  const playing = !audio.paused || waiting;
  t = Math.max(0, t);
  if (fileUrl || mode === 'file') {
    t = Math.min(t, Math.max(0, view.duration - 0.3));
    if (mode !== 'file') switchToFile(t, playing);
    else { audio.currentTime = t; if (playing) audio.play().catch(() => {}); }
    updateUI();
    return;
  }
  const ps = pieces();
  if (!ps.length) return;
  const end = ps.at(-1).start + ps.at(-1).dur;
  if (t >= end - 0.3) { toast('Not rendered that far yet'); t = Math.max(0, end - 0.3); }
  const i = Math.max(0, ps.findIndex(p => t < p.start + p.dur));
  loadPiece(i, t - ps[i].start, true);
}

$('#btn-back').onclick = () => seekTo(curTime() - 15);
$('#btn-fwd').onclick = () => seekTo(curTime() + 15);
$('#btn-play').onclick = () => {
  if (!view) return;
  if (waiting) { waiting = false; wantPlay = false; updateUI(); return; }
  if (audio.paused) {
    wantPlay = true;
    if (audio.src.startsWith('data:') || !audio.src) {
      if (pieces().length) loadPiece(idx, 0, true); else if (fileUrl) switchToFile(0, true);
    } else if (audio.ended) seekTo(curTime());
    else audio.play().catch(err => toast(err.message));
  } else { wantPlay = false; audio.pause(); }
};
$('#btn-stop').onclick = () => { if (ep && ep.status === 'rendering') { ep.stop(); toast('Stopping…'); } };
$('#btn-save').onclick = () => saveShare(view);

['play', 'pause', 'playing', 'waiting'].forEach(ev => audio.addEventListener(ev, () => updateUI()));
audio.addEventListener('timeupdate', () => updateUI());

function openView(meta, autoplay) {
  view = meta; wantPlay = autoplay; waiting = false; idx = 0; mode = 'pieces';
  if (!ep || ep.id !== meta.id) { fileUrl && URL.revokeObjectURL(fileUrl); fileUrl = null; }
  ['#np', '#np-segs', '#np-tr'].forEach(s => $(s).classList.remove('hidden'));
  $('#editor').classList.add('hidden');
  showTab('studio');
  renderAll();
  setupMediaSession();
}

let uiQueued = false;
function scheduleUI() {
  if (uiQueued) return;
  uiQueued = true;
  requestAnimationFrame(() => { uiQueued = false; renderAll(); });
}
let lastStatuses = '';
function renderAll() {
  const st = (view?.chunks || []).map(c => c.status).join() + (view?.chapters || []).map(c => c.start).join();
  if (st !== lastStatuses) { lastStatuses = st; renderTranscript(); renderChips(); }
  updateUI();
}

function updateUI() {
  if (!view) return;
  const t = curTime();
  const playing = !audio.paused && !audio.ended && audio.src && !audio.src.startsWith('data:');
  $('#onair').classList.toggle('live', !!playing || waiting);
  $('#btn-play').textContent = playing || waiting ? '❚❚' : '▶';
  $('#np-title').textContent = view.title;
  const done = !isRendering();
  const total = done ? view.duration : Math.max(view.duration, view.estimate.estSeconds);
  $('#t-cur').textContent = fmt(t);
  $('#t-total').textContent = (done ? '' : '~') + fmt(total);
  $('#t-buf').textContent = waiting ? 'buffering…' : done ? '' : `rendered ${fmt(view.duration)}`;
  $('#bar-rendered').style.width = Math.min(100, 100 * view.duration / (total || 1)) + '%';
  $('#bar-played').style.width = Math.min(100, 100 * t / (total || 1)) + '%';
  $('#s-chunks').textContent = `${view.chunksDone}/${view.chunksTotal}` + (view.chunksFailed ? ` (${view.chunksFailed}✕)` : '');
  $('#s-est').textContent = view.demo ? 'demo' : money(view.estimate.estCost);
  $('#s-cost').textContent = view.demo ? '$0' : money(view.cost);
  const label = {rendering: 'RENDERING', done: 'SAVED', stopped: 'STOPPED', error: 'ERROR'}[view.status] || view.status.toUpperCase();
  $('#np-status').textContent = label + (view.demo ? ' · DEMO' : '');
  $('#np-status').className = 'badge' + (view.demo ? ' mock' : '');
  $('#btn-stop').classList.toggle('hidden', done);
  $('#btn-save').classList.toggle('hidden', !done || !(fileUrl || view.size));
  const errs = [view.error, ...(view.chunks || []).filter(c => c.status === 'skipped' && c.error !== 'stopped')
    .map(c => `Chunk ${c.id + 1} skipped: ${c.error || ''}`)].filter(Boolean);
  $('#errors').textContent = [...new Set(errs)].join('\n');
  const chs = view.chapters || [];
  let seg = chs[0];
  chs.forEach(c => { if (c.start <= t + 0.05) seg = c; });
  $('#np-seg').textContent = seg ? seg.title : (isRendering() ? 'Warming up the studio…' : '—');
  document.querySelectorAll('#chips button').forEach(b => b.classList.toggle('cur', !!seg && +b.dataset.start === seg.start));
  highlight(t);
  if ('mediaSession' in navigator && navigator.mediaSession.setPositionState && done && view.duration > 0) {
    try { navigator.mediaSession.setPositionState({duration: view.duration, position: Math.min(t, view.duration), playbackRate: 1}); } catch {}
  }
}

function renderChips() {
  const box = $('#chips'); box.innerHTML = '';
  (view.segments || []).forEach(s => {
    const b = document.createElement('button');
    b.textContent = s.title; b.dataset.start = s.start; b.disabled = s.start === null;
    b.onclick = () => seekTo(s.start);
    box.appendChild(b);
  });
}

function renderTranscript() {
  const box = $('#transcript'); box.innerHTML = '';
  const segs = Object.fromEntries((view.segments || []).map(s => [s.index, s]));
  let lastSeg = null;
  (view.chunks || []).forEach(c => {
    if (c.segIndex !== lastSeg && segs[c.segIndex]) {
      const h = document.createElement('div'); h.className = 'seghead'; h.textContent = segs[c.segIndex].title; box.appendChild(h);
      lastSeg = c.segIndex;
    }
    const d = document.createElement('div');
    d.className = 'chunk ' + (c.status === 'done' ? '' : c.status === 'skipped' ? 'skipped' : 'pending');
    d.id = 'c' + c.id;
    c.lines.forEach((l, i) => {
      const p = document.createElement('div');
      p.className = 'ln' + (l.phone ? ' phone' : ''); p.id = `l${c.id}_${i}`;
      p.innerHTML = `<span class="who">${esc(l.speaker)}</span>${esc(l.text)}`;
      if (l.start !== null) p.onclick = () => seekTo(l.start);
      d.appendChild(p);
    });
    box.appendChild(d);
  });
  lastChunk = -1; lastLine = null;
}
$('#transcript').addEventListener('touchmove', () => userScrolled = Date.now(), {passive: true});
$('#transcript').addEventListener('wheel', () => userScrolled = Date.now(), {passive: true});

function highlight(t) {
  let cur = null, line = null;
  for (const c of view.chunks || []) {
    if (c.start !== null && t >= c.start - 0.05 && t < c.end + 0.3) {
      cur = c;
      c.lines.forEach((l, i) => { if (l.start !== null && t >= l.start - 0.05) line = `l${c.id}_${i}`; });
    }
  }
  const id = cur ? cur.id : -1;
  if (id !== lastChunk) {
    document.querySelectorAll('.chunk.cur').forEach(e => e.classList.remove('cur'));
    const el = cur && $('#c' + id);
    if (el) {
      el.classList.add('cur');
      if (Date.now() - userScrolled > 4000) { const box = $('#transcript'); box.scrollTo({top: el.offsetTop - box.offsetTop - 20, behavior: 'smooth'}); }
    }
    lastChunk = id;
  }
  if (line !== lastLine) {
    document.querySelectorAll('.ln.cur').forEach(e => e.classList.remove('cur'));
    if (line) $('#' + line)?.classList.add('cur');
    lastLine = line;
  }
}

function setupMediaSession() {
  if (!('mediaSession' in navigator) || !view) return;
  navigator.mediaSession.metadata = new MediaMetadata({title: view.title, artist: 'Radio Player', album: 'Episodes',
    artwork: [{src: 'icon-512.png', sizes: '512x512', type: 'image/png'}]});
  const h = {play: () => $('#btn-play').click(), pause: () => audio.pause(),
    seekbackward: () => seekTo(curTime() - 15), seekforward: () => seekTo(curTime() + 15),
    seekto: d => seekTo(d.seekTime)};
  for (const [k, fn] of Object.entries(h)) { try { navigator.mediaSession.setActionHandler(k, fn); } catch {} }
}

// ---- library -----------------------------------------------------------------
const fileName = m => `${(m.title || 'episode').replace(/[^\w -]/g, '').trim() || 'episode'} ${m.id}.wav`;

async function saveShare(meta) {
  const blob = (ep && ep.id === meta.id && ep.pieces.length) ? ep.fileBlob() : await store.getEpisodeAudio(meta.id);
  if (!blob) { toast('Audio not found'); return; }
  const file = new File([blob], fileName(meta), {type: 'audio/wav'});
  if (navigator.canShare?.({files: [file]})) {
    try { await navigator.share({files: [file], title: meta.title}); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = file.name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

async function loadLibrary() {
  const box = $('#library');
  try {
    const list = await store.listEpisodes();
    if (!list.length) box.textContent = 'No episodes yet. Put a script on air to make one.';
    else {
      box.innerHTML = '';
      list.forEach(e => {
        const d = document.createElement('div'); d.className = 'libitem';
        const when = new Date(e.created).toLocaleString([], {dateStyle: 'medium', timeStyle: 'short'});
        d.innerHTML = `<div><b>${esc(e.title)}</b><div class="muted">${when} · ${fmt(e.duration)} · ${(e.chapters || []).length} segments ·
          ${e.demo ? 'demo' : money(e.cost)} · ${((e.size || 0) / 1e6).toFixed(1)} MB
          ${e.status !== 'done' ? `<span class="badge">${esc(e.status)}</span>` : ''}</div></div>
          <div class="row"><button data-a="play">▶ Replay</button><button data-a="save">⬇ Save / share</button><button data-a="del" style="flex:0 0 64px" aria-label="Delete">🗑</button></div>`;
        d.querySelector('[data-a=play]').onclick = () => replay(e);
        d.querySelector('[data-a=save]').onclick = () => saveShare(e);
        d.querySelector('[data-a=del]').onclick = async () => {
          if (!confirm(`Delete "${e.title}"?`)) return;
          await store.deleteEpisode(e.id);
          if (view?.id === e.id && ep?.id !== e.id) { audio.pause(); audio.removeAttribute('src'); }
          loadLibrary();
        };
        box.appendChild(d);
      });
    }
    const est = await navigator.storage?.estimate?.();
    $('#storage').textContent = est ? `Using ${(est.usage / 1e6).toFixed(0)} MB of ${(est.quota / 1e6).toFixed(0)} MB available to this site.` : '';
  } catch (err) { box.textContent = 'Error: ' + err.message; }
}

async function replay(meta) {
  if (ep && ep.status === 'rendering' && ep.id !== meta.id && !confirm('An episode is still rendering. Switch anyway? It keeps rendering in the background.')) return;
  if (ep && ep.id === meta.id) { openView(ep.meta(), true); fileUrl ? switchToFile(0, true) : loadPiece(0, 0, true); return; }
  const blob = await store.getEpisodeAudio(meta.id);
  if (!blob) { toast('Audio not found'); return; }
  unlockAudio();
  openView(meta, true);
  fileUrl = URL.createObjectURL(blob);
  switchToFile(0, true);
}

// ---- settings ----------------------------------------------------------------
const NUM_FIELDS = ['rpm', 'concurrency', 'maxAttempts', 'maxSpeakers', 'maxTurns', 'maxChars'];

function loadSettingsForm() {
  $('#key').value = store.getKey();
  $('#remember').checked = store.keyRemembered();
  $('#demo').checked = !!S.demo;
  const models = Object.entries(store.MODELS);
  const custom = !store.MODELS[S.model];
  $('#model').innerHTML = models.map(([id, m]) => `<option value="${id}" ${id === S.model ? 'selected' : ''}>${esc(m.label)}</option>`).join('')
    + `<option value="__custom" ${custom ? 'selected' : ''}>Other model…</option>`;
  $('#custom-model').value = custom ? S.model : '';
  $('#custom-model-field').classList.toggle('hidden', !custom);
  showPricing();
  $('#pace').innerHTML = Object.keys(store.PACES).map(p => `<option ${p === S.pace ? 'selected' : ''}>${p}</option>`).join('');
  $('#callerEq').value = S.callerEq;
  $('#styles').innerHTML = [...SEGMENT_TYPES, 'jingle'].map(t =>
    `<div class="field"><label>${t}</label><textarea data-type="${t}">${esc(S.segmentStyles[t] || '')}</textarea></div>`).join('');
  NUM_FIELDS.forEach(f => $('#' + f).value = S[f]);
  const sizes = Object.entries(store.REQUEST_SIZES);
  $('#requestSize').innerHTML = sizes.map(([k, v]) => `<option value="${k}">${esc(v.label)}</option>`).join('')
    + '<option value="custom">Custom (set under Advanced)</option>';
  $('#requestSize').value = store.REQUEST_SIZES[S.requestSize] ? S.requestSize : 'custom';
  $('#priceInput').value = S.priceInput ?? '';
  $('#priceOutput').value = S.priceOutput ?? '';
  $('#api').value = S.api;
  $('#baseUrl').value = S.baseUrl;
  const voices = store.loadVoices(), names = Object.keys(voices).sort();
  const vbox = $('#voices');
  if (!names.length) vbox.textContent = 'No characters yet. Check or air a script first.';
  else {
    vbox.innerHTML = '';
    names.forEach(n => {
      const v = voices[n], row = document.createElement('div'); row.className = 'vrow';
      row.innerHTML = `<label>${esc(n)}<small>${esc(v.role)} · ${esc(v.gender)}</small></label>
        <select data-name="${esc(n)}">${store.CATALOG.map(([name, g, trait]) =>
          `<option value="${name}" ${name === v.voice ? 'selected' : ''}>${name} — ${trait} (${g[0].toUpperCase()})</option>`).join('')}</select>`;
      vbox.appendChild(row);
    });
  }
}

function formModel() { return $('#model').value === '__custom' ? $('#custom-model').value.trim() : $('#model').value; }
function showPricing() {
  const p = store.prices({...S, model: formModel()});
  const perHour = 3600 * S.audioTokensPerSec * p.output / 1e6 + 3600 * 20 / S.charsPerToken * p.input / 1e6;
  $('#pricing').textContent = `$${p.input.toFixed(2)} / 1M input tokens · $${p.output.toFixed(2)} / 1M audio tokens · about $${perHour.toFixed(2)} per hour of show (estimate).`;
}
$('#model').onchange = () => { $('#custom-model-field').classList.toggle('hidden', $('#model').value !== '__custom'); showPricing(); };
$('#requestSize').onchange = () => {
  const p = store.REQUEST_SIZES[$('#requestSize').value];
  if (p) ['maxTurns', 'maxChars'].forEach(f => $('#' + f).value = p[f]);
};
['maxTurns', 'maxChars'].forEach(f => $('#' + f).addEventListener('input', () => { $('#requestSize').value = 'custom'; }));
$('#btn-showkey').onclick = () => { $('#key').type = $('#key').type === 'password' ? 'text' : 'password'; };
$('#btn-clearkey').onclick = () => { store.setKey('', false); $('#key').value = ''; $('#keyresult').textContent = 'Key removed from this device.'; refreshHeader(); };
$('#btn-testkey').onclick = async () => {
  const key = $('#key').value.trim();
  if (!key) { $('#keyresult').textContent = 'Paste a key first.'; return; }
  $('#keyresult').textContent = 'Testing…';
  try {
    const r = await testKey({...S, model: formModel() || S.model, api: $('#api').value, baseUrl: $('#baseUrl').value.trim() || S.baseUrl}, key);
    $('#keyresult').innerHTML = `<span style="color:var(--green)">✓ Works.</span> Got ${r.seconds.toFixed(1)} s of audio in ${(r.ms / 1000).toFixed(1)} s. Tap <b>Save settings</b> to keep it.`;
  } catch (e) {
    $('#keyresult').innerHTML = `<span style="color:var(--red)">✗ ${esc(e.message)}</span>`;
  }
};
$('#btn-reset').onclick = () => {
  if (!confirm('Reset all settings (not your key, voices or episodes)?')) return;
  S = {...store.DEFAULT_SETTINGS, segmentStyles: {...store.DEFAULT_SEGMENT_STYLES}};
  store.saveSettings(S); loadSettingsForm(); refreshHeader(); toast('Settings reset');
};
$('#btn-savesettings').onclick = () => {
  const n = (id, min, max) => { const v = parseInt($('#' + id).value, 10); return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : S[id]; };
  const price = id => { const v = parseFloat($('#' + id).value); return Number.isFinite(v) && v >= 0 ? v : null; };
  const model = formModel();
  if (!model) { toast('Enter a model ID'); return; }
  S = {...S, model, demo: $('#demo').checked, pace: $('#pace').value, callerEq: $('#callerEq').value,
    rpm: n('rpm', 1, 1000), concurrency: n('concurrency', 1, 6), maxAttempts: n('maxAttempts', 1, 6), maxSpeakers: n('maxSpeakers', 1, 4),
    maxTurns: n('maxTurns', 1, 60), maxChars: n('maxChars', 200, 10000),
    requestSize: $('#requestSize').value, priceInput: price('priceInput'), priceOutput: price('priceOutput'),
    api: $('#api').value, baseUrl: $('#baseUrl').value.trim() || store.DEFAULT_SETTINGS.baseUrl};
  document.querySelectorAll('#styles textarea').forEach(ta => S.segmentStyles[ta.dataset.type] = ta.value.trim());
  store.saveSettings(S);
  store.setKey($('#key').value.trim(), $('#remember').checked);
  const voices = store.loadVoices();
  document.querySelectorAll('#voices select').forEach(sel => { if (voices[sel.dataset.name]) voices[sel.dataset.name].voice = sel.value; });
  store.saveVoices(voices);
  refreshHeader();
  toast('Settings saved');
};

refreshHeader();
