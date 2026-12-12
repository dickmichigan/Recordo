'use strict';
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const DEFAULT_HOTKEY = process.platform === 'darwin' ? 'CommandOrControl+Shift+6' : 'Control+Shift+R';
// Earlier default; configs that still carry it untouched move to the new one.
const OLD_DEFAULT_HOTKEYS = ['Shift+PrintScreen'];
const CONFIG_VERSION = 3;

function defaults() {
  return {
    configVersion: CONFIG_VERSION,
    hotkey: DEFAULT_HOTKEY,
    fps: 60, // capture frame rate
    exportFps: 0, // 0 = keep the recording's frame rate; 30 = convert MP4/WebM exports to 30 fps
    audio: true, // system audio = default output device (loopback), Windows only
    mic: false, // default microphone
    startImmediately: false, // false: wait for Enter / Record after selecting a region
    afterRecording: 'editor', // 'editor' | 'copy-mp4' | 'copy-gif'
    editorAutoCloseSec: 30, // close the editor after this long idle following a copy/export; 0 = never
    outputDir: path.join(app.getPath('videos'), 'Recordo'),
    discordLimitMB: 10, // default export size limit in MB; 0 = none
    gifFps: 15,
    gifMaxWidth: 720,
  };
}

let file = null;
let current = null;

/** Upgrades configs written by older versions. Returns true if anything changed. */
function migrate(cfg) {
  const from = cfg.configVersion || 1;
  let changed = false;
  if (OLD_DEFAULT_HOTKEYS.includes(cfg.hotkey) && cfg.hotkey !== DEFAULT_HOTKEY) {
    cfg.hotkey = DEFAULT_HOTKEY;
    changed = true;
  }
  if (from < 2) {
    cfg.audio = true; // v1 wrote audio:false as a default, not as a user choice
    changed = true;
  }
  if (from < 3 && cfg.fps === 30) {
    cfg.fps = 60; // 30 was the old written-out default
    changed = true;
  }
  if (cfg.configVersion !== CONFIG_VERSION) {
    cfg.configVersion = CONFIG_VERSION;
    changed = true;
  }
  return changed;
}

function load(userDataDir) {
  file = path.join(userDataDir, 'config.json');
  current = defaults();
  let saved = null;
  try {
    saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    /* missing or unreadable: start from defaults */
  }
  if (saved) {
    delete current.configVersion; // a saved file without a version is v1
    Object.assign(current, saved);
    if (migrate(current)) save();
  } else {
    save();
  }
  return current;
}

function save() {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(current, null, 2));
}

function get() {
  return current;
}

function set(patch) {
  Object.assign(current, patch);
  save();
  return current;
}

module.exports = { load, get, set, defaults, file: () => file };
