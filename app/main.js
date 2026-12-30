// Electron main process: window, files, library storage, recording, stem jobs.
const { app, BrowserWindow, ipcMain, dialog, protocol, net, shell, session } = require('electron');
const fs = require('node:fs'), fsp = fs.promises, path = require('node:path'), crypto = require('node:crypto'), { fork } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const MODEL = require('./model.json');

const AUDIO = ['.mp3', '.wav', '.flac', '.ogg', '.oga', '.opus', '.m4a', '.aac', '.mp4', '.webm', '.aif', '.aiff', '.aifc'];
if (process.env.WIN_DJ_DATA) app.setPath('userData', process.env.WIN_DJ_DATA); else adoptOldData();
// The app was called Mixing App up to version 0.1.4. Its library, points and stems move over once.
// If they can't be moved, they are used from where they are.
function adoptOldData() {
  const now = path.join(app.getPath('userData'), 'data'), old = path.join(app.getPath('appData'), 'Mixing App', 'data');
  if (fs.existsSync(path.join(now, 'library.json')) || !fs.existsSync(path.join(old, 'library.json'))) return;
  try { if (fs.existsSync(now)) throw new Error('in the way'); fs.mkdirSync(path.dirname(now), { recursive: true }); fs.renameSync(old, now); }
  catch { app.setPath('userData', path.dirname(old)); }
}
if (!app.requestSingleInstanceLock()) app.quit();
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

let win, library = { tracks: [] }, settings = {}, dir;
const file = (...p) => path.join(dir, ...p);
const readJson = async (f, d) => { try { return JSON.parse(await fsp.readFile(f, 'utf8')); } catch { return d; } };
const chains = new Map();
function writeJson(f, v) {       // whole-file replace, one write at a time per file
  const text = JSON.stringify(v), next = (chains.get(f) || Promise.resolve()).catch(() => {}).then(async () => {
    await fsp.writeFile(f + '.tmp', text); await fsp.rename(f + '.tmp', f);
  });
  chains.set(f, next); return next;
}
const track = (id) => { const t = library.tracks.find((x) => x.id === id); if (!t) throw new Error('That track is no longer in the library.'); return t; };
const send = (ch, v) => { if (win && !win.isDestroyed()) win.webContents.send(ch, v); };

