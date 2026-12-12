'use strict';
const $ = (id) => document.getElementById(id);
const video = $('video');
let duration = 0;
let busy = false;
let lastPath = null;
let info = null;

const fmt = () => document.querySelector('input[name=fmt]:checked').value;
const num = (el) => Math.max(0, parseFloat(el.value) || 0);
const fmtSize = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

function setStatus(text, cls = '') {
  $('status').textContent = text;
  $('status').className = `muted ${cls}`;
}

function updateLen() {
  const len = Math.max(0, num($('end')) - num($('start')));
  $('len').textContent = `Length ${len.toFixed(1)} s`;
}

function setDuration(d) {
  if (!isFinite(d) || d <= 0) return;
  duration = d;
  $('start').max = $('end').max = d.toFixed(1);
  if (!$('end').dataset.touched) $('end').value = d.toFixed(1);
  updateLen();
}

async function init() {
  info = await recordo.invoke('editor:get');
  if (!info) return setStatus('Recording not found.', 'err');
  document.title = `Recordo — ${info.width}×${info.height}, ${(info.durationMs / 1000).toFixed(1)} s`;
  const limit = $('limit');
  if (![...limit.options].some((o) => o.value === String(info.discordLimitMB))) {
    limit.add(new Option(`${info.discordLimitMB} MB`, String(info.discordLimitMB)));
  }
  limit.value = String(info.discordLimitMB || 0);
  $('fps').value = String(info.exportFps || 0);
  $('gifFps').value = String(info.gifFps);
  $('gifWidth').value = String(info.gifMaxWidth);
  if (!$('gifWidth').value) $('gifWidth').value = '0';
  setDuration(info.durationMs / 1000);
  if (!info.hasAudio) {
    $('mute').checked = true;
    $('mute').disabled = true;
    $('muteLabel').textContent = 'No audio recorded';
    $('muteWrap').classList.add('muted');
  }
  video.src = info.fileUrl;
}

video.addEventListener('loadedmetadata', () => setDuration(video.duration));
// Preview loops within the trim range.
video.addEventListener('timeupdate', () => {
  const s = num($('start')), e = num($('end'));
  if (e > s && (video.currentTime > e || video.currentTime < s - 0.25)) video.currentTime = s;
});

$('setStart').onclick = () => { $('start').value = video.currentTime.toFixed(1); updateLen(); };
$('setEnd').onclick = () => { $('end').value = video.currentTime.toFixed(1); $('end').dataset.touched = '1'; updateLen(); };
$('start').oninput = updateLen;
$('end').oninput = () => { $('end').dataset.touched = '1'; updateLen(); };
$('mute').onchange = () => { video.muted = $('mute').checked; };
for (const r of document.querySelectorAll('input[name=fmt]')) {
  r.onchange = () => {
    $('gifOpts').hidden = fmt() !== 'gif';
    $('muteWrap').hidden = fmt() === 'gif'; // GIFs never have sound
    $('fpsWrap').hidden = fmt() === 'gif'; // GIFs use their own FPS setting
  };
}

async function run(action) {
  if (busy) return;
  busy = true;
  disarmAutoClose();
  for (const b of document.querySelectorAll('.actions button')) b.disabled = true;
  $('reveal').hidden = true;
  setStatus('Encoding…');
  try {
    const res = await recordo.invoke('editor:export', {
      action, format: fmt(), limitMB: Number($('limit').value), fps: Number($('fps').value), mute: $('mute').checked,
      start: num($('start')), end: num($('end')) || duration,
      gifFps: Number($('gifFps').value), gifMaxWidth: Number($('gifWidth').value),
    });
    if (res.canceled) return setStatus('');
    lastPath = res.path;
    armAutoClose();
    $('reveal').hidden = false;
    setStatus(action === 'copy'
      ? `Copied ${res.name} (${fmtSize(res.size)}) — paste with Ctrl+V`
      : `Saved ${res.name} (${fmtSize(res.size)})`, 'ok');
  } catch (err) {
    setStatus(String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'err');
  } finally {
    busy = false;
    for (const b of document.querySelectorAll('.actions button')) b.disabled = false;
  }
}

// ---- auto-close: after a successful copy/export, close once the user has been idle long enough.
let closeTimer = null;
let lastActivity = Date.now();

async function armAutoClose() {
  disarmAutoClose();
  const fresh = await recordo.invoke('editor:get'); // pick up a changed setting
  const sec = Number(fresh && fresh.editorAutoCloseSec) || 0;
  if (sec <= 0) return;
  lastActivity = Date.now();
  closeTimer = setInterval(() => {
    const left = sec - (Date.now() - lastActivity) / 1000;
    if (left <= 0) window.close();
    else $('closing').textContent = left <= 10 ? `Closing in ${Math.ceil(left)} s — move the mouse to keep open` : '';
  }, 250);
}

function disarmAutoClose() {
  clearInterval(closeTimer);
  closeTimer = null;
  $('closing').textContent = '';
}

for (const ev of ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart']) {
  window.addEventListener(ev, () => { lastActivity = Date.now(); if (closeTimer) $('closing').textContent = ''; }, { passive: true });
}

$('settings').onclick = () => recordo.invoke('editor:open-settings');

recordo.on('editor:progress', (p) => busy && setStatus(`Encoding… ${Math.round(p * 100)}%`));
$('copy').onclick = () => run('copy');
$('save').onclick = () => run('save');
$('saveAs').onclick = () => run('saveAs');
$('reveal').onclick = (e) => { e.preventDefault(); if (lastPath) recordo.invoke('editor:reveal', lastPath); };

document.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  const typing = e.target.matches('input[type=number], select');
  if (mod && e.key.toLowerCase() === 'c' && !typing && !String(getSelection())) { e.preventDefault(); run('copy'); }
  if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); run(e.shiftKey ? 'saveAs' : 'save'); }
  if (e.key === ' ' && !typing && e.target !== video) { e.preventDefault(); video.paused ? video.play() : video.pause(); }
});

init();
