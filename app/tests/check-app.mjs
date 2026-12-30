// Drives the installed app like a person would: loads the first song, splits it, isolates each part.
// The deck's fader is down the whole time, so nothing is heard. Library and settings are left alone.
//   node.exe check-app.mjs "<path to Win DJ.exe>" [more arguments for the app]
import { spawn, execFileSync } from 'node:child_process';
const [, , exe, ...extra] = process.argv, PORT = 9377, t0 = Date.now();
const say = (m) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s  ${m}`), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const app = spawn(exe, [`--remote-debugging-port=${PORT}`, ...extra], { stdio: 'ignore', env: { ...process.env, NODE_OPTIONS: '' } });
let code = 1, ended = false; app.on('exit', () => { ended = true; });
try {
  let page; for (let k = 0; k < 60 && !page; k++) { await sleep(500); page = await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json()).then((l) => l.find((p) => p.url.startsWith('app://mix/'))).catch(() => null); if (ended) throw new Error('The app closed by itself. Was it already open?'); }
  if (!page) throw new Error('The app window never appeared.');
  const ws = new WebSocket(page.webSocketDebuggerUrl), waiting = new Map(); let n = 0; await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error('Could not talk to the app.')); });
  ws.onmessage = ({ data }) => { const m = JSON.parse(data); waiting.get(m.id)?.(m); waiting.delete(m.id); };
  const run = async (expression) => { const m = await new Promise((r) => { waiting.set(++n, r); ws.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })); }); if (m.result.exceptionDetails) throw new Error(m.result.exceptionDetails.exception?.description || 'Page error'); return m.result.result.value; };
  const until = async (e, secs) => { for (let k = 0; k < secs * 5; k++) { if (await run(e)) return true; await sleep(200); } return false; };
  const seconds = () => { if (process.platform !== 'win32') return null; const o = execFileSync('powershell', ['-NoProfile', '-Command', "$p=@(Get-Process -Name 'Win DJ' -ErrorAction SilentlyContinue); $n=@(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*stems-worker*' } | ForEach-Object { Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue }); '{0} {1}' -f [int](($p | Measure-Object CPU -Sum).Sum*1000), [int](($n | Measure-Object CPU -Sum).Sum*1000)"]).toString().trim().split(' ').map(Number); return { app: o[0], stems: o[1], at: Date.now() }; };
  const load = async (label, ms) => { const a = seconds(); await sleep(ms); if (!a) return; const b = seconds(), d = b.at - a.at; say(`CPU while ${label}: app ${((b.app - a.app) / d).toFixed(2)} cores, stem process ${(Math.max(0, b.stems - a.stems) / d).toFixed(2)} cores`); };
  if (!await until('!!(window.mix && window.mix.state)', 20)) throw new Error('The app did not finish starting.');
  say('app is up, songs in library: ' + await run('window.mix.store.tracks.length')); await sleep(3000); await load('idle with nothing loaded', 5000);
  await run(`(() => { const f = document.querySelector('.strip[data-deck="0"] .fader input'); f.value = 0; f.oninput(); })()`);
  const id = await run('(window.mix.store.tracks.find((t) => t.duration && !t.error) || {}).id'); if (!id) throw new Error('No analysed song in the library.');
  const had = await run(`window.mix.store.stems.has('${id}')`); say(had ? 'stems were already saved for this song' : 'stems not made yet');
  const s0 = Date.now(); if (!await run(`window.mix.load(0, '${id}')`)) throw new Error('The song did not load.');
  if (!await run('window.mix.store.model')) throw new Error('The stem model is not downloaded.');
  await run(`document.querySelector('#deck0 .pad.only[data-k="drums"]').click()`); await sleep(6000); say('deck says: ' + await run(`document.querySelector('#deck0 .stemnote span').textContent`)); if (!had) await load('splitting', 8000);
  const ready = await until(`window.mix.decks[0].hasStems || !document.querySelector('#deck0 .stemnote .btn').hidden`, 400);
  if (!ready || !await run('window.mix.decks[0].hasStems')) throw new Error('Stems failed: ' + await run(`document.querySelector('#deck0 .stemnote span').textContent`));
  say(`PASS stems ready ${((Date.now() - s0) / 1000).toFixed(1)} s after loading a ${Math.round(await run('window.mix.decks[0].a.duration'))} s song; waiting choice was applied: ${await run('window.mix.state.decks[0].stems.join()')}`);
  await run(`(() => { const o = document.querySelector('#deck0 .overview'), r = o.getBoundingClientRect(); o.dispatchEvent(new PointerEvent('pointerdown', { clientX: r.left + r.width * 0.4, clientY: r.top + 5, bubbles: true })); window.mix.play(0, true); })()`);
  const levels = {}; const level = async () => { await sleep(700); let s = 0; for (let k = 0; k < 100; k++) { s += await run('window.mix.state.decks[0].level'); await sleep(50); } return s / 100; };
  const pick = (k) => run(`document.querySelector('#deck0 .pad.only[data-k="${k}"]').click()`);
  levels.drums = await level(); await pick('vocals'); levels.vocals = await level(); await pick('beat'); levels.beat = await level(); await pick('beat'); levels.full = await level(); if (!await run('window.mix.state.decks[0].playing')) say('note: the deck was paused during the level check'); await load('playing one deck', 6000);
  say('average level over 5 s each: ' + Object.entries(levels).map(([k, v]) => `${k} ${v.toFixed(3)}`).join(', '));
  const v = Object.values(levels), distinct = v.every((x, i) => v.every((y, j) => i === j || Math.abs(x - y) > 0.004)); say(distinct ? 'PASS each isolate button changes the sound' : 'CHECK some buttons gave the same level');
  const press = async (c) => { await run(`document.body.dispatchEvent(new KeyboardEvent('keydown', { code: '${c}', bubbles: true }))`); await sleep(500); }, deck = (e) => run(`window.mix.state.decks[0].${e}`);
  if (!await deck('playing')) await run('window.mix.play(0, true)');
  await press('BracketLeft'); const start = await deck('pos') < 2 * 44100; await press('KeyL'); const looped = await deck('loop !== null'); await press('KeyL'); await press('Space'); const paused = !await deck('playing');
  say(`${looped && paused && start ? 'PASS' : 'CHECK'} shortcuts on the selected deck: loop ${looped}, Space ${paused}, [ ${start}`);
  await run('window.mix.play(0, true)'); await sleep(1500); await press('KeyF'); const out = await deck('out'), silent = await deck('now.fader') < 0.01; for (let k = 0; k < 60 && await deck('playing'); k++) await sleep(200);
  say(`${out && silent && !await deck('playing') ? 'PASS' : 'CHECK'} echo out: song cut ${out && silent}, deck stopped after the tail ${!await deck('playing')}`);
  if (await run('window.mix.decks[0].a.beats?.length > 40 && !window.mix.store.settings.pointLead')) { // a temporary point that is never saved
    await run('window.mix.play(0, true)'); await sleep(1300);
    const off = await run(`new Promise((done) => { const d = window.mix.decks[0], own = d.cues, p = d.a.beats[32], t0 = performance.now(); d.cues = [p]; document.querySelectorAll('#deck0 .row:last-child .btn')[0].click(); const t = setInterval(() => { const at = window.mix.state.decks[0].pos; if (Math.abs(at - p) < 44100 || performance.now() - t0 > 2000) { clearInterval(t); d.cues = own; done((at - p) / 44100); } }, 1); })`);
    say(`${off >= -0.001 && off < 0.1 ? 'PASS' : 'CHECK'} a point starts on its marker while playing: first seen ${(off * 1000).toFixed(0)} ms after it`);
  }
  await run('window.mix.play(0, false)'); code = distinct ? 0 : 2; ws.send(JSON.stringify({ id: ++n, method: 'Runtime.evaluate', params: { expression: 'window.close()' } })); await sleep(2500);
} catch (e) { say('FAIL ' + e.message); }
if (!ended) app.kill();
say('exit ' + code); process.exit(code);
