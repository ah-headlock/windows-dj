import test from 'node:test'; import assert from 'node:assert/strict';
import { MixEngine } from '../renderer/engine.js';
const SR = 44100, zero = (n) => new Float32Array(n), BEAT = SR / 2;
const tone = (secs = 40) => { const x = zero(SR * secs); for (let i = 0; i < x.length; i++) x[i] = 0.3 * Math.sin(2 * Math.PI * 330 * i / SR) * (i % BEAT < 9000 ? 1 : 0.2); return x; };
const beats = (secs, bpm = 120) => Float64Array.from({ length: Math.floor(secs * bpm / 60) }, (_, k) => k * 60 * SR / bpm);
const run = (e, secs) => { const n = Math.floor(secs * SR / 128) * 128, L = zero(n), R = zero(n); for (let i = 0; i < n; i += 128) e.process(L.subarray(i, i + 128), R.subarray(i, i + 128), 128); return L; };
const rms = (x, a, b) => { let s = 0; const i0 = Math.floor(a * SR), i1 = Math.min(x.length, Math.floor(b * SR)); for (let i = i0; i < i1; i++) s += x[i] * x[i]; return Math.sqrt(s / (i1 - i0)); };
const setup = (bpm2 = 120) => { const e = new MixEngine(SR), x = tone(); e.curve = 'sharp'; e.xfader = 0; e.decks[0].load({ L: x, R: x, beats: beats(40) }); e.decks[1].load({ L: x, R: x, beats: beats(40, bpm2) }); return e; };

test('echo out repeats on the beat, dies away, then stops the deck', () => {
  const e = setup(); e.xfader = -1; e.play(0); const before = run(e, 3), dry = rms(before, 2, 3); e.echoOut(0, true);
  const L = run(e, 6), levels = [0, 1, 2, 3, 4, 5, 6, 7].map((k) => rms(L, k * 0.5 + 0.01, k * 0.5 + 0.5)); console.log('dry', dry.toFixed(3), 'repeats', levels.map((v) => v.toFixed(3)).join(' '));
  assert.ok(levels[0] > dry * 0.6 && levels[0] < dry); for (let k = 1; k < 8; k++) assert.ok(Math.abs(levels[k] / levels[k - 1] - 0.62) < 0.06);
  assert.equal(e.decks[0].playing, false); assert.equal(e.decks[0].out, false); assert.ok(rms(L, 5.5, 5.9) < 0.0005);
  e.play(0); assert.ok(rms(run(e, 1), 0, 1) > dry * 0.9);
});
test('echo out does not click', () => {
  const e = setup(), x = zero(SR * 20), step = (L) => { let m = 0; for (let i = 1; i < L.length; i++) m = Math.max(m, Math.abs(L[i] - L[i - 1])); return m; }; for (let i = 0; i < x.length; i++) x[i] = 0.3 * Math.sin(2 * Math.PI * 333.3 * i / SR);
  e.xfader = -1; e.decks[0].load({ L: x, R: x, beats: beats(20) }); e.play(0); run(e, 1); const plain = step(run(e, 1.23)); e.echoOut(0, true); const after = step(run(e, 3)); console.log('largest step before', plain.toFixed(4), 'after', after.toFixed(4)); assert.ok(after < plain * 1.4);
});
test('letting go of echo out brings the song back in time', () => {
  const e = setup(); e.xfader = -1; e.play(0); run(e, 3); const p = e.decks[0].pos; e.echoOut(0, true); const n = run(e, 1).length; e.echoOut(0, false); assert.ok(Math.abs(e.decks[0].pos - p - n) < 2);
  assert.ok(rms(run(e, 1), 0.1, 1) > 0.1); assert.ok(e.decks[0].playing); run(e, 8); assert.ok(e.decks[0].playing);
});
test('echo out does nothing on a stopped deck, and Play or a new song clears it', () => {
  const e = setup(); e.echoOut(0, true); assert.equal(e.decks[0].out, false); e.xfader = -1; e.play(0); run(e, 2); e.echoOut(0, true); e.play(0, false); run(e, 0.1); e.play(0); assert.equal(e.decks[0].out, false);
  e.echoOut(0, true); const x = tone(); e.decks[0].load({ L: x, R: x, beats: beats(40) }); e.play(0); run(e, 7); assert.equal(e.decks[0].out, false); assert.ok(e.decks[0].playing); assert.ok(rms(run(e, 1), 0, 1) > 0.11);
});
test('a point starts exactly on the marker, synced or not', () => {
  for (const sync of [false, true]) for (const paused of [false, true]) {
    const e = setup(125), d = e.decks[1], mark = d.grid.b[20]; e.play(0); run(e, 2.13); if (sync) e.setSync(1, true); e.play(1); run(e, 1.21);
    if (paused) { e.play(1, false); run(e, 0.3); }
    e.toPoint(1, mark); assert.equal(d.pos, mark); if (paused) { e.play(1); assert.ok(Math.abs(d.pos - mark) < 1); }
    const other = e.decks[0].pos, n = run(e, 2).length; const want = mark + n * (sync ? 120 / 125 : 1);
    assert.ok(Math.abs(d.pos - want) < 0.13 * SR * 0.48, `drift ${d.pos - want}`); assert.ok(Math.abs(e.decks[0].pos - other - n) < 2);
  }
});
test('a point on the leading deck does not drag the synced one about', () => {
  const e = setup(125), d = e.decks[1]; e.play(0); run(e, 2); e.setSync(1, true); e.play(1); run(e, 1.1); const r = d.rate; e.toPoint(0, e.decks[0].grid.b[30]); let worst = 0; for (let k = 0; k < 40; k++) { run(e, 0.05); worst = Math.max(worst, Math.abs(d.rate - r)); }
  const raw = d.grid.beatAt(d.pos) - e.decks[0].grid.beatAt(e.decks[0].pos); console.log('worst rate change', worst.toFixed(4), 'offset', (raw - Math.floor(raw)).toFixed(3)); assert.ok(worst < 0.001 || Math.abs(raw - Math.round(raw)) < 0.01);
});
test('with the setting on, a playing song leads in and lands on the marker in time', () => {
  const e = setup(), d = e.decks[1], mark = d.grid.b[20]; e.play(0); run(e, 2); e.setSync(1, true); e.play(1); run(e, 1.31); e.toPoint(1, mark, true); const gap = (mark - d.pos) / BEAT; console.log('leads in by', gap.toFixed(3), 'beats'); assert.ok(gap > 0 && gap < 1);
  run(e, 2); const off = d.grid.beatAt(d.pos) - e.decks[0].grid.beatAt(e.decks[0].pos); assert.ok(Math.abs(off - Math.round(off)) < 0.005);
  e.play(1, false); run(e, 0.1); e.toPoint(1, mark, true); assert.equal(d.pos, mark);
});
