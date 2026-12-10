'use strict';
// Runs the capture pipeline: full-display stream -> cropped canvas -> MediaRecorder (WebM).
// Chunks are streamed to the main process every second, so long recordings never sit in memory.

const $ = (id) => document.getElementById(id);
let recorder = null;
let cancelled = false;
let startedAt = 0;
let timer = null;
let stream = null;
let chain = Promise.resolve();
const even = (n) => Math.max(2, Math.round(n / 2) * 2);

function pickMime() {
  const types = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8,opus', 'video/webm;codecs=vp8', 'video/webm'];
  return types.find((t) => MediaRecorder.isTypeSupported(t)) || '';
}

async function main() {
  const job = await recordo.invoke('recorder:job');
  if (!job) return;
  stream = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: job.fps, max: job.fps } },
    audio: job.audio,
  });
  const video = document.createElement('video');
  video.muted = true;
  video.srcObject = stream;
  await video.play();

  // Capture is in physical pixels; the selection is in DIPs relative to the display.
  const sx = video.videoWidth / job.displayBounds.width;
  const sy = video.videoHeight / job.displayBounds.height;
  const crop = { x: job.rect.x * sx, y: job.rect.y * sy, w: job.rect.width * sx, h: job.rect.height * sy };
  const canvas = document.createElement('canvas');
  canvas.width = even(crop.w);
  canvas.height = even(crop.h);
  const ctx = canvas.getContext('2d', { alpha: false });
  const draw = () => ctx.drawImage(video, crop.x, crop.y, crop.w, crop.h, 0, 0, canvas.width, canvas.height);
  draw();
  const onFrame = () => { draw(); video.requestVideoFrameCallback(onFrame); };
  video.requestVideoFrameCallback(onFrame);
  $('dims').textContent = `${canvas.width}×${canvas.height}`;

  const out = canvas.captureStream(job.fps);
  for (const t of stream.getAudioTracks()) out.addTrack(t);
  const pixels = canvas.width * canvas.height;
  recorder = new MediaRecorder(out, {
    mimeType: pickMime(),
    videoBitsPerSecond: Math.min(25e6, Math.max(2.5e6, pixels * job.fps * 0.12)),
  });
  recorder.ondataavailable = (e) => {
    if (!e.data.size) return;
    chain = chain.then(async () => recordo.send('recorder:chunk', new Uint8Array(await e.data.arrayBuffer())));
  };
  recorder.onstop = async () => {
    clearInterval(timer);
    stream.getTracks().forEach((t) => t.stop());
    await chain;
    if (cancelled) return recordo.invoke('recorder:cancel');
    recordo.invoke('recorder:done', { durationMs: Date.now() - startedAt, width: canvas.width, height: canvas.height });
  };
  // If the captured display goes away (unplugged, locked), finish what we have.
  stream.getVideoTracks()[0].addEventListener('ended', () => stop());

  recorder.start(1000);
  startedAt = Date.now();
  $('bar').classList.remove('starting');
  timer = setInterval(() => {
    const s = Math.floor((Date.now() - startedAt) / 1000);
    $('time').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }, 250);
}

function stop(cancel = false) {
  cancelled = cancelled || cancel;
  if (recorder && recorder.state !== 'inactive') recorder.stop();
  else if (!recorder) recordo.invoke('recorder:cancel');
}

$('stop').addEventListener('click', () => stop(false));
$('cancel').addEventListener('click', () => stop(true));
recordo.on('recorder:stop', () => stop(false));
document.addEventListener('keydown', (e) => e.key === 'Escape' && stop(true));

main().catch((err) => {
  console.error(err);
  recordo.invoke('recorder:error', err && err.message ? err.message : String(err));
});
