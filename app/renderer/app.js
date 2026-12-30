import { plan, pickNext, stretchNeeded, keyMatch } from './planner.js';
import { setTempo, scaleTempo, shiftGrid, setBarLine } from './analysis.js';
import { ACTIONS, DEFAULTS as KEY_DEFAULTS, NAMES as KEY_NAMES, RESERVED, readKeys, assign, comboOf, label as keyLabel } from './keys.js';

const api = window.api, SR = 44100, $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); for (const [k, v] of Object.entries(props.attrs || {})) e.setAttribute(k, v); e.append(...kids); return e; };
const COLOR = ['#ff8a2b', '#46b6f0'], NAMES = ['left', 'right'];
const STEMS = [['Vocals', 'vocals'], ['Drums', 'drums'], ['Bass', 'bass'], ['Melody', 'music']];
const ONLY = { vocals: [1, 0, 0, 0], beat: [0, 1, 1, 1], drums: [0, 1, 0, 0] };
const store = { tracks: [], stems: new Set(), settings: {}, model: false, modelBytes: 0 };
const decks = [0, 1].map(() => ({ t: null, a: null, st: null, at: 0, stems: [1, 1, 1, 1], hasStems: false, params: {}, keylock: true, cue: 0, cueSet: false, range: 8, loading: 0, loopBars: 4, cues: [] }));
const busy = new Map(), stemBusy = new Map(), stemFail = new Map(); let queue = [], played = [], state = null, sort = ['added', -1], autoOn = false, pending = null, recPath = null, recStart = 0;

