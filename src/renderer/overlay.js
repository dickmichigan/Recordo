'use strict';
const displayId = new URLSearchParams(location.search).get('displayId');
const sel = document.getElementById('sel');
const sizeEl = document.getElementById('size');
let start = null;

function rectFrom(e) {
  const x = Math.min(start.x, e.clientX), y = Math.min(start.y, e.clientY);
  return { x, y, width: Math.abs(e.clientX - start.x), height: Math.abs(e.clientY - start.y) };
}

function update(e) {
  const r = rectFrom(e);
  Object.assign(sel.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.width}px`, height: `${r.height}px` });
  const dpr = window.devicePixelRatio || 1;
  sizeEl.textContent = `${Math.round(r.width * dpr)} × ${Math.round(r.height * dpr)}`;
  const below = r.y + r.height + 26 < innerHeight;
  Object.assign(sizeEl.style, { left: `${r.x}px`, top: `${below ? r.y + r.height + 6 : Math.max(0, r.y - 24)}px` });
}

document.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  start = { x: e.clientX, y: e.clientY };
  document.body.setPointerCapture(e.pointerId);
  document.body.classList.add('dragging');
  update(e);
});
document.addEventListener('pointermove', (e) => start && update(e));
document.addEventListener('pointerup', (e) => {
  if (!start) return;
  let rect = rectFrom(e);
  start = null;
  if (rect.width < 8 && rect.height < 8) rect = { x: 0, y: 0, width: innerWidth, height: innerHeight };
  if (rect.width < 16 || rect.height < 16) { document.body.classList.remove('dragging'); return; }
  recordo.send('overlay:select', { displayId, rect });
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') recordo.send('overlay:cancel');
  // Normally main owns Enter globally; this covers the case where it couldn't.
  if (e.key === 'Enter' && !start) recordo.send('overlay:select', { displayId, rect: { x: 0, y: 0, width: innerWidth, height: innerHeight } });
});
document.addEventListener('contextmenu', (e) => { e.preventDefault(); recordo.send('overlay:cancel'); });
