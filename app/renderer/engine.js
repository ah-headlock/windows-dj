// Two-deck mixing engine. Plain DSP with no browser APIs, so it runs inside an
// AudioWorklet in the app and directly under Node in the tests.

export const STEMS = ['vocals', 'drums', 'bass', 'music'];
export const STYLES = ['blend', 'crossfade', 'fade', 'filter', 'echo', 'stems', 'cut'];

const FADE = 352;            // splice crossfade, about 8 ms
const MAX_DRIFT = 353;       // how far key-locked audio may wander before a splice
const HARD_DRIFT = 1200;
const SEARCH = 420;          // splice search range, about 10 ms either way
const CORR = 512;
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const smooth = (p) => { p = clamp(p, 0, 1); return p * p * (3 - 2 * p); };
const span = (p, a, b) => clamp((p - a) / (b - a), 0, 1);

// ---------------------------------------------------------------- beat grid
export class Grid {
  constructor(beats, downbeat = 0) {
    this.b = beats;                 // beat times in samples, ascending
    this.downbeat = downbeat;       // index (mod 4) of beat "1"
    this.i = 0;
  }
  get ok() { return this.b && this.b.length > 3; }
  _find(pos) {
    const b = this.b, n = b.length;
    let i = this.i;
    if (!(pos >= b[i] && (i + 1 >= n || pos < b[i + 1]))) {
      let lo = 0, hi = n - 1;
      while (lo < hi) { const m = (lo + hi + 1) >> 1; if (b[m] <= pos) lo = m; else hi = m - 1; }
      i = lo;
    }
    return (this.i = clamp(i, 0, n - 2));
  }
  interval(pos) { const i = this._find(pos); return this.b[i + 1] - this.b[i]; }
  beatAt(pos) { const i = this._find(pos); return i + (pos - this.b[i]) / (this.b[i + 1] - this.b[i]); }
  posAt(beat) {
    const i = clamp(Math.floor(beat), 0, this.b.length - 2);
    return this.b[i] + (beat - i) * (this.b[i + 1] - this.b[i]);
  }
}

// ------------------------------------------------------------------ filters
class Biquad {
  constructor() { this.b0 = 1; this.b1 = this.b2 = this.a1 = this.a2 = 0; this.z = new Float64Array(4); }
  lp(f, sr, q = Math.SQRT1_2) {
    const w = 2 * Math.PI * f / sr, c = Math.cos(w), a = Math.sin(w) / (2 * q), a0 = 1 + a;
    this.b0 = this.b2 = (1 - c) / 2 / a0; this.b1 = (1 - c) / a0; this.a1 = -2 * c / a0; this.a2 = (1 - a) / a0; return this;
  }
  hp(f, sr, q = Math.SQRT1_2) {
    const w = 2 * Math.PI * f / sr, c = Math.cos(w), a = Math.sin(w) / (2 * q), a0 = 1 + a;
    this.b0 = this.b2 = (1 + c) / 2 / a0; this.b1 = -(1 + c) / a0; this.a1 = -2 * c / a0; this.a2 = (1 - a) / a0; return this;
  }
  run(x, ch) {
    const z = this.z, k = ch * 2, y = this.b0 * x + z[k];
    z[k] = this.b1 * x - this.a1 * y + z[k + 1];
    z[k + 1] = this.b2 * x - this.a2 * y;
    return y;
  }
}
const lr4 = (type, f, sr) => [new Biquad()[type](f, sr), new Biquad()[type](f, sr)];
const run2 = (p, x, ch) => p[1].run(p[0].run(x, ch), ch);

class ThreeBand {            // Linkwitz-Riley split, so a band at zero is a real kill
  constructor(sr) {
    this.l1 = lr4('lp', 220, sr); this.h1 = lr4('hp', 220, sr);
    this.l2 = lr4('lp', 2600, sr); this.h2 = lr4('hp', 2600, sr);
    this.al = lr4('lp', 2600, sr); this.ah = lr4('hp', 2600, sr);
  }
  run(x, ch, gl, gm, gh) {
    const lo = run2(this.l1, x, ch), rest = run2(this.h1, x, ch);
    const low = run2(this.al, lo, ch) + run2(this.ah, lo, ch);
    return low * gl + run2(this.l2, rest, ch) * gm + run2(this.h2, rest, ch) * gh;
  }
}

