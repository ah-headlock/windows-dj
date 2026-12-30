import { analyse } from './analysis.js';
onmessage = ({ data: { id, L, R, sr } }) => {
  try { const a = analyse(L, R, sr, (p) => postMessage({ id, progress: p })); postMessage({ id, result: a, L, R }, [L.buffer, R.buffer]); }
  catch (e) { postMessage({ id, error: e.message }); }
};
