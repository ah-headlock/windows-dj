import test from 'node:test'; import assert from 'node:assert/strict';
import { MixEngine, STYLES } from '../renderer/engine.js';
import { analyse } from '../renderer/analysis.js';
import { synth } from './synth.js';
const SR = 44100, zero = (n) => new Float32Array(n);
const cache = {};
const track = (o) => cache[JSON.stringify(o)] ??= (() => { const { x } = synth(o); return { x, a: analyse(x, x, SR) }; })();
// Deck A only on the left, deck B only on the right, so each can be measured in the mix.
const loadPair = (e, A, B, opt = {}) => {
  e.decks[0].load({ L: A.x, R: zero(A.x.length), beats: A.a.beats, downbeat: A.a.downbeat, onsets: A.a.onsets, ...opt });
  e.decks[1].load({ L: zero(B.x.length), R: B.x, beats: B.a.beats, downbeat: B.a.downbeat, onsets: B.a.onsets });
};
const render = (e, secs, each) => {
  const n = Math.floor(secs * SR / 128) * 128, L = zero(n), R = zero(n);
  for (let i = 0; i < n; i += 128) { each?.(i / SR); e.process(L.subarray(i, i + 128), R.subarray(i, i + 128), 128); }
  return [L, R];
};
const kicks = (x, t0, t1) => { // first loud sample after a quiet spell
  const out = []; let loud = -SR;
  for (let i = Math.floor(t0 * SR); i < t1 * SR; i++) if (Math.abs(x[i]) > 0.05) { if (i - loud > 0.1 * SR) out.push(i / SR); loud = i; }
  return out;
};
const kickTrack = (o) => ({ a: track(o).a, x: synth({ ...o, kickOnly: true }).x });
const peakOf = (x) => { let m = 0; for (const v of x) m = Math.max(m, Math.abs(v)); return m; };
const offsets = (a, b) => a.map((t) => b.reduce((m, u) => Math.abs(u - t) < Math.abs(m) ? u - t : m, 9)).filter((d) => Math.abs(d) < 0.12).map((d) => d * 1000).sort((x, y) => x - y);
const worst = (v) => Math.max(...v.map(Math.abs));

