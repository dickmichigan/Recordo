'use strict';
// Control bar + capture pipeline:
//   display stream -> cropped canvas -> MediaRecorder (WebM), with system audio and/or mic mixed in.
// The pipeline is prepared while the bar is in its "ready" state, so recording starts instantly on Enter.
// Chunks stream to the main process every second, so long recordings never sit in memory.

const $ = (id) => document.getElementById(id);
const even = (n) => Math.max(2, Math.round(n / 2) * 2);

let job = null;
let phase = 'preparing'; // preparing | ready | recording | stopping | post
let startRequested = false;
let output = null; // MediaStream fed to MediaRecorder
let size = null;
let recorder = null;
let cancelled = false;
let startedAt = 0;
let timer = null;
const toStop = []; // tracks and contexts to release
let chain = Promise.resolve();

function setPhase(p) {
  phase = p;
  $('bar').className = `bar ${p}`;
  if (p === 'preparing' || p === 'ready') applyTheme('ready');
  if (p === 'recording') applyTheme('recording');
  if (p === 'post') {
    $('cancel').title = 'Close outline';
    return;
  }
  const rec = p === 'recording' || p === 'stopping';
  $('mainLabel').textContent = rec ? '■ Stop' : '● Record';
  $('mainKey').textContent = rec ? 'Esc' : 'Enter';
  $('main').disabled = p === 'preparing' || p === 'stopping';
  $('cancel').title = rec ? 'Discard recording' : 'Cancel (Esc)';
  if (p === 'ready') $('time').textContent = 'Ready';
}

function pickMime(withAudio) {
  const types = withAudio
    ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
    : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  return types.find((t) => MediaRecorder.isTypeSupported(t)) || '';
}

// Chromium applies voice-call processing (echo cancellation, noise suppression,
// automatic gain control) to captured audio by default. On music, game or video
// audio that causes warbling and pumping volume, so record the signal untouched.
const RAW_AUDIO = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  voiceIsolation: false,
  channelCount: { ideal: 2 },
  sampleRate: { ideal: 48000 },
};

async function getMic() {
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: { deviceId: 'default', ...RAW_AUDIO } });
  } catch (err) {
    console.warn('microphone unavailable:', err);
    return null;
  }
}

async function prepare() {
  job = await recordo.invoke('recorder:job');
  if (!job) return;
  const display = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: job.fps, max: job.fps } },
    audio: job.audio ? { ...RAW_AUDIO, suppressLocalAudioPlayback: false } : false,
    systemAudio: 'include',
  });
  for (const t of display.getAudioTracks()) console.log('system audio settings', JSON.stringify(t.getSettings()));
  toStop.push(...display.getTracks());
  const mic = job.mic ? await getMic() : null;
  if (mic) toStop.push(...mic.getTracks());

  const video = document.createElement('video');
  video.muted = true;
  video.srcObject = new MediaStream(display.getVideoTracks());
  await video.play();

  // Capture is in physical pixels; the selection is in DIPs relative to the display.
  const sx = video.videoWidth / job.displayBounds.width;
  const sy = video.videoHeight / job.displayBounds.height;
  const crop = { x: job.rect.x * sx, y: job.rect.y * sy, w: job.rect.width * sx, h: job.rect.height * sy };
  const canvas = document.createElement('canvas');
  canvas.width = even(crop.w);
  canvas.height = even(crop.h);
  size = { width: canvas.width, height: canvas.height };
  const ctx = canvas.getContext('2d', { alpha: false });
  const draw = () => ctx.drawImage(video, crop.x, crop.y, crop.w, crop.h, 0, 0, canvas.width, canvas.height);
  draw();
  const onFrame = () => { draw(); video.requestVideoFrameCallback(onFrame); };
  video.requestVideoFrameCallback(onFrame);

  output = canvas.captureStream(job.fps);
  const audioSources = [display.getAudioTracks(), mic ? mic.getAudioTracks() : []].filter((t) => t.length);
  if (audioSources.length === 1) {
    output.addTrack(audioSources[0][0]);
  } else if (audioSources.length > 1) {
    // MediaRecorder records one audio track, so mix system audio + mic into one.
    const actx = new AudioContext();
    await actx.resume();
    const dest = actx.createMediaStreamDestination();
    for (const tracks of audioSources) actx.createMediaStreamSource(new MediaStream(tracks)).connect(dest);
    output.addTrack(dest.stream.getAudioTracks()[0]);
    toStop.push({ stop: () => actx.close() });
  }

  const labels = [`${size.width}×${size.height}`];
  if (display.getAudioTracks().length) labels.push('🔊');
  if (mic) labels.push('🎙');
  $('info').textContent = labels.join('  ');
  $('info').title = [display.getAudioTracks().length && 'System audio', mic && 'Microphone'].filter(Boolean).join(' + ') || 'No audio';

  // If the captured display goes away (unplugged, locked), finish what we have.
  display.getVideoTracks()[0].addEventListener('ended', () => (phase === 'recording' ? stop(false) : cancel()));

  setPhase('ready');
  if (job.startImmediately || startRequested) begin();
}

