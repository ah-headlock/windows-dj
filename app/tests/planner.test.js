import test from 'node:test'; import assert from 'node:assert/strict';
import { plan, pickNext, keyMatch, stretchNeeded } from '../renderer/planner.js';
import { analyse, scaleTempo, setTempo, setBarLine } from '../renderer/analysis.js';
import { synth } from './synth.js';

const mk = (bpm, o = {}) => ({ bpm, beats: new Float64Array(400).map((_, i) => i * 60 / bpm * 44100), downbeat: 1, firstBeat: 1, bodyStart: 33, bodyEnd: 353, lastBeat: 385, ...o });
const bar = (x, t) => (((x - t.downbeat) % 4) + 4) % 4 === 0;

test('auto mixes run through the outro, on bar lines, before the song ends', () => {
  for (const beats of [4, 16, 32, 64, 128]) for (const style of ['smart', 'crossfade', 'filter', 'cut', 'echo', 'fade']) {
    const a = mk(124), b = mk(128, { downbeat: 2, firstBeat: 2, bodyStart: 34 }), p = plan(a, b, { now: 20.3, beats, style });
    assert.ok(bar(p.start, a) && bar(p.enter, b), `${style} ${beats}`);
    assert.ok(p.start + p.beats <= 399 && p.start > 20); assert.ok(p.sync);
  }
  const p = plan(mk(124), mk(128), { beats: 32 }); assert.equal(p.start, 353); assert.equal(p.enter, 1);
});
test('mix now starts on the next bar', () => {
  const a = mk(124); assert.equal(plan(a, mk(126), { now: 42.2, when: 'now' }).start, 45);
  assert.equal(plan(a, mk(126), { now: 42.2, when: 'now', cue: 66 }).enter, 65);
});
test('far-apart tempos are not beat-matched', () => {
  const p = plan(mk(90), mk(124), { style: 'crossfade' }); assert.equal(p.sync, false); assert.equal(p.style, 'echo');
  assert.ok(stretchNeeded(87, 174) < 0.01);
});
test('late press still finishes before the song does', () => {
  const p = plan(mk(124), mk(124), { now: 390, when: 'now', beats: 64 }); assert.ok(p.start + p.beats <= 399);
});
test('next song prefers close tempo and key, and skips played ones', () => {
  const l = [{ id: 'a', bpm: 124, camelot: '8A' }, { id: 'b', bpm: 125, camelot: '9A' }, { id: 'c', bpm: 125, camelot: '3B' }, { id: 'd', bpm: 90, camelot: '8A' }];
  assert.equal(pickNext(l[0], l, ['a']).id, 'b'); assert.equal(pickNext(l[0], l, ['a', 'b']).id, 'c'); assert.equal(keyMatch('12A', '1A'), 0.85);
});
test('beat fixes keep bar one in place', () => {
  const { x } = synth({ bpm: 92, secs: 30, offset: 0.41 }), a = analyse(x, x, 44100), at = a.beats[a.downbeat];
  for (const b of [scaleTempo(a, 2), scaleTempo(a, 0.5), setTempo(a, 92.5)]) {
    assert.ok(Math.min(...b.beats.map((v) => Math.abs(v - at))) < 5);
    assert.ok(Math.abs(b.beats[b.downbeat] - at) < 44100 * 60 / b.bpm * 4.01);
    assert.ok(b.bodyEnd < b.beats.length + 4);
  }
  assert.ok(Math.abs(scaleTempo(a, 2).bpm - 184) < 0.1);
  assert.equal(setBarLine(a, a.beats[6]).downbeat, 2);
});
test('silence and very short audio do not crash analysis', () => {
  for (const n of [44100, 44100 * 10]) { const z = new Float32Array(n); assert.equal(analyse(z, z, 44100).beats, null); }
});
