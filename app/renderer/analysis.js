// Track analysis: tempo, beat grid, drum hits, bar line, key, loudness, waveform.
// No browser APIs, so it runs in a Web Worker and under Node.

const FPS = 100;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

function makeFFT(N) {
  const cos = new Float64Array(N / 2), sin = new Float64Array(N / 2), rev = new Uint32Array(N), bits = Math.log2(N);
  for (let i = 0; i < N / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / N); sin[i] = Math.sin(2 * Math.PI * i / N); }
  for (let i = 0; i < N; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); rev[i] = r; }
  return (re, im) => {
    for (let i = 0; i < N; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let s = 2; s <= N; s <<= 1) {
      const h = s >> 1, st = N / s;
      for (let i = 0; i < N; i += s) for (let k = 0, w = 0; k < h; k++, w += st) {
        const a = i + k, b = a + h, tr = re[b] * cos[w] + im[b] * sin[w], ti = im[b] * cos[w] - re[b] * sin[w];
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
      }
    }
  };
}
// Magnitude spectra, two real frames per transform.
function spectra(x, N, hop, cb) {
  const fft = makeFFT(N), win = new Float64Array(N), re = new Float64Array(N), im = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
  const frames = Math.floor(x.length / hop), m1 = new Float32Array(N / 2), m2 = new Float32Array(N / 2);
  for (let f = 0; f < frames; f += 2) {
    const a = Math.round(f * hop) - N / 2, b = Math.round((f + 1) * hop) - N / 2;
    for (let i = 0; i < N; i++) { re[i] = (x[a + i] || 0) * win[i]; im[i] = (x[b + i] || 0) * win[i]; }
    fft(re, im);
    for (let k = 1; k < N / 2; k++) {
      const j = N - k, r1 = re[k] + re[j], i1 = im[k] - im[j], r2 = im[k] + im[j], i2 = re[j] - re[k];
      m1[k] = Math.sqrt(r1 * r1 + i1 * i1) / N * 2; m2[k] = Math.sqrt(r2 * r2 + i2 * i2) / N * 2;
    }
    cb(f, m1); if (f + 1 < frames) cb(f + 1, m2);
  }
  return frames;
}

function normalise(env) {    // remove the slow average so only hits remain
  const n = env.length, out = new Float32Array(n), w = 40; let sum = 0;
  for (let i = 0; i < Math.min(w, n); i++) sum += env[i];
  for (let i = 0; i < n; i++) {
    if (i + w < n) sum += env[i + w]; if (i - w - 1 >= 0) sum -= env[i - w - 1];
    out[i] = Math.max(0, env[i] - sum / (Math.min(n, i + w + 1) - Math.max(0, i - w)));
  }
  let s = 0; for (const v of out) s += v * v; s = Math.sqrt(s / n) || 1;
  for (let i = 0; i < n; i++) out[i] = Math.min(out[i] / s, 6);
  return out;
}

function tempoScores(envs) { // autocorrelation comb with a mild preference around 118
  const n = envs[0].length, maxLag = Math.min(n >> 1, FPS * 8), ac = new Float64Array(maxLag + 2);
  // Kick, snare and everything-else are correlated separately: a kick only lines
  // up with a kick, which stops hi-hats from suggesting a two-thirds tempo.
  for (const env of envs) {
    let z = 0; for (const v of env) z += v * v; z = z / n || 1;
    for (let l = 1; l <= maxLag; l++) { let s = 0; for (let i = l; i < n; i++) s += env[i] * env[i - l]; ac[l] += s / (n - l) / z; }
  }
  let mean = 0; for (let l = 20; l <= maxLag; l++) mean += ac[l]; mean /= Math.max(1, maxLag - 20);
  const at = (l) => { const i = Math.floor(l); return i + 1 <= maxLag ? ac[i] + (ac[i + 1] - ac[i]) * (l - i) - mean : 0; };
  const res = [];
  for (let bpm = 60; bpm <= 200; bpm += 0.25) {
    const lag = 60 * FPS / bpm; let s = 0, w = 0;
    for (const [m, g] of [[0.5, 0.4], [1, 1], [2, 1], [4, 1], [8, 0.5]]) if (lag * m < maxLag) {
      s += g * Math.max(at(lag * m - 0.5), at(lag * m), at(lag * m + 0.5)); w += g;
    }
    s /= w;
    const o = Math.log2(bpm / 118);
    res.push([bpm, s * Math.exp(-0.5 * o * o / (0.75 * 0.75))]);
  }
  return res;
}

