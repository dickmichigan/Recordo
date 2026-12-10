'use strict';
const $ = (id) => document.getElementById(id);
let cfg = null;
let savedTimer = null;

function flashSaved(text = 'Saved') {
  $('saved').textContent = text;
  $('saved').style.opacity = 1;
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => { $('saved').style.opacity = 0; }, 1400);
}

function ensureOption(select, value, label) {
  if (![...select.options].some((o) => o.value === String(value))) select.add(new Option(label, String(value)));
}

function pretty(accel) {
  return accel.replace(/CommandOrControl|CmdOrCtrl/g, recordo.platform === 'darwin' ? 'Cmd' : 'Ctrl')
    .replace(/Control/g, 'Ctrl').replace(/\+/g, ' + ');
}

async function load() {
  cfg = await recordo.invoke('settings:get');
  $('audioRow').hidden = cfg.platform !== 'win32';
  ensureOption($('autoClose'), cfg.editorAutoCloseSec, `${cfg.editorAutoCloseSec} seconds`);
  ensureOption($('discordLimit'), cfg.discordLimitMB, `${cfg.discordLimitMB} MB`);
  ensureOption($('gifWidth'), cfg.gifMaxWidth, String(cfg.gifMaxWidth));
  for (const el of document.querySelectorAll('[data-key]')) {
    const v = cfg[el.dataset.key];
    if (el.type === 'checkbox') el.checked = !!v;
    else el.value = String(v);
  }
  $('hotkey').textContent = pretty(cfg.hotkey);
  $('outputDir').textContent = cfg.outputDir;
  $('outputDir').title = cfg.outputDir;
}

async function save(patch) {
  const res = await recordo.invoke('settings:set', patch);
  if (res && res.ok) flashSaved();
  cfg = { ...cfg, ...patch };
}

for (const el of document.querySelectorAll('[data-key]')) {
  el.addEventListener('change', () => {
    const v = el.type === 'checkbox' ? el.checked : el.dataset.type === 'number' ? Number(el.value) : el.value;
    save({ [el.dataset.key]: v });
  });
}

// ---- hotkey capture
const CODE_KEYS = {
  Space: 'Space', Enter: 'Enter', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert',
  Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', PrintScreen: 'PrintScreen', Pause: 'Pause',
  ScrollLock: 'Scrolllock', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\',
  Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/',
};
let listening = false;

function keyName(code) {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^F\d{1,2}$/.test(code)) return code;
  if (/^Numpad\d$/.test(code)) return `num${code.slice(6)}`;
  return CODE_KEYS[code] || null;
}

function toAccelerator(e) {
  const key = keyName(e.code);
  if (!key) return null; // modifier on its own
  const mods = [];
  if (e.ctrlKey) mods.push('Control');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push(recordo.platform === 'darwin' ? 'Command' : 'Super');
  const standalone = /^F\d+$|^PrintScreen$|^Pause$|^Scrolllock$/.test(key);
  if (!mods.length && !standalone) return { error: 'Add Ctrl, Alt or Shift (or use an F-key).' };
  return [...mods, key].join('+');
}

function showMsg(text, ok = false) {
  $('hotkeyMsg').hidden = !text;
  $('hotkeyMsg').textContent = text || '';
  $('hotkeyMsg').className = ok ? 'msg ok' : 'msg';
}

async function startListening() {
  listening = true;
  await recordo.invoke('settings:suspend-hotkey', true);
  $('hotkey').textContent = 'Press a shortcut…';
  $('hotkey').classList.add('listening');
  $('changeHotkey').textContent = 'Cancel';
  showMsg('');
}

async function stopListening(accel) {
  listening = false;
  $('hotkey').classList.remove('listening');
  $('changeHotkey').textContent = 'Change…';
  if (accel) {
    const res = await recordo.invoke('settings:hotkey', accel);
    if (res.ok) { cfg.hotkey = accel; flashSaved(); showMsg(`Hotkey set to ${pretty(accel)}.`, true); } else showMsg(res.error);
  } else {
    await recordo.invoke('settings:suspend-hotkey', false);
  }
  $('hotkey').textContent = pretty(cfg.hotkey);
}

function onKey(e) {
  if (!listening) return;
  e.preventDefault();
  if (e.code === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey) return stopListening(null);
  // Windows delivers PrintScreen only on keyup.
  if (e.type === 'keyup' && e.code !== 'PrintScreen') return;
  const accel = toAccelerator(e);
  if (!accel) return;
  if (accel.error) return showMsg(accel.error);
  stopListening(accel);
}
window.addEventListener('keydown', onKey, true);
window.addEventListener('keyup', onKey, true);
window.addEventListener('blur', () => listening && stopListening(null));
$('changeHotkey').onclick = () => (listening ? stopListening(null) : startListening());

// ---- folder, file, reset
$('browse').onclick = async () => {
  const dir = await recordo.invoke('settings:browse');
  if (dir) { await save({ outputDir: dir }); $('outputDir').textContent = dir; $('outputDir').title = dir; }
};
$('openFolder').onclick = () => recordo.invoke('settings:open-folder');
$('openFile').onclick = () => recordo.invoke('settings:open-file');
$('reset').onclick = async () => {
  if (!confirm('Reset all settings to their defaults?')) return;
  const res = await recordo.invoke('settings:reset');
  await load();
  flashSaved('Reset to defaults');
  showMsg(res && !res.ok ? res.error : '');
};

recordo.on('settings:changed', load); // e.g. toggled from the tray menu
load();
