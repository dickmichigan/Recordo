'use strict';
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

function exec(cmd, args, { env, input } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true, env: { ...process.env, ...env } });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || `${cmd} exited with ${code}`))));
    if (input != null) p.stdin.end(input);
  });
}

/**
 * Put a *file* on the clipboard (like Ctrl+C in Explorer/Finder), so pasting
 * into Discord, Slack, Telegram etc. attaches the video/GIF itself.
 */
async function copyFileToClipboard(filePath) {
  if (process.platform === 'win32') {
    // Path goes through an env var so it is never parsed as PowerShell code.
    return exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Set-Clipboard -LiteralPath $env:RECORDO_CLIP'],
      { env: { RECORDO_CLIP: filePath } });
  }
  if (process.platform === 'darwin') {
    return exec('osascript', ['-e', 'on run argv', '-e', 'set the clipboard to (POSIX file (item 1 of argv))', '-e', 'end run', filePath]);
  }
  const uri = pathToFileURL(filePath).href + '\n';
  try {
    await exec('wl-copy', ['--type', 'text/uri-list'], { input: uri });
  } catch {
    await exec('xclip', ['-selection', 'clipboard', '-t', 'text/uri-list'], { input: uri });
  }
}

module.exports = { copyFileToClipboard };