// Strength and phase of a pulse of the given frequency within [a,b) of env.
function pulse(env, f, a = 0, b = env.length) {
  let re = 0, im = 0, sum = 0; const w = 2 * Math.PI * f / FPS, c = Math.cos(w), s = Math.sin(w);
  let x = Math.cos(w * a), y = Math.sin(w * a);
  for (let i = a; i < b; i++) { re += env[i] * x; im += env[i] * y; sum += env[i]; const t = x * c - y * s; y = y * c + x * s; x = t; }
  return { mag: Math.hypot(re, im) / (sum || 1), phase: Math.atan2(im, re) / (2 * Math.PI) };
}

function trackBeats(env, period) { // dynamic programming, for songs without a steady click
  const n = env.length, score = new Float64Array(n), back = new Int32Array(n).fill(-1), tight = 100;
  const lo = Math.round(period * 0.5), hi = Math.round(period * 2), pen = new Float64Array(hi + 1);
  for (let l = lo; l <= hi; l++) { const g = Math.log(l / period); pen[l] = -tight * g * g; }
  const loc = new Float64Array(n);
  for (let i = 0; i < n; i++) loc[i] = (env[i - 1] || 0) * 0.5 + env[i] + (env[i + 1] || 0) * 0.5;
  for (let i = 0; i < n; i++) {
    let b = -Infinity, bi = -1;
    for (let l = lo; l <= hi && i - l >= 0; l++) { const s = score[i - l] + pen[l]; if (s > b) { b = s; bi = i - l; } }
    score[i] = loc[i] + (b > 0 ? b : 0); back[i] = b > 0 ? bi : -1;
  }
  let e = n - 1; for (let i = Math.max(0, n - Math.round(period * 1.5)); i < n; i++) if (score[i] > score[e]) e = i;
  const beats = []; for (let i = e; i >= 0; i = back[i]) beats.push(i);
  return beats.reverse();
}

const KEYS = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const CAM_MAJ = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1], CAM_MIN = [5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10];
const PM = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88], Pm = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
function findKey(ch) {
  const corr = (a, b, r) => {
    let ma = 0, mb = 0; for (let i = 0; i < 12; i++) { ma += a[i] / 12; mb += b[i] / 12; }
    let xy = 0, xx = 0, yy = 0; for (let i = 0; i < 12; i++) { const x = a[(i + r) % 12] - ma, y = b[i] - mb; xy += x * y; xx += x * x; yy += y * y; }
    return xy / Math.sqrt(xx * yy || 1);
  };
  let best = -2, out = null;
  for (let r = 0; r < 12; r++) {
    const a = corr(ch, PM, r), b = corr(ch, Pm, r);
    if (a > best) { best = a; out = { name: KEYS[r], camelot: CAM_MAJ[r] + 'B' }; }
    if (b > best) { best = b; out = { name: KEYS[r] + 'm', camelot: CAM_MIN[r] + 'A' }; }
  }
  return best > 0.3 ? out : null;
}

function onePole(x, sr, fc) { const a = 1 - Math.exp(-2 * Math.PI * fc / sr), y = new Float32Array(x.length); let s = 0, t = 0; for (let i = 0; i < x.length; i++) { s += a * (x[i] - s); t += a * (s - t); y[i] = t; } return y; }

export function waveform(mono, sr, rate = 150) {
  const lo = onePole(mono, sr, 180), mid = onePole(mono, sr, 2200), n = Math.ceil(mono.length / sr * rate), out = new Uint8Array(n * 3);
  let pk = 1e-6; const v = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const a = Math.floor(i * sr / rate), b = Math.min(mono.length, Math.floor((i + 1) * sr / rate)); let l = 0, m = 0, h = 0;
    for (let j = a; j < b; j++) { l = Math.max(l, Math.abs(lo[j])); m = Math.max(m, Math.abs(mid[j] - lo[j])); h = Math.max(h, Math.abs(mono[j] - mid[j])); }
    v[i * 3] = l; v[i * 3 + 1] = m; v[i * 3 + 2] = h; pk = Math.max(pk, l, m, h);
  }
  for (let i = 0; i < v.length; i++) out[i] = Math.min(255, Math.round(255 * Math.pow(v[i] / pk, 0.8)));
  return out;
}