class SweepFilter {          // one knob: left closes a low-pass, right opens a high-pass
  constructor(sr) { this.sr = sr; this.z = new Float64Array(4); this.v = 0; }
  prepare(v) {
    this.v = v;
    const a = Math.abs(v);
    const f = v < 0 ? 20000 * Math.pow(90 / 20000, a) : 20 * Math.pow(9000 / 20, a);
    this.g = Math.tan(Math.PI * Math.min(f, this.sr * 0.45) / this.sr);
    this.k = 1.41 - 0.7 * Math.min(1, a * 2);
    this.wet = Math.min(1, a / 0.04);
    this.d = 1 / (1 + this.g * (this.g + this.k));
  }
  run(x, ch) {
    const z = this.z, i = ch * 2, g = this.g;
    const v3 = x - z[i + 1], v1 = this.d * (z[i] + g * v3), v2 = z[i + 1] + g * v1;
    z[i] = 2 * v1 - z[i]; z[i + 1] = 2 * v2 - z[i + 1];
    if (this.wet === 0) return x;
    const y = this.v < 0 ? v2 : x - this.k * v1 - v2;
    return x + (y - x) * this.wet;
  }
}

// --------------------------------------------------------------------- deck
const PARAMS = ['trim', 'low', 'mid', 'high', 'filter', 'fader', 'echo'];
const DEFAULTS = { trim: 1, low: 1, mid: 1, high: 1, filter: 0, fader: 1, echo: 0 };

export class Deck {
  constructor(sr) {
    this.sr = sr;
    this.user = { ...DEFAULTS };
    this.now = { ...DEFAULTS, gain: 0 };
    this.stemUser = [1, 1, 1, 1];
    this.stemNow = [1, 1, 1, 1];
    this.eq = new ThreeBand(sr); this.flt = new SweepFilter(sr);
    this.dl = [new Float32Array(sr * 3), new Float32Array(sr * 3)]; this.dw = 0;
    this.hist = [new Float32Array(sr * 3), new Float32Array(sr * 3)]; // what this deck just played, for Echo out
    this.echoTail = 0;
    this.keylock = true;
    this.speed = 1;
    this.sync = false;
    this.run = 0;            // play/pause ramp
    this.level = 0;
    this.unload();
  }
  unload() {
    this.src = null; this.stems = null; this.len = 0; this.grid = null; this.onsets = null;
    this.playing = false; this.pos = 0; this.rate = 0; this.loop = null; this.lock = null; this.nudge = 0; this.scratch = null;
    this.cur = { pos: 0, inc: 1 }; this.old = null; this.xf = 0; this.xc = 0; this.oi = 0; this.lockedOnset = -1;
    this.auto = null; this.ended = false; this.out = false; this.mark = null; this.hist.forEach((h) => h.fill(0));
  }
  load(t) {
    this.unload();
    this.src = [t.L, t.R || t.L]; this.len = t.L.length;
    this.grid = t.beats && t.beats.length > 3 ? new Grid(t.beats, t.downbeat || 0) : null;
    this.onsets = t.onsets || [];
    this.stemNow = [...this.stemUser];
    if (t.stems) this.setStems(t.stems);
    this.jump(t.pos || 0, false);
  }
  // stems: {vocals:[L,R], drums:[L,R], bass:[L,R]} as Int16Array or Float32Array.
  // "music" is whatever is left, so all four together are exactly the original.
  setStems(s) {
    if (!s) { this.stems = null; return; }
    this.stems = [s.vocals, s.drums, s.bass];
    this.stemScale = s.vocals[0] instanceof Int16Array ? (s.scale || 1) / 32767 : 1;
  }
  setGrid(beats, downbeat) { this.grid = beats && beats.length > 3 ? new Grid(beats, downbeat || 0) : null; this.lock = null; }
  get bpm() { return this.grid ? 60 * this.sr / this.grid.interval(this.pos) * this.speed : 0; }

