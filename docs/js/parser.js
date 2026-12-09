// Talk-radio script parser (port of app/parser.py). Forgiving about formatting.
export const ROLES = ['host', 'cohost', 'caller', 'announcer', 'guest'];
export const SEGMENT_TYPES = ['intro', 'talk', 'interview', 'calls', 'news', 'ad', 'outro'];

const CAST_RE = /^\s*#\s*cast\b[\s:]*(.*)$/i;
const TAG_LINE_RE = /^\s*[\[{(<]\s*(segment|jingle|sfx|sound|fx)\s*[\]})>]\s*[:\-–]?\s*(.*)$/i;
const PAUSE_RE = /^\s*[\[(]\s*pause\s*[:=]?\s*([\d.]+)?\s*(s|sec|secs|seconds)?\s*[\])]\s*$/i;
const INLINE_PAUSE_RE = /[\[(]\s*pause\s*[:=]?\s*([\d.]+)?\s*(?:s|sec|secs|seconds)?\s*[\])]/gi;
const SPEAKER_RE = /^\s*[*_]{0,2}([A-Za-z][A-Za-z0-9 .'\-]{0,40}?)[*_]{0,2}\s*(?:\(([^)]{0,40})\))?\s*[*_]{0,2}\s*[:：]\s*(.+)$/;
const DELIVERY_TAG_RE = /\[([a-zA-Z][a-zA-Z \-]{0,30})\]/g;

export const normName = n => n.replace(/[*_]/g, '').trim().replace(/\s+/g, ' ').toUpperCase();

function normGender(s) {
  s = s.trim().toLowerCase();
  if (/^[fw]/.test(s) || ['she', 'her', 'girl', 'lady'].includes(s)) return 'female';
  if (/^m/.test(s) || ['he', 'him', 'guy', 'boy'].includes(s)) return 'male';
  return 'unknown';
}

function normRole(s) {
  s = s.trim().toLowerCase().replace(/[- ]/g, '');
  if (!s) return '';
  if (s.startsWith('co')) return 'cohost';
  for (const r of ROLES) if (s.startsWith(r.slice(0, 4))) return r;
  if (s.includes('phone') || s.includes('listener')) return 'caller';
  if (/anchor|dj|presenter/.test(s)) return 'host';
  if (/voice|narr/.test(s)) return 'announcer';
  return 'guest';
}

export function inferSegmentType(title) {
  const t = title.toLowerCase();
  const rules = [
    ['calls', ['call', 'phone', 'line', 'listener', 'caller', 'mailbag']],
    ['news', ['news', 'headline', 'weather', 'traffic', 'sports']],
    ['ad', ['ad ', 'ads', 'advert', 'sponsor', 'commercial', 'promo']],
    ['intro', ['intro', 'open', 'welcome', 'cold open', 'top of']],
    ['outro', ['outro', 'close', 'sign off', 'sign-off', 'goodbye', 'wrap']],
    ['interview', ['interview', 'guest', 'conversation with', 'sit down']],
  ];
  for (const [typ, kws] of rules) if (kws.some(k => t.includes(k))) return typ;
  return 'talk';
}

function normSfx(name) {
  const n = name.toLowerCase().replace(/[^a-z]/g, '');
  if (n.includes('ring') || n.includes('phone')) return 'phone_ring';
  if (/chime|bell|ding/.test(n)) return 'chime';
  if (/whoosh|swoosh|swish|transition/.test(n)) return 'whoosh';
  return n || 'whoosh';
}

export function parseScript(text) {
  const sc = {cast: {}, events: [], warnings: [], title: ''};
  let segType = 'talk';
  const clampPause = v => Math.max(0, Math.min(v, 30));
  const pushLine = (name, body) => {
    let pos = 0;
    for (const m of body.matchAll(INLINE_PAUSE_RE)) {
      const before = body.slice(pos, m.index).trim();
      if (before) sc.events.push({kind: 'line', speaker: name, text: before, segmentType: segType});
      sc.events.push({kind: 'pause', seconds: clampPause(m[1] ? +m[1] : 1)});
      pos = m.index + m[0].length;
    }
    const rest = body.slice(pos).trim();
    if (rest) sc.events.push({kind: 'line', speaker: name, text: rest, segmentType: segType});
  };

  text.replace(/\r\n/g, '\n').split('\n').forEach((raw, idx) => {
    const lineno = idx + 1;
    const line = raw.trim().replace(/^﻿/, '');
    if (!line) return;
    let m;
    if ((m = CAST_RE.exec(line))) {
      const body = m[1];
      let parts = body.split(body.includes('|') ? /\s*\|\s*/ : /\s*[,;]\s*/).map(p => p.trim());
      if (!body.includes('|') && parts.length > 4) parts = [...parts.slice(0, 3), parts.slice(3).join(', ')];
      if (!parts[0]) { sc.warnings.push(`line ${lineno}: empty #CAST line ignored`); return; }
      const name = normName(parts[0]);
      let gender = parts[1] ? normGender(parts[1]) : 'unknown';
      let role = parts[2] ? normRole(parts[2]) : 'guest';
      if (gender === 'unknown' && parts[2] && normGender(parts[2]) !== 'unknown' && ROLES.includes(normRole(parts[1] || ''))) {
        gender = normGender(parts[2]); role = normRole(parts[1]);
      }
      sc.cast[name] = {name, gender, role: role || 'guest', style: parts.slice(3).filter(Boolean).join(' '), declared: true};
      return;
    }
    if (line.startsWith('#')) {
      if (!sc.title && !sc.events.length) sc.title = line.replace(/^#+/, '').trim();
      return;
    }
    if ((m = PAUSE_RE.exec(line))) { sc.events.push({kind: 'pause', seconds: clampPause(m[1] ? +m[1] : 1)}); return; }
    if ((m = TAG_LINE_RE.exec(line))) {
      const tag = m[1].toLowerCase(), rest = m[2].trim();
      if (tag === 'segment') {
        const [t, typ = ''] = rest.split('|');
        const title = t.trim() || 'Untitled segment';
        const ty = typ.trim().toLowerCase();
        segType = SEGMENT_TYPES.includes(ty) ? ty : inferSegmentType(title);
        sc.events.push({kind: 'segment', text: title, segmentType: segType});
      } else if (tag === 'jingle') {
        if (rest) sc.events.push({kind: 'jingle', text: rest, segmentType: 'jingle'});
      } else {
        for (const s of (rest || 'whoosh').split(/\s*[|,]\s*/)) if (s) sc.events.push({kind: 'sfx', text: normSfx(s)});
      }
      return;
    }
    if ((m = SPEAKER_RE.exec(line)) && !/^https?:/i.test(line)) {
      const name = normName(m[1]);
      if (!sc.cast[name]) {
        sc.cast[name] = {name, gender: 'unknown', role: m[2] && /phone/i.test(m[2]) ? 'caller' : 'guest', style: '', declared: false};
        sc.warnings.push(`line ${lineno}: '${name}' is not in #CAST; added with an auto-assigned voice`);
      }
      pushLine(name, m[3].trim());
      return;
    }
    const last = sc.events[sc.events.length - 1];
    if (last && last.kind === 'line') last.text += ' ' + line;
    else sc.warnings.push(`line ${lineno}: could not parse, ignored: ${line.slice(0, 60)}`);
  });

  if (!sc.events.length || sc.events[0].kind !== 'segment') sc.events.unshift({kind: 'segment', text: 'Opening', segmentType: 'intro'});
  if (!sc.title) sc.title = (sc.events.find(e => e.kind === 'segment') || {}).text || 'Radio Show';
  return sc;
}

// Script tag -> Gemini 3.8 inline vocal tag
const TAG_MAP_38 = {
  laugh: '<laugh>', laughs: '<laugh>', laughing: '<laugh>',
  chuckle: '<chuckle>', chuckles: '<chuckle>', giggles: '<chuckle>',
  sigh: '<sigh>', sighs: '<sigh>', gasp: '<gasp>', gasps: '<gasp>',
  pause: '<short pause>', 'short pause': '<short pause>', beat: '<short pause>', 'long pause': '<long pause>',
  'uh-huh': '|uh-huh|', 'mm-hmm': '|mm-hmm|', mhm: '|mm-hmm|',
};

/** Convert [tags] for the Interactions API; unsupported tags become style hints. */
export function convertDeliveryTags(text, api) {
  const hints = [];
  if (api !== 'interactions') return {text, hints};
  const out = text.replace(DELIVERY_TAG_RE, (_, tag) => {
    tag = tag.trim().toLowerCase();
    if (TAG_MAP_38[tag]) return TAG_MAP_38[tag];
    hints.push(tag);
    return '';
  });
  return {text: out.replace(/\s{2,}/g, ' ').trim(), hints};
}

export const stripTags = t => t.replace(DELIVERY_TAG_RE, '').replace(/\s{2,}/g, ' ').trim();

export const SAMPLE_SCRIPT = `# Night Owls with Max & Rosa
#CAST MAX | male | host | warm late-night baritone, dry humor
#CAST ROSA | female | cohost | bright, quick to laugh
#CAST DEB | female | caller | nervous at first, then excited
#CAST VOICE | male | announcer | big booming station voice

[JINGLE] You're listening to K-N-I-T, Night Owls! The station that never sleeps.
[SFX] whoosh

[SEGMENT] Welcome to the Show
MAX: Good evening, night owls, and welcome back. It is eleven o'clock, the coffee is hot, and the phones are open.
ROSA: [laughs] Max, the coffee is not hot. You made it at six.
MAX: It's aged, Rosa. Like a fine wine.
ROSA: Like a fine puddle. Anyway, tonight's topic: what's the strangest thing you've ever found in a thrift store?
MAX: And I'll start. A framed photo of a stranger's dog. I bought it. His name is Gerald now.
ROSA: [sighs] Of course he is.
(pause 1)

[SEGMENT] Calls | calls
[SFX] phone_ring
MAX: Let's go to the phones. Deb, you're on Night Owls.
DEB: Oh! Hi! Wow, I've never called a radio show before.
MAX: Well you're doing great so far. What did you find, Deb?
DEB: Okay, so, a wedding dress. Still in the bag. With a note pinned to it that said "not this time."
MAX: [gasps] Not this time? That's a whole novel in four words.
DEB: [laughs] Right? I bought it for twelve dollars. I don't even know why.
MAX: Deb, that's the best story we'll hear all night. Thanks for calling.
DEB: Thank you! Bye, Rosa!
ROSA: Bye, Deb!
[SFX] chime

[SEGMENT] Sign Off
ROSA: That's our show. Go find something strange this weekend.
MAX: And bring it home to Gerald. Goodnight, night owls.
[JINGLE] K-N-I-T. Night Owls. See you tomorrow.
`;