async function walk(p, out, depth = 0) {
  const st = await fsp.stat(p).catch(() => null); if (!st) return;
  if (st.isDirectory()) { if (depth < 6) for (const n of (await fsp.readdir(p).catch(() => [])).sort()) await walk(path.join(p, n), out, depth + 1); }
  else if (AUDIO.includes(path.extname(p).toLowerCase())) out.files.push(p); else if (depth === 0) out.skipped.push(path.basename(p));
}
async function fingerprint(p) {  // content based, so a renamed or moved file keeps its analysis
  const h = await fsp.open(p, 'r');
  try {
    const { size } = await h.stat(), b = Buffer.alloc(Math.min(size, 1 << 18)), hash = crypto.createHash('sha1').update(String(size));
    for (const at of [0, Math.max(0, (size >> 1) - (b.length >> 1)), Math.max(0, size - b.length)]) { await h.read(b, 0, b.length, at); hash.update(b); }
    return hash.digest('hex').slice(0, 20);
  } finally { await h.close(); }
}
let mm;
async function tags(p) {
  try {
    mm ??= require('./vendor/music-metadata.cjs');
    const { common } = await mm.parseFile(p, { skipCovers: true, duration: false });
    return { title: common.title?.trim(), artist: common.artist?.trim() };
  } catch { return {}; }
}
async function add(paths) {
  const out = { files: [], skipped: [] }, added = [];
  for (const p of paths) await walk(p, out);
  for (const p of out.files) {
    try {
      const id = await fingerprint(p), old = library.tracks.find((t) => t.id === id);
      if (old) { old.path = p; continue; }
      const t = await tags(p), base = path.basename(p, path.extname(p)), m = !t.title && base.match(/^(.+?) - (.+)$/);
      const rec = { id, path: p, title: t.title || (m ? m[2] : base), artist: t.artist || (m ? m[1] : ''), added: Date.now() };
      library.tracks.push(rec); added.push(rec);
    } catch { out.skipped.push(path.basename(p)); }
  }
  await writeJson(file('library.json'), library);
  return { tracks: library.tracks, added: added.map((t) => t.id), skipped: out.skipped };
}
function aiffToWav(b) {          // Chromium cannot open AIFF, so rewrap uncompressed ones as WAV
  if (b.toString('latin1', 0, 4) !== 'FORM') return b;
  let p = 12, c = null, d = null; const type = b.toString('latin1', 8, 12);
  while (p + 8 <= b.length) {
    const id = b.toString('latin1', p, p + 4), n = b.readUInt32BE(p + 4), q = p + 8;
    if (id === 'COMM') { const e = b.readUInt16BE(q + 8) & 0x7fff, m = b.readUInt32BE(q + 10); c = { ch: b.readUInt16BE(q), bits: b.readUInt16BE(q + 6), sr: Math.round(m * 2 ** (e - 16383 - 31)), comp: type === 'AIFC' ? b.toString('latin1', q + 18, q + 22) : 'NONE' }; }
    if (id === 'SSND') d = b.subarray(q + 8 + b.readUInt32BE(q), Math.min(b.length, q + n));
    p = q + n + (n & 1);
  }
  if (!c || !d || !['NONE', 'twos', 'sowt', 'fl32', 'FL32'].includes(c.comp)) throw new Error('This AIFF uses a compression the app cannot read.');
  const w = Math.ceil(c.bits / 8), body = Buffer.from(d.subarray(0, d.length - d.length % (w * c.ch)));
  if (c.comp !== 'sowt') { if (w === 2) body.swap16(); else if (w === 4) body.swap32(); else if (w === 3) for (let i = 0; i < body.length; i += 3) { const t = body[i]; body[i] = body[i + 2]; body[i + 2] = t; } }
  if (w === 1) for (let i = 0; i < body.length; i++) body[i] ^= 0x80;
  return Buffer.concat([wavHeader(body.length, c.sr, c.ch, w * 8, /^fl32$/i.test(c.comp) ? 3 : 1), body]);
}
function wavHeader(bytes, sr = 44100, ch = 2, bits = 16, fmt = 1) {
  const h = Buffer.alloc(44); h.write('RIFF', 0); h.writeUInt32LE(Math.min(0xffffffff, 36 + bytes), 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(fmt, 20); h.writeUInt16LE(ch, 22); h.writeUInt32LE(sr, 24); h.writeUInt32LE(sr * ch * bits / 8, 28); h.writeUInt16LE(ch * bits / 8, 32); h.writeUInt16LE(bits, 34);
  h.write('data', 36); h.writeUInt32LE(Math.min(0xffffffff, bytes), 40); return h;
}

// ------------------------------------------------------------------- stems
const modelPath = () => file('models', MODEL.file);
const stemPath = (id) => file('stems', id + '.pcm');
let worker = null, idle = null; const jobs = new Map();
function startWorker() {
  // Runs on its own copy of Node: the separation library crashes under Electron's memory rules,
  // and as a separate process it can never interrupt the music.
  const own = path.join(__dirname, 'bin', process.platform === 'win32' ? 'node.exe' : 'node');
  worker = fork(path.join(__dirname, 'stems-worker.js'), [], { execPath: fs.existsSync(own) ? own : process.env.WIN_DJ_NODE || 'node', execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
  const mine = worker;
  // The step that produces no news for this long is stuck: stop it and say so, never wait in silence.
  const watch = () => { clearTimeout(stuck); stuck = setTimeout(() => { reason = 'it stopped responding'; mine.kill('SIGKILL'); gone('stuck'); }, 150000); };
  let reason = '', stuck; watch(); let errors = '';
  worker.stderr?.on('data', (d) => { errors = (errors + d).slice(-4000); });
  worker.on('message', (m) => {
    watch(); const j = jobs.get(m.id); if (!j) return;
    if (m.type === 'begin') { j.begun = Date.now(); send('stems', { type: 'begin', id: m.id }); } else if (m.type === 'progress') send('stems', { type: 'progress', id: m.id, value: m.value });
    else {
      jobs.delete(m.id); clearTimeout(idle); if (!jobs.size) clearTimeout(stuck);
      idle = setTimeout(() => { if (!jobs.size) worker?.kill(); }, 60000); // gives its memory back
      fsp.rm(j.input, { force: true }); logStems(m.id, m.type === 'done' ? `done in ${((Date.now() - j.begun) / 1000).toFixed(1)} s` : m.message);
      if (!library.tracks.some((t) => t.id === m.id)) for (const x of ['', '.json']) fsp.rm(stemPath(m.id) + x, { force: true }); // removed while it was being split
      m.type === 'done' ? j.resolve() : j.reject(new Error(m.message));
    }
  });
  const gone = (code) => {
    clearTimeout(stuck); if (worker === mine) worker = null;
    for (const [id, j] of [...jobs]) if (j.worker === mine) { jobs.delete(id); fsp.rm(j.input, { force: true }); logStems(id, `process ended (${code}) ${reason} ${errors}`); j.reject(new Error(`Splitting failed because ${reason || 'the stem process closed'}.`)); }
  };
  worker.on('exit', gone); worker.on('error', (e) => gone(e.message));
}
const logStems = (id, text) => fsp.appendFile(file('stems.log'), `${new Date().toISOString()} ${id} ${String(text).trim()}\n`).catch(() => {});
let download = null;
function getModel() {
  return (download ??= (async () => {
    const dest = modelPath(), tmp = dest + '.part';
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const res = await net.fetch(MODEL.url); if (!res.ok) throw new Error(`The stem model could not be downloaded (${res.status}).`);
    const total = +res.headers.get('content-length') || MODEL.bytes, hash = crypto.createHash('sha256'), out = await fsp.open(tmp, 'w'); let got = 0, last = 0;
    try {
      for await (const c of res.body) { hash.update(c); await out.write(c); got += c.length; if (Date.now() - last > 200) { last = Date.now(); send('stems', { type: 'download', value: got / total }); } }
    } finally { await out.close(); }
    if (hash.digest('hex') !== MODEL.sha256) { await fsp.rm(tmp, { force: true }); throw new Error('The stem model download was damaged. Please try again.'); }
    await fsp.rename(tmp, dest); send('stems', { type: 'download', value: 1 });
  })().finally(() => { download = null; }));
}

// --------------------------------------------------------------------- ipc
let rec = null;
const api = {
  init: async () => {
    const have = new Set((await fsp.readdir(file('stems')).catch(() => [])).filter((f) => f.endsWith('.pcm')).map((f) => f.slice(0, -4)));
    return { tracks: library.tracks, settings, stems: [...have], model: fs.existsSync(modelPath()), modelBytes: MODEL.bytes };
  },
  pick: async (folder) => {
    const r = await dialog.showOpenDialog(win, folder ? { properties: ['openDirectory', 'multiSelections'] } : { properties: ['openFile', 'multiSelections'], filters: [{ name: 'Audio', extensions: AUDIO.map((e) => e.slice(1)) }, { name: 'All files', extensions: ['*'] }] });
    return r.canceled ? null : add(r.filePaths);
  },
  add: (paths) => add(paths.filter((p) => typeof p === 'string' && path.isAbsolute(p))),
  audio: async (id) => {
    const t = track(id); let b;
    try { b = await fsp.readFile(t.path); } catch { throw new Error(`Can't find the file for "${t.title}". It may have been moved or renamed. Add it again from its new place.`); }
    return /\.aif[fc]?$/i.test(t.path) ? aiffToWav(b) : b;
  },
  analysis: (id) => { track(id); return readJson(file('analysis', id + '.json'), null); },
  saveAnalysis: async (id, a, meta) => { Object.assign(track(id), meta); await writeJson(file('analysis', id + '.json'), a); await writeJson(file('library.json'), library); },
  meta: async (id, m) => { const t = track(id); for (const k of ['title', 'artist', 'cues', 'error', 'plays', 'noStems']) if (k in m) t[k] = m[k]; await writeJson(file('library.json'), library); },
  remove: async (ids) => {
    library.tracks = library.tracks.filter((t) => !ids.includes(t.id)); await writeJson(file('library.json'), library);
    for (const id of ids) if (/^[0-9a-f]{20}$/.test(id)) { await fsp.rm(file('analysis', id + '.json'), { force: true }); await fsp.rm(stemPath(id), { force: true }); await fsp.rm(stemPath(id) + '.json', { force: true }); }
    return library.tracks;
  },
  settings: (s) => { Object.assign(settings, s); return writeJson(file('settings.json'), settings); },
  show: (id) => shell.showItemInFolder(track(id).path),
  model: () => getModel(),
  stems: async (id) => {
    track(id); const info = await readJson(stemPath(id) + '.json', null); if (!info) return null;
    try { return { data: await fsp.readFile(stemPath(id)), ...info }; } catch { return null; }
  },
  separate: async (id, L, R) => {
    track(id); if (!fs.existsSync(modelPath())) throw new Error('The stem model is not installed yet.');
    if (jobs.has(id)) return jobs.get(id).promise;
    const input = file('stems', id + '.in'), job = { input }; job.promise = new Promise((a, b) => { job.resolve = a; job.reject = b; }); jobs.set(id, job);
    try {
      const h = await fsp.open(input, 'w'); await h.write(Buffer.from(L.buffer, L.byteOffset, L.byteLength)); await h.write(Buffer.from(R.buffer, R.byteOffset, R.byteLength)); await h.close();
      clearTimeout(idle); if (!worker) startWorker(); job.worker = worker; job.begun = Date.now(); logStems(id, 'queued');
      worker.send({ id, input, output: stemPath(id), model: modelPath() });
    } catch (e) { jobs.delete(id); throw e; }
    return job.promise;
  },
  recStart: async () => {
    const d = path.join(app.getPath('music'), 'Win DJ'); await fsp.mkdir(d, { recursive: true });
    const n = new Date(), z = (v) => String(v).padStart(2, '0');
    const p = path.join(d, `Mix ${n.getFullYear()}-${z(n.getMonth() + 1)}-${z(n.getDate())} ${z(n.getHours())}.${z(n.getMinutes())}.${z(n.getSeconds())}.wav`);
    rec = { path: p, bytes: 0, h: await fsp.open(p, 'w'), q: Promise.resolve() }; await rec.h.write(wavHeader(0)); return p;
  },
  recData: (b) => { if (!rec) return; const r = rec, c = Buffer.from(b.buffer, b.byteOffset, b.byteLength); r.bytes += c.length; r.q = r.q.then(() => r.h.write(c)); return r.q; },
  recStop: async () => { if (!rec) return null; const r = rec; rec = null; await r.q; await r.h.write(wavHeader(r.bytes), 0, 44, 0); await r.h.close(); return r.path; },
  stemSpace: async () => {
    const d = file('stems'), fsInfo = await fsp.statfs(d); let used = 0;
    for (const f of await fsp.readdir(d)) used += (await fsp.stat(path.join(d, f)).catch(() => ({ size: 0 }))).size;
    return { used, free: fsInfo.bavail * fsInfo.bsize };
  },
  reveal: (p) => { if (path.dirname(p) === path.join(app.getPath('music'), 'Win DJ')) shell.showItemInFolder(p); },
};
for (const [k, f] of Object.entries(api)) ipcMain.handle(k, async (e, ...a) => {
  if (!e.senderFrame || !e.senderFrame.url.startsWith('app://mix/')) throw new Error('Blocked');
  try { return { ok: await f(...a) }; } catch (err) { return { error: err.message }; }
});

app.whenReady().then(async () => {
  dir = path.join(app.getPath('userData'), 'data');
  for (const d of ['analysis', 'stems', 'models']) await fsp.mkdir(file(d), { recursive: true });
  for (const f of await fsp.readdir(file('stems'))) if (/\.(in|part)$/.test(f)) await fsp.rm(file('stems', f), { force: true });
  library = await readJson(file('library.json'), { tracks: [] }); settings = await readJson(file('settings.json'), {});
  const root = path.join(__dirname, 'renderer');
  protocol.handle('app', (req) => {
    const p = path.normalize(path.join(root, decodeURIComponent(new URL(req.url).pathname)));
    return p.startsWith(root + path.sep) ? net.fetch(pathToFileURL(p).toString()) : new Response('', { status: 404 });
  });
  session.defaultSession.setPermissionRequestHandler((_w, _p, cb) => cb(false));
  win = new BrowserWindow({ width: 1440, height: 900, minWidth: 1180, minHeight: 720, backgroundColor: '#121314', autoHideMenuBar: true, title: 'Win DJ', show: false, icon: path.join(__dirname, 'icon.ico'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' } });
  win.removeMenu();
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' })); win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { win = null; });
  win.loadURL('app://mix/index.html');
});
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
let closing = false;
app.on('window-all-closed', async () => { if (closing) return; closing = true; await api.recStop().catch(() => {}); await Promise.allSettled(chains.values()); worker?.kill(); app.quit(); });