const fmt = (s) => { s = Math.max(0, s || 0); return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`; };
let toastT; const toast = (m) => { const t = $('#toast'); t.textContent = m; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 4500); };
const guard = (f) => async (...a) => { try { return await f(...a); } catch (e) { toast(e.message); } };

// ---------------------------------------------------------------- audio out
const ctx = new AudioContext({ sampleRate: SR, latencyHint: 'interactive' }); let node;
const cmd = (cmd, deck, more = {}, transfer = []) => node.port.postMessage({ cmd, deck, ...more }, transfer);
async function startAudio() {
  await ctx.audioWorklet.addModule('worklet.js');
  node = new AudioWorkletNode(ctx, 'mixer', { numberOfInputs: 0, outputChannelCount: [2] }); node.connect(ctx.destination);
  node.onprocessorerror = () => toast('The audio engine stopped. Restart the app to carry on.');
  node.port.onmessage = ({ data }) => {
    if (data.junk) return; if (data.rec) return void api.recData(data.rec).catch((e) => toast(e.message));
    if (data.recEnd) return void finishRecording();
    state = data; const now = performance.now(); decks.forEach((d, i) => { d.st = data.decks[i]; d.at = now; });
    for (const e of data.events) onEngine(e);
  };
}
const livePos = (d) => d.st ? d.st.pos + d.st.rate * SR * Math.min(0.1, (performance.now() - d.at) / 1000) : 0;

// ---------------------------------------------------------------- analysis
const waiting = new Map(), pool = [0, 1].map(() => { const w = new Worker('analysis-worker.js', { type: 'module' }); w.onmessage = ({ data }) => { const j = waiting.get(data.id); if (!j) return; if (data.progress !== undefined) return j.progress(data.progress); waiting.delete(data.id); data.error ? j.reject(new Error(data.error)) : j.resolve(data); }; return w; }); let turn = 0;
async function decode(id) {
  const b = await api.audio(id); const buf = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); let a;
  try { a = await new OfflineAudioContext(2, 1, SR).decodeAudioData(buf); } catch { throw new Error('This file could not be read as audio.'); }
  if (a.length < SR) throw new Error('This file is shorter than a second.');
  const L = a.getChannelData(0).slice(); return { L, R: a.numberOfChannels > 1 ? a.getChannelData(1).slice() : L.slice() };
}
const pack = (a) => ({ ...a, v: 1, beats: a.beats && [...a.beats].map((v) => +v.toFixed(2)), onsets: [...(a.onsets || [])].map(Math.round), wave: btoa(Array.from(a.wave, (c) => String.fromCharCode(c)).join('')) });
const unpack = (a) => ({ ...a, beats: a.beats && Float64Array.from(a.beats), onsets: Float64Array.from(a.onsets), wave: Uint8Array.from(atob(a.wave), (c) => c.charCodeAt(0)) });
const metaOf = (a) => ({ bpm: a.bpm, camelot: a.key?.camelot || '', key: a.key?.name || '', duration: a.duration, steady: a.steady, error: null });
async function save(id, a) { const m = metaOf(a), t = store.tracks.find((x) => x.id === id); if (t) Object.assign(t, m); await api.saveAnalysis(id, pack(a), m); }
const jobs = [], inflight = new Map(); let running = 0;
function analyseTrack(id, first) {   // two at a time; a track being loaded jumps the queue
  if (inflight.has(id)) { const i = jobs.findIndex((j) => j.id === id); if (first && i > 0) jobs.unshift(...jobs.splice(i, 1)); return inflight.get(id); }
  const p = new Promise((resolve, reject) => { const j = { id, resolve, reject }; first ? jobs.unshift(j) : jobs.push(j); }); inflight.set(id, p); p.catch(() => {}); busy.set(id, 0); pump(); return p;
}
function pump() {
  while (running < 2 && jobs.length) {
    const j = jobs.shift(); running++;
    (async () => {
      const { L, R } = await decode(j.id);
      const r = await new Promise((resolve, reject) => { waiting.set(j.id, { resolve, reject, progress: (p) => { busy.set(j.id, p); showBusy(j.id); } }); pool[turn++ % 2].postMessage({ id: j.id, L, R, sr: SR }, [L.buffer, R.buffer]); });
      await save(j.id, r.result); return { a: r.result, L: r.L, R: r.R };
    })().then(j.resolve, async (e) => { const t = store.tracks.find((x) => x.id === j.id); if (t) { t.error = e.message; await api.meta(j.id, { error: e.message }).catch(() => {}); } j.reject(e); })
      .finally(() => { running--; busy.delete(j.id); inflight.delete(j.id); renderRows(); pump(); if (!busy.size) autoStems(); });
  }
  showBusy();
}
function showBusy(id) {
  const n = stemBusy.size; $('#busy').textContent = [busy.size ? `Analysing ${busy.size} ${busy.size === 1 ? 'song' : 'songs'}` : '', stemPaused || (n ? `Splitting stems, ${n} ${n === 1 ? 'song' : 'songs'} to go` : '')].filter(Boolean).join('. ');
  if (id) { const c = $(`tr[data-id="${id}"] .bpmcell`); if (c) c.textContent = `${Math.round((busy.get(id) || 0) * 100)}%`; } }

// ------------------------------------------------------------------- decks
async function load(i, id, { quiet } = {}) {
  if (!quiet) select(i);
  const d = decks[i], t = store.tracks.find((x) => x.id === id); if (!t) return false;
  if (d.st?.playing && !quiet && state?.master === i && decks[1 - i].st?.playing === false) { toast(`The ${NAMES[i]} deck is playing. Pause it first, or load the other deck.`); return false; }
  const token = ++d.loading; ui[i].title.textContent = 'Loading ' + t.title;
  try {
    let audio, a = await api.analysis(id);
    if (a && !inflight.has(id)) { a = unpack(a); audio = await decode(id); } else { const r = await analyseTrack(id, true); a = r.a; audio = { L: r.L, R: r.R }; if (!audio.L.length) audio = await decode(id); }
    if (token !== d.loading) return false;
    const bar = a.beats ? Math.max(0, a.beats[a.firstBeat] || 0) : 0;
    Object.assign(d, { t, a, hasStems: false, cue: bar, cueSet: false, picked: !quiet, cues: (t.cues ??= []), stemInput: null, stems: [1, 1, 1, 1] });
    const p = d.params; p.trim = a.gain; cmd('param', i, { name: 'trim', value: a.gain * (p.gain ?? 1) }); cmd('stemGains', i, { value: d.stems });
    cmd('load', i, { track: { L: audio.L, R: audio.R, beats: a.beats, downbeat: a.downbeat, onsets: a.onsets, pos: bar } }, [audio.L.buffer, audio.R.buffer]);
    cmd('speed', i, { value: 1 }); ui[i].tempo.value = 0; drawOverview(i); renderDeck(i); renderRows();
    loadStems(i, token); return true;
  } catch (e) { if (token === d.loading) { toast(`${t.title}: ${e.message}`); renderDeck(i); } renderRows(); return false; }
}
async function loadStems(i, token) {
  const d = decks[i], id = d.t.id;
  try {
    if (!store.stems.has(id)) { if (!store.model) return; await makeStems(id, true); }
    const s = await api.stems(id); if (!s || token !== d.loading) return;
    const b = s.data.buffer.slice(s.data.byteOffset, s.data.byteOffset + s.data.byteLength), n = s.length, at = (k) => new Int16Array(b, k * n * 2, n);
    cmd('stems', i, { stems: { vocals: [at(0), at(1)], drums: [at(2), at(3)], bass: [at(4), at(5)], scale: s.scale } }, [b]);
    d.hasStems = true; renderDeck(i);
  } catch (e) { stemFail.set(id, e.message); renderDeck(i); }
}
// Stems are made one song at a time. A song on a deck goes to the front of the line.
const stemLine = []; let stemRunning = false, stemPaused = '';
function makeStems(id, first) {
  if (store.stems.has(id)) return Promise.resolve();
  let j = stemBusy.get(id);
  if (j) { const k = stemLine.indexOf(j); if (first && k > 0) stemLine.unshift(...stemLine.splice(k, 1)); if (first) { j.wanted = true; pumpStems(); } return j.p; }
  j = { id, v: 0, begun: 0, wanted: !!first }; j.p = new Promise((resolve, reject) => { j.resolve = resolve; j.reject = reject; }); j.p.catch(() => {});
  stemBusy.set(id, j); stemFail.delete(id); first ? stemLine.unshift(j) : stemLine.push(j); stemsChanged(id); pumpStems(); return j.p;
}
const stemsChanged = (id) => { renderRows(); showBusy(); decks.forEach((d, i) => d.t?.id === id && renderDeck(i)); };
async function pumpStems() {
  if (stemRunning || !stemLine.length || !store.model) return; stemRunning = true;
  const j = stemLine[0]; let started = false;
  try {
    const { free } = await api.stemSpace(); stemPaused = free < 5e9 && !j.wanted ? 'Stem splitting is paused: less than 5 GB free' : ''; // never fill the disk unasked
    if (stemPaused) { showBusy(); setTimeout(pumpStems, 60000); return; }
    const at = stemLine.indexOf(j); if (at < 0) return; stemLine.splice(at, 1); started = true; showBusy();
    const { L, R } = await decode(j.id); await api.separate(j.id, L, R); store.stems.add(j.id); j.resolve();
  } catch (e) { const k = stemLine.indexOf(j); if (k >= 0) stemLine.splice(k, 1); stemFail.set(j.id, e.message); j.reject(e); started = true; }
  finally { stemRunning = false; if (started) { stemBusy.delete(j.id); stemsChanged(j.id); } if (started || !stemPaused) pumpStems(); }
}
const sizeText = (b) => b < 1e9 ? `${Math.max(1, Math.round(b / 1e6))} MB` : `${(b / 1e9).toFixed(b < 1e10 ? 1 : 0)} GB`;
function askBar(message, yes, no, onYes, onNo) { $('#stemtext').textContent = message; $('#stemget').textContent = yes; $('#stemno').textContent = no; $('#stemget').disabled = false; $('#stemget').onclick = onYes; $('#stemno').onclick = () => { $('#stembar').hidden = true; onNo?.(); }; $('#stembar').hidden = false; }
const hideBar = () => { $('#stembar').hidden = true; };
async function getModel() {
  $('#stemget').disabled = true;
  try { await api.model(); store.model = true; hideBar(); decks.forEach((d, i) => d.t && !d.hasStems && loadStems(i, d.loading)); pumpStems(); autoStems(); }
  catch (e) { askBar(e.message, 'Try again', 'Not now', getModel); }
}
// Splits everything in the library that has no stems yet, asking first when that is a lot.
function autoStems() {
  if (store.settings.autoStems === false || !$('#stembar').hidden || busy.size) return;
  const todo = store.tracks.filter((t) => t.duration && !t.error && !t.noStems && !store.stems.has(t.id) && !stemBusy.has(t.id) && !stemFail.has(t.id)); if (!todo.length) return;
  if (!store.model) { if (!store.settings.stemsLater) askBar(`To split songs into stems as you add them, the app needs a one-time download (${Math.round(store.modelBytes / 1e6)} MB).`, 'Download', 'Not now', getModel, () => saveSettings({ stemsLater: true })); return; }
  const secs = todo.reduce((s, t) => s + t.duration, 0), bytes = secs * SR * 12, go = () => { hideBar(); todo.forEach((t) => makeStems(t.id)); };
  if (bytes < 5e9) return go();
  const mins = secs * 0.35 / 60;
  askBar(`Splitting ${todo.length} songs into stems needs about ${sizeText(bytes)} of disk space and ${mins < 90 ? Math.round(mins) + ' minutes' : Math.round(mins / 60) + ' hours'} in the background.`, 'Split them all', 'Only when I load them', go, () => todo.forEach((t) => { t.noStems = true; api.meta(t.id, { noStems: true }).catch(() => {}); }));
}
const saveSettings = (v) => { Object.assign(store.settings, v); api.settings(v).catch((e) => toast(e.message)); };
const wantModel = () => askBar(`Splitting songs into stems needs a one-time download (${Math.round(store.modelBytes / 1e6)} MB). It then runs on this computer.`, 'Download', 'Not now', getModel);
function wantStems(i) {              // returns true when the pads can act now
  const d = decks[i]; if (!d.t) return false; if (d.hasStems) return true;
  if (!store.model) wantModel();
  else if (!stemBusy.has(d.t.id)) loadStems(i, d.loading);
  return true;                       // remember the choice; it takes effect once stems are ready
}
const setStems = (i, v) => { decks[i].stems = v; cmd('stemGains', i, { value: v }); renderDeck(i); };

function play(i, on) {
  const d = decks[i]; if (!d.t) return toast(`Load a song on the ${NAMES[i]} deck first.`); ctx.resume();
  on ??= !d.st?.playing; if (on && !played.includes(d.t.id)) played.push(d.t.id);
  if (on && !decks[1 - i].st?.playing && !state?.tr) { const x = i ? 1 : -1; if (Math.abs(state.xfader - x) > 1.5) setX(x); }
  cmd('play', i, { on });
}
function seek(i, pos, free) { const d = decks[i]; if (!d.t) return; cmd('seek', i, { pos, free }); }
function beatJump(i, n) { const d = decks[i]; if (!d.a?.beats) return seek(i, livePos(d) + n * SR / 2); const b = d.a.beats, p = livePos(d); let k = lower(b, p); const f = p - b[k]; seek(i, (b[Math.max(0, Math.min(b.length - 1, k + n))]) + f); }
const lower = (b, p) => { let lo = 0, hi = b.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (b[m] <= p) lo = m; else hi = m - 1; } return lo; };
const beatOf = (d) => { const b = d.a.beats, p = livePos(d), k = Math.min(b.length - 2, lower(b, p)); return k + (p - b[k]) / (b[k + 1] - b[k]); };
const snap = (d, p) => { const b = d.a?.beats; if (!b) return p; const k = lower(b, p); return k + 1 < b.length && b[k + 1] - p < p - b[k] ? b[k + 1] : b[k]; };
function setGrid(i, a) { // the song may be on both decks, and both need the same beats
  const id = decks[i].t.id; save(id, a).catch((e) => toast(e.message));
  decks.forEach((d, k) => { if (d.t?.id === id) { d.a = a; cmd('grid', k, { beats: a.beats, downbeat: a.downbeat }); renderDeck(k); } }); renderRows();
}

// ------------------------------------------------------------------ mixing
function playingDeck() { const p = decks.map((d) => !!d.st?.playing); return p[0] && p[1] ? state.master : p[0] ? 0 : p[1] ? 1 : -1; }
function mixInto(from, when) {
  const to = 1 - from, A = decks[from], B = decks[to];
  const p = plan(A.a, B.a, { now: A.a.beats ? beatOf(A) : 0, when, beats: +$('#bars').value * 4, style: $('#style').value, stems: A.hasStems && B.hasStems, cue: B.cueSet && B.a.beats ? lower(B.a.beats, B.cue + 200) : null });
  if (!A.a.beats || !B.a.beats) { p.start = undefined; }
  setParam(to, 'fader', 1); if (B.stems.some((v) => !v) && p.style === 'stems') setStems(to, [1, 1, 1, 1]);
  cmd('transition', undefined, { t: { from, to, ...p, toSpeed: 1, now: when === 'now' } }); pending = { from, to, ...p }; if (!played.includes(B.t.id)) played.push(B.t.id);
  const label = $(`#style option[value="${p.style}"]`)?.textContent || p.style;
  pending.label = p.sync ? label : `${label}, tempos too far apart to beat-match`; if (!A.a.beats || !B.a.beats) pending.label = `${label}, no steady beat found`;
}
const mixNow = guard(async () => {
  if (state?.tr) { cmd('cancel'); return; }
  const from = playingDeck(); if (from < 0) return toast('Press play on a deck first, then mix into the other one.');
  if (!decks[1 - from].t) { const n = nextTrack(from); if (!n) return toast('Load a song on the other deck first.'); if (!await load(1 - from, n.id, { quiet: true })) return; }
  mixInto(from, 'now');
});
function nextTrack(from) { while (queue.length) { const id = queue.shift(); renderQueue(); const t = store.tracks.find((x) => x.id === id); if (t && !t.error) return t; } return pickNext(decks[from].t, store.tracks, played); }
let autoBusy = false;
async function autoTick() {          // keeps the next song loaded and scheduled
  if (!autoOn || autoBusy || !state || state.tr || pending) return; autoBusy = true;
  try {
    let from = playingDeck();
    if (from < 0) { const i = decks[0].t ? 0 : decks[1].t ? 1 : -1; if (i >= 0 && !decks[i].st?.ended) { play(i, true); } else { const id = queue.shift() ?? (store.tracks.find((t) => t.bpm) || {}).id; renderQueue(); if (!id) { setAuto(false); return toast('Add some songs to the library first.'); } if (await load(0, id, { quiet: true })) play(0, true); } return; }
    const to = 1 - from, B = decks[to];
    if (B.st?.playing) return;
    // A song you put on the deck yourself always stays, even one that has already played.
    if (!B.t || !B.picked && (played.includes(B.t.id) || queue.length && autoOn !== B.t.id && !B.cueSet)) { const n = nextTrack(from); if (!n) return; if (!await load(to, n.id, { quiet: true })) { played.push(n.id); return; } autoOn = n.id; }
    if (autoOn && playingDeck() === from && !state.tr) mixInto(from, 'auto');
  } finally { autoBusy = false; }
}
function setAuto(on) { autoOn = on; $('#auto').setAttribute('aria-pressed', String(!!on)); if (!on && pending && !(state?.tr?.p >= 0)) { cmd('cancel'); pending = null; } if (on) { ctx.resume(); autoTick(); } }
function onEngine(e) {
  if (e.type === 'finished') { pending = null; decks.forEach((d) => { d.picked = false; }); const d = decks[e.from]; if (d.t) { seek(e.from, d.cue, true); } ui[0].tempo.value = 0; ui[1].tempo.value = 0; $('#xfader').value = e.to ? 1 : -1; }
  if (e.type === 'cancelled') pending = null;
}
function setX(v) { $('#xfader').value = v; cmd('xfader', undefined, { value: +v }); }

