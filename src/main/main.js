'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL } = require('url');
const {
  app, BrowserWindow, Tray, Menu, globalShortcut, screen, desktopCapturer,
  session, ipcMain, Notification, shell, dialog,
} = require('electron');
const config = require('./config');
const ffmpeg = require('./ffmpeg');
const { copyFileToClipboard } = require('./clipboard');
const { makeTrayIcon } = require('./icon');

const RENDERER = path.join(__dirname, '..', 'renderer');
const PRELOAD = path.join(__dirname, '..', 'preload.js');
const TEMP_DIR = path.join(os.tmpdir(), 'recordo');
const SELFTEST = process.argv.includes('--selftest');

// Self-test uses its own profile so it can run next to a normal instance.
if (SELFTEST) app.setPath('userData', path.join(app.getPath('userData'), 'selftest'));
if (!SELFTEST && !app.requestSingleInstanceLock()) {
  app.quit();
  return;
}
app.setAppUserModelId('com.recordo.app');

let tray = null;
let state = 'idle'; // idle | selecting | ready | recording | finishing
let overlays = [];
let rec = null; // active recording
const clips = new Map(); // webContents id of editor -> clip
let nextId = 1;
let sessionKeys = []; // Enter/Esc, only while a region is ready or recording

const webPrefs = (extra = {}) => ({
  preload: PRELOAD, contextIsolation: true, nodeIntegration: false, sandbox: true, ...extra,
});

// ---------------------------------------------------------------- startup

app.whenReady().then(() => {
  config.load(app.getPath('userData'));
  fs.mkdirSync(TEMP_DIR, { recursive: true });
  cleanTemp();
  if (process.platform === 'darwin') app.dock?.hide();
  session.defaultSession.setDisplayMediaRequestHandler(handleDisplayMedia);
  if (SELFTEST) return runSelfTest();
  createTray();
  registerHotkey();
});

app.on('second-instance', () => onHotkey());
app.on('window-all-closed', () => { /* keep running in the tray */ });
app.on('will-quit', () => globalShortcut.unregisterAll());

function cleanTemp() {
  const dayAgo = Date.now() - 24 * 3600 * 1000;
  for (const f of fs.readdirSync(TEMP_DIR)) {
    const p = path.join(TEMP_DIR, f);
    try { if (fs.statSync(p).mtimeMs < dayAgo) fs.rmSync(p, { force: true }); } catch { /* in use */ }
  }
}

function notify(title, body) {
  if (SELFTEST) return console.log(`[notify] ${title}: ${body}`);
  if (Notification.isSupported()) new Notification({ title, body, silent: true }).show();
}

// ---------------------------------------------------------------- hotkey + tray

function registerHotkey() {
  globalShortcut.unregisterAll();
  const key = config.get().hotkey;
  let ok = false;
  try { ok = globalShortcut.register(key, onHotkey); } catch { ok = false; }
  if (!ok) {
    notify('Recordo: hotkey unavailable',
      `Couldn't register ${key} (another app may own it). Use the tray icon, or set "hotkey" in ${config.file()} and restart.`);
  }
}

function onHotkey() {
  if (state === 'idle') startSelection();
  else if (state === 'selecting') cancelSelection();
  else if (state === 'ready') beginRecording();
  else if (state === 'recording') stopRecording();
}

/** Temporarily owns plain keys (Enter/Esc) system-wide; cleared when the session ends. */
function setSessionKeys(map) {
  for (const k of sessionKeys) globalShortcut.unregister(k);
  sessionKeys = [];
  for (const [key, fn] of Object.entries(map)) {
    try { if (globalShortcut.register(key, fn)) sessionKeys.push(key); } catch { /* taken */ }
  }
  return sessionKeys;
}

function createTray() {
  tray = new Tray(makeTrayIcon(false));
  tray.setToolTip('Recordo');
  tray.on('click', onHotkey);
  updateTray();
}

function setCfg(patch) {
  config.set(patch);
  updateTray();
}

