import { MixEngine } from './engine.js';
class Mixer extends AudioWorkletProcessor {
  constructor() {
    super(); this.e = new MixEngine(sampleRate); this.n = 0; this.rec = null; this.mono = new Float32Array(128);
    this.port.onmessage = ({ data }) => this.on(data);
  }
  junk(d) {                      // hand big buffers back so they are not freed on the audio thread
    const b = []; const take = (a) => { if (a && a.buffer.byteLength && !b.includes(a.buffer)) b.push(a.buffer); };
    d.src?.forEach(take); d.stems?.flat().forEach(take); if (b.length) this.port.postMessage({ junk: b }, b);
  }
  on(m) {
    const e = this.e, d = e.decks[m.deck];
    switch (m.cmd) {
      case 'load': if (e.tr) e.cancel(); this.junk(d); d.load(m.track); break;
      case 'unload': if (e.tr) e.cancel(); this.junk(d); d.unload(); break;
      case 'stems': d.setStems(m.stems); break;
      case 'grid': { d.setGrid(m.beats, m.downbeat); break; }
      case 'play': e.play(m.deck, m.on); break;
      case 'point': e.toPoint(m.deck, m.pos, m.lead); break;
      case 'echoOut': e.echoOut(m.deck, m.on); break;
      case 'seek': d.jump(m.pos); d.loop = null; d.out = false; if (d.sync && d.playing && !m.free && e.decks[1 - m.deck].playing) e._relock(d, e.decks[1 - m.deck], true); break;
      case 'sync': e.setSync(m.deck, m.on); break;
      case 'speed': d.speed = m.value; if (d.sync) { d.sync = false; d.lock = null; } break;
      case 'nudge': d.nudge = m.value; break;
      case 'param': d.user[m.name] = m.value; break;
      case 'stemGains': d.stemUser = m.value; break;
      case 'keylock': d.keylock = m.on; break;
      case 'loop': d.loop = m.loop; if (m.loop && d.pos >= m.loop.end) d.jump(m.loop.start + (d.pos - m.loop.start) % (m.loop.end - m.loop.start)); break;
      case 'scratch': if (m.target === null) d.scratch = null; else d.scratch = { target: m.target }; break;
      case 'xfader': e.xfader = m.value; break;
      case 'curve': e.curve = m.value; break;
      case 'volume': e.volume = m.value; break;
      case 'transition': e.transition(m.t); break;
      case 'cancel': e.cancel(); break;
      case 'record': this.rec = m.on ? { b: new Int16Array(16384), i: 0 } : (this.flush(), null); if (!m.on) this.port.postMessage({ recEnd: true }); break;
    }
  }
  flush() { if (this.rec?.i) { const b = this.rec.b.slice(0, this.rec.i); this.port.postMessage({ rec: b }, [b.buffer]); this.rec.i = 0; } }
  process(_in, [out]) {
    const L = out[0], R = out[1] || this.mono; this.e.process(L, R, L.length);
    if (this.rec) { for (let i = 0; i < L.length; i++) { this.rec.b[this.rec.i++] = L[i] * 32767; this.rec.b[this.rec.i++] = R[i] * 32767; } if (this.rec.i >= this.rec.b.length) this.flush(); }
    if (++this.n % 8 === 0) { const s = this.e.state(); s.time = currentTime; s.events = this.e.events.splice(0); this.port.postMessage(s); }
    return true;
  }
}
registerProcessor('mixer', Mixer);
