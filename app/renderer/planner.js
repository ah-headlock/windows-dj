// Decides where and how to mix one track into another. Pure logic, no audio.
import { MixEngine, entryPoint } from './engine.js';
export const MAX_STRETCH = 0.12;

export function stretchNeeded(aBpm, bBpm) { const k = MixEngine.ratio(aBpm, bBpm); return Math.abs(aBpm * k / bBpm - 1); }

export function keyMatch(a, b) {       // Camelot wheel neighbours sound good together
  if (!a || !b) return 0.5;
  const n = parseInt(a), m = parseInt(b), s = a.slice(-1) === b.slice(-1), d = Math.min((n - m + 12) % 12, (m - n + 12) % 12);
  return d === 0 ? 1 : d === 1 && s ? 0.85 : d <= 2 && s ? 0.4 : 0.1;
}

// a and b are analyses. opts: {now, when:'now'|'auto', beats, style, stems, cue}
export function plan(a, b, { now = 0, when = 'auto', beats = 32, style = 'smart', stems = false, cue = null } = {}) {
  if (!a?.beats || !b?.beats) return { start: 0, enter: 0, beats: 16, style: 'fade', sync: false, reason: 'no beat found' };
  const last = a.beats.length - 1, far = stretchNeeded(a.bpm, b.bpm) > MAX_STRETCH;
  const onBar = (x, t, up) => { const d = (((x - t.downbeat) % 4) + 4) % 4; return up ? (d ? x + 4 - d : x) : x - d; };
  if (style === 'smart') style = far ? 'echo' : stems && beats >= 16 ? 'stems' : 'blend';
  if (style === 'stems' && !stems) style = 'blend';
  let sync = !far;
  if (far && !['echo', 'cut', 'fade'].includes(style)) style = 'echo';
  let len = style === 'cut' ? 4 : style === 'echo' ? Math.min(beats, 16) : beats;
  const soonest = onBar(Math.ceil(now + 0.5), a, true), end = Math.min(last, a.lastBeat ?? last);
  let start;
  if (when === 'now') start = soonest;
  else {
    // Mix through the outro if the song has one, otherwise finish as the song does.
    start = end - a.bodyEnd >= len / 2 ? a.bodyEnd : a.bodyEnd - len;
    const ph = (((start - (a.bodyStart ?? a.downbeat)) % 16) + 16) % 16; start -= ph <= 8 ? ph : ph - 16;
    start = onBar(start, a, false);
    if (start + len > last) start -= 16;
    if (start < soonest) start = soonest;
  }
  while (start + len > last && len > 4) len /= 2;
  const e = entryPoint(style), k = sync ? MixEngine.ratio(a.bpm, b.bpm) : 1, lead = len * (1 - e) * k;
  let enter;
  if (cue !== null) enter = onBar(Math.round(cue), b, false);
  else {
    const intro = b.bodyStart - b.firstBeat;
    enter = intro > lead ? onBar(Math.round(b.bodyStart - lead), b, false) : style === 'cut' ? b.bodyStart : b.firstBeat;
  }
  enter = Math.max(b.downbeat, enter);
  return { start, enter, beats: len, style, sync };
}

// Best follow-up from the library: close tempo first, then key, then not heard yet.
export function pickNext(cur, tracks, played) {
  let best = null, bs = -Infinity;
  for (const t of tracks) {
    if (t.id === cur.id || !t.bpm) continue;
    const s = -stretchNeeded(cur.bpm, t.bpm) * 12 + keyMatch(cur.camelot, t.camelot) - (played.includes(t.id) ? 3 + played.lastIndexOf(t.id) * 0.1 : 0);
    if (s > bs) { bs = s; best = t; }
  }
  return best;
}