function updateTray() {
  if (!tray) return;
  const cfg = config.get();
  const recording = state === 'recording';
  tray.setImage(makeTrayIcon(recording));
  tray.setToolTip(recording ? 'Recordo — recording (click to stop)'
    : state === 'ready' ? 'Recordo — ready (click or Enter to record)' : 'Recordo — click to record a region');
  const radio = (key, value, label) => ({ label, type: 'radio', checked: cfg[key] === value, click: () => setCfg({ [key]: value }) });
  const top = recording
    ? [{ label: 'Stop recording', accelerator: cfg.hotkey, registerAccelerator: false, click: stopRecording }]
    : state === 'ready'
      ? [{ label: 'Start recording', accelerator: 'Enter', registerAccelerator: false, click: beginRecording },
        { label: 'Cancel', accelerator: 'Esc', registerAccelerator: false, click: () => abortRecording(null) }]
      : [{ label: 'Record region…', accelerator: cfg.hotkey, registerAccelerator: false, enabled: state === 'idle', click: startSelection }];
  tray.setContextMenu(Menu.buildFromTemplate([
    ...top,
    { type: 'separator' },
    { label: 'Frame rate', submenu: [15, 30, 60].map((f) => radio('fps', f, `${f} fps`)) },
    {
      label: 'Record system audio (default output)', type: 'checkbox', checked: cfg.audio, visible: process.platform === 'win32',
      click: (mi) => setCfg({ audio: mi.checked }),
    },
    { label: 'Record microphone (default input)', type: 'checkbox', checked: cfg.mic, click: (mi) => setCfg({ mic: mi.checked }) },
    {
      label: 'Start recording immediately', type: 'checkbox', checked: cfg.startImmediately,
      click: (mi) => setCfg({ startImmediately: mi.checked }),
    },
    {
      label: 'After recording',
      submenu: [
        radio('afterRecording', 'editor', 'Open editor'),
        radio('afterRecording', 'copy-mp4', 'Copy MP4 to clipboard (Discord-sized)'),
        radio('afterRecording', 'copy-gif', 'Copy GIF to clipboard (Discord-sized)'),
      ],
    },
    {
      label: 'Launch at login', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin,
      click: (mi) => app.setLoginItemSettings({ openAtLogin: mi.checked }),
    },
    { type: 'separator' },
    { label: 'Open recordings folder', click: () => { fs.mkdirSync(cfg.outputDir, { recursive: true }); shell.openPath(cfg.outputDir); } },
    { label: 'Open settings file', click: () => shell.openPath(config.file()) },
    { type: 'separator' },
    { label: 'Quit Recordo', click: () => app.quit() },
  ]));
}

// ---------------------------------------------------------------- region selection