  jump(pos, fade = true) {
    this.pos = clamp(pos, 0, Math.max(0, this.len - 1));
    this.splice(this.pos, fade && this.run > 0); this.ended = false; this.lock = null; this.mark = null;
  }
  // Echo out: the last beat repeats and dies away while the song itself drops silent.
  // The song keeps running underneath, so letting go brings it back in time.
  echoOut() {
    const beat = this.grid ? this.grid.interval(this.pos) / Math.max(0.5, Math.abs(this.rate) || 1) : this.sr / 2;
    this.et = clamp(beat, 1000, this.sr * 2.5);
    const dn = Math.round(this.et), len = this.dl[0].length, edge = 220;
    for (let j = 1; j <= dn; j++) {
      const k = (this.dw - j + len) % len, g = Math.min(1, j / edge, (dn - j + 1) / edge);
      this.dl[0][k] += this.hist[0][k] * g; this.dl[1][k] += this.hist[1][k] * g;
    }
    this.echoTail = dn * 10; this.out = true;
  }
  splice(to, fade = true, inc = this.cur.inc) {
    if (fade) { this.old = this.cur; this.xf = FADE; this.xc = 0; } else this.old = null;
    this.cur = { pos: to, inc };
    this.lockedOnset = -1;
    this.oi = this._onsetAfter(this.pos);
  }
  _onsetAfter(p) {
    const o = this.onsets; let lo = 0, hi = o ? o.length : 0;
    while (lo < hi) { const m = (lo + hi) >> 1; if (o[m] < p) lo = m + 1; else hi = m; }
    return lo;
  }
  _mono(i) { return i >= 0 && i < this.len ? this.src[0][i] + this.src[1][i] : 0; }
  _corr(a, b, step) {        // normalised similarity of two source positions
    let xy = 0, xx = 1e-9, yy = 1e-9;
    for (let i = 0; i < CORR; i += step) {
      const x = this._mono(a + i), y = this._mono(b + i); xy += x * y; xx += x * x; yy += y * y;
    }
    return xy / Math.sqrt(xx * yy);
  }
  // Time stretching: audio is read at original speed (so pitch is untouched) and
  // spliced back to the true timeline. Every detected drum hit is a forced splice
  // with zero error, which is what keeps two decks' kicks on top of each other.
  _stretch(n) {
    const r = this.rate;
    if (this.old) return;
    const o = this.onsets;
    while (o && this.oi < o.length && o[this.oi] < this.pos) this.oi++;
    const next = o && this.oi < o.length ? o[this.oi] : Infinity;
    const until = (next - this.pos) / r;
    const drift = this.cur.pos - this.pos;
    // Start early enough that the outgoing voice is gone before it reaches the hit itself.
    if (until <= FADE + Math.max(0, drift) + n + 40 && this.lockedOnset !== this.oi) {
      const to = Math.round(next - until), from = Math.round(this.cur.pos), id = this.oi;
      if (Math.abs(to - from) >= 2) {
        const c = this._corr(from, to, 4);
        this.splice(to, true, 1); this.xc = c;
      }
      this.lockedOnset = id;
      return;
    }
    if (Math.abs(drift) < MAX_DRIFT || until < 4 * FADE) { if (Math.abs(drift) < HARD_DRIFT) return; }
    const here = Math.round(this.cur.pos), base = Math.round(this.pos);
    if (drift > 0 && drift < HARD_DRIFT && this.oi > 0) {
      // Slowing down repeats a sliver of audio: never let that sliver hold a hit.
      if (o[this.oi - 1] > base - SEARCH - 60) return;
    }
    let best = -2, at = base;
    for (let k = -SEARCH; k <= SEARCH; k += 6) {
      const c = this._corr(here, base + k, 6) - Math.abs(k) / SEARCH * 0.08; if (c > best) { best = c; at = base + k; }
    }
    const mid = at; best = -2;
    for (let k = -5; k <= 5; k++) { const c = this._corr(here, mid + k, 2); if (c > best) { best = c; at = mid + k; } }
    this.splice(at, true, 1); this.xc = best;
  }

  _read(v, out, g) {         // one stereo sample from a voice, with stem gains applied
    const p = v.pos, i = Math.floor(p), f = p - i;
    if (i < 1 || i >= this.len - 2) {
      if (i < 0 || i >= this.len) { out[0] = out[1] = 0; return; }
      out[0] = this.src[0][i]; out[1] = this.src[1][i]; return;
    }
    const st = this.stems, plain = !st || (g[0] === 1 && g[1] === 1 && g[2] === 1 && g[3] === 1);
    for (let c = 0; c < 2; c++) {
      let y = interp(this.src[c], i, f);
      if (!plain) {
        const s = this.stemScale, m = g[3];
        y = y * m + s * ((g[0] - m) * interp(st[0][c], i, f) + (g[1] - m) * interp(st[1][c], i, f) + (g[2] - m) * interp(st[2][c], i, f));
      }
      out[c] = y;
    }
  }