// ----------------------------------------------------------------- controls
const knobs = [];
function knob(host, { label, min, max, value, on, fmt: f = (v) => v.toFixed(2), center = false }) {
  host.classList.add('knob'); host.tabIndex = 0; host.setAttribute('role', 'slider'); host.setAttribute('aria-label', label); host.setAttribute('aria-valuemin', min); host.setAttribute('aria-valuemax', max);
  host.innerHTML = '<svg viewBox="0 0 40 38" aria-hidden="true"><path class="back"/><path class="arc"/><circle class="dial" cx="20" cy="20" r="11.5"/><line class="tick"/></svg><span></span>'; $('span', host).textContent = label;
  host.title = `${label}: drag up or down, double-click to reset`;
  const pt = (t, r) => { const a = (-135 + 270 * t) * Math.PI / 180; return [20 + r * Math.sin(a), 20 - r * Math.cos(a)]; };
  const arc = (a, b) => { if (b < a) [a, b] = [b, a]; const [x, y] = pt(a, 16), [u, v] = pt(b, 16); return b - a < 0.005 ? '' : `M${x} ${y}A16 16 0 ${b - a > 0.667 ? 1 : 0} 1 ${u} ${v}`; };
  $('.back', host).setAttribute('d', arc(0, 1));
  const k = { value, shown: null, draw(v) { if (Math.abs(v - k.shown) < 0.002 && k.shown !== null) return; k.shown = v; const t = (v - min) / (max - min); $('.arc', host).setAttribute('d', arc(center ? 0.5 : 0, t)); const [x, y] = pt(t, 5), [u, w] = pt(t, 10.5), l = $('.tick', host); l.setAttribute('x1', x); l.setAttribute('y1', y); l.setAttribute('x2', u); l.setAttribute('y2', w); host.setAttribute('aria-valuenow', v.toFixed(2)); host.setAttribute('aria-valuetext', f(v)); },
    set(v, quiet) { v = Math.max(min, Math.min(max, v)); if (center && Math.abs(v - (min + max) / 2) < (max - min) * 0.015) v = (min + max) / 2; k.value = v; k.draw(v); if (!quiet) on(v); } };
  let y0, raw; host.onpointerdown = (e) => { host.setPointerCapture(e.pointerId); y0 = e.clientY; raw = k.value; };
  host.onpointermove = (e) => { if (!host.hasPointerCapture(e.pointerId)) return; raw = Math.max(min, Math.min(max, raw + (y0 - e.clientY) / (e.shiftKey ? 600 : 150) * (max - min))); y0 = e.clientY; k.set(raw); };
  host.ondblclick = () => k.set(value); host.onwheel = (e) => { e.preventDefault(); k.set(k.value - Math.sign(e.deltaY) * (max - min) / 40); };
  host.onkeydown = (e) => { const s = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[e.key]; if (s) { e.preventDefault(); e.stopPropagation(); k.set(k.value + s * (max - min) / 40); } else if (e.key === 'Home') k.set(value); };
  k.draw(value); return k;
}
const eq = (v) => v < 1 ? v * v : 1 + (v - 1) * 1;   // left half cuts to nothing, right half boosts to double
function setParam(i, name, value) { const d = decks[i]; d.params[name] = value; if (name === 'gain') cmd('param', i, { name: 'trim', value: value * (d.params.trim ?? 1) }); else cmd('param', i, { name, value: ['low', 'mid', 'high'].includes(name) ? eq(value) : value }); if (name === 'fader') ui[i].fader.value = value; }

