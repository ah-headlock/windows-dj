// Runs the HT-Demucs separation model away from the audio and UI.
// Started by main.js as its own Node process, so a crash here never stops the music.
const fs = require('node:fs'), os = require('node:os'), crypto = require('node:crypto');
const SR = 44100, SEG = 343980, STEP = Math.floor(SEG * 0.75);
const ORDER = ['drums', 'bass', 'other', 'vocals'], KEEP = ['vocals', 'drums', 'bass'];

async function runSegment(ort, sess, mix) {
  const out = await sess.run({ [sess.inputNames[0]]: new ort.Tensor('float32', mix, [1, 2, SEG]) });
  const t = out[sess.outputNames[0]]; const d = t.data instanceof Float32Array ? t.data : Float32Array.from(t.data);
  const copy = d.slice(); t.dispose();
  if (copy.length !== 8 * SEG) throw new Error('The stem model returned an unexpected shape.');
  return copy;
}
let loaded = null;
async function open(model) {
  if (loaded) return loaded;
  // Processor only: the graphics card path hung and crashed on a real Windows PC. Four threads are
  // about as fast as eight for this model and leave room for the music.
  const cores = os.availableParallelism(), threads = Math.max(1, Math.min(4, Math.floor(cores / 2)));
  const base = { executionProviders: ['cpu'], enableCpuMemArena: false, enableMemPattern: false, intraOpNumThreads: threads, interOpNumThreads: 1 };
  const ort = require('onnxruntime-node'), tag = crypto.createHash('sha1').update(os.cpus()[0].model + ort.env.versions.node + ort.env.versions.common).digest('hex').slice(0, 8);
  // Simplifying the model takes several seconds and a lot of memory, so it is done once and kept.
  const fast = model.replace(/\.onnx$/, `.${tag}.ready`);
  if (!fs.existsSync(fast)) {
    const s = await ort.InferenceSession.create(model, { ...base, graphOptimizationLevel: 'all', optimizedModelFilePath: fast + '.part', logSeverityLevel: 3 });
    await s.release(); fs.renameSync(fast + '.part', fast);
  }
  try { loaded = { ort, sess: await ort.InferenceSession.create(fast, { ...base, graphOptimizationLevel: 'disabled' }) }; }
  catch (e) { fs.rmSync(fast, { force: true }); throw e; }
  return loaded;
}
async function separate({ L, R, model, progress = () => {} }) {
  const n = L.length; let mean = 0, sd = 0;
  for (let i = 0; i < n; i++) mean += (L[i] + R[i]) / 2 / n;
  for (let i = 0; i < n; i++) { const v = (L[i] + R[i]) / 2 - mean; sd += v * v / n; }
  sd = Math.sqrt(sd) + 1e-8;
  const cut = (at) => { const m = new Float32Array(2 * SEG); for (let i = 0; i < SEG; i++) { const j = at + i; if (j >= 0 && j < n) { m[i] = (L[j] - mean) / sd; m[SEG + i] = (R[j] - mean) / sd; } } return m; };
  const { ort, sess } = await open(model); progress(0);
  const out = {}; for (const k of KEEP) out[k] = [new Float32Array(n), new Float32Array(n)];
  const wsum = new Float32Array(n), w = new Float32Array(SEG); for (let i = 0; i < SEG; i++) w[i] = Math.min(i + 1, SEG - i) / (SEG / 2);
  const total = Math.max(1, Math.ceil(Math.max(0, n - SEG) / STEP) + 1);
  for (let s = 0; s < total; s++) {
    const at = s * STEP, d = await runSegment(ort, sess, cut(at)), end = Math.min(SEG, n - at);
    for (const k of KEEP) { const o = ORDER.indexOf(k) * 2; for (let c = 0; c < 2; c++) { const src = (o + c) * SEG, dst = out[k][c]; for (let i = 0; i < end; i++) dst[at + i] += (d[src + i] * sd + mean / 4) * w[i]; } }
    for (let i = 0; i < end; i++) wsum[at + i] += w[i];
    progress((s + 1) / total);
  }
  let peak = 1;
  for (const k of KEEP) for (const x of out[k]) for (let i = 0; i < n; i++) { x[i] /= wsum[i]; const a = Math.abs(x[i]); if (a > peak) peak = a; }
  return { out, peak };
}
async function job(m, post) {
  const b = await fs.promises.readFile(m.input), n = b.length / 8, f = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
  const { out, peak } = await separate({ L: f.subarray(0, n), R: f.subarray(n), model: m.model, progress: (value) => post({ type: 'progress', id: m.id, value }) });
  const h = await fs.promises.open(m.output + '.part', 'w');
  for (const k of KEEP) for (const x of out[k]) { const q = new Int16Array(n); for (let i = 0; i < n; i++) q[i] = Math.round(x[i] / peak * 32767); await h.write(Buffer.from(q.buffer)); }
  await h.close(); await fs.promises.rename(m.output + '.part', m.output);
  await fs.promises.writeFile(m.output + '.json', JSON.stringify({ length: n, scale: peak, order: KEEP }));
  post({ type: 'done', id: m.id });
}
if (require.main === module && process.send) {
  try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed here */ }
  let chain = Promise.resolve(); const post = (m) => process.send(m);
  process.on('message', (m) => { chain = chain.then(() => { post({ type: 'begin', id: m.id }); return job(m, post); }).catch((e) => post({ type: 'error', id: m.id, message: 'Stem separation failed: ' + e.message })); });
  process.on('error', () => process.exit()); process.on('disconnect', () => process.exit());
}
module.exports = { separate, job, SEG, SR };