export function constantBeats(bpm, first, length, sr) {   // first beat time in seconds
  const step = 60 / bpm * sr; let p = first * sr; while (p - step >= -step * 0.02) p -= step;
  if (p < -step * 0.02) p += step;
  const n = Math.max(4, Math.floor((length - p) / step) + 1), b = new Float64Array(n);
  for (let i = 0; i < n; i++) b[i] = p + i * step;
  return b;
}

export function analyse(L, R, sr, progress = () => {}) {
  const len = L.length, mono = new Float32Array(len);
  for (let i = 0; i < len; i++) mono[i] = 0.5 * (L[i] + (R ? R[i] : L[i]));
  let lv = 0; for (let i = 0; i < len; i += 7) lv += mono[i] * mono[i];
  const norm = 0.12 / Math.max(1e-4, Math.sqrt(lv * 7 / len)); // so quiet and loud masters analyse alike
  progress(0.05);

  // --- onset strength per band
  const N = 1024, hop = sr / FPS, bins = N / 2, hz = sr / N, bands = [];
  { let f = 30; while (f < 14000) { const g = Math.max(f + hz, f * 1.19); bands.push([Math.max(1, Math.floor(f / hz)), Math.max(Math.floor(f / hz) + 1, Math.floor(g / hz)), f]); f = g; } }
  const frames = Math.floor(len / hop), flux = new Float32Array(frames), kick = new Float32Array(frames), snare = new Float32Array(frames), rms = new Float32Array(frames);
  let k1 = 0, k2 = 0, h1 = 0, h2 = 0, p1 = new Float32Array(bands.length), p2 = new Float32Array(bands.length);
  spectra(mono, N, hop, (f, m) => {
    const cur = new Float32Array(bands.length); let e = 0, lo = 0, hi = 0;
    for (let b = 0; b < bands.length; b++) {
      let s = 0; for (let k = bands[b][0]; k < bands[b][1] && k < bins; k++) s += m[k] * m[k];
      e += s; cur[b] = Math.log1p(60 * norm * Math.sqrt(s));
      const d = Math.max(0, cur[b] - Math.max(p1[b] * 0.5 + p2[b] * 0.5, Math.min(p1[b], p2[b])));
      flux[f] += d; if (bands[b][2] < 130) lo += s; else if (bands[b][2] > 1200 && bands[b][2] < 7000) hi += s;
    }
    // Kick and snare use plain level, not log level, so a loud hit outweighs a soft bass note or hat.
    lo = Math.sqrt(lo); hi = Math.sqrt(hi);
    kick[f] = Math.max(0, lo - Math.max(k1, k2)); snare[f] = Math.max(0, hi - Math.max(h1, h2)); k2 = k1; k1 = lo; h2 = h1; h1 = hi;
    rms[f] = Math.sqrt(e); p2 = p1; p1 = cur;
  });
  progress(0.45);
  const nk = normalise(kick), ns = normalise(snare), nf = normalise(flux), env = new Float32Array(frames);
  // A kick has a click as well as low end; a bass note mostly has only the low end.
  for (let i = 0; i < frames; i++) nk[i] = Math.sqrt(nk[i] * nf[i]);
  for (let i = 0; i < frames; i++) env[i] = 0.6 * nf[i] + 0.8 * nk[i] + 0.7 * ns[i];

  const result = { duration: len / sr, bpm: 0, beats: null, downbeat: 0, steady: false, confidence: 0 };
  let peakR = 0; for (const v of rms) peakR = Math.max(peakR, v);
  if (len / sr > 4 && peakR > 1e-4) {
    // --- tempo
    const scores = tempoScores([nf, nk, ns]); let best = scores[0]; for (const s of scores) if (s[1] > best[1]) best = s;
    let bpm = best[0];
    // --- exact tempo, assuming a steady track: sharpest pulse over the whole song
    const secs = frames / FPS, stepB = Math.max(0.004, 6 / secs / 4);
    let top = { mag: -1 };
    const probe = (b) => { const a = pulse(env, b / 60), h = pulse(env, b / 30); return { bpm: b, mag: a.mag + 0.5 * h.mag, phase: a.phase }; };
    for (let b = bpm * 0.975; b <= bpm * 1.025; b += stepB) { const r = probe(b); if (r.mag > top.mag) top = r; }
    for (let w = stepB / 2; w > 0.002; w /= 2) for (const b of [top.bpm - w, top.bpm + w]) { const r = probe(b); if (r.mag > top.mag) top = r; }
    // --- does that grid hold all the way through?
    const whole = pulse(env, top.bpm / 60), half = pulse(env, top.bpm / 30), dv = half.mag > whole.mag ? 30 : 60, ref = dv === 30 ? half : whole;
    const segN = Math.max(3, Math.round(secs / 12)), dev = []; let wsum = 0;
    for (let s = 0; s < segN; s++) {
      const a = Math.floor(frames * s / segN), b = Math.floor(frames * (s + 1) / segN), r = pulse(env, top.bpm / dv, a, b);
      let energy = 0; for (let i = a; i < b; i++) energy += env[i];
      let d = r.phase - ref.phase; d -= Math.round(d); const w = r.mag * energy; dev.push([Math.abs(d) * dv / top.bpm, w]); wsum += w;
    }
    const spread = dev.reduce((s, [d, w]) => s + d * w, 0) / (wsum || 1);
    const steady = spread < 0.022;
    let beats;
    if (steady) {
      const near = Math.round(top.bpm * 2) / 2; if (Math.abs(near - top.bpm) < Math.max(0.02, 1.2 / secs) && probe(near).mag > top.mag * 0.985) { top = probe(near); }
      bpm = top.bpm;
      // Phase: the pulse says where the hits are; beats vs off-beats is decided by the comb.
      const T = 60 / bpm * FPS; let bs = -1, ph = 0;
      for (let q = 0; q < T; q += 0.5) {
        // Kick and snare taking turns is the clearest sign of the beat, so it counts extra.
        let s = 0, alt = 0, j = 0;
        for (let t = q; t < frames - 1; t += T, j++) {
          const i = Math.floor(t), f = t - i, k = nk[i] + (nk[i + 1] - nk[i]) * f, h = ns[i] + (ns[i + 1] - ns[i]) * f;
          s += env[i] + (env[i + 1] - env[i]) * f; alt += (j & 1 ? -1 : 1) * (k - h);
        }
        s += 0.8 * Math.abs(alt);
        if (s > bs) { bs = s; ph = q; }
      }
      beats = constantBeats(bpm, ph / FPS, len, sr);
    } else {
      const raw = trackBeats(env, 60 * FPS / bpm); beats = new Float64Array(raw.length);
      for (let i = 0; i < raw.length; i++) beats[i] = raw[i] * hop;
      const iv = []; for (let i = 1; i < beats.length; i++) iv.push(beats[i] - beats[i - 1]); iv.sort((a, b) => a - b);
      bpm = 60 * sr / iv[iv.length >> 1];
      const sm = Float64Array.from(beats); // light smoothing removes frame-size jitter
      for (let i = 1; i < beats.length - 1; i++) sm[i] = (beats[i - 1] + 2 * beats[i] + beats[i + 1]) / 4;
      beats = sm;
      while (beats[0] > (beats[1] - beats[0])) beats = Float64Array.from([2 * beats[0] - beats[1], ...beats]);
      const e = []; let last = beats[beats.length - 1], step = last - beats[beats.length - 2]; while (last + step < len) e.push(last += step);
      beats = Float64Array.from([...beats, ...e]);
    }
    progress(0.65);
    // --- land the grid on the attack itself, at 1 ms resolution
    const ms = sr / 1000, W = 60, fold = new Float64Array(2 * W + 1); let used = 0;
    const lp = onePole(mono, sr, 5000);
    const eAt = (p) => { let s = 0; const a = Math.max(0, Math.round(p)), b = Math.min(len, Math.round(p + ms)); for (let i = a; i < b; i++) s += lp[i] * lp[i]; return s; };
    for (const b of beats) {
      if (b < W * ms || b > len - W * ms) continue;
      const seg = new Float64Array(2 * W + 1); let mx = 1e-9; for (let k = -W; k <= W; k++) { seg[k + W] = Math.sqrt(eAt(b + k * ms)); mx = Math.max(mx, seg[k + W]); }
      let q = 1; const f = Math.round(b / hop); q = 0.05 + (nk[f] || 0) + (nk[f + 1] || 0) + (nk[f - 1] || 0);
      for (let k = 0; k <= 2 * W; k++) fold[k] += q * seg[k] / mx; used++;
    }
    if (used > 6) {
      let bd = 0, bk = 0;
      const win = steady ? 40 : 25;
      for (let k = -win; k <= win; k++) {
        let post = 0, pre = 0; for (let j = 0; j < 8; j++) { post += fold[k + W + j] || 0; pre += fold[k + W - 1 - j] || 0; }
        const d = (post - pre) * (1 - 0.3 * Math.abs(k) / win); if (d > bd) { bd = d; bk = k; }
      }
      for (let i = 0; i < beats.length; i++) beats[i] += bk * ms;
      if (steady) beats = constantBeats(bpm, beats[Math.min(4, beats.length - 1)] / sr, len, sr);
    }
    // --- drum hits for the time-stretcher
    const on = [];
    for (let i = 2; i < frames - 2; i++) {
      const v = env[i]; if (v < 1.6 || v < env[i - 1] || v < env[i + 1] || v < env[i - 2] || v <= env[i + 2]) continue;
      let bd = 0, at = -1; const c = i * hop; let prev = 0; // sharpest 2 ms rise nearby
      for (let k = -18; k <= 18; k++) { const e = Math.sqrt(eAt(c + k * ms) + eAt(c + (k + 1) * ms)); const d = e - prev; if (k > -18 && d > bd) { bd = d; at = c + k * ms; } prev = e; }
      if (at > 0 && (!on.length || at - on[on.length - 1] > 0.05 * sr)) on.push(Math.max(0, at - ms));
    }
    result.onsets = Float64Array.from(on);
    progress(0.75);

    // --- bar line: backbeat on 2 and 4, chords and sections changing on 1
    const nb = beats.length, kb = new Float32Array(nb), sb = new Float32Array(nb), eb = new Float32Array(nb), chroma = [];
    const near = (e, i) => Math.max(e[i - 1] || 0, e[i] || 0, e[i + 1] || 0, e[i + 2] || 0);
    for (let i = 0; i < nb; i++) { const f = Math.round(beats[i] / hop); kb[i] = near(nk, f); sb[i] = near(ns, f); const a = f, b = Math.round((beats[i + 1] || len) / hop); let s = 0; for (let j = a; j < b; j++) s += rms[j] || 0; eb[i] = s / Math.max(1, b - a); chroma.push(new Float32Array(12)); }
    const total = new Float64Array(12), CN = 8192, chop = sr / 10; let bi = 0;
    const pc = new Int8Array(CN / 2).fill(-1); for (let k = 1; k < CN / 2; k++) { const f = k * sr / CN; if (f > 60 && f < 2000) pc[k] = ((Math.round(12 * Math.log2(f / 440)) + 69) % 12 + 12) % 12; }
    spectra(mono, CN, chop, (f, m) => {
      const t = f * chop; while (bi < nb - 1 && beats[bi + 1] <= t) bi++;
      for (let k = 12; k < CN / 2; k++) if (pc[k] >= 0 && m[k] > m[k - 1] && m[k] >= m[k + 1]) { const v = Math.sqrt(m[k]); chroma[bi][pc[k]] += v; total[pc[k]] += v; }
    });
    result.key = findKey(total);
    const nrm = (a) => { let s = 0; for (const v of a) s += v * v; return Math.sqrt(s) || 1; };
    const sc = [0, 0, 0, 0], cnt = [0, 0, 0, 0]; let mk = 0, msn = 0; for (let i = 0; i < nb; i++) { mk += kb[i] / nb; msn += sb[i] / nb; }
    for (let i = 4; i < nb - 4; i++) {
      const a = new Float32Array(12), b = new Float32Array(12); for (let j = 0; j < 2; j++) for (let c = 0; c < 12; c++) { a[c] += chroma[i - 1 - j][c]; b[c] += chroma[i + j][c]; }
      let dot = 0; const na = nrm(a), nbm = nrm(b); for (let c = 0; c < 12; c++) dot += a[c] * b[c] / (na * nbm);
      const e0 = (eb[i - 1] + eb[i - 2] + eb[i - 3] + eb[i - 4]) / 4, e1 = (eb[i] + eb[i + 1] + eb[i + 2] + eb[i + 3]) / 4;
      const jump = Math.abs(Math.log((e1 + 1e-5) / (e0 + 1e-5)));
      sc[i % 4] += 3 * (1 - dot) + 0.25 * (kb[i] - mk) / (mk + 0.1) + 0.35 * ((sb[i + 1] + sb[i + 3] - sb[i] - sb[i + 2]) / 2) / (msn + 0.1) + 1.2 * Math.max(0, jump - 0.15);
      cnt[i % 4]++;
    }
    let dbt = 0; for (let k = 1; k < 4; k++) if (sc[k] / (cnt[k] || 1) > sc[dbt] / (cnt[dbt] || 1)) dbt = k;

    // --- where the song properly starts and winds down, for automatic mixing
    const sorted = Array.from(eb).sort((a, b) => a - b), loud = sorted[Math.floor(nb * 0.75)] || 0, bars = [];
    for (let i = dbt; i + 3 < nb; i += 4) { let e = 0, k = 0; for (let j = 0; j < 4; j++) { e += eb[i + j] / 4; k += kb[i + j] / 4; } bars.push({ i, e: e / (loud || 1), k: k / (mk || 1) }); }
    const first = bars.find((b) => b.e > 0.06) || { i: dbt }, body = bars.filter((b) => b.e > 0.45);
    result.firstBeat = first.i; result.bodyStart = body.length ? body[0].i : first.i;
    result.bodyEnd = body.length ? body[body.length - 1].i + 4 : nb - 1;
    result.lastBeat = (bars.filter((b) => b.e > 0.06).pop() || { i: nb - 5 }).i + 4;
    Object.assign(result, { bpm, beats, downbeat: dbt, steady, confidence: clamp(top.mag, 0, 1), spread });
  }
  // --- loudness, ignoring silence
  let s = 0, c = 0; for (const v of rms) if (v > peakR * 0.1) { s += v * v; c++; }
  let e2 = 0, cc = 0; const gate = Math.sqrt(s / (c || 1)) * 0.5;
  for (let i = 0; i < len; i += 1024) { let t = 0; for (let j = i; j < Math.min(len, i + 1024); j++) t += L[j] * L[j] + (R ? R[j] * R[j] : L[j] * L[j]); t /= 2048; if (t > 1e-6) { e2 += t; cc++; } }
  void gate; const db = 10 * Math.log10(e2 / (cc || 1) + 1e-12);
  result.loudness = db; result.gain = clamp(Math.pow(10, (-15 - db) / 20), 0.25, 2.5);
  result.wave = waveform(mono, sr); result.waveRate = 150;
  progress(1);
  return result;
}