const ui = [0, 1].map((i) => {
  const u = {}, root = $('#deck' + i), btn = (text, cls, title, on) => { const b = el('button', { className: 'btn ' + cls, textContent: text, title }); b.onclick = guard(on); return b; };
  u.title = el('div', { className: 'title' }); u.artist = el('div', { className: 'artist' }); u.bpm = el('div', { className: 'bpm' });
  u.sel = el('span', { className: 'seltag', textContent: 'Selected', title: 'Keyboard shortcuts work on this deck' }); u.bpmBig = el('span'); u.bpmSmall = el('small'); u.bpm.append(u.bpmBig, u.bpmSmall);
  root.append(el('div', { className: 'head' }, u.title, u.bpm, el('div', { className: 'under' }, u.artist, u.sel)));
  u.over = el('canvas', { className: 'overview', title: 'Click to jump' }); u.over.onpointerdown = (e) => { const d = decks[i]; if (d.t) seek(i, snap(d, e.offsetX / u.over.clientWidth * d.a.duration * SR)); }; root.append(u.over);
  u.platter = el('canvas', { className: 'platter', title: 'Drag to scratch or nudge' }); u.echo = btn('Echo out', 'echo', '', () => echoOut(i)); root.append(el('div', { className: 'turn' }, u.platter, u.echo));
  const c = el('div', { className: 'controls' }); root.append(c);
  u.play = btn('Play', 'play', `Play or pause (${i ? 'P' : 'Q'})`, () => play(i));
  u.cue = btn('Cue', '', `Paused: set the cue point here. Playing: go back to it (${i ? 'O' : 'W'})`, () => cue(i));
  u.sync = btn('Sync', '', `Match tempo and beat to the other deck (${i ? 'I' : 'E'})`, () => sync(i));
  u.lock = btn('Key lock', '', 'Keep the pitch when the tempo changes', () => { const d = decks[i]; d.keylock = !d.keylock; cmd('keylock', i, { on: d.keylock }); renderDeck(i); });
  c.append(el('div', { className: 'row' }, u.play, u.cue, u.sync, u.lock));
  u.pads = STEMS.map(([label, key], s) => { const b = el('button', { className: 'pad', textContent: label, title: `${label} on or off` }); b.style.setProperty('--p', `var(--${key})`); b.onclick = () => { if (wantStems(i)) { const v = [...decks[i].stems]; v[s] = v[s] ? 0 : 1; setStems(i, v); } }; return b; });
  c.append(el('div', { className: 'row' }, el('span', { className: 'rowlabel', textContent: 'Stems' }), ...u.pads));
  u.stemNote = el('div', { className: 'stemnote' }); u.stemNote.setAttribute('role', 'status'); u.stemText = el('span'); u.retry = btn('Try again', '', 'Split this song again', () => { stemFail.delete(decks[i].t?.id); wantStems(i); renderDeck(i); });
  u.only = Object.entries({ vocals: 'Vocals', beat: 'Beat', drums: 'Drums' }).map(([k, label]) => { const b = el('button', { className: 'pad only', textContent: label, title: { vocals: 'Just the vocals', beat: 'Everything except the vocals', drums: 'Just the drums' }[k] }); b.dataset.k = k; b.onclick = () => { if (wantStems(i)) setStems(i, same(decks[i].stems, ONLY[k]) ? [1, 1, 1, 1] : [...ONLY[k]]); }; return b; });
  c.append(el('div', { className: 'row' }, el('span', { className: 'rowlabel', textContent: 'Isolate' }), ...u.only));
  u.stemNote.append(u.stemText, u.retry); c.append(u.stemNote);
  u.loop = btn('Loop', 'loop', `Loop from the start of this bar. Press again to carry on (${i ? 'U' : 'R'})`, () => loop(i));
  u.loops = [1, 2, 4, 8].map((n) => { const b = btn(n === 1 ? '1 bar' : `${n} bars`, '', `Loop length: ${n === 1 ? '1 bar' : n + ' bars'}`, () => loopLength(i, n)); b.dataset.bars = n; return b; });
  c.append(el('div', { className: 'row' }, u.loop, ...u.loops));
  u.hot = [0, 1, 2, 3].map((k) => { const b = btn(String(k + 1), '', '', () => hot(i, k)); b.oncontextmenu = (e) => { e.preventDefault(); const d = decks[i]; if (d.t) { d.cues[k] = null; saveCues(i); } }; return b; });
  c.append(el('div', { className: 'row' }, el('span', { className: 'rowlabel', textContent: 'Points' }), ...u.hot, btn('-16', '', 'Back 16 beats', () => beatJump(i, -16)), btn('+16', '', 'Forward 16 beats', () => beatJump(i, 16))));
  u.tempo = el('input', { type: 'range', min: -1, max: 1, step: 0.001, value: 0, title: 'Tempo. Double-click for the original speed' }); u.tempo.setAttribute('aria-label', 'Tempo'); u.tempoText = el('span', { textContent: '0.0%' });
  u.tempo.oninput = () => { const d = decks[i]; cmd('speed', i, { value: 1 + u.tempo.value * d.range / 100 }); }; u.tempo.ondblclick = () => { u.tempo.value = 0; u.tempo.oninput(); };
  u.range = btn('±8', '', 'Tempo range', () => { const d = decks[i]; d.range = { 8: 16, 16: 50, 50: 8 }[d.range]; u.range.textContent = '±' + d.range; }); root.append(el('div', { className: 'tempo' }, u.tempoText, u.tempo, u.range));
  u.bpmIn = el('input', { type: 'text', inputMode: 'decimal' }); u.bpmIn.setAttribute('aria-label', 'Correct the BPM');
  u.bpmIn.onchange = () => { const d = decks[i], v = parseFloat(u.bpmIn.value); if (d.a && v >= 40 && v <= 250) setGrid(i, setTempo(d.a, v, SR)); else renderDeck(i); };
  const g = (t, title, f) => btn(t, '', title, () => { const d = decks[i]; if (d.a?.beats) setGrid(i, f(d.a, d)); });
  u.tap = []; u.grid = el('div', { className: 'gridedit' }, 'Fix beats', u.bpmIn, g('÷2', 'Half the BPM', (a) => scaleTempo(a, 0.5)), g('×2', 'Double the BPM', (a) => scaleTempo(a, 2)),
    btn('Tap', '', 'Tap along to set the BPM', () => tap(i)), g('‹', 'Move the beat grid 5 ms earlier', (a) => shiftGrid(a, -0.005 * SR)), g('›', 'Move the beat grid 5 ms later', (a) => shiftGrid(a, 0.005 * SR)), g('Bar starts here', 'Make the nearest beat the first of the bar', (a, d) => setBarLine(a, livePos(d))), el('span', { className: 'grow' })); u.time = el('span', { className: 'num' }); u.grid.append(u.time); root.append(u.grid);

  const strip = $(`.strip[data-deck="${i}"]`), ks = el('div', { className: 'knobs' }); strip.append(ks); u.k = {};
  const pct = (v) => `${Math.round(v * 100)}%`;
  for (const [name, label, min, max, value, center] of [['gain', 'Gain', 0, 2, 1, true], ['high', 'High', 0, 2, 1, true], ['mid', 'Mid', 0, 2, 1, true], ['low', 'Low', 0, 2, 1, true], ['filter', 'Filter', -1, 1, 0, true]]) { const h = el('div'); ks.append(h); u.k[name] = knob(h, { label, min, max, value, center, fmt: pct, on: (v) => setParam(i, name, v) }); }
  u.fader = el('input', { type: 'range', min: 0, max: 1, step: 0.005, value: 1 }); u.fader.setAttribute('aria-label', `${NAMES[i]} deck volume`); u.fader.oninput = () => setParam(i, 'fader', +u.fader.value); u.meter = el('canvas', { width: 8, height: 120 }); strip.append(el('div', { className: 'fader' }, u.fader, u.meter));
  platterDrag(i, u.platter); return u;
});
// ------------------------------------------------- selected deck and shortcuts
let selected = 0, keys = readKeys();
function select(i) { selected = i; [0, 1].forEach((k) => { for (const e of [$('#deck' + k), $('#wave' + k), $(`.strip[data-deck="${k}"]`)]) e.classList.toggle('selected', k === i); ui[k].sel.hidden = k !== i; $('#deck' + k).setAttribute('aria-current', String(k === i)); }); }
[0, 1].forEach((i) => { for (const e of [$('#deck' + i), $('#wave' + i), $(`.strip[data-deck="${i}"]`)]) e.addEventListener('pointerdown', () => select(i), true); $('#deck' + i).addEventListener('focusin', () => select(i)); });
const isolate = (i, k) => ui[i].only.find((b) => b.dataset.k === k).click(), LOOPS = [1, 2, 4, 8];
const loopStep = (i, by) => loopLength(i, LOOPS[Math.max(0, Math.min(3, LOOPS.indexOf(decks[i].loopBars) + by))]);
const DO = {
  play: (i) => play(i), start: (i) => point(i, 0), echo: (i) => echoOut(i), cue: (i) => cue(i), back: (i) => beatJump(i, -16), forward: (i) => beatJump(i, 16), sync: (i) => sync(i), keylock: (i) => ui[i].lock.click(),
  loop: (i) => loop(i), loopShorter: (i) => loopStep(i, -1), loopLonger: (i) => loopStep(i, 1), vocals: (i) => isolate(i, 'vocals'), beat: (i) => isolate(i, 'beat'), drums: (i) => isolate(i, 'drums'),
  point1: (i) => hot(i, 0), point2: (i) => hot(i, 1), point3: (i) => hot(i, 2), point4: (i) => hot(i, 3),
  switch: (i) => select(1 - i), mix: () => $('#mix').click(), auto: () => $('#auto').click(), record: () => $('#record').click(),
};
for (const i of [0, 1]) { DO['play' + i] = () => play(i); DO['cue' + i] = () => cue(i); DO['sync' + i] = () => sync(i); DO['loop' + i] = () => loop(i); }
let heldButton = null;
document.addEventListener('keydown', (e) => {
  if ($('#settings').open || e.target.matches('input[type=text],input[type=search]')) return;
  const combo = comboOf(e), id = combo && Object.keys(keys).find((k) => keys[k] === combo); if (!id) return;
  if (/^(Arrow|Page|Home|End)/.test(e.code) && e.target.matches('input[type=range],select,[role=slider]')) return; // arrows still move a focused control
  e.preventDefault(); heldButton = e.code; if (e.repeat && !['back', 'forward'].includes(id)) return;
  ctx.resume(); guard(async () => DO[id](selected))();
});
document.addEventListener('keyup', (e) => { if (e.code === heldButton) { e.preventDefault(); heldButton = null; } }); // Space must not also press the focused button
// After a mouse click the keyboard goes back to the shortcuts. Tabbing to a control keeps it.
document.addEventListener('pointerup', () => setTimeout(() => { const a = document.activeElement; if (a?.matches('button,input[type=range],[role=slider]') && !a.closest('dialog')) a.blur(); }));
document.addEventListener('change', (e) => { if (e.target.matches('select')) e.target.blur(); });
document.addEventListener('keydown', (e) => { if (['Enter', 'Escape'].includes(e.key) && e.target.matches('#search,.gridedit input')) e.target.blur(); });
function keyTitles() {               // tooltips always show the current keys
  const hint = (i, a) => [keys[a], keys[a + i]].filter(Boolean).map(keyLabel).join(' or '), put = (b, t, k) => { b.title = k ? `${t} (${k})` : t; };
  [0, 1].forEach((i) => { const u = ui[i]; put(u.play, 'Play or pause', hint(i, 'play')); put(u.cue, 'Paused: set the cue point here. Playing: go back to it', hint(i, 'cue')); put(u.sync, 'Match tempo and beat to the other deck', hint(i, 'sync')); put(u.loop, 'Loop from the start of this bar. Press again to carry on', hint(i, 'loop')); put(u.echo, 'Repeat the last beat and fade it away, then stop. Press again to bring the song back', keys.echo && keyLabel(keys.echo)); put(u.lock, 'Keep the pitch when the tempo changes', keys.keylock && keyLabel(keys.keylock)); });
  put($('#mix'), 'Beat-match the other deck and mix into it', keys.mix && keyLabel(keys.mix));
}
// The settings window
let catching = null;
function setKey(id, combo) {
  const r = assign(keys, id, combo); keys = r.keys; const own = {}; for (const k in keys) if (keys[k] !== KEY_DEFAULTS[k]) own[k] = keys[k];
  saveSettings({ keys: own }); keyTitles(); drawKeys(id); $('#keynote').textContent = r.from ? `${keyLabel(combo)} was used for "${KEY_NAMES[r.from]}", which now has no key.` : '';
}
function drawKeys(focus) {
  $('#keylist').replaceChildren(...ACTIONS.map(([group, list]) => el('section', {}, el('h3', { textContent: group }), ...list.map(([id, name]) => {
    const b = el('button', { className: 'btn key' + (catching === id ? ' catching' : ''), textContent: catching === id ? 'Press a key' : keyLabel(keys[id]) }), x = el('button', { className: 'mini', textContent: 'Clear', disabled: !keys[id] });
    b.dataset.id = id; b.setAttribute('aria-label', `${KEY_NAMES[id]}: ${keyLabel(keys[id])}. Change`); x.setAttribute('aria-label', `Clear the key for ${KEY_NAMES[id]}`); b.onclick = () => { catching = catching === id ? null : id; $('#keynote').textContent = catching ? 'Press the key you want, or Escape to cancel.' : ''; drawKeys(id); }; x.onclick = () => { catching = null; setKey(id, null); };
    return el('div', { className: 'keyrow' }, el('span', { textContent: name }), b, x);
  })))); if (focus) $(`#keylist [data-id="${focus}"]`)?.focus();
}
$('#settings').addEventListener('keydown', (e) => {
  if (!catching) return; e.preventDefault(); e.stopPropagation(); const id = catching;
  if (e.key === 'Escape') { catching = null; $('#keynote').textContent = ''; return drawKeys(id); }
  const combo = comboOf(e); if (!combo) return; if (RESERVED.includes(combo)) { $('#keynote').textContent = `${keyLabel(combo)} is needed to move around the app. Pick another key.`; return; }
  catching = null; setKey(id, combo);
});
$('#settings').addEventListener('keyup', (e) => { if (e.target.matches('.key') && e.code === 'Space') e.preventDefault(); });
$('#openSettings').onclick = guard(async () => { catching = null; $('#keynote').textContent = ''; $('#autoStems').checked = store.settings.autoStems !== false; $('#pointLead').checked = !!store.settings.pointLead; drawKeys(); $('#settings').showModal(); const s = await api.stemSpace(); $('#stemdisk').textContent = `Saved stems use ${sizeText(s.used)}. ${sizeText(s.free)} is free on that drive.`; });
$('#closeSettings').onclick = () => $('#settings').close(); $('#settings').addEventListener('close', () => { catching = null; });
$('#resetKeys').onclick = () => { catching = null; keys = readKeys(); saveSettings({ keys: {} }); keyTitles(); drawKeys(); $('#keynote').textContent = 'All shortcuts are back to the originals.'; };
$('#pointLead').onchange = (e) => saveSettings({ pointLead: e.target.checked });
$('#autoStems').onchange = (e) => {
  const on = e.target.checked; saveSettings({ autoStems: on, stemsLater: false });
  if (on) { for (const t of store.tracks) if (t.noStems) { t.noStems = false; api.meta(t.id, { noStems: false }).catch(() => {}); } $('#settings').close(); autoStems(); }
  else for (const j of stemLine.filter((x) => !x.wanted)) { stemLine.splice(stemLine.indexOf(j), 1); stemBusy.delete(j.id); j.reject(new Error('Automatic splitting was turned off.')); stemsChanged(j.id); }
};
const same = (a, b) => a.every((v, i) => !!v === !!b[i]);
function sync(i) { const d = decks[i], o = decks[1 - i]; if (!d.t || !o.t) return toast('Load a song on both decks to sync them.'); if (!d.a.beats || !o.a.beats) return toast('One of these songs has no clear beat to sync to.'); if (!d.st.sync && stretchNeeded(o.a.bpm, d.a.bpm) > 0.25) toast('These tempos are far apart, so it will sound stretched.'); cmd('sync', i, { on: !d.st.sync }); }
function cue(i) { const d = decks[i]; if (!d.t) return; if (d.st.playing) { cmd('play', i, { on: false }); seek(i, d.cue, true); } else if (Math.abs(livePos(d) - d.cue) > 50) { d.cue = snap(d, livePos(d)); d.cueSet = true; seek(i, d.cue, true); drawOverview(i); toast('Cue point set.'); } }
function loop(i) {                    // whole bars, so it always comes round on the beat
  const d = decks[i]; if (!d.t) return toast(`Load a song on the ${NAMES[i]} deck first.`); if (d.st.loop) return cmd('loop', i, { loop: null });
  if (!d.a.beats) return toast('This song has no clear beat to loop on.');
  const at = beatOf(d) + 0.25; startLoop(i, Math.floor((at - d.a.downbeat) / 4) * 4 + d.a.downbeat); // just before a bar counts as that bar
}
function startLoop(i, from) {
  const d = decks[i], b = d.a.beats, n = d.loopBars * 4; if (from < 0) from += 4;
  if (from + n >= b.length) from -= 4 * Math.ceil((from + n - b.length + 1) / 4); if (from < 0) return toast('This song is too short for that loop.');
  d.loopFrom = from; cmd('loop', i, { loop: { start: b[from], end: b[from + n], beats: n } });
}
function loopLength(i, n) { const d = decks[i]; d.loopBars = n; if (d.st?.loop && d.t) startLoop(i, d.loopFrom); }
function hot(i, k) { const d = decks[i]; if (!d.t) return; if (d.cues[k] == null) { d.cues[k] = snap(d, livePos(d)); saveCues(i); } else point(i, d.cues[k], !!store.settings.pointLead); }
function point(i, pos, lead = false) { if (decks[i].t) cmd('point', i, { pos, lead }); }
function echoOut(i) {                 // press again while it rings to bring the song back
  const d = decks[i], o = decks[1 - i]; if (!d.t) return toast(`Load a song on the ${NAMES[i]} deck first.`); if (d.st.out) return cmd('echoOut', i, { on: false });
  if (!d.st.playing) return toast('Echo out works while the song is playing.'); cmd('echoOut', i, { on: true });
  if (autoOn) { d.picked = false; if (o.t && !o.st.playing) { if (state.tr) { cmd('cancel'); pending = null; } play(1 - i, true); setX(i ? -1 : 1); } } // Auto-mix goes straight to the next song
}
function saveCues(i) { const d = decks[i]; api.meta(d.t.id, { cues: d.cues }).catch((e) => toast(e.message)); decks.forEach((o, k) => { if (o.t?.id === d.t.id) { drawOverview(k); renderDeck(k); } }); }
function tap(i) { const u = ui[i], d = decks[i], n = performance.now(); if (!d.a) return; if (u.tap.length && n - u.tap.at(-1) > 2000) u.tap = []; u.tap.push(n); if (u.tap.length > 12) u.tap.shift(); if (u.tap.length >= 5) { const v = 60000 * (u.tap.length - 1) / (u.tap.at(-1) - u.tap[0]); u.bpmIn.value = v.toFixed(1); clearTimeout(u.tapT); u.tapT = setTimeout(() => { if (v >= 40 && v <= 250) setGrid(i, setTempo(d.a, Math.round(v * 10) / 10, SR)); u.tap = []; }, 1500); } }
function platterDrag(i, c) {
  let last = null, target = 0; const ang = (e) => { const r = c.getBoundingClientRect(); return Math.atan2(e.clientY - r.top - r.height / 2, e.clientX - r.left - r.width / 2); };
  c.onpointerdown = (e) => { const d = decks[i]; if (!d.t) return; ctx.resume(); c.setPointerCapture(e.pointerId); last = ang(e); target = livePos(d); cmd('scratch', i, { target }); };
  c.onpointermove = (e) => { if (last === null) return; const a = ang(e); let da = a - last; if (da > Math.PI) da -= 2 * Math.PI; if (da < -Math.PI) da += 2 * Math.PI; last = a; target = Math.max(0, target + da / (2 * Math.PI) * 1.8 * SR); cmd('scratch', i, { target }); };
  c.onpointerup = c.onpointercancel = () => { if (last === null) return; last = null; cmd('scratch', i, { target: null }); };
}
[0, 1].forEach((i) => { const c = $('#wave' + i); let x0 = null, p0 = 0; c.onpointerdown = (e) => { const d = decks[i]; if (!d.t) return; c.setPointerCapture(e.pointerId); x0 = e.clientX; p0 = livePos(d); cmd('scratch', i, { target: p0 }); }; c.onpointermove = (e) => { if (x0 !== null) cmd('scratch', i, { target: Math.max(0, p0 - (e.clientX - x0) / PX * SR) }); }; c.onpointerup = c.onpointercancel = () => { if (x0 !== null) { x0 = null; cmd('scratch', i, { target: null }); } }; });