function startSelection() {
  if (state !== 'idle') return onHotkey();
  state = 'selecting';
  const active = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  for (const d of screen.getAllDisplays()) {
    const win = new BrowserWindow({
      ...d.bounds, frame: false, transparent: true, resizable: false, movable: false,
      minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true,
      alwaysOnTop: true, hasShadow: false, show: false, enableLargerThanScreen: true,
      webPreferences: webPrefs(),
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setBounds(d.bounds); // re-apply: Windows can mis-size on mixed-DPI setups
    win.loadFile(path.join(RENDERER, 'overlay.html'), { query: { displayId: String(d.id) } });
    win.once('ready-to-show', () => {
      win.setBounds(d.bounds);
      win.show();
      if (d.id === active.id) win.focus();
    });
    overlays.push(win);
  }
  updateTray();
}

function closeOverlays() {
  for (const w of overlays) if (!w.isDestroyed()) w.destroy();
  overlays = [];
}

function cancelSelection() {
  closeOverlays();
  state = 'idle';
  updateTray();
}

ipcMain.on('overlay:cancel', () => state === 'selecting' && cancelSelection());
ipcMain.on('overlay:select', (_e, { displayId, rect }) => {
  if (state !== 'selecting') return;
  const display = screen.getAllDisplays().find((d) => String(d.id) === String(displayId));
  closeOverlays();
  if (!display) return cancelSelection();
  // Give the compositor a moment to remove the dimmed overlay before capture starts.
  setTimeout(() => startSession(display, rect), 200);
});

// ---------------------------------------------------------------- recording

function clampRect(r, b) {
  const x = Math.max(0, Math.min(Math.round(r.x), b.width - 16));
  const y = Math.max(0, Math.min(Math.round(r.y), b.height - 16));
  return {
    x, y,
    width: Math.max(16, Math.min(Math.round(r.width), b.width - x)),
    height: Math.max(16, Math.min(Math.round(r.height), b.height - y)),
  };
}

async function handleDisplayMedia(_request, callback) {
  try {
    if (!rec) return callback({});
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
    const displays = screen.getAllDisplays();
    const idx = displays.findIndex((d) => d.id === rec.job.displayId);
    const source = sources.find((s) => s.display_id === String(rec.job.displayId))
      || (sources.length === displays.length ? sources[idx] : sources[0]);
    const res = { video: source };
    if (rec.job.audio) res.audio = 'loopback';
    callback(res);
  } catch (err) {
    console.error('display media handler failed', err);
    callback({});
  }
}

/**
 * Shows the border + control bar for the chosen region and prepares capture.
 * Recording starts on Enter / Record / hotkey, or right away with startImmediately.
 */
function startSession(display, rectIn, overrides = {}) {
  const cfg = config.get();
  const rect = clampRect(rectIn, display.bounds);
  const id = nextId++;
  const file = path.join(TEMP_DIR, `rec-${Date.now()}-${id}.webm`);
  const abs = { x: display.bounds.x + rect.x, y: display.bounds.y + rect.y, width: rect.width, height: rect.height };
  rec = {
    job: {
      id, displayId: display.id, rect,
      displayBounds: { width: display.bounds.width, height: display.bounds.height },
      fps: cfg.fps, audio: !!cfg.audio && process.platform === 'win32', mic: !!cfg.mic,
      startImmediately: !!cfg.startImmediately, ...overrides,
    },
    file, out: fs.createWriteStream(file), abs,
  };
  rec.frame = createFrameWindow(abs, display.bounds);
  rec.toolbar = createToolbarWindow(abs, display.bounds);
  state = 'ready';
  if (!rec.job.startImmediately) {
    const keys = setSessionKeys({ Enter: beginRecording, Escape: () => abortRecording(null) });
    // If Enter couldn't be claimed globally, focus the bar so its own key handler gets it.
    if (!keys.includes('Enter')) rec.focusToolbar = true;
  }
  updateTray();
}

function beginRecording() {
  if (state === 'ready' && rec?.toolbar && !rec.toolbar.isDestroyed()) rec.toolbar.webContents.send('recorder:start');
}

/** Red border just *outside* the recorded area, click-through and hidden from capture. */
function createFrameWindow(abs, db) {
  const B = 3;
  const x = Math.max(db.x, abs.x - B);
  const y = Math.max(db.y, abs.y - B);
  const r = Math.min(db.x + db.width, abs.x + abs.width + B);
  const btm = Math.min(db.y + db.height, abs.y + abs.height + B);
  const win = new BrowserWindow({
    x, y, width: r - x, height: btm - y, frame: false, transparent: true, resizable: false, movable: false,
    focusable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: false, show: false,
    enableLargerThanScreen: true, webPreferences: webPrefs(),
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setIgnoreMouseEvents(true);
  win.setContentProtection(true);
  win.loadFile(path.join(RENDERER, 'frame.html'));
  win.once('ready-to-show', () => { win.setBounds({ x, y, width: r - x, height: btm - y }); win.showInactive(); });
  return win;
}

/** Small control bar; it also hosts the capture/encode pipeline (toolbar.js). */
function createToolbarWindow(abs, db) {
  const W = 340, H = 44, GAP = 10;
  let y = abs.y + abs.height + GAP;
  if (y + H > db.y + db.height) y = abs.y - H - GAP;
  if (y < db.y) y = abs.y + abs.height - H - GAP; // full-height region: inside (hidden from capture)
  const x = Math.round(Math.max(db.x, Math.min(abs.x + abs.width / 2 - W / 2, db.x + db.width - W)));
  const win = new BrowserWindow({
    x, y, width: W, height: H, frame: false, transparent: true, resizable: false,
    minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true,
    alwaysOnTop: true, hasShadow: false, show: false,
    webPreferences: webPrefs({ backgroundThrottling: false }),
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setContentProtection(true);
  win.loadFile(path.join(RENDERER, 'toolbar.html'));
  win.once('ready-to-show', () => {
    if (rec?.focusToolbar) { win.show(); win.focus(); } else win.showInactive();
  });
  win.on('closed', () => {
    if (rec && rec.toolbar === win) abortRecording('Recording window was closed.');
  });
  return win;
}

function stopRecording() {
  if (state === 'recording' && rec?.toolbar && !rec.toolbar.isDestroyed()) rec.toolbar.webContents.send('recorder:stop');
}

function destroyRecWindows(r) {
  for (const w of [r.toolbar, r.frame]) if (w && !w.isDestroyed()) w.destroy();
}

function endStream(out) {
  return new Promise((resolve) => out.end(resolve));
}

async function abortRecording(message) {
  if (!rec) return;
  const r = rec;
  rec = null;
  setSessionKeys({});
  destroyRecWindows(r);
  await endStream(r.out);
  fs.rmSync(r.file, { force: true });
  state = 'idle';
  updateTray();
  if (message) notify('Recordo', message);
  if (SELFTEST) { console.error('[selftest] aborted:', message); app.exit(1); }
}

const fromToolbar = (e) => rec && rec.toolbar && !rec.toolbar.isDestroyed() && e.sender === rec.toolbar.webContents;

ipcMain.handle('recorder:job', (e) => (fromToolbar(e) ? rec.job : null));
ipcMain.handle('recorder:started', (e) => {
  if (!fromToolbar(e) || state !== 'ready') return;
  state = 'recording';
  setSessionKeys({ Escape: stopRecording });
  updateTray();
});
ipcMain.on('recorder:chunk', (e, chunk) => { if (fromToolbar(e)) rec.out.write(Buffer.from(chunk)); });
ipcMain.handle('recorder:cancel', (e) => { if (fromToolbar(e)) setImmediate(() => abortRecording(null)); });
ipcMain.handle('recorder:error', (e, msg) => { if (fromToolbar(e)) setImmediate(() => abortRecording(`Recording failed: ${msg}`)); });
ipcMain.handle('recorder:done', (e, info) => { if (fromToolbar(e)) setImmediate(() => finishRecording(info)); });

async function finishRecording({ durationMs, width, height, hasAudio }) {
  if (!rec || state !== 'recording') return;
  state = 'finishing';
  const r = rec;
  rec = null;
  setSessionKeys({});
  destroyRecWindows(r);
  await endStream(r.out);
  updateTray();

  let file = r.file;
  try {
    const fixed = file.replace(/\.webm$/, '.fixed.webm');
    await ffmpeg.remux(file, fixed);
    fs.rmSync(file, { force: true });
    file = fixed;
  } catch (err) {
    console.warn('remux failed, using raw recording:', err.message);
  }
  state = 'idle';
  updateTray();

  const clip = { id: r.job.id, file, durationMs, width, height, hasAudio: !!hasAudio };
  if (SELFTEST) return selfTestExports(clip);
  const after = config.get().afterRecording;
  if (after === 'copy-mp4' || after === 'copy-gif') quickCopy(clip, after === 'copy-gif' ? 'gif' : 'mp4');
  else openEditor(clip);
}

// ---------------------------------------------------------------- export

const stamp = () => new Date().toISOString().replace('T', '_').replace(/:/g, '-').slice(0, 19);
const fmtSize = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

function uniquePath(dir, base, ext) {
  let p = path.join(dir, `${base}.${ext}`);
  for (let i = 2; fs.existsSync(p); i++) p = path.join(dir, `${base}-${i}.${ext}`);
  return p;
}

async function exportClip(clip, opts) {
  const cfg = config.get();
  const format = ['mp4', 'gif', 'webm'].includes(opts.format) ? opts.format : 'mp4';
  const duration = clip.durationMs / 1000;
  const start = Math.max(0, Number(opts.start) || 0);
  const endRaw = Number(opts.end);
  const end = endRaw > start ? Math.min(endRaw, duration) : duration;
  const trimmed = start > 0.05 || end < duration - 0.05;
  const len = Math.max(0.1, end - start);
  const out = opts.dest || uniquePath(cfg.outputDir, `Recordo_${stamp()}`, format);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const o = {
    start, len, trimmed, onProgress: opts.onProgress,
    hasAudio: clip.hasAudio && !opts.mute,
    stripAudio: clip.hasAudio && !!opts.mute,
    targetBytes: opts.discord ? cfg.discordLimitMB * 1e6 * 0.95 : null,
    gifFps: Number(opts.gifFps) || cfg.gifFps,
    gifMaxWidth: opts.gifMaxWidth != null ? Number(opts.gifMaxWidth) || 0 : cfg.gifMaxWidth,
  };
  if (format === 'mp4') await ffmpeg.toMp4(clip.file, out, o);
  else if (format === 'gif') await ffmpeg.toGif(clip.file, out, o);
  else await ffmpeg.toWebm(clip.file, out, o);
  return { path: out, size: fs.statSync(out).size, name: path.basename(out) };
}

async function quickCopy(clip, format) {
  try {
    const res = await exportClip(clip, { format, discord: true });
    await copyFileToClipboard(res.path);
    fs.rmSync(clip.file, { force: true });
    notify('Copied to clipboard', `${res.name} (${fmtSize(res.size)}) — paste into Discord with Ctrl+V.`);
  } catch (err) {
    notify('Recordo: export failed', err.message.split('\n')[0]);
    openEditor(clip);
  }
}

// ---------------------------------------------------------------- editor

function openEditor(clip) {
  const win = new BrowserWindow({
    width: 900, height: 700, minWidth: 560, minHeight: 460, show: false,
    title: 'Recordo', backgroundColor: '#17181c', autoHideMenuBar: true,
    webPreferences: webPrefs(),
  });
  win.setMenuBarVisibility(false);
  const wcId = win.webContents.id;
  clips.set(wcId, clip);
  win.loadFile(path.join(RENDERER, 'editor.html'));
  win.once('ready-to-show', () => { win.show(); win.focus(); });
  win.on('closed', () => {
    clips.delete(wcId);
    setTimeout(() => fs.rm(clip.file, { force: true }, () => {}), 500);
  });
}

ipcMain.handle('editor:get', (e) => {
  const clip = clips.get(e.sender.id);
  if (!clip) return null;
  const cfg = config.get();
  return {
    ...clip, fileUrl: pathToFileURL(clip.file).href,
    discordLimitMB: cfg.discordLimitMB, gifFps: cfg.gifFps, gifMaxWidth: cfg.gifMaxWidth,
  };
});

ipcMain.handle('editor:export', async (e, opts) => {
  const clip = clips.get(e.sender.id);
  if (!clip) throw new Error('Recording no longer available.');
  let dest = null;
  if (opts.action === 'saveAs') {
    const ext = opts.format;
    const res = await dialog.showSaveDialog(BrowserWindow.fromWebContents(e.sender), {
      defaultPath: path.join(config.get().outputDir, `Recordo_${stamp()}.${ext}`),
      filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
    });
    if (res.canceled || !res.filePath) return { canceled: true };
    dest = res.filePath;
  }
  const result = await exportClip(clip, {
    ...opts, dest, onProgress: (p) => !e.sender.isDestroyed() && e.sender.send('editor:progress', p),
  });
  if (opts.action === 'copy') await copyFileToClipboard(result.path);
  return result;
});

ipcMain.handle('editor:reveal', (_e, p) => shell.showItemInFolder(p));

// ---------------------------------------------------------------- self-test (npm run selftest)

function runSelfTest() {
  const d = screen.getPrimaryDisplay();
  console.log('[selftest] display', JSON.stringify(d.bounds), 'scale', d.scaleFactor);
  console.log('[selftest] ffmpeg', ffmpeg.ffmpegPath());
  const fail = (msg) => { console.error('[selftest] FAIL', msg); app.exit(1); };
  state = 'selecting';
  startSession(d, { x: 50, y: 50, width: 641, height: 361 },
    { startImmediately: false, audio: process.platform === 'win32', mic: process.env.RECORDO_MIC === '1' });
  console.log(`[selftest] ready state, session keys: ${sessionKeys.join(', ') || 'none'}`);
  setTimeout(() => {
    if (state !== 'ready') return fail(`expected ready state, got ${state}`);
    if (rec.out.bytesWritten > 0) return fail('recording started before Enter');
    console.log('[selftest] still waiting after 2 s, nothing recorded: ok. Pressing Enter.');
    if (process.env.RECORDO_SNAP) snapToolbar(path.join(process.env.RECORDO_SNAP, 'toolbar-ready.png'));
    sessionKeys.includes('Enter') ? beginRecording() : rec.toolbar.webContents.send('recorder:start');
    setTimeout(async () => {
      if (state !== 'recording') return fail(`expected recording state, got ${state}`);
      console.log(`[selftest] recording, session keys: ${sessionKeys.join(', ')}`);
      const audioSrc = await rec.toolbar.webContents.executeJavaScript("document.getElementById('info').title");
      console.log(`[selftest] audio sources: ${audioSrc}`);
      if (process.env.RECORDO_SNAP) await snapToolbar(path.join(process.env.RECORDO_SNAP, 'toolbar-recording.png'));
      stopRecording(); // what Esc does while recording
    }, 3000);
  }, 2000);
  setTimeout(() => fail('timed out'), 120000);
}

async function snapToolbar(file) {
  const img = await rec.toolbar.webContents.capturePage();
  fs.writeFileSync(file, img.toPNG());
}

async function selfTestExports(clip) {
  console.log('[selftest] recorded', JSON.stringify({ ...clip, size: fs.statSync(clip.file).size }));
  const outDir = path.join(TEMP_DIR, 'selftest');
  fs.rmSync(outDir, { recursive: true, force: true });
  const audioOf = async (f) => /Audio:/.test(await ffmpeg.describe(f));
  try {
    if (!clip.hasAudio) throw new Error('recording has no audio track');
    const cases = [
      ['mp4', false, false], ['mp4', true, false], ['mp4', false, true], ['gif', true, false],
      ['webm', false, false], ['webm', false, true], ['webm', true, false],
    ];
    for (const [format, discord, mute] of cases) {
      const name = `out-${discord ? 'discord' : 'full'}${mute ? '-muted' : ''}.${format}`;
      const res = await exportClip(clip, { format, discord, mute, dest: path.join(outDir, name), start: format === 'webm' && !discord ? 0 : 0.5 });
      const audio = await audioOf(res.path);
      const want = format !== 'gif' && !mute;
      console.log(`[selftest] ${name}: ${fmtSize(res.size)}, audio=${audio}`);
      if (audio !== want) throw new Error(`${name}: expected audio=${want}`);
    }
    await copyFileToClipboard(path.join(outDir, 'out-discord.mp4'));
    console.log('[selftest] clipboard copy ok');
    console.log('[selftest] PASS');
    app.exit(0);
  } catch (err) {
    console.error('[selftest] FAIL', err);
    app.exit(1);
  }
}