test('synced decks keep their kicks together', () => {
  const e = new MixEngine(SR), A = kickTrack({ bpm: 124, secs: 60 }), B = kickTrack({ bpm: 128.37, secs: 60, offset: 0.41, seed: 5 });
  loadPair(e, A, B); e.curve = 'sharp'; e.xfader = 0; e.play(0); render(e, 3.3);
  e.setSync(1, true); e.play(1);
  const [L, R] = render(e, 40), d = offsets(kicks(L, 1, 40), kicks(R, 1, 40));
  console.log('kick offset ms: n', d.length, 'median', d[d.length >> 1]?.toFixed(2), 'worst', worst(d).toFixed(2), d.map(v=>v.toFixed(1)).join(' '));
  assert.ok(d.length > 30); assert.ok(worst(d) < 6);
  assert.ok(Math.abs(e.decks[1].bpm - 124) < 0.05);
});
test('key lock leaves pitch alone while tempo moves', () => {
  for (const speed of [0.92, 1.06]) {
    const n = SR * 20, x = zero(n); for (let i = 0; i < n; i++) x[i] = 0.3 * Math.sin(2 * Math.PI * 440 * i / SR);
    const e = new MixEngine(SR); e.decks[0].load({ L: x, R: x }); e.decks[0].speed = speed; e.play(0); const [L] = render(e, 10);
    let z = 0; for (let i = SR; i < 9 * SR; i++) if (L[i - 1] < 0 && L[i] >= 0) z++;
    assert.ok(Math.abs(z / 8 - 440) < 3, `pitch ${z / 8}`); assert.ok(Math.abs(e.decks[0].pos / SR - 10 * speed) < 0.02);
    e.decks[0].keylock = false; const [M] = render(e, 5); z = 0; for (let i = SR; i < 4 * SR; i++) if (M[i - 1] < 0 && M[i] >= 0) z++;
    assert.ok(Math.abs(z / 3 - 440 * speed) < 2, `vinyl pitch ${z / 3}`);
  }
});
for (const style of STYLES) test(`transition: ${style}`, () => {
  const e = new MixEngine(SR), A = track({ bpm: 124, secs: 60 }), B = track({ bpm: 128.37, secs: 60, offset: 0.41, seed: 5 });
  loadPair(e, A, B); e.play(0); render(e, 1);
  const bars = 8 * 4, start = A.a.downbeat + 8;
  assert.ok(e.transition({ from: 0, to: 1, start, enter: B.a.downbeat, beats: style === 'cut' ? 4 : bars, style }));
  const [L, R] = render(e, 30);
  const s = e.state(); assert.equal(s.tr, null); assert.equal(s.decks[0].playing, false); assert.equal(s.decks[1].playing, true); assert.equal(s.xfader, 1); assert.equal(s.master, 1);
  assert.ok(Math.abs(s.decks[1].bpm - 128.37) < 0.1, `lands on its own tempo ${s.decks[1].bpm}`);
  // no gap: some audio in every half second; no clicks beyond what the source has
  for (let t = 0; t < 29; t += 0.5) { let m = 0; for (let i = t * SR; i < (t + 0.5) * SR; i++) m = Math.max(m, Math.abs(L[i]) + Math.abs(R[i])); assert.ok(m > (style === 'fade' ? 0.005 : 0.05), `silence at ${t}`); assert.ok(m < 2); }
});
test('kicks stay together through a transition while the tempo glides', () => {
  const e = new MixEngine(SR), A = kickTrack({ bpm: 124, secs: 60 }), B = kickTrack({ bpm: 128.37, secs: 60, offset: 0.41, seed: 5 });
  loadPair(e, A, B); e.play(0); e.transition({ from: 0, to: 1, start: A.a.downbeat + 8, enter: B.a.downbeat, beats: 32, style: 'crossfade' });
  const [L, R] = render(e, 20), d = offsets(kicks(L, 6, 17), kicks(R, 6, 17)); console.log('glide offset ms: n', d.length, 'worst', worst(d).toFixed(2));
  assert.ok(d.length > 8 && worst(d) < 6);
});
test('incoming bar one lands on an outgoing bar one', () => {
  const e = new MixEngine(SR), A = track({ bpm: 124, secs: 60 }), B = track({ bpm: 128.37, secs: 60, offset: 0.41, seed: 5 });
  loadPair(e, A, B); e.play(0); e.transition({ from: 0, to: 1, start: A.a.downbeat + 8, enter: B.a.downbeat, beats: 32, style: 'crossfade' });
  render(e, 12); const a = e.decks[0], b = e.decks[1];
  const x = a.grid.beatAt(a.pos) - A.a.downbeat, y = b.grid.beatAt(b.pos) - B.a.downbeat, d = ((x - y) % 4 + 4) % 4;
  assert.ok(Math.min(d, 4 - d) < 0.02, `bar offset ${d}`);
});
test('half-time and double-time tracks lock', () => {
  const e = new MixEngine(SR), A = track({ bpm: 140, secs: 40, offset: 0.7 }), B = { ...track({ bpm: 92, secs: 40, offset: 0.41 }) };
  const b = B.a.beats, half = Float64Array.from(b.filter((_, i) => i % 2 === 0)); // pretend 46 BPM
  loadPair(e, B, A); e.decks[1].setGrid(half.map((v) => v * 92 / 140 * 1), 0); void half;
  e.play(0); e.setSync(1, true); e.play(1); render(e, 10);
  const m = e.decks[0], s = e.decks[1], { k, c } = s.lock; assert.ok([0.5, 1, 2].includes(k)); assert.ok(Math.abs(m.grid.beatAt(m.pos) * k + c - s.grid.beatAt(s.pos)) < 0.02);
});
test('stems: all on is the original, solo is the stem', () => {
  const n = SR * 8, mk = (f) => { const x = zero(n); for (let i = 0; i < n; i++) x[i] = 0.15 * Math.sin(2 * Math.PI * f * i / SR); return x; };
  const v = mk(500), d = mk(700), b = mk(100), m = mk(900), mix = v.map((_, i) => v[i] + d[i] + b[i] + m[i]);
  const e = new MixEngine(SR), D = e.decks[0]; D.load({ L: mix, R: mix, stems: { vocals: [v, v], drums: [d, d], bass: [b, b] } }); e.volume = e.vol = 1;
  const amp = (x, f) => { let r = 0, i2 = 0; const N = SR; for (let i = 0; i < N; i++) { const w = 2 * Math.PI * f * i / SR; r += x[x.length - N + i] * Math.cos(w); i2 += x[x.length - N + i] * Math.sin(w); } return Math.hypot(r, i2) * 2 / N; };
  e.play(0); let [L] = render(e, 2); for (const f of [100, 500, 700, 900]) assert.ok(Math.abs(amp(L, f) - 0.15) < 0.01, `all on ${f} ${amp(L, f)}`);
  [[1, 0, 0, 0, 500], [0, 1, 0, 0, 700], [0, 0, 1, 0, 100], [0, 0, 0, 1, 900]].forEach((s) => { D.stemUser = s.slice(0, 4); [L] = render(e, 1.5); for (const f of [100, 500, 700, 900]) assert.ok(Math.abs(amp(L, f) - (f === s[4] ? 0.15 : 0)) < 0.01, `solo ${s} ${f} ${amp(L, f)}`); });
});
test('EQ kills, loops, seek and limiter', () => {
  const A = track({ bpm: 124, secs: 60 }), e = new MixEngine(SR), D = e.decks[0]; D.load({ L: A.x, R: A.x, beats: A.a.beats, onsets: A.a.onsets });
  e.play(0); D.user.low = D.user.mid = D.user.high = 0; render(e, 0.5); let [L] = render(e, 1); assert.ok(peakOf(L) < 1e-3);
  D.user.low = D.user.mid = D.user.high = 1; D.user.trim = 6; [L] = render(e, 3); assert.ok(peakOf(L) <= 1);
  D.user.trim = 1; const s = D.grid.posAt(16), en = D.grid.posAt(20); D.jump(s); D.loop = { start: s, end: en, beats: 4 }; render(e, 10); assert.ok(D.pos >= s && D.pos < en); D.loop = null; render(e, 3); assert.ok(D.pos > en);
});
test('fast enough for real time', () => {
  const e = new MixEngine(SR), A = track({ bpm: 124, secs: 60 }), B = track({ bpm: 128.37, secs: 60, offset: 0.41, seed: 5 }); loadPair(e, A, B);
  const s = { vocals: [A.x, A.x], drums: [A.x, A.x], bass: [A.x, A.x] }; for (const d of e.decks) { d.setStems(s); d.stemUser = [0.5, 1, 1, 1]; }
  e.play(0); e.setSync(1, true); e.play(1); const t = Date.now(); render(e, 20); const x = 20000 / (Date.now() - t); console.log('real-time factor', x.toFixed(1)); assert.ok(x > 4);
});