// ----------------------------------------------------- grid edits by the user
export function setTempo(a, bpm, sr = 44100) {        // new steady tempo, keeping bar one where it is
  const anchor = a.beats ? a.beats[a.downbeat] / sr : 0;
  return regrid(a, constantBeats(bpm, anchor, a.duration * sr, sr), anchor * sr, bpm);
}
export function scaleTempo(a, f) {                    // twice or half as many beats
  const b = a.beats; let out;
  if (f === 2) { out = new Float64Array(b.length * 2 - 1); for (let i = 0; i < b.length; i++) { out[2 * i] = b[i]; if (i + 1 < b.length) out[2 * i + 1] = (b[i] + b[i + 1]) / 2; } }
  else out = b.filter((_, i) => i % 2 === a.downbeat % 2);
  return regrid(a, out, b[a.downbeat], a.bpm * f);
}
export function shiftGrid(a, samples) { return regrid(a, a.beats.map((v) => v + samples), a.beats[a.downbeat] + samples, a.bpm); }
export function setBarLine(a, pos) { const i = nearest(a.beats, pos); return regrid(a, a.beats, a.beats[i], a.bpm); }
const nearest = (b, p) => { let k = 0; for (let i = 1; i < b.length; i++) if (Math.abs(b[i] - p) < Math.abs(b[k] - p)) k = i; return k; };
function regrid(a, beats, barAt, bpm) {
  const at = (old) => a.beats ? a.beats[clamp(old, 0, a.beats.length - 1)] : 0, downbeat = nearest(beats, barAt) % 4;
  const bar = (i) => { const r = Math.round((i - downbeat) / 4) * 4 + downbeat; return r < 0 ? r + 4 : r; };
  return { ...a, beats, bpm, downbeat, firstBeat: bar(nearest(beats, at(a.firstBeat ?? 0))), bodyStart: bar(nearest(beats, at(a.bodyStart ?? 0))), bodyEnd: bar(nearest(beats, at(a.bodyEnd ?? 1e9))), lastBeat: bar(nearest(beats, at(a.lastBeat ?? 1e9))) };
}
