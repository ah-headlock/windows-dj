// Keyboard shortcuts: what can be mapped, the defaults, and the rules for changing them.
// A key is stored by its place on the keyboard ("BracketLeft"), with any modifiers in front.
export const ACTIONS = [
  ['Selected deck', [
    ['play', 'Play or pause', 'Space'], ['start', 'Go to the start of the song', 'BracketLeft'], ['cue', 'Set the cue, or go back to it', 'BracketRight'],
    ['back', 'Back 16 beats', 'ArrowLeft'], ['forward', 'Forward 16 beats', 'ArrowRight'], ['sync', 'Sync to the other deck', 'KeyS'], ['keylock', 'Key lock', 'KeyK'],
    ['echo', 'Echo out', 'KeyF'], ['loop', 'Loop on or off', 'KeyL'], ['loopShorter', 'Shorter loop', 'Minus'], ['loopLonger', 'Longer loop', 'Equal'],
    ['vocals', 'Isolate the vocals', 'KeyV'], ['beat', 'Isolate the beat', 'KeyB'], ['drums', 'Isolate the drums', 'KeyD'],
    ['point1', 'Point 1: save or jump', 'Digit1'], ['point2', 'Point 2', 'Digit2'], ['point3', 'Point 3', 'Digit3'], ['point4', 'Point 4', 'Digit4'],
  ]],
  ['Whole app', [['switch', 'Select the other deck', 'KeyX'], ['mix', 'Mix now', 'KeyM'], ['auto', 'Auto-mix on or off', 'KeyA'], ['record', 'Start or stop recording', null]]],
  ['Left deck, even when it is not selected', [['play0', 'Play or pause', 'KeyQ'], ['cue0', 'Cue point', 'KeyW'], ['sync0', 'Sync', 'KeyE'], ['loop0', 'Loop on or off', 'KeyR']]],
  ['Right deck, even when it is not selected', [['play1', 'Play or pause', 'KeyP'], ['cue1', 'Cue point', 'KeyO'], ['sync1', 'Sync', 'KeyI'], ['loop1', 'Loop on or off', 'KeyU']]],
];
export const DEFAULTS = Object.fromEntries(ACTIONS.flatMap(([, list]) => list.map(([id, , key]) => [id, key])));
export const NAMES = Object.fromEntries(ACTIONS.flatMap(([g, list]) => list.map(([id, name]) => [id, g.startsWith('Left') ? `${name} (left deck)` : g.startsWith('Right') ? `${name} (right deck)` : name])));

export function readKeys(saved) {      // saved choices over the defaults, ignoring anything unknown
  const keys = { ...DEFAULTS }, own = saved && typeof saved === 'object' ? saved : {};
  for (const id in own) if (id in keys && (own[id] === null || typeof own[id] === 'string')) keys[id] = own[id];
  const chosen = new Set(Object.keys(own).filter((id) => id in keys && own[id]).map((id) => own[id]));
  for (const id in keys) if (!(id in own) && chosen.has(keys[id])) keys[id] = null; // a default gives way to a choice
  return keys;
}
export function assign(keys, id, combo) { // one key does one thing: the previous owner loses it
  const from = combo && Object.keys(keys).find((k) => k !== id && keys[k] === combo);
  return { keys: { ...keys, ...(from ? { [from]: null } : {}), [id]: combo }, from: from || null };
}
const MODS = /^(Control|Shift|Alt|Meta)(Left|Right)$/;
export function comboOf(e) {
  if (!e.code || MODS.test(e.code) || e.metaKey) return null;
  return [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.code].filter(Boolean).join('+');
}
export const RESERVED = ['Tab', 'Shift+Tab', 'Enter', 'Escape', 'Alt+F4'];
const WORDS = { BracketLeft: '[', BracketRight: ']', Minus: '-', Equal: '=', Comma: ',', Period: '.', Slash: '/', Backslash: '\\', Semicolon: ';', Quote: "'", Backquote: '`', ArrowLeft: 'Left arrow', ArrowRight: 'Right arrow', ArrowUp: 'Up arrow', ArrowDown: 'Down arrow', PageUp: 'Page up', PageDown: 'Page down' };
export function label(combo) {
  if (!combo) return 'None';
  const p = combo.split('+'), c = p.pop();
  return [...p, WORDS[c] || c.replace(/^(Key|Digit)/, '').replace(/^Numpad(.+)/, 'Numpad $1')].join(' + ');
}
