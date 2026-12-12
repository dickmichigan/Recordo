# Recordo

A tiny tray app for recording a region of your screen and getting it into Discord (or anywhere) fast.

1. Press **Ctrl + Shift + R**. (On macOS it's **Cmd + Shift + 6**.)
2. Drag a box around what you want to record. A single click or **Enter** picks the whole screen your mouse is on. Press **Esc** or right-click to cancel.
   For a quick full-screen recording, press **Ctrl + Shift + R**, then **Enter** twice. A fast double-tap works too.
3. Everything outside the area stays dimmed, a soft green outline marks it, and a control bar appears, ready to record. Press **Enter** (or click **● Record**, or press the hotkey) to start. Press **Esc** or click **✕** to cancel.
   To skip this step, tick **Start recording immediately** in the tray menu.
4. While recording, the outline and bar turn red and the bar shows a timer. Press **Esc** or the hotkey, or click **■ Stop**, to finish. Click **✕** to throw the recording away.
   While a region is ready or recording, Recordo takes Enter and Esc from other apps. They're released as soon as you stop or cancel.
5. The editor opens with a preview. The outline and bar stay up, pulsing soft yellow, until you close the editor.
   After a copy or save they flash white and settle to a dim neutral grey. In the editor you can:
   - **trim** the start and end
   - pick **MP4**, **GIF** or **WebM**
   - tick **Mute audio** to drop the sound
   - pick a **Size limit** (none, 10, 50 or 100 MB) to keep the file under an upload limit, such as Discord's 10 MB for free accounts. Recordo lowers the bitrate, resolution or GIF frame rate as needed.
   - pick a **Frame rate**: the original 60 fps, or 30 fps for smaller files (MP4 and WebM)
   - **Copy to clipboard** (Ctrl+C), which puts the *file* on the clipboard. Press Ctrl+V in Discord, Slack, Telegram or Explorer to paste it as an attachment.
   - **Save** (Ctrl+S) to `Videos\Recordo`, or **Save as…** somewhere else

   After a copy or save, the editor closes itself once you've been idle for 30 seconds. It shows a countdown for the last 10. You can change this in Settings.

For one-step sharing, set **When you stop** in Settings to **Copy MP4 (or GIF) to clipboard**. Each recording is then shrunk to your default size limit and put on the clipboard as soon as you stop, without opening the editor.

## Quick start (Windows)

- **`run.bat`** starts Recordo in the tray. On the first run it installs the dependencies.
- **`run-and-update.bat`** closes a running Recordo, pulls the latest code, updates the dependencies and starts it again.

You need [Node.js](https://nodejs.org) installed for both.

## Settings

Open **Settings…** from the tray menu, or **⚙ Settings** in the editor. Changes are saved as you make them.

| Setting | Default |
|---|---|
| Start / stop hotkey (click **Change…** and press the new combination) | Ctrl+Shift+R |
| Start recording immediately (skip the Enter step) | off |
| Recording frame rate (30 or 60 fps) | 60 fps |
| Record system audio (default output device, Windows) | on |
| Record microphone (default input device) | off |
| When you stop: open the editor, or copy MP4/GIF straight to the clipboard | open the editor |
| Close editor when idle after a copy or export | 30 seconds |
| Save folder | `Videos\Recordo` |
| Default size limit (none, 10, 50 or 100 MB) | 10 MB |
| Default export frame rate (same as recording, or 30 fps) | same as recording |
| GIF frame rate and max width | 15 fps, 720 px |
| Launch at login | off |

The tray menu also has quick switches for audio, mic and **Start recording immediately**. Left-click the tray icon to start or stop a recording. Settings are stored in `config.json`, which you can open from the Settings window.

## Develop

Requires Node 20+.

```powershell
npm install
npm install-scripts approve ffmpeg-static   # npm 11+ blocks install scripts by default
npm rebuild ffmpeg-static                   # downloads ffmpeg
node node_modules/electron/install.js       # downloads the Electron runtime if npm skipped it
npm start                # run from source
npm run selftest         # records 3 s of the primary screen, exports every format, then exits
npm run dist:win         # installer + portable exe in dist/
```

### How it works

- **Electron** handles the tray, the global hotkey and the windows. **ffmpeg-static** does the encoding.
- `src/main/main.js` runs the app: it manages state, the selection overlays (one per monitor), the recording lifecycle and exports.
- `src/renderer/toolbar.js` is the control bar, and it also does the capture. It grabs the display with `getDisplayMedia` at up to 60 fps. Each frame is cropped to the selected region (DPI-aware) with `MediaStreamTrackProcessor`/`VideoFrame`, without redrawing it on a canvas, then recorded with `MediaRecorder` (VP9 WebM). Chunks are streamed to disk every second.
- The border and the control bar use `setContentProtection(true)`, so they never show up in the recording.
- When you stop, the WebM is remuxed so it can be seeked. Exports go through `src/main/ffmpeg.js`: H.264 MP4, GIF with a generated palette, or VP9 WebM. Size limits use capped-CRF encoding and retry smaller if the file overshoots.
- Copying to the clipboard puts a file there: `Set-Clipboard -LiteralPath` on Windows, `osascript` on macOS, `wl-copy`/`xclip` with `text/uri-list` on Linux.

### Notes

- **Hotkey clashes:** Recordo takes Ctrl+Shift+R system-wide, so browsers lose it as their hard-reload shortcut while Recordo runs. If another app already owns the key, Recordo shows a notification. Set `hotkey` in `config.json` to change it, e.g. `Shift+PrintScreen`.
- **macOS:** grant Screen Recording permission the first time you record.
- **Linux:** Wayland sessions show the system's screen picker. X11 works directly.
