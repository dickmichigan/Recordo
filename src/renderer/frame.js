'use strict';
const q = new URLSearchParams(location.search);
const r = { x: +q.get('x'), y: +q.get('y'), w: +q.get('w'), h: +q.get('h') };
const px = (el, left, top, width, height) =>
  Object.assign(el.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });

px(document.getElementById('dim'), r.x, r.y, r.w, r.h);
// Outline sits just outside the recorded pixels (clamped to the screen for full-screen regions).
const B = 3;
const l = Math.max(0, r.x - B), t = Math.max(0, r.y - B);
const rt = Math.min(innerWidth, r.x + r.w + B), b = Math.min(innerHeight, r.y + r.h + B);
px(document.getElementById('outline'), l, t, rt - l, b - t);

recordo.on('session:theme', ({ theme }) => applyTheme(theme));