// ----------------------------------------------------------------- drawing
const PX = 110; let dpr = 1;         // waveform pixels per second of heard time
const size = (c) => { const w = Math.round(c.clientWidth * dpr), h = Math.round(c.clientHeight * dpr); if (c.width !== w || c.height !== h) { c.width = w; c.height = h; } return c.getContext('2d'); };
function drawWave(i) {
  const c = $('#wave' + i), g = size(c), d = decks[i], W = c.width, H = c.height; g.fillStyle = '#0a0b0c'; g.fillRect(0, 0, W, H); const mid = H / 2, x0 = Math.round(W / 2);
  if (!d.t) { g.fillStyle = '#6d7072'; g.font = `${13 * dpr}px Bahnschrift, "Segoe UI", sans-serif`; g.textAlign = 'center'; g.fillText(`${i ? 'Right' : 'Left'} deck: load a song from the library`, x0, mid + 4 * dpr); return; }
  const pos = livePos(d) / SR, sp = Math.max(0.25, d.st?.speed || 1), w = d.a.wave, wr = d.a.waveRate, secPx = PX * dpr / sp, n = w.length / 3;
  if (d.a.beats) { const b = d.a.beats; let k = Math.max(0, lower(b, (pos - x0 / secPx) * SR)); for (; k < b.length; k++) { const x = x0 + (b[k] / SR - pos) * secPx; if (x > W) break; const one = (k - d.a.downbeat) % 4 === 0; g.fillStyle = one ? '#8a8d8f' : '#3a3d40'; g.fillRect(Math.round(x), 0, one ? 2 * dpr : dpr, H); } }
  const layers = [[0, COLOR[i], 1], [1, i ? '#9fdcf7' : '#ffc48f', 0.8], [2, '#ffffff', 0.55]], dim = [d.stems[1] || d.stems[2] ? 1 : 0.25, d.stems[0] || d.stems[3] ? 1 : 0.25, 1];
  const step = 2 * dpr | 0 || 1;
  for (const [o, col, s] of layers) { g.fillStyle = col; g.globalAlpha = d.hasStems ? dim[o] : 1; g.beginPath();
    for (let x = 0; x < W; x += step) { const a = Math.floor((pos + (x - x0) / secPx) * wr), z = Math.max(a + 1, Math.floor((pos + (x + step - x0) / secPx) * wr)); let v = 0; for (let q = Math.max(0, a); q < z && q < n; q++) v = Math.max(v, w[q * 3 + o]); if (v) { const h = v / 255 * mid * 0.94 * s; g.rect(x, mid - h, step, h * 2); } } g.fill(); }
  g.globalAlpha = 1; const mark = (p, col) => { const x = x0 + (p / SR - pos) * secPx; if (x > -20 && x < W) { g.fillStyle = col; g.fillRect(x, 0, 2 * dpr, H); g.beginPath(); g.moveTo(x, 0); g.lineTo(x + 9 * dpr, 0); g.lineTo(x, 9 * dpr); g.fill(); } };
  mark(d.cue, '#fff'); d.cues.forEach((p) => p != null && mark(p, '#5fd894')); const l = d.st?.loop; if (l) { g.fillStyle = '#5fd89433'; const a = x0 + (l.start / SR - pos) * secPx; g.fillRect(a, 0, (l.end - l.start) / SR * secPx, H); }
  if (pending && pending.start !== undefined && d.a.beats) { const from = pending.from === i, b = from ? pending.start : pending.enter, p = d.a.beats[Math.min(d.a.beats.length - 1, Math.max(0, Math.round(b)))]; if (p !== undefined && !(state?.tr?.p >= 0 && !from)) mark(p, '#ff6b5e'); }
  g.fillStyle = '#fff'; g.fillRect(x0 - dpr, 0, 2 * dpr, H);
}
function drawOverview(i) {
  const c = ui[i].over, d = decks[i], g0 = size(c), W = c.width, H = c.height; g0.clearRect(0, 0, W, H); d.look = ''; if (!d.a || !W) return; const off = new OffscreenCanvas(W, H), g = off.getContext('2d'); const w = d.a.wave, n = w.length / 3;
  for (let x = 0; x < W; x++) { const a = Math.floor(x / W * n), z = Math.max(a + 1, Math.floor((x + 1) / W * n)); let v = 0, l = 0; for (let q = a; q < z; q++) { v += Math.max(w[q * 3], w[q * 3 + 1], w[q * 3 + 2]); l += w[q * 3]; } v /= z - a; l /= z - a; g.fillStyle = '#5b5f62'; g.fillRect(x, H - v / 255 * H, 1, v / 255 * H); g.fillStyle = COLOR[i]; g.fillRect(x, H - l / 255 * H * 0.9, 1, l / 255 * H * 0.9); }
  const len = d.a.duration * SR; d.cues.forEach((p) => { if (p != null) { g.fillStyle = '#5fd894'; g.fillRect(p / len * W, 0, 2 * dpr, H); } }); g.fillStyle = '#fff'; g.fillRect(d.cue / len * W, 0, 2 * dpr, H * 0.4);
  d.overImg = off;
}
function drawHead(i) { const d = decks[i], c = ui[i].over; if (!d.overImg) return; if (c.width !== Math.round(c.clientWidth * dpr)) return drawOverview(i); const g = c.getContext('2d'); g.clearRect(0, 0, c.width, c.height); g.drawImage(d.overImg, 0, 0); const x = livePos(d) / (d.a.duration * SR) * c.width; g.fillStyle = '#0a0b0caa'; g.fillRect(0, 0, x, c.height); g.fillStyle = '#fff'; g.fillRect(x - dpr, 0, 2 * dpr, c.height); }
function drawPlatter(i) {
  const c = ui[i].platter, g = size(c), S = c.width, r = S / 2, d = decks[i], turnA = d.t ? livePos(d) / SR / 1.8 * 2 * Math.PI : 0; g.clearRect(0, 0, S, S); g.save(); g.translate(r, r);
  g.fillStyle = '#08090a'; g.beginPath(); g.arc(0, 0, r - 1, 0, 7); g.fill(); g.strokeStyle = '#1d2022'; g.lineWidth = dpr; for (let q = r * 0.46; q < r - 5 * dpr; q += 4.5 * dpr) { g.beginPath(); g.arc(0, 0, q, 0, 7); g.stroke(); }
  if (d.a) { g.strokeStyle = COLOR[i]; g.lineWidth = 3 * dpr; g.beginPath(); g.arc(0, 0, r - 2.5 * dpr, -Math.PI / 2, -Math.PI / 2 + 2 * Math.PI * Math.min(1, livePos(d) / (d.a.duration * SR))); g.stroke(); }
  g.rotate(turnA); g.fillStyle = d.t ? COLOR[i] : '#2d3033'; g.beginPath(); g.arc(0, 0, r * 0.4, 0, 7); g.fill(); g.fillStyle = '#eceae4'; g.fillRect(-1.5 * dpr, -r + 7 * dpr, 3 * dpr, r * 0.5); g.fillStyle = '#121314'; g.fillRect(-1.5 * dpr, -r * 0.36, 3 * dpr, r * 0.2); g.beginPath(); g.arc(0, 0, 3.5 * dpr, 0, 7); g.fill(); g.restore();
}
const meter = (c, v) => { const g = c.getContext('2d'), h = c.height, n = 16; g.clearRect(0, 0, c.width, h); const lit = v > 0 ? Math.max(0, Math.min(n, Math.round((20 * Math.log10(v) + 42) / 42 * n))) : 0; for (let k = 0; k < n; k++) { g.fillStyle = k < lit ? k > 13 ? '#ff6b5e' : k > 10 ? '#f5cf5b' : '#5fd894' : '#0c0d0e'; g.fillRect(0, h - (k + 1) * h / n + 1, c.width, h / n - 2); } };
const press = (b, on) => { const v = String(!!on); if (b.getAttribute('aria-pressed') !== v) b.setAttribute('aria-pressed', v); };
const text = (e, v) => { if (e.textContent !== v) e.textContent = v; };
function frame() {
  dpr = window.devicePixelRatio || 1;
  if (state) {
    const tr = state.tr;
    decks.forEach((d, i) => {
      const u = ui[i], s = d.st;
      // Nothing moving means nothing to redraw, so a paused app stays quiet.
      const look = [d.t?.id, s.playing || s.rate ? performance.now() : Math.round(s.pos), s.speed.toFixed(4), d.cue, d.cues.join(), s.loop?.start, s.loop?.end, d.hasStems, d.stems.join(), pending?.start, pending?.enter, pending?.from, tr?.p >= 0, d.a?.downbeat, d.a?.beats?.length, d.a?.beats?.[0], ui[i].over.clientWidth, innerHeight, dpr].join('|');
      if (look !== d.look) { d.look = look; drawWave(i); drawPlatter(i); drawHead(i); } meter(u.meter, s.level * (s.now.fader ?? 1));
      text(u.play, s.playing ? 'Pause' : 'Play'); press(u.play, s.playing); press(u.sync, s.sync); if (d.t) { text(u.bpmBig, d.a.beats ? (s.bpm || d.a.bpm).toFixed(1) : 'No beat'); const p = livePos(d) / SR / s.speed; text(u.time, `${fmt(p)} / -${fmt(d.a.duration / s.speed - p)}`); }
      const pc = (s.speed - 1) * 100; text(u.tempoText, `${pc >= 0 ? '+' : ''}${pc.toFixed(1)}%`); if (s.sync || tr || Math.abs(pc) < 0.001) { if (document.activeElement !== u.tempo || s.sync) u.tempo.value = pc / d.range; }
      press(u.loop, s.loop); press(u.echo, s.out); u.loops.forEach((b) => press(b, d.loopBars === +b.dataset.bars));
      const live = s.auto && tr && tr.p >= 0; for (const n of ['low', 'mid', 'high']) u.k[n].draw(live ? uneq(s.now[n]) : u.k[n].value); u.k.filter.draw(live ? s.now.filter : u.k.filter.value); d.live = live;
      u.pads.forEach((b, k) => press(b, live && tr.style === 'stems' ? s.stems[k] > 0.5 : d.stems[k]));
    });
    meter($('#meter'), state.level); const mb = $('#mix'), live = tr && tr.p >= 0; mb.classList.toggle('live', !!tr); mb.style.setProperty('--from', tr ? COLOR[tr.from] : ''); mb.style.setProperty('--p', live ? `${tr.p * 100}%` : '0%'); text(mb, tr ? live ? 'Mixing. Stop' : 'Cancel mix' : 'Mix now'); if (live) $('#xfader').value = (tr.to ? 1 : -1) * (2 * tr.p - 1);
    let note = ''; if (tr && pending) { const A = decks[tr.from]; if (live) note = `${pending.label} to ${decks[tr.to].t.title}`; else if (A.a.beats && A.st.playing) { const b = A.a.beats, k = Math.min(b.length - 1, tr.start), s = (b[k] - livePos(A)) / SR / A.st.speed; note = `${pending.label} in ${fmt(s + 0.99)}`; } } else if (autoOn) note = 'Auto-mix is on'; text($('#mixnote'), note);
    if (recPath) text($('#record'), fmt((performance.now() - recStart) / 1000));
  }
  requestAnimationFrame(frame);
}
const uneq = (g) => g < 1 ? Math.sqrt(Math.max(0, g)) : g;
function renderDeck(i) {
  const d = decks[i], u = ui[i], j = d.t && stemBusy.get(d.t.id); u.title.textContent = d.t ? d.t.title : 'No song loaded'; u.artist.textContent = d.t ? d.t.artist || 'Unknown artist' : 'Drag a song here or use the library'; if (!d.t) u.bpmBig.textContent = '';
  u.bpmSmall.textContent = d.t ? [d.a.key ? `${d.a.key.name} (${d.a.key.camelot})` : '', d.a.beats ? d.a.steady ? 'steady beat' : 'moving beat' : ''].filter(Boolean).join(', ') : ''; u.bpmIn.value = d.a?.beats ? +d.a.bpm.toFixed(2) : ''; press(u.lock, d.keylock);
  for (const b of [...u.pads, ...u.only]) { b.classList.toggle('wait', !!j); b.classList.toggle('idle', !d.hasStems && d.stems.every(Boolean)); b.style.setProperty('--w', `${(j?.v || 0) * 100}%`); } u.only.forEach((b) => press(b, same(d.stems, ONLY[b.dataset.k])));
  stemNote(i);
  u.hot.forEach((b, k) => { const p = d.cues[k]; b.textContent = p != null ? fmt(p / SR) : `${k + 1}`; b.title = p != null ? 'Jump here. Right-click to clear' : 'Save this spot'; });
}