  process(L, R, n, gain) {   // adds n samples into L/R
    if (!this.src) { this.level = 0; this._echoOnly(L, R, n, gain); return; }
    const want = this.playing || this.scratch ? 1 : 0;
    const now = this.now, a = this.auto;
    const tgt = {};
    for (const k of PARAMS) tgt[k] = this.user[k];
    if (a) {
      for (const k of ['low', 'mid', 'high', 'fader']) if (a[k] !== undefined) tgt[k] *= a[k];
      for (const k of ['filter', 'echo']) if (a[k] !== undefined) tgt[k] = a[k];
    }
    if (this.out) tgt.fader = 0;
    const al = 1 - Math.exp(-n / (0.006 * this.sr));
    const from = { ...now };
    for (const k of PARAMS) { now[k] += (tgt[k] - now[k]) * al; if (Math.abs(tgt[k] - now[k]) < 1e-5) now[k] = tgt[k]; }
    now.gain += (gain - now.gain) * al;
    const g0 = [...this.stemNow], g = [0, 0, 0, 0];
    for (let s = 0; s < 4; s++) {
      const t = this.stemUser[s] * (a && a.stems ? a.stems[s] : 1);
      this.stemNow[s] += (t - this.stemNow[s]) * al; if (Math.abs(t - this.stemNow[s]) < 1e-4) this.stemNow[s] = t;
    }
    this.flt.prepare(now.filter);
    const dn = Math.round(this._echoTime()), dlen = this.dl[0].length;

    if (want || this.run > 0) {
      const r = this.rate, direct = !this.keylock || this.scratch || r < 0.5 || r > 2;
      if (direct) {
        if (this.cur.direct !== true) { this.splice(this.pos, true, r); this.cur.direct = true; }
        this.cur.inc = r; if (!this.old) this.cur.pos = this.pos;
      } else {
        if (this.cur.direct) this.splice(this.pos, true, 1);
        this._stretch(n);
      }
    }
    const s1 = [0, 0], s2 = [0, 0]; let peak = 0;
    const dr = 1 / (0.005 * this.sr);
    for (let i = 0; i < n; i++) {
      const t = (i + 1) / n;
      let x0 = 0, x1 = 0;
      if (want ? true : this.run > 0) {
        this.run = clamp(this.run + (want ? dr : -dr), 0, 1);
        for (let s = 0; s < 4; s++) g[s] = g0[s] + (this.stemNow[s] - g0[s]) * t;
        this._read(this.cur, s1, g); this.cur.pos += this.cur.inc;
        x0 = s1[0]; x1 = s1[1];
        if (this.old) {
          const f = 1 - this.xf / FADE, w = f * f * (3 - 2 * f), v = 1 - w;
          const norm = 1 / Math.sqrt(Math.max(0.35, w * w + v * v + 2 * w * v * clamp(this.xc, -0.2, 1)));
          this._read(this.old, s2, g); this.old.pos += this.old.inc;
          x0 = (x0 * w + s2[0] * v) * norm; x1 = (x1 * w + s2[1] * v) * norm;
          if (--this.xf <= 0) this.old = null;
        }
        x0 *= this.run; x1 *= this.run;
        this.pos += this.rate;
        if (this.loop && this.playing && this.pos >= this.loop.end) {
          const L0 = this.loop.end - this.loop.start;
          this.pos -= L0; this.splice(this.cur.pos - L0, true, this.cur.inc); this.cur.direct = this.old.direct;
          if (this.lock && this.grid) this.lock.c -= this.loop.beats || 0;
        }
      }
      const tr = from.trim + (now.trim - from.trim) * t;
      const gl = from.low + (now.low - from.low) * t, gm = from.mid + (now.mid - from.mid) * t, gh = from.high + (now.high - from.high) * t;
      const fd = (from.fader + (now.fader - from.fader) * t) * (from.gain + (now.gain - from.gain) * t);
      const ec = from.echo + (now.echo - from.echo) * t;
      const xs = [x0, x1];
      for (let c = 0; c < 2; c++) {
        let y = this.flt.run(this.eq.run(xs[c] * tr, c, gl, gm, gh), c);
        const pre = Math.abs(y); if (pre > peak) peak = pre;
        y *= fd; this.hist[c][this.dw] = y;
        const d = this.dl[c], e = d[(this.dw - dn + dlen) % dlen];
        d[this.dw] = y * ec + e * (ec > 0.001 || this.echoTail > 0 ? 0.62 : 0);
        y += e * 0.8;
        if (c === 0) L[i] += y; else R[i] += y;
      }
      this.dw = (this.dw + 1) % dlen;
    }
    this.echoTail = now.echo > 0.001 ? this.sr * 6 : Math.max(0, this.echoTail - n);
    this.level = Math.max(peak, this.level * 0.93);
    if (this.playing && this.pos >= this.len - 1) { this.playing = false; this.ended = true; this.run = 0; this.pos = this.len - 1; }
    if (this.pos < 0) { this.pos = 0; if (!this.scratch) this.cur.pos = 0; }
  }
  _echoOnly(L, R, n, gain) {
    if (this.echoTail <= 0) return;
    const dn = Math.round(this._echoTime()), dlen = this.dl[0].length;
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < 2; c++) {
        const d = this.dl[c], e = d[(this.dw - dn + dlen) % dlen]; d[this.dw] = e * 0.62; this.hist[c][this.dw] = 0; (c ? R : L)[i] += e * 0.8;
      }
      this.dw = (this.dw + 1) % dlen;
    }
    this.echoTail -= n;
  }
  _echoTime() {              // three quarters of a beat, held steady while the tail rings
    if (this.echoTail > 0 && this.et) return this.et;
    const beat = this.grid ? this.grid.interval(this.pos) / Math.max(0.5, Math.abs(this.rate) || 1) : this.sr / 2;
    return (this.et = clamp(beat * 0.75, 1000, this.sr * 2.5));
  }
}
function interp(b, i, f) {
  if (f < 1e-7) return b[i];
  const a = b[i - 1], c = b[i], d = b[i + 1], e = b[i + 2];
  const c1 = 0.5 * (d - a), c2 = a - 2.5 * c + 2 * d - 0.5 * e, c3 = 0.5 * (e - a) + 1.5 * (c - d);
  return ((c3 * f + c2) * f + c1) * f + c;
}

