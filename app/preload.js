const { contextBridge, ipcRenderer, webUtils } = require('electron');
const names = ['init', 'pick', 'add', 'audio', 'analysis', 'saveAnalysis', 'meta', 'remove', 'settings', 'show', 'model', 'stems', 'separate', 'recStart', 'recData', 'recStop', 'reveal', 'stemSpace'];
const api = {};
for (const n of names) api[n] = async (...a) => { const r = await ipcRenderer.invoke(n, ...a); if (r.error) throw new Error(r.error); return r.ok; };
api.pathOf = (f) => webUtils.getPathForFile(f);
api.onStems = (cb) => ipcRenderer.on('stems', (_e, m) => cb(m));
contextBridge.exposeInMainWorld('api', api);