function stemNote(i) {               // always says what the stem buttons are waiting for
  const d = decks[i], u = ui[i], j = d.t && stemBusy.get(d.t.id), fail = d.t && stemFail.get(d.t.id), picked = d.stems.some((v) => !v); let t = '';
  if (!d.t || d.hasStems) t = '';
  else if (j) { const left = j.t0 && j.v > 0 ? (performance.now() - j.t0) / j.v * (1 - j.v) / 1000 : 0; t = !j.begun ? stemLine.includes(j) ? 'Next in line to be split, after the current song' : 'Getting the song ready to split' : j.v > 0 ? `Splitting: ${Math.round(j.v * 100)}%, about ${left < 60 ? Math.max(1, Math.round(left)) + ' s' : Math.ceil(left / 60) + ' min'} left` : 'Getting the splitter ready'; if (picked) t += '. Your choice applies when it finishes'; }
  else if (fail) t = fail; else if (!store.model) t = picked ? 'Needs the stem download first' : '';
  text(u.stemText, t); u.retry.hidden = !fail || !!j || d.hasStems; u.stemNote.hidden = !t;
}

// ----------------------------------------------------------------- library
function renderRows() {
  const q = $('#search').value.trim().toLowerCase(), [k, dir] = sort, master = decks[Math.max(0, playingDeck())], ref = master.t;
  const val = (t) => k === 'stem' ? store.stems.has(t.id) ? 1 : 0 : k === 'camelot' ? t.camelot ? parseInt(t.camelot) + (t.camelot.endsWith('A') ? 0 : 0.5) : 99 : t[k] ?? '';
  const list = store.tracks.filter((t) => !q || `${t.title} ${t.artist} ${t.bpm ? Math.round(t.bpm) : ''} ${t.key || ''} ${t.camelot || ''}`.toLowerCase().includes(q)).sort((a, b) => { const x = val(a), y = val(b); return (typeof x === 'string' || typeof y === 'string' ? String(x).localeCompare(String(y)) : x - y) * dir; });
  const rows = list.map((t) => {
    const tr = el('tr', { draggable: true }); tr.dataset.id = t.id; decks.forEach((d, i) => d.t?.id === t.id && tr.classList.add('on' + i)); if (t.error) tr.classList.add('bad');
    const b = (txt, cls, title, f) => { const x = el('button', { className: 'mini ' + cls, textContent: txt, title }); x.onclick = guard(f); return x; };
    const fits = ref && ref.id !== t.id && t.bpm && ref.bpm, bpm = busy.has(t.id) ? `${Math.round(busy.get(t.id) * 100)}%` : t.bpm ? t.bpm.toFixed(1) : t.error ? '' : 'none', sj = stemBusy.get(t.id);
    tr.append(el('td', {}, b('L', 'l', 'Load on the left deck', () => load(0, t.id)), ' ', b('R', 'r', 'Load on the right deck', () => load(1, t.id))), el('td', { textContent: t.title, title: t.title }), el('td', t.error ? { textContent: t.error, className: 'err', title: t.error } : { textContent: t.artist }),
      el('td', { textContent: bpm, className: 'num bpmcell' + (fits && stretchNeeded(ref.bpm, t.bpm) < 0.06 ? ' fit' : ''), title: fits && stretchNeeded(ref.bpm, t.bpm) < 0.06 ? 'Close in tempo to the playing song' : '' }), el('td', { textContent: t.camelot ? `${t.camelot} ${t.key}` : '', className: fits && keyMatch(ref.camelot, t.camelot) > 0.8 ? 'fit' : '' }), el('td', { textContent: t.duration ? fmt(t.duration) : '', className: 'num' }),
      el('td', { className: 'stemcell' }, sj ? sj.begun ? `${Math.round(sj.v * 100)}%` : 'Waiting' : store.stems.has(t.id) ? 'Ready' : t.duration && !t.error ? b(stemFail.has(t.id) ? 'Try again' : 'Split', '', stemFail.get(t.id) || 'Split this song into stems', () => store.model ? makeStems(t.id, true).catch((e) => toast(e.message)) : wantModel()) : ''), el('td', {}, b('+', '', 'Add to Up next', () => { queue.push(t.id); renderQueue(); }), ' ', b('Remove', '', 'Remove from the library. The file itself stays', () => remove(t.id))));
    tr.ondragstart = (e) => { e.dataTransfer.setData('text/track', t.id); }; tr.ondblclick = (e) => { if (!e.target.closest('button')) load(playingDeck() === 0 ? 1 : 0, t.id); }; return tr;
  });
  $('#rows').replaceChildren(...rows); $('#empty').hidden = store.tracks.length > 0; $('#count').textContent = store.tracks.length ? `${store.tracks.length} ${store.tracks.length === 1 ? 'song' : 'songs'}` : '';
  $$('th[data-sort]').forEach((h) => h.dataset.sort === k ? h.setAttribute('aria-sort', dir > 0 ? 'ascending' : 'descending') : h.removeAttribute('aria-sort'));
}
function renderQueue() { $('#qhint').hidden = queue.length > 0; $('#qlist').replaceChildren(...queue.map((id, n) => { const t = store.tracks.find((x) => x.id === id); const x = el('button', { className: 'mini', textContent: 'Remove' }); x.onclick = () => { queue.splice(n, 1); renderQueue(); }; return el('li', {}, el('span', { textContent: t?.title || '' }), x); })); }
async function remove(id) { if (decks.some((d) => d.t?.id === id)) return toast('This song is loaded on a deck. Load something else there first.'); const j = stemBusy.get(id), k = stemLine.indexOf(j); if (j && k >= 0) { stemLine.splice(k, 1); stemBusy.delete(id); j.reject(new Error('Removed from the library.')); showBusy(); }
  store.tracks = await api.remove([id]); store.stems.delete(id); queue = queue.filter((x) => x !== id); renderQueue(); renderRows(); }
