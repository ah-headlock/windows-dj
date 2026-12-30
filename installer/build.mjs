// Builds the Windows installer: gathers the app and its runtimes in dist/files, then packs them with NSIS.
import fs from 'node:fs'; import path from 'node:path'; import crypto from 'node:crypto'; import { execFileSync } from 'node:child_process'; import { createRequire } from 'node:module'; import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url)), root = path.dirname(here), app = path.join(root, 'app'), cache = path.join(here, '.cache'), dist = path.join(root, 'dist'), out = path.join(dist, 'files');
const require = createRequire(path.join(app, 'package.json')), { unzipSync, gunzipSync } = require('fflate'), ResEdit = await import(new URL('file://' + require.resolve('resedit')).href);
const { version, productName: NAME } = require('./package.json'), parts = JSON.parse(fs.readFileSync(path.join(here, 'runtime.json'), 'utf8'));
const put = (rel, data) => { const f = path.join(out, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };

async function get(part) {
  const f = path.join(cache, path.basename(new URL(part.url).pathname)), hash = (b) => crypto.createHash(part.algorithm.toLowerCase()).update(b).digest('hex');
  if (fs.existsSync(f)) { const b = fs.readFileSync(f); if (hash(b) === part.hash) return b; }
  console.log(`Downloading ${part.label} ${part.version}`);
  const r = await fetch(part.url); if (!r.ok) throw new Error(`${part.url}: ${r.status}`);
  const b = Buffer.from(await r.arrayBuffer()); if (hash(b) !== part.hash) throw new Error(`${part.label}: the download does not match its hash`);
  fs.mkdirSync(cache, { recursive: true }); fs.writeFileSync(f, b); return b;
}
function* untar(b) { // plain files only, which is all the npm package holds
  for (let p = 0; p + 512 <= b.length && b[p];) {
    const s = (a, n) => Buffer.from(b.subarray(p + a, p + a + n)).toString('latin1').replace(/\0.*$/s, ''), size = parseInt(s(124, 12), 8) || 0, pre = s(345, 155);
    if (s(156, 1) === '0' || s(156, 1) === '') yield [pre ? `${pre}/${s(0, 100)}` : s(0, 100), b.subarray(p + 512, p + 512 + size)];
    p += 512 + Math.ceil(size / 512) * 512;
  }
}

fs.rmSync(dist, { recursive: true, force: true }); fs.mkdirSync(out, { recursive: true });
// The app itself
const inApp = 'resources/app';
for (const f of ['main.js', 'preload.js', 'stems-worker.js', 'model.json', 'icon.ico', 'renderer', 'vendor']) fs.cpSync(path.join(app, f), path.join(out, inApp, f), { recursive: true });
put(`${inApp}/package.json`, JSON.stringify({ name: 'win-dj', productName: NAME, version, main: 'main.js', private: true }, null, 2));
// Electron, under our own name and icon
for (const [name, data] of Object.entries(unzipSync(await get(parts.electron)))) {
  if (name.endsWith('/') || name === 'resources/default_app.asar') continue;
  if (name !== 'electron.exe') { put(name === 'LICENSE' ? 'licenses/Electron.txt' : name === 'LICENSES.chromium.html' ? 'licenses/Chromium.html' : name, data); continue; }
  const exe = ResEdit.NtExecutable.from(data, { ignoreCert: true }), res = ResEdit.NtExecutableResource.from(exe), icons = ResEdit.Data.IconFile.from(fs.readFileSync(path.join(app, 'icon.ico'))).icons.map((i) => i.data);
  const group = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries)[0]; ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, group.id, group.lang, icons);
  const v = ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0], lang = v.getAllLanguagesForStringValues()[0];
  v.setStringValues(lang, { ProductName: NAME, FileDescription: NAME, CompanyName: NAME, InternalName: NAME, OriginalFilename: `${NAME}.exe`, LegalCopyright: '' }); v.setFileVersion(`${version}.0`); v.setProductVersion(`${version}.0`); v.outputToResourceEntries(res.entries);
  res.outputResource(exe); put(`${NAME}.exe`, Buffer.from(exe.generate()));
}
// Stem splitting: its own Node.js, ONNX Runtime, and the Visual C++ files a fresh Windows may not have
for (const [name, data] of Object.entries(unzipSync(await get(parts.node), { filter: (f) => /^[^/]+\/(node\.exe|LICENSE)$/.test(f.name) }))) put(name.endsWith('.exe') ? `${inApp}/bin/node.exe` : 'licenses/Node.js.txt', data);
const bin = 'bin/napi-v6/win32/x64', ort = `${inApp}/node_modules/onnxruntime-node`;
for (const [name, data] of untar(gunzipSync(await get(parts.onnx)))) { const n = name.replace(/^package\//, ''); if (n === 'package.json' || /^dist\/.*\.js$/.test(n) || n.startsWith(bin + '/')) put(`${ort}/${n}`, data); }
const vc = unzipSync(await get(parts.vc), { filter: (f) => /\/Scripts\/(msvcp140|msvcp140_1|msvcp140_atomic_wait|vcruntime140|vcruntime140_1)\.dll$/.test(f.name) });
if (Object.keys(vc).length !== 5) throw new Error('Visual C++ files are missing'); for (const [name, data] of Object.entries(vc)) put(`${ort}/${bin}/${path.basename(name)}`, data);
const common = `${inApp}/node_modules/onnxruntime-common`; put(`${common}/package.json`, JSON.stringify({ name: 'onnxruntime-common', version: parts.onnx.version, license: 'MIT', main: 'index.js' }));
require('esbuild').buildSync({ entryPoints: [path.join(app, 'node_modules/onnxruntime-common/dist/cjs/index.js')], bundle: true, platform: 'node', format: 'cjs', outfile: path.join(out, common, 'index.js') });
fs.cpSync(path.join(here, 'licenses'), path.join(out, 'licenses'), { recursive: true });

// The uninstaller removes exactly what was installed, by name, and nothing else in the folder.
const files = [], dirs = []; const walk = (d) => { for (const e of fs.readdirSync(path.join(out, d), { withFileTypes: true })) { const r = d ? `${d}\\${e.name}` : e.name, p = path.join(d, e.name); if (e.isDirectory()) { walk(p); dirs.push(p.split(path.sep).join('\\')); } else files.push(p.split(path.sep).join('\\')); } }; walk('');
const q = (s) => s.replace(/\$/g, '$$$$'); fs.writeFileSync(path.join(dist, 'remove.nsh'), '\ufeff' + [...files.map((f) => `Delete "$INSTDIR\\${q(f)}"`), ...dirs.map((d) => `RMDir "$INSTDIR\\${q(d)}"`)].join('\r\n') + '\r\n');
const bytes = files.reduce((s, f) => s + fs.statSync(path.join(out, ...f.split('\\'))).size, 0), setup = path.join(dist, `Win-DJ-Setup-${version}.exe`);
console.log(`Packing ${files.length} files, ${Math.round(bytes / 1e6)} MB`);
execFileSync('makensis', ['-V2', '-INPUTCHARSET', 'UTF8', `-DVERSION=${version}`, `-DSIZE_KB=${Math.round(bytes / 1024)}`, `-DFILES=${out}`, `-DREMOVE=${path.join(dist, 'remove.nsh')}`, `-DICON=${path.join(app, 'icon.ico')}`, `-DOUT=${setup}`, path.join(here, 'win-dj.nsi')], { stdio: 'inherit' });
const b = fs.readFileSync(setup), sum = crypto.createHash('sha256').update(b).digest('hex'); fs.writeFileSync(setup + '.sha256', `${sum}  ${path.basename(setup)}\n`); console.log(`${setup}\n${(b.length / 1e6).toFixed(0)} MB, SHA-256 ${sum}`);
