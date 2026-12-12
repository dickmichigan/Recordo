'use strict';
const fs = require('fs');
const { spawn } = require('child_process');

function ffmpegPath() {
  // In packaged builds the binary lives in app.asar.unpacked.
  return require('ffmpeg-static').replace('app.asar', 'app.asar.unpacked');
}

function run(args, { duration, onProgress } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath(), ['-hide_banner', '-nostdin', '-y', ...args], { windowsHide: true });
    let tail = '';
    proc.stderr.on('data', (d) => {
      const s = d.toString();
      tail = (tail + s).slice(-6000);
      if (onProgress && duration) {
        const m = /time=(\d+):(\d+):([\d.]+)/.exec(s);
        if (m) onProgress(Math.min(1, (+m[1] * 3600 + +m[2] * 60 + +m[3]) / duration));
      }
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg failed (${code}):\n${tail.trim().split('\n').slice(-5).join('\n')}`));
    });
  });
}

const size = (f) => fs.statSync(f).size;
const EVEN = 'scale=trunc(iw/2)*2:trunc(ih/2)*2';
const fpsFilter = (o) => (o.fps ? `fps=${o.fps},` : '');

function inputArgs(input, { start, len }) {
  return [...(start > 0 ? ['-ss', start.toFixed(3)] : []), '-i', input, '-t', len.toFixed(3)];
}

/** MediaRecorder WebM has no duration/cues; a stream-copy remux fixes seeking. */
function remux(input, output) {
  return run(['-i', input, '-c', 'copy', output]);
}

/**
 * H.264 MP4. With targetBytes, uses capped CRF (small when content is simple,
 * capped bitrate when complex) and retries smaller if it still overshoots.
 */
async function toMp4(input, output, o) {
  const prog = { duration: o.len, onProgress: o.onProgress };
  const common = ['-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'];
  if (!o.targetBytes) {
    const audio = o.hasAudio ? ['-c:a', 'aac', '-b:a', '160k'] : ['-an'];
    return run([...inputArgs(input, o), '-vf', fpsFilter(o) + EVEN, ...common, '-crf', '20', ...audio, output], prog);
  }
  const audioK = o.hasAudio ? 128 : 0;
  const audio = o.hasAudio ? ['-c:a', 'aac', '-b:a', `${audioK}k`] : ['-an'];
  let factor = 0.92;
  for (let attempt = 0; attempt < 4; attempt++) {
    const vk = Math.max(60, Math.floor((o.targetBytes * 8) / 1000 / o.len * factor - audioK));
    const maxW = vk < 500 ? 640 : vk < 1200 ? 960 : vk < 2500 ? 1280 : vk < 5000 ? 1920 : 3840;
    const vf = `${fpsFilter(o)}scale='min(${maxW},iw)':-2,${EVEN}`;
    await run([...inputArgs(input, o), '-vf', vf, ...common, '-crf', '21',
      '-maxrate', `${vk}k`, '-bufsize', `${vk * 2}k`, ...audio, output], prog);
    if (size(output) <= o.targetBytes) return;
    factor *= 0.75;
  }
}

/** High-quality GIF via single-pass palettegen/paletteuse. */
async function toGif(input, output, o) {
  const prog = { duration: o.len, onProgress: o.onProgress };
  const fps = o.gifFps || 15;
  const w = o.gifMaxWidth || 99999;
  const attempts = o.targetBytes
    ? [[w, fps], [Math.min(w, 640), Math.min(fps, 12)], [Math.min(w, 480), 10], [Math.min(w, 360), 10], [Math.min(w, 280), 8]]
    : [[w, fps]];
  for (const [aw, af] of attempts) {
    const graph = `fps=${af},scale='min(${aw},iw)':-1:flags=lanczos,split[a][b];` +
      `[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`;
    await run([...inputArgs(input, o), '-filter_complex', graph, '-loop', '0', output], prog);
    if (!o.targetBytes || size(output) <= o.targetBytes) return;
  }
  throw new Error(`GIF is still larger than the size limit (${(size(output) / 1e6).toFixed(1)} MB). Trim it shorter or use MP4.`);
}

/** VP9 WebM. Untrimmed, unconstrained, same-frame-rate exports are a straight copy of the recording. */
async function toWebm(input, output, o) {
  const prog = { duration: o.len, onProgress: o.onProgress };
  if (!o.targetBytes && !o.trimmed && !o.fps) {
    if (o.stripAudio) return run(['-i', input, '-c', 'copy', '-an', output]);
    fs.copyFileSync(input, output);
    return;
  }
  const common = [...(o.fps ? ['-vf', `fps=${o.fps}`] : []),
    '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1'];
  const audio = o.hasAudio ? ['-c:a', 'libopus', '-b:a', '96k'] : ['-an'];
  if (!o.targetBytes) {
    return run([...inputArgs(input, o), ...common, '-crf', '32', '-b:v', '0', ...audio, output], prog);
  }
  let factor = 0.9;
  for (let attempt = 0; attempt < 4; attempt++) {
    const vk = Math.max(60, Math.floor((o.targetBytes * 8) / 1000 / o.len * factor - (o.hasAudio ? 96 : 0)));
    await run([...inputArgs(input, o), ...common, '-crf', '32', '-b:v', `${vk}k`, ...audio, output], prog);
    if (size(output) <= o.targetBytes) return;
    factor *= 0.75;
  }
}

/** Stream summary from `ffmpeg -i` (used by the self-test). */
function describe(file) {
  return new Promise((resolve) => {
    const proc = spawn(ffmpegPath(), ['-hide_banner', '-i', file], { windowsHide: true });
    let err = '';
    proc.stderr.on('data', (d) => (err += d));
    proc.on('close', () => resolve(err));
  });
}

/** Number of video frames in a file (decodes; the copy path prints no count). Used by the self-test. */
function countFrames(file) {
  return new Promise((resolve) => {
    const proc = spawn(ffmpegPath(), ['-hide_banner', '-i', file, '-map', '0:v:0', '-f', 'null', '-'],
      { windowsHide: true });
    let err = '';
    proc.stderr.on('data', (d) => (err += d));
    proc.on('close', () => {
      const all = [...err.matchAll(/frame=\s*(\d+)/g)];
      resolve(all.length ? Number(all[all.length - 1][1]) : 0);
    });
  });
}

module.exports = { run, remux, toMp4, toGif, toWebm, describe, countFrames, ffmpegPath };