const addPaths = guard(async (p) => { const r = await p; if (!r) return; store.tracks = r.tracks; renderRows(); for (const t of store.tracks) if (r.added.includes(t.id) || (!t.duration && !t.error)) analyseTrack(t.id); renderRows(); if (r.skipped.length) toast(`Skipped ${r.skipped.length} ${r.skipped.length === 1 ? 'file' : 'files'} the app can't read: ${r.skipped.slice(0, 3).join(', ')}`); else if (!r.added.length) toast('Those songs are already in your library.'); });
$('#addFiles').onclick = () => addPaths(api.pick(false)); $('#addFolder').onclick = () => addPaths(api.pick(true)); $('#search').oninput = renderRows;
$$('th[data-sort]').forEach((h) => { h.onclick = () => { const k = h.dataset.sort; sort = [k, sort[0] === k ? -sort[1] : 1]; renderRows(); }; });
document.addEventListener('dragover', (e) => { e.preventDefault(); if (e.dataTransfer.types.includes('Files')) $('#drop').hidden = false; }); document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('#drop').hidden = true; });
document.addEventListener('drop', (e) => { e.preventDefault(); $('#drop').hidden = true; const id = e.dataTransfer.getData('text/track'), over = e.target.closest?.('.deck'); if (id) { if (over) load(+over.dataset.deck, id); else if (e.target.closest?.('#queue')) { queue.push(id); renderQueue(); } } else if (e.dataTransfer.files.length) addPaths(api.add([...e.dataTransfer.files].map(api.pathOf))); });