// -------------------------------------------------------- transition shapes
// p runs 0..1 over the transition. Returns what each deck should be doing.
export function shape(style, p) {
  const A = { fader: 1, low: 1, mid: 1, high: 1, filter: 0, echo: 0, stems: [1, 1, 1, 1] };
  const B = { fader: 1, low: 1, mid: 1, high: 1, filter: 0, echo: 0, stems: [1, 1, 1, 1] };
  const q = Math.PI / 2;
  switch (style) {
    case 'crossfade': A.fader = Math.cos(p * q); B.fader = Math.sin(p * q); break;
    case 'fade': A.fader = Math.cos(span(p, 0, 0.55) * q); B.fader = Math.sin(span(p, 0.45, 1) * q); break;
    case 'filter':
      A.filter = 0.85 * smooth(p); A.fader = Math.cos(span(p, 0.6, 1) * q);
      B.filter = -0.75 * (1 - smooth(span(p, 0, 0.7))); B.fader = Math.sin(span(p, 0, 0.3) * q);
      B.low = smooth(span(p, 0.45, 0.55)); break;
    case 'echo':
      A.echo = 0.9 * span(p, 0.25, 0.5); A.fader = p < 0.5 ? 1 : 0; B.fader = p < 0.5 ? 0 : 1; break;
    case 'cut': A.fader = p < 1 ? 1 : 0; B.fader = p < 1 ? 0 : 1; break;
    case 'stems': {          // drums, then bass, then the melody and vocal change hands
      const d = smooth(span(p, 0.2, 0.3)), b = smooth(span(p, 0.47, 0.53)), m = smooth(span(p, 0.55, 0.9)), v = smooth(span(p, 0.6, 0.75));
      A.stems = [1 - v, 1 - d, 1 - b, Math.cos(m * q)]; B.stems = [v, d, b, Math.sin(m * q)];
      B.fader = Math.sin(span(p, 0, 0.2) * q); A.fader = Math.cos(span(p, 0.9, 1) * q); break;
    }
    default: {               // blend: new track comes in without bass, bass swaps, old one leaves
      const b = smooth(span(p, 0.47, 0.53));
      A.low = 1 - b; B.low = b;
      B.fader = Math.sin(span(p, 0, 0.4) * q); B.high = 0.5 + 0.5 * smooth(span(p, 0.2, 0.6));
      A.fader = Math.cos(span(p, 0.6, 1) * q); A.high = 1 - 0.6 * smooth(span(p, 0.5, 0.8));
    }
  }
  return { A, B };
}
// Where in the transition the incoming track starts playing.
export const entryPoint = (style) => ({ echo: 0.5, fade: 0.45, cut: 1 }[style] || 0);

