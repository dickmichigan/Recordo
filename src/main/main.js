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
let state = 'idle'; // idle | selecting | pending (region chosen, bar opening) | ready | recording | finishing
let overlays = [];
let rec = null; // active recording
let post = null; // outline + bar kept after recording while its clip is being edited/exported
let settingsWin = null;
const clips = new Map(); // webContents id of editor -> clip
let nextId = 1;
let sessionKeys = []; // Enter/Esc, only from region selection until recording stops
let beginQueued = false; // Enter pressed while the session was still opening
let cancelPending = false; // Esc pressed while the session was still opening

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

function tryRegister(key) {
  try { return globalShortcut.register(key, onHotkey); } catch { return false; }
}

function registerHotkey() {
  const key = config.get().hotkey;
  if (!tryRegister(key)) {
    notify('Recordo: hotkey unavailable',
      `Couldn't register ${key} (another app may own it). Use the tray icon, or pick another hotkey in Settings.`);
  }
}

/** Switches the global hotkey; keeps the old one if the new one can't be registered. */
function changeHotkey(key) {
  const old = config.get().hotkey;
  if (key === old) {
    if (!globalShortcut.isRegistered(old)) tryRegister(old);
    return { ok: true };
  }
  if (globalShortcut.isRegistered(old)) globalShortcut.unregister(old);
  if (!tryRegister(key)) {
    tryRegister(old);
    return { ok: false, error: `${key} is taken by another app or isn't a valid shortcut.` };
  }
  config.set({ hotkey: key });
  updateTray();
  return { ok: true };
}

// In dev (npm start / run.bat) the login item must launch electron.exe *with this app's path*.
const loginItemOpts = () => (app.isPackaged ? {} : { path: process.execPath, args: [app.getAppPath()] });
const getLaunchAtLogin = () => app.getLoginItemSettings(loginItemOpts()).openAtLogin;
const setLaunchAtLogin = (on) => app.setLoginItemSettings({ openAtLogin: !!on, ...loginItemOpts() });

function onHotkey() {
  if (state === 'idle') startSelection();
  else if (state === 'selecting') cancelSelection();
  else if (state === 'ready') beginRecording();
  else if (state === 'recording') stopRecording();
}

/**
 * Enter: while selecting, records the whole screen under the mouse; afterwards it starts
 * recording. So hotkey -> Enter -> Enter records full screen, even when double-tapped.
 */
function onEnter() {
  if (state === 'selecting') selectFullScreen();
  else if (state === 'pending') beginQueued = true;
  else if (state === 'ready') beginRecording();
}

function onEscape() {
  if (state === 'selecting') cancelSelection();
  else if (state === 'pending') { beginQueued = false; cancelPending = true; }
  else if (state === 'ready') abortRecording(null);
  else if (state === 'recording') stopRecording();
}

function selectFullScreen() {
  const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  chooseRegion(d, { x: 0, y: 0, width: d.bounds.width, height: d.bounds.height });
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
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send('settings:changed');
}

function updateTray() {
  if (!tray) return;
  const cfg = config.get();
  const recording = state === 'recording';
  tray.setImage(makeTrayIcon(recording));
  tray.setToolTip(recording ? 'Recordo — recording (click to stop)'
    : state === 'ready' ? 'Recordo — ready (click or Enter to record)' : 'Recordo — click to record a region');
  const top = recording
    ? [{ label: 'Stop recording', accelerator: cfg.hotkey, registerAccelerator: false, click: stopRecording }]
    : state === 'ready'
      ? [{ label: 'Start recording', accelerator: 'Enter', registerAccelerator: false, click: beginRecording },
        { label: 'Cancel', accelerator: 'Esc', registerAccelerator: false, click: onEscape }]
      : [{ label: 'Record region…', accelerator: cfg.hotkey, registerAccelerator: false, enabled: state === 'idle', click: startSelection }];
  tray.setContextMenu(Menu.buildFromTemplate([
    ...top,
    { type: 'separator' },
    {
      label: 'Record system audio', type: 'checkbox', checked: cfg.audio, visible: process.platform === 'win32',
      click: (mi) => setCfg({ audio: mi.checked }),
    },
    { label: 'Record microphone', type: 'checkbox', checked: cfg.mic, click: (mi) => setCfg({ mic: mi.checked }) },
    {
      label: 'Start recording immediately', type: 'checkbox', checked: cfg.startImmediately,
      click: (mi) => setCfg({ startImmediately: mi.checked }),
    },
    { type: 'separator' },
    { label: 'Settings…', click: openSettings },
    { label: 'Open recordings folder', click: () => { fs.mkdirSync(cfg.outputDir, { recursive: true }); shell.openPath(cfg.outputDir); } },
    { type: 'separator' },
    { label: 'Quit Recordo', click: () => app.quit() },
  ]));
}