// ------------------------------------------------------------ mixer wiring
const vol = knob($('#volume'), { label: 'Volume', min: 0, max: 1, value: 0.9, fmt: (v) => `${Math.round(v * 100)}%`, on: (v) => { cmd('volume', undefined, { value: v }); api.settings({ volume: v }); } });
$('#xfader').oninput = (e) => { if (state?.tr?.p >= 0) cmd('cancel'); cmd('xfader', undefined, { value: +e.target.value }); }; $('#mix').onclick = () => { ctx.resume(); mixNow(); }; $('#auto').onclick = () => setAuto(!autoOn);
for (const id of ['style', 'bars']) $('#' + id).onchange = (e) => api.settings({ [id]: e.target.value });
$('#record').onclick = guard(async () => { if (recPath) { cmd('record', undefined, { on: false }); return; } recPath = await api.recStart(); recStart = performance.now(); cmd('record', undefined, { on: true }); $('#record').classList.add('on'); });
const finishRecording = guard(async () => { const p = await api.recStop(); recPath = null; $('#record').classList.remove('on'); $('#record').textContent = 'Record'; if (p) { toast('Saved to ' + p); api.reveal(p); } });
api.onStems((m) => { if (m.type === 'download') $('#stemtext').textContent = `Downloading the stem model: ${Math.round(m.value * 100)}%`; if (m.type === 'begin') { const j = stemBusy.get(m.id); if (j) j.begun = performance.now(); } if (m.type === 'progress') { const j = stemBusy.get(m.id); if (j) { if (m.value === 0) j.t0 = performance.now(); j.v = m.value; const c = $(`tr[data-id="${m.id}"] .stemcell`); if (c) c.textContent = `${Math.round(m.value * 100)}%`; decks.forEach((d, i) => d.t?.id === m.id && renderDeck(i)); } } });

// ------------------------------------------------------------------- start
await startAudio(); const s = await api.init(); Object.assign(store, s, { stems: new Set(s.stems) });
if (s.settings.volume !== undefined) vol.set(s.settings.volume); for (const id of ['style', 'bars']) if (s.settings[id]) $('#' + id).value = s.settings[id];
keys = readKeys(s.settings.keys); keyTitles(); select(0); setX(-1); [0, 1].forEach(renderDeck); renderRows(); renderQueue(); for (const t of store.tracks) if (!t.duration && !t.error) analyseTrack(t.id);
autoStems(); setInterval(() => [0, 1].forEach(stemNote), 1000); setInterval(guard(autoTick), 500); requestAnimationFrame(frame);
window.mix = { store, decks, load, play, get state() { return state; } };
