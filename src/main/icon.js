'use strict';
const { nativeImage } = require('electron');

/** Draws the tray icon at runtime: red disc; recording adds a white stop square. */
function makeTrayIcon(recording) {
  const S = 32;
  const buf = Buffer.alloc(S * S * 4);
  const c = (S - 1) / 2;
  const clamp = (v) => Math.max(0, Math.min(1, v));
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const d = Math.hypot(x - c, y - c);
      const disc = clamp(14.5 - d);
      let white = 0;
      if (recording) {
        const q = Math.max(Math.abs(x - c), Math.abs(y - c));
        white = clamp(6.5 - q);
      } else {
        white = clamp(15 - d) * clamp(d - 12.5); // thin light rim for dark/light taskbars
      }
      const a = Math.max(disc, white);
      const r = Math.round(255 * a);
      const g = Math.round((white * 255 + (1 - white) * 59) * a);
      const b = Math.round((white * 255 + (1 - white) * 48) * a);
      const i = (y * S + x) * 4; // BGRA, premultiplied
      buf[i] = b; buf[i + 1] = g; buf[i + 2] = r; buf[i + 3] = Math.round(255 * a);
    }
  }
  return nativeImage.createFromBitmap(buf, { width: S, height: S, scaleFactor: 2 });
}

module.exports = { makeTrayIcon };