// ---------------------------------------------------------------- region selection

function startSelection() {
  if (state !== 'idle') return onHotkey();
  destroyPost(); // a new recording replaces the previous clip's outline
  state = 'selecting';
  beginQueued = false;
  cancelPending = false;
  setSessionKeys({ Enter: onEnter, Escape: onEscape });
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
  setSessionKeys({});
  state = 'idle';
  updateTray();
}

ipcMain.on('overlay:cancel', () => state === 'selecting' && cancelSelection());
ipcMain.on('overlay:select', (_e, { displayId, rect }) => {
  if (state !== 'selecting') return;
  const display = screen.getAllDisplays().find((d) => String(d.id) === String(displayId));
  if (!display) return cancelSelection();
  chooseRegion(display, rect);
});

function chooseRegion(display, rect) {
  if (state !== 'selecting') return;
  state = 'pending';
  closeOverlays();
  // Give the compositor a moment to remove the dimmed overlay before capture starts.
  setTimeout(() => {
    if (cancelPending) { cancelPending = false; setSessionKeys({}); state = 'idle'; updateTray(); return; }
    startSession(display, rect, beginQueued ? { startImmediately: true } : {});
  }, 200);
}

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
  rec.frame = createFrameWindow(display, rect);
  rec.toolbar = createToolbarWindow(abs, display.bounds);
  state = 'ready';
  if (!rec.job.startImmediately) {
    const keys = setSessionKeys({ Enter: onEnter, Escape: onEscape });
    // If Enter couldn't be claimed globally, focus the bar so its own key handler gets it.
    if (!keys.includes('Enter')) rec.focusToolbar = true;
  }
  beginQueued = false;
  updateTray();
}

function beginRecording() {
  if (state !== 'ready' || !rec?.toolbar || rec.toolbar.isDestroyed()) return;
  // Also remembered for the job, in case the bar's page hasn't loaded its listener yet.
  rec.beginRequested = true;
  rec.toolbar.webContents.send('recorder:start');
}

/**
 * Full-display, click-through layer: dims everything outside the region while it waits
 * for Enter, and draws the themed outline just outside the region. Hidden from capture.
 */
