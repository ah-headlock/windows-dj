// Times the stem model on this computer, step by step. Changes nothing in the app.
//   node.exe stem-bench.js <app folder> <model file> <cpu|dml> [threads]
import { createRequire } from 'node:module'; import path from 'node:path'; import os from 'node:os';
const [, , app, model, kind, threads] = process.argv;
const require = createRequire(path.join(path.resolve(app), 'main.js')), ort = require('onnxruntime-node');
const SEG = 343980, t0 = Date.now(), say = (m) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s  ${m}`);
say(`${kind}, ${os.cpus()[0].model}, ${os.cpus().length} logical cores, ${(os.totalmem() / 1e9).toFixed(0)} GB, node ${process.version}`);
const opt = { graphOptimizationLevel: 'all', enableCpuMemArena: false, enableMemPattern: false, executionMode: 'sequential', executionProviders: [kind] };
if (+threads) opt.intraOpNumThreads = +threads;
const s = await ort.InferenceSession.create(model, opt); say('model opened');
const x = new Float32Array(2 * SEG); for (let i = 0; i < x.length; i++) x[i] = Math.sin(i * i / 9e6) * 0.3 + (i % 22050 < 400 ? Math.random() - 0.5 : 0);
for (let k = 0; k < 3; k++) {
  const t = Date.now(), c = process.cpuUsage(), r = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', x.slice(), [1, 2, SEG]) });
  const d = r[s.outputNames[0]].data; let e = 0, bad = 0; for (const v of d) { if (Number.isFinite(v)) e += v * v; else bad++; }
  const u = process.cpuUsage(c), ms = Date.now() - t;
  say(`run ${k + 1}: ${ms} ms for 7.8 s of audio, ${((u.user + u.system) / 1000 / ms).toFixed(1)} cores busy, energy ${e.toFixed(2)}, bad values ${bad}, memory ${Math.round(process.memoryUsage().rss / 1e6)} MB`);
  r[s.outputNames[0]].dispose();
}
say('finished');