function begin() {
  startRequested = true;
  if (phase !== 'ready') return;
  const hasAudio = output.getAudioTracks().length > 0;
  recorder = new MediaRecorder(output, {
    mimeType: pickMime(hasAudio),
    videoBitsPerSecond: Math.min(25e6, Math.max(2.5e6, size.width * size.height * job.fps * 0.12)),
    audioBitsPerSecond: 160000,
  });
  recorder.ondataavailable = (e) => {
    if (!e.data.size) return;
    chain = chain.then(async () => recordo.send('recorder:chunk', new Uint8Array(await e.data.arrayBuffer())));
  };
  recorder.onstop = async () => {
    clearInterval(timer);
    release();
    await chain;
    if (cancelled) return recordo.invoke('recorder:cancel');
    recordo.invoke('recorder:done', { durationMs: Date.now() - startedAt, ...size, hasAudio });
  };
  recorder.start(1000);
  startedAt = Date.now();
  setPhase('recording');
  $('time').textContent = '00:00';
  timer = setInterval(() => {
    const s = Math.floor((Date.now() - startedAt) / 1000);
    $('time').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }, 250);
  recordo.invoke('recorder:started');
}

function release() {
  for (const t of toStop.splice(0)) { try { t.stop(); } catch { /* already stopped */ } }
}

/** Stop recording; cancel=true discards it. */
function stop(cancel) {
  cancelled = cancelled || cancel;
  if (recorder && recorder.state !== 'inactive') {
    setPhase('stopping');
    recorder.stop();
  }
}

/** Leave without recording (ready state, or discard while recording). */
function cancel() {
  if (phase === 'post') return recordo.invoke('session:dismiss');
  if (phase === 'recording') return stop(true);
  release();
  recordo.invoke('recorder:cancel');
}

$('main').addEventListener('click', () => (phase === 'recording' ? stop(false) : begin()));
$('cancel').addEventListener('click', cancel);
recordo.on('recorder:start', begin);
recordo.on('recorder:stop', () => stop(false));
// After recording, main drives the theme: post (pulsing yellow) / done (flash -> neutral).
recordo.on('session:theme', ({ theme, label }) => {
  if (theme === 'post' || theme === 'done') {
    if (phase !== 'post') setPhase('post');
    applyTheme(theme);
    $('info').textContent = label || '';
    $('info').title = label || '';
  }
});
// Only reached when the bar has focus; normally main owns Enter/Esc globally.
document.addEventListener('keydown', (e) => {
  if (phase === 'post' || phase === 'stopping') return;
  if (e.key === 'Enter' && phase !== 'recording') begin();
  if (e.key === 'Escape') (phase === 'recording' ? stop(false) : cancel());
});

setPhase('preparing');
prepare().catch((err) => {
  console.error(err);
  release();
  recordo.invoke('recorder:error', err && err.message ? err.message : String(err));
});