function createFrameWindow(display, rect) {
  const db = display.bounds;
  const win = new BrowserWindow({
    ...db, frame: false, transparent: true, resizable: false, movable: false,
    focusable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: false, show: false,
    enableLargerThanScreen: true, webPreferences: webPrefs(),
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setIgnoreMouseEvents(true);
  win.setContentProtection(true);
  win.setBounds(db);
  win.loadFile(path.join(RENDERER, 'frame.html'), {
    query: { x: String(rect.x), y: String(rect.y), w: String(rect.width), h: String(rect.height) },
  });
  win.once('ready-to-show', () => { win.setBounds(db); win.showInactive(); });
  return win;
}

/** Sends a colour theme to the outline + bar: ready | recording | post | done. */
function setTheme(s, theme, label = '') {
  if (!s) return;
  for (const w of [s.frame, s.toolbar]) {
    if (w && !w.isDestroyed()) w.webContents.send('session:theme', { theme, label });
  }
}

function destroyPost(p = post) {
  if (!p) return;
  clearTimeout(p.timer);
  for (const w of [p.toolbar, p.frame]) if (w && !w.isDestroyed()) w.destroy();
  if (post === p) post = null;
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
    else if (post && post.toolbar === win) destroyPost(post);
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

ipcMain.handle('recorder:job', (e) => (fromToolbar(e)
  ? { ...rec.job, startImmediately: rec.job.startImmediately || !!rec.beginRequested } : null));
ipcMain.handle('recorder:started', (e) => {
  if (!fromToolbar(e) || state !== 'ready') return;
  state = 'recording';
  setSessionKeys({ Escape: onEscape });
  setTheme(rec, 'recording');
  updateTray();
});
ipcMain.handle('session:dismiss', (e) => {
  if (post && post.toolbar && !post.toolbar.isDestroyed() && e.sender === post.toolbar.webContents) destroyPost(post);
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
  destroyPost();
  // Keep the outline + bar up (pulsing yellow) while the clip is processed and edited.
  const p = { frame: r.frame, toolbar: r.toolbar };
  post = p;
  setTheme(p, 'post', 'Processing…');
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

  const clip = { id: r.job.id, file, durationMs, width, height, hasAudio: !!hasAudio, post: p };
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
  // limitMB: 0 = no size limit. (`discord: true` = the default limit from settings.)
  const limitMB = opts.limitMB != null ? Number(opts.limitMB) || 0 : opts.discord ? cfg.discordLimitMB || 10 : 0;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const o = {
    start, len, trimmed, onProgress: opts.onProgress,
    hasAudio: clip.hasAudio && !opts.mute,
    stripAudio: clip.hasAudio && !!opts.mute,
    targetBytes: limitMB > 0 ? limitMB * 1e6 * 0.95 : null,
    fps: Number(opts.fps) > 0 ? Number(opts.fps) : 0,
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
    setTheme(clip.post, 'post', 'Encoding…');
    const cfg = config.get();
    const res = await exportClip(clip, { format, limitMB: cfg.discordLimitMB, fps: cfg.exportFps });
    await copyFileToClipboard(res.path);
    fs.rmSync(clip.file, { force: true });
    setTheme(clip.post, 'done', `Copied ✓ ${fmtSize(res.size)}`);
    // No editor to close in this mode, so let the outline go after a moment.
    if (clip.post) clip.post.timer = setTimeout(() => destroyPost(clip.post), 4000);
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
  setTheme(clip.post, 'post', 'Editing clip');
  win.on('closed', () => {
    destroyPost(clip.post);
    clips.delete(wcId);
    setTimeout(() => fs.rm(clip.file, { force: true }, () => {}), 500);
  });
  return win;
}

ipcMain.handle('editor:get', (e) => {
  const clip = clips.get(e.sender.id);
  if (!clip) return null;
  const cfg = config.get();
  return {
    ...clip, fileUrl: pathToFileURL(clip.file).href,
    post: undefined, // windows don't serialize
    discordLimitMB: cfg.discordLimitMB, gifFps: cfg.gifFps, gifMaxWidth: cfg.gifMaxWidth,
    editorAutoCloseSec: cfg.editorAutoCloseSec, exportFps: cfg.exportFps,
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
  setTheme(clip.post, 'post', 'Encoding…');
  try {
    const result = await exportClip(clip, {
      ...opts, dest, onProgress: (p) => !e.sender.isDestroyed() && e.sender.send('editor:progress', p),
    });
    if (opts.action === 'copy') await copyFileToClipboard(result.path);
    setTheme(clip.post, 'done', opts.action === 'copy' ? 'Copied ✓' : 'Saved ✓');
    return result;
  } catch (err) {
    setTheme(clip.post, 'post', 'Export failed');
    throw err;
  }
});

ipcMain.handle('editor:open-settings', () => openSettings());

// ---------------------------------------------------------------- settings window

function openSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.show();
    settingsWin.focus();
    return;
  }
  settingsWin = new BrowserWindow({
    width: 620, height: 760, minWidth: 520, minHeight: 500, show: false,
    title: 'Recordo Settings', backgroundColor: '#17181c', autoHideMenuBar: true,
    webPreferences: webPrefs(),
  });
  settingsWin.setMenuBarVisibility(false);
  settingsWin.loadFile(path.join(RENDERER, 'settings.html'));
  settingsWin.once('ready-to-show', () => { settingsWin.show(); settingsWin.focus(); });
  settingsWin.on('closed', () => {
    settingsWin = null;
    // A hotkey capture may have been interrupted by closing the window.
    if (!globalShortcut.isRegistered(config.get().hotkey)) tryRegister(config.get().hotkey);
  });
}

const fromSettings = (e) => settingsWin && !settingsWin.isDestroyed() && e.sender === settingsWin.webContents;
const SETTING_KEYS = ['fps', 'exportFps', 'audio', 'mic', 'startImmediately', 'afterRecording', 'editorAutoCloseSec',
  'outputDir', 'discordLimitMB', 'gifFps', 'gifMaxWidth'];

ipcMain.handle('settings:get', () => ({
  ...config.get(), launchAtLogin: getLaunchAtLogin(), platform: process.platform, file: config.file(),
}));
ipcMain.handle('settings:set', (e, patch) => {
  if (!fromSettings(e)) return { ok: false };
  if ('launchAtLogin' in patch) setLaunchAtLogin(patch.launchAtLogin);
  const clean = Object.fromEntries(Object.entries(patch).filter(([k]) => SETTING_KEYS.includes(k)));
  if (Object.keys(clean).length) { config.set(clean); updateTray(); }
  return { ok: true };
});
ipcMain.handle('settings:hotkey', (e, key) => (fromSettings(e) ? changeHotkey(key) : { ok: false }));
// While the settings window records a new shortcut, the current one must not fire.
ipcMain.handle('settings:suspend-hotkey', (e, suspend) => {
  if (!fromSettings(e)) return;
  const key = config.get().hotkey;
  if (suspend) { if (globalShortcut.isRegistered(key)) globalShortcut.unregister(key); } else if (!globalShortcut.isRegistered(key)) tryRegister(key);
});
ipcMain.handle('settings:browse', async (e) => {
  if (!fromSettings(e)) return null;
  const res = await dialog.showOpenDialog(settingsWin, {
    defaultPath: config.get().outputDir, properties: ['openDirectory', 'createDirectory'],
  });
  return res.canceled ? null : res.filePaths[0];
});
ipcMain.handle('settings:open-folder', () => {
  const dir = config.get().outputDir;
  fs.mkdirSync(dir, { recursive: true });
  return shell.openPath(dir);
});
ipcMain.handle('settings:open-file', () => shell.openPath(config.file()));
ipcMain.handle('settings:reset', (e) => {
  if (!fromSettings(e)) return;
  const d = config.defaults();
  config.set(Object.fromEntries(SETTING_KEYS.map((k) => [k, d[k]])));
  updateTray();
  return changeHotkey(d.hotkey);
});

ipcMain.handle('editor:reveal', (_e, p) => shell.showItemInFolder(p));

// ---------------------------------------------------------------- self-test (npm run selftest)

function runSelfTest() {
  const d = screen.getPrimaryDisplay();
  console.log('[selftest] display', JSON.stringify(d.bounds), 'scale', d.scaleFactor);
  console.log('[selftest] ffmpeg', ffmpeg.ffmpegPath());
  const fail = (msg) => { console.error('[selftest] FAIL', msg); app.exit(1); };
  if (process.env.RECORDO_KEYS === '1') return runKeySelfTest(fail);
  // Something that changes every display frame inside the region, so frame rate can be measured.
  const motion = new BrowserWindow({
    x: d.bounds.x + 50, y: d.bounds.y + 50, width: 641, height: 361, frame: false, show: false,
    skipTaskbar: true, focusable: false, alwaysOnTop: true, backgroundColor: '#000',
  });
  motion.loadURL('data:text/html,' + encodeURIComponent(
    '<body style="margin:0;overflow:hidden"><canvas id=c width=641 height=361></canvas><script>' +
    'const x=c.getContext("2d");let n=0;(function f(){n++;x.fillStyle=`hsl(${n*7%360},80%,50%)`;' +
    'x.fillRect(0,0,641,361);x.fillStyle="#fff";x.font="120px sans-serif";x.fillText(n,40,220);' +
    'requestAnimationFrame(f)})()</script></body>'));
  motion.once('ready-to-show', () => motion.showInactive());
  app.once('before-quit', () => !motion.isDestroyed() && motion.destroy());
  console.log(`[selftest] capture fps setting: ${config.get().fps}`);
  state = 'selecting';
  startSession(d, { x: 50, y: 50, width: 641, height: 361 },
    { startImmediately: false, audio: process.platform === 'win32', mic: process.env.RECORDO_MIC === '1' });
  console.log(`[selftest] ready state, session keys: ${sessionKeys.join(', ') || 'none'}`);
  setTimeout(() => {
    if (state !== 'ready') return fail(`expected ready state, got ${state}`);
    if (rec.out.bytesWritten > 0) return fail('recording started before Enter');
    console.log('[selftest] still waiting after 2 s, nothing recorded: ok. Pressing Enter.');
    snap(rec.toolbar, 'toolbar-ready');
    snap(rec.frame, 'frame-ready');
    sessionKeys.includes('Enter') ? beginRecording() : rec.toolbar.webContents.send('recorder:start');
    setTimeout(async () => {
      if (state !== 'recording') return fail(`expected recording state, got ${state}`);
      console.log(`[selftest] recording, session keys: ${sessionKeys.join(', ')}`);
      const audioSrc = await rec.toolbar.webContents.executeJavaScript("document.getElementById('info').title");
      console.log(`[selftest] audio sources: ${audioSrc}`);
      await snap(rec.toolbar, 'toolbar-recording');
      await snap(rec.frame, 'frame-recording');
      stopRecording(); // what Esc does while recording
    }, 3000);
  }, 2000);
  setTimeout(() => fail('timed out'), 120000);
}

/**
 * RECORDO_KEYS=1: opens the real selection overlay and waits for *real* key presses
 * (sent by an outside script) to pick full screen and start recording.
 */
function runKeySelfTest(fail) {
  startSelection();
  console.log(`[selftest] selecting, session keys: ${sessionKeys.join(', ')}`);
  let last = state;
  const t0 = Date.now();
  const watch = setInterval(() => {
    if (state === last) return;
    console.log(`[selftest] +${Date.now() - t0} ms state ${last} -> ${state}${rec ? ` rect ${JSON.stringify(rec.job.rect)}` : ''}`);
    last = state;
    if (state === 'recording') {
      clearInterval(watch);
      setTimeout(stopRecording, 2000);
    }
  }, 10);
  setTimeout(() => fail(`timed out in state ${state}`), 60000);
}

/** Saves a window screenshot when RECORDO_SNAP names a folder. */
async function snap(win, name) {
  if (!process.env.RECORDO_SNAP || !win || win.isDestroyed()) return;
  const img = await win.webContents.capturePage();
  fs.writeFileSync(path.join(process.env.RECORDO_SNAP, `${name}.png`), img.toPNG());
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function selfTestExports(clip) {
  console.log('[selftest] recorded', JSON.stringify({ ...clip, size: fs.statSync(clip.file).size }));
  const outDir = path.join(TEMP_DIR, 'selftest');
  fs.rmSync(outDir, { recursive: true, force: true });
  const audioOf = async (f) => /Audio:/.test(await ffmpeg.describe(f));
  try {
    const frames = await ffmpeg.countFrames(clip.file);
    const measured = frames / (clip.durationMs / 1000);
    console.log(`[selftest] recording: ${frames} frames in ${(clip.durationMs / 1000).toFixed(2)} s = ${measured.toFixed(1)} fps`);
    if (process.env.RECORDO_KEYS !== '1' && measured < 45) throw new Error(`expected ~60 fps capture, got ${measured.toFixed(1)}`);
    if (!clip.post || clip.post.toolbar.isDestroyed()) throw new Error('outline/bar should stay up after recording');
    await wait(300);
    await snap(clip.post.toolbar, 'toolbar-post');
    if (!clip.hasAudio) throw new Error('recording has no audio track');
    // [format, size limit MB, mute, export fps]
    const cases = [
      ['mp4', 0, false, 0], ['mp4', 10, false, 0], ['mp4', 50, false, 0], ['mp4', 100, false, 0],
      ['mp4', 0, true, 0], ['mp4', 10, false, 30], ['gif', 10, false, 0],
      ['webm', 0, false, 0], ['webm', 0, true, 0], ['webm', 10, false, 0], ['webm', 0, false, 30],
    ];
    for (const [format, limitMB, mute, fps] of cases) {
      const name = `out-${limitMB ? `${limitMB}mb` : 'full'}${mute ? '-muted' : ''}${fps ? `-${fps}fps` : ''}.${format}`;
      const start = format === 'webm' && !limitMB && !fps ? 0 : 0.5;
      const res = await exportClip(clip, { format, limitMB, mute, fps, dest: path.join(outDir, name), start });
      const audio = await audioOf(res.path);
      const want = format !== 'gif' && !mute;
      let rate = '';
      if (format !== 'gif') {
        const len = clip.durationMs / 1000 - start;
        const r = (await ffmpeg.countFrames(res.path)) / len;
        rate = `, ${r.toFixed(1)} fps`;
        if (fps && Math.abs(r - fps) > 3) throw new Error(`${name}: expected ${fps} fps, got ${r.toFixed(1)}`);
      }
      console.log(`[selftest] ${name}: ${fmtSize(res.size)}, audio=${audio}${rate}`);
      if (audio !== want) throw new Error(`${name}: expected audio=${want}`);
      if (limitMB && res.size > limitMB * 1e6) throw new Error(`${name}: over the ${limitMB} MB limit`);
    }
    await copyFileToClipboard(path.join(outDir, 'out-10mb.mp4'));
    console.log('[selftest] clipboard copy ok');

    setTheme(clip.post, 'done', 'Copied ✓');
    await wait(120);
    await snap(clip.post.toolbar, 'toolbar-done-flash');
    await wait(2000);
    await snap(clip.post.toolbar, 'toolbar-done');
    await snap(clip.post.frame, 'frame-done');

    // Editor: export, then it should close itself after the idle timeout, taking the outline with it.
    config.set({ editorAutoCloseSec: 3 });
    const editor = openEditor(clip);
    await new Promise((r) => editor.once('ready-to-show', r));
    await wait(1200);
    await snap(editor, 'editor');
    const closed = new Promise((r) => editor.once('closed', r));
    const t0 = Date.now();
    await editor.webContents.executeJavaScript("document.getElementById('save').click()");
    const result = await Promise.race([closed.then(() => 'closed'), wait(30000).then(() => 'timeout')]);
    if (result !== 'closed') throw new Error('editor did not auto-close');
    console.log(`[selftest] editor auto-closed ${((Date.now() - t0) / 1000).toFixed(1)} s after Save (timeout 3 s + encode)`);
    if (post) throw new Error('outline should close with the editor');
    console.log('[selftest] outline closed with editor: ok');

    openSettings();
    await new Promise((r) => settingsWin.once('ready-to-show', r));
    await wait(800);
    await snap(settingsWin, 'settings');
    console.log('[selftest] PASS');
    app.exit(0);
  } catch (err) {
    console.error('[selftest] FAIL', err);
    app.exit(1);
  }
}