test('a loop holds off a planned mix, and ends for one you ask for', () => {
  for (const now of [false, true]) {
    const e = new MixEngine(SR), A = track({ bpm: 124, secs: 60 }), B = track({ bpm: 128.37, secs: 60, offset: 0.41, seed: 5 }); loadPair(e, A, B); e.play(0);
    const g = e.decks[0].grid, s = A.a.downbeat; e.decks[0].loop = { start: g.posAt(s), end: g.posAt(s + 4), beats: 4 };
    e.transition({ from: 0, to: 1, start: s + 8, enter: B.a.downbeat, beats: 16, style: 'blend', now }); render(e, 10);
    assert.equal(!!e.decks[0].loop, !now); assert.equal(e.tr.p >= 0, now);
    if (!now) { e.decks[0].loop = null; render(e, 5); assert.ok(e.tr.p > 0); }
  }
});
test('synced decks stay together while either one loops', () => {
  for (const who of [0, 1]) {
    const e = new MixEngine(SR), A = kickTrack({ bpm: 124, secs: 60 }), B = kickTrack({ bpm: 128.37, secs: 60, offset: 0.41, seed: 5 }); loadPair(e, A, B); e.curve = 'sharp'; e.xfader = 0;
    e.play(0); render(e, 1); e.setSync(1, true); e.play(1); const d = e.decks[who], a = [A, B][who].a, s = a.downbeat + 4; d.loop = { start: d.grid.posAt(s), end: d.grid.posAt(s + 4), beats: 4 };
    const [L, R] = render(e, 20), o = offsets(kicks(L, 1, 20), kicks(R, 1, 20)); console.log('loop on', who, 'n', o.length, 'worst ms', worst(o).toFixed(2)); assert.ok(o.length > 15 && worst(o) < 6);
  }
});