// -------------------------------------------------------------------- mixer
export class MixEngine {
  constructor(sr = 44100) {
    this.sr = sr;
    this.decks = [new Deck(sr), new Deck(sr)];
    this.master = 0;         // which deck sets the tempo
    this.xfader = -1; this.curve = 'smooth';
    this.volume = 0.9; this.vol = 0.9;
    this.tr = null; this.events = [];
    this.la = [new Float32Array(96), new Float32Array(96)]; this.lw = 0; this.lg = 1; this.peak = 0;
  }
  xgain(i) {
    const x = (this.xfader + 1) / 2, t = i === 0 ? 1 - x : x;
    if (this.curve === 'sharp') return clamp(t * 12, 0, 1);
    return Math.sin(t * Math.PI / 2);
  }
  // Best tempo relation between two decks: same, half or double time.
  static ratio(mBpm, sBpm) {
    let best = 1, d = Infinity;
    for (const k of [0.5, 1, 2]) { const e = Math.abs(Math.log2(sBpm / (mBpm * k))); if (e < d) { d = e; best = k; } }
    return best;
  }
  play(i, on = true) {
    const d = this.decks[i], o = this.decks[1 - i];
    if (!d.src) return;
    if (on) d.out = false;
    if (on && d.ended) d.jump(0);
    if (on && !d.playing) {
      d.playing = true; d.rate = d.speed;
      if (!o.playing) this.master = i; else if (d.sync) { this.master = 1 - i; if (d.mark !== null && Math.abs(d.pos - d.mark) < 600) this._hold(d, o); else this._relock(d, o, true); }
    } else if (!on) { d.playing = false; if (o.playing && this.master === i) { this.master = 1 - i; o.lock = null; if (o.sync) { o.speed = o.rate; o.nudge = 0; } } }
  }
  setSync(i, on) {
    const d = this.decks[i], o = this.decks[1 - i];
    if (!on) { if (d.sync && d.rate) d.speed = d.rate; d.sync = false; d.lock = null; return; }
    d.sync = true; o.sync = false; this.master = 1 - i;
    if (d.grid && o.grid) {
      const k = MixEngine.ratio(60 * this.sr / o.grid.interval(o.pos), 60 * this.sr / d.grid.interval(d.pos));
      d.speed = o.speed * k * d.grid.interval(d.pos) / o.grid.interval(o.pos);
      if (d.playing && o.playing) this._relock(d, o, true);
    }
  }
  _relock(d, o, snap) {
    if (!d.grid || !o.grid) return;
    const k = MixEngine.ratio(60 / o.grid.interval(o.pos), 60 / d.grid.interval(d.pos));
    const q = k === 0.5 ? 0.5 : 1;
    const at = d.grid.beatAt(d.pos), on = o.grid.beatAt(o.pos) * k;
    let c = Math.round((at - on) / q) * q;
    // Snapping also lines up the bars, so kicks meet kicks and snares meet snares.
    if (snap && k === 1) { const w = d.grid.downbeat - o.grid.downbeat, off = ((c - w) % 4 + 4) % 4; c -= off > 2 ? off - 4 : off; if (on + c < 0) c += 4; }
    if (snap) { const p = d.grid.posAt(o.grid.beatAt(o.pos) * k + c); if (Math.abs(p - d.pos) > 20) d.jump(p, d.run > 0); }
    d.lock = { k, c };
  }
  // Follows the other deck's tempo from exactly where this one is. A press close to the
  // beat is eased onto it; anything else keeps its offset instead of being pulled across.
  _hold(d, o) {
    if (!d.grid || !o.grid) return;
    const k = MixEngine.ratio(60 / o.grid.interval(o.pos), 60 / d.grid.interval(d.pos)), q = k === 0.5 ? 0.5 : 1;
    const raw = d.grid.beatAt(d.pos) - o.grid.beatAt(o.pos) * k, near = Math.round(raw / q) * q;
    d.lock = { k, c: Math.abs(raw - near) < 0.12 ? near : raw };
  }
  // Jump to a saved point. Normally playback starts exactly there. With lead, a playing
  // song keeps its place in the beat, so it starts up to a beat early and lands on the point.
  toPoint(i, pos, lead) {
    const d = this.decks[i], o = this.decks[1 - i]; if (!d.src) return;
    d.loop = null; d.out = false;
    if (lead && d.playing && d.grid) {
      const b = d.grid.beatAt(d.pos), f = b - Math.floor(b), p = f < 0.02 ? pos : d.grid.posAt(d.grid.beatAt(pos) - 1 + f);
      if (p >= 0) { d.jump(p); return; }
    }
    d.jump(pos); d.mark = d.pos;
    if (d.playing && o.playing) { if (d.sync) this._hold(d, o); else if (o.sync) this._hold(o, d); }
  }
  echoOut(i, on) { const d = this.decks[i]; if (!on) d.out = false; else if (d.src && d.playing && !d.out) d.echoOut(); }
  // t: {from, to, start, enter, beats, style, glide} — start and enter are beat numbers
  transition(t) {
    const A = this.decks[t.from], B = this.decks[t.to];
    if (!A.playing || !B.src) return false;
    const synced = !!(A.grid && B.grid) && t.sync !== false;
    if (B.playing) B.playing = false;
    B.loop = null; B.sync = false; B.lock = null;
    const start = t.start ?? (A.grid ? Math.ceil(A.grid.beatAt(A.pos)) : 0);
    this.tr = { ...t, synced, start, beats: Math.max(1, t.beats), style: t.style || 'blend', p: -1, g0: this.xgain(t.from), entered: false, s0: 0, clock: 0 };
    this.master = t.from; A.sync = false; if (A.lock) A.lock = null;
    return true;
  }
  cancel() {
    const t = this.tr; if (!t) return;
    this.tr = null;
    const A = this.decks[t.from], B = this.decks[t.to];
    A.auto = B.auto = null;
    if (t.entered) this.xfader = clamp((t.to ? 1 : -1) * (2 * t.p - 1), -1, 1);
    if (t.entered && t.synced) { B.sync = true; }
    this.events.push({ type: 'cancelled' });
  }
  _runTransition(n) {
    const t = this.tr, A = this.decks[t.from], B = this.decks[t.to];
    if (!A.playing && t.p < 0.9 && !A.ended) { this.cancel(); return; }
    // Beat position on the outgoing deck; a plain clock if it has no grid or has ended.
    let beat;
    if (A.grid && A.playing) beat = A.grid.beatAt(A.pos);
    else { t.clock += n / (this.sr * 0.5); beat = Math.max(t.start, (t.last ?? t.start)) + (A.playing ? t.clock : n / (this.sr * 0.5)); if (A.playing) beat = t.start + t.clock; }
    t.last = beat;
    const p = (beat - t.start) / t.beats;
    // A mix you asked for ends the loop. One Auto-mix has planned waits until you let the loop go.
    if (A.loop && (t.now || p >= 0)) A.loop = null;
    if (p < 0) return;
    if (t.p < 0) { t.s0 = A.speed; this.events.push({ type: 'started', to: t.to }); }
    t.p = clamp(p, 0, 1);
    const e = entryPoint(t.style);
    if (!t.entered && p >= e) {
      t.entered = true;
      const k = t.synced ? MixEngine.ratio(60 / A.grid.interval(A.pos), 60 / B.grid.interval(B.pos)) : 1;
      let pos = t.enter;
      if (t.synced) {
        const c = t.enter - (t.start + e * t.beats) * k;
        pos = B.grid.posAt(beat * k + c); B.lock = { k, c }; B.sync = true;
      } else { pos = B.grid ? B.grid.posAt(t.enter) : 0; B.speed = t.toSpeed || 1; }
      const lock = B.lock; B.jump(pos, false); B.lock = lock; B.playing = true; B.rate = B.speed;
      if (t.synced && t.glide !== false) {
        t.k = k; t.end = t.s0 * 0 + A.grid.interval(A.pos) / (B.grid.interval(B.pos) / k);
      }
    }
    if (t.end && A.playing) A.speed = t.s0 + (t.end - t.s0) * smooth(span(t.p, e, 1));
    const s = shape(t.style, t.p); A.auto = s.A; B.auto = t.entered ? s.B : { fader: 0 };
    if (p >= 1) {
      this.tr = null;
      this.xfader = t.to ? 1 : -1;
      B.now.gain = 1; B.auto = null; A.auto = null;
      B.speed = t.end ? 1 : B.rate; B.sync = false; B.lock = null; this.master = t.to;
      A.playing = false; A.run = Math.min(A.run, 1); A.speed = t.s0; A.now.gain = 0;
      this.events.push({ type: 'finished', from: t.from, to: t.to });
    }
  }
  process(L, R, n = L.length) {
    L.fill(0, 0, n); R.fill(0, 0, n);
    const [a, b] = this.decks;
    if (this.tr) this._runTransition(n);
    for (const i of [0, 1]) {  // once an echo out has died away, the song underneath stops too
      const d = this.decks[i]; if (!d.out || d.echoTail > 0) continue;
      if (d.playing) this.play(i, false); else if (d.run === 0) d.out = false;
    }
    const m = this.decks[this.master], s = this.decks[1 - this.master];
    for (const d of [m, s]) {
      if (d.scratch) {       // the platter is held: chase the hand
        const v = (d.scratch.target - d.pos) / (0.03 * this.sr); d.rate += (clamp(v, -12, 12) - d.rate) * 0.35; d.lock = null; continue;
      }
      if (d === s && d.sync && m.playing && d.playing && m.grid && d.grid) {
        if (!d.lock) this._relock(d, m, false);
        const { k, c } = d.lock, ds = d.grid.interval(d.pos);
        const base = m.rate * k * ds / m.grid.interval(m.pos);
        if (d.nudge) d.lock.c += d.nudge * n / this.sr;
        const err = m.grid.beatAt(m.pos) * k + d.lock.c - d.grid.beatAt(d.pos);
        if (Math.abs(err) > 0.4) { this._relock(d, m, false); d.rate = base; } else d.rate = clamp(base + clamp(err * ds / (0.15 * this.sr), -0.04, 0.04), 0.25, 4);
        d.speed = base;
      } else d.rate = d.speed * (1 + d.nudge * 0.04);
    }
    const t = this.tr && this.tr.p >= 0 ? this.tr : null;
    a.process(L, R, n, t ? (t.from === 0 ? t.g0 + (1 - t.g0) * t.p : 1) : this.xgain(0));
    b.process(L, R, n, t ? (t.from === 1 ? t.g0 + (1 - t.g0) * t.p : 1) : this.xgain(1));
    this._limit(L, R, n);
  }
  _limit(L, R, n) {          // short look-ahead so two loud tracks never clip
    const N = this.la[0].length, rel = 1 - Math.exp(-1 / (0.12 * this.sr)); let peak = 0;
    for (let i = 0; i < n; i++) {
      this.vol += (this.volume - this.vol) * 0.002;
      const l = L[i] * this.vol, r = R[i] * this.vol, w = this.lw;
      const m = Math.max(Math.abs(l), Math.abs(r)), want = m > 0.97 ? 0.97 / m : 1;
      if (want < this.hold || !this.hc) { this.hold = want; this.hc = N; } else this.hc--;
      if (this.hold < this.lg) this.lg += (this.hold - this.lg) * 0.09; else this.lg += (this.hold - this.lg) * rel;
      L[i] = clamp(this.la[0][w] * this.lg, -1, 1); R[i] = clamp(this.la[1][w] * this.lg, -1, 1);
      this.la[0][w] = l; this.la[1][w] = r; this.lw = (w + 1) % N;
      const p = Math.max(Math.abs(L[i]), Math.abs(R[i])); if (p > peak) peak = p;
    }
    this.peak = Math.max(peak, this.peak * 0.93);
  }
  state() {
    return {
      master: this.master, xfader: this.xfader, level: this.peak,
      tr: this.tr ? { p: this.tr.p, from: this.tr.from, to: this.tr.to, style: this.tr.style, start: this.tr.start, beats: this.tr.beats } : null,
      decks: this.decks.map((d) => ({
        pos: d.pos, rate: d.playing || d.scratch ? d.rate : 0, speed: d.speed, playing: d.playing, sync: d.sync, level: d.level, ended: d.ended, bpm: d.bpm,
        now: { low: d.now.low, mid: d.now.mid, high: d.now.high, filter: d.now.filter, fader: d.now.fader }, stems: [...d.stemNow], auto: !!d.auto, loop: d.loop, out: d.out,
      })),
    };
  }
}
