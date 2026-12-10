'use strict';
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const DEFAULT_HOTKEY = process.platform === 'darwin' ? 'CommandOrControl+Shift+6' : 'Control+Shift+R';
// Earlier default; configs that still carry it untouched move to the new one.
const OLD_DEFAULT_HOTKEYS = ['Shift+PrintScreen'];

function defaults() {
  return {
    hotkey: DEFAULT_HOTKEY,
    fps: 30,
    audio: false, // system audio (loopback), Windows only
    afterRecording: 'editor', // 'editor' | 'copy-mp4' | 'copy-gif'
    outputDir: path.join(app.getPath('videos'), 'Recordo'),
    discordLimitMB: 10,
    gifFps: 15,
    gifMaxWidth: 720,
  };
}

let file = null;
let current = null;

function load(userDataDir) {
  file = path.join(userDataDir, 'config.json');
  current = defaults();
  try {
    Object.assign(current, JSON.parse(fs.readFileSync(file, 'utf8')));
    if (OLD_DEFAULT_HOTKEYS.includes(current.hotkey) && current.hotkey !== DEFAULT_HOTKEY) {
      current.hotkey = DEFAULT_HOTKEY;
      save();
    }
  } catch {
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

module.exports = { load, get, set, file: () => file };
