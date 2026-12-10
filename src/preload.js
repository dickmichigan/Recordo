'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const ok = (ch) => /^(overlay|recorder|editor|session|settings):/.test(ch);

contextBridge.exposeInMainWorld('recordo', {
  platform: process.platform,
  invoke: (ch, ...args) => (ok(ch) ? ipcRenderer.invoke(ch, ...args) : Promise.reject(new Error('bad channel'))),
  send: (ch, ...args) => ok(ch) && ipcRenderer.send(ch, ...args),
  on: (ch, fn) => {
    if (!ok(ch)) return () => {};
    const l = (_e, ...a) => fn(...a);
    ipcRenderer.on(ch, l);
    return () => ipcRenderer.removeListener(ch, l);
  },
});
