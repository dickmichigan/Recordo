# Recordo

A tiny tray app for recording a region of your screen and getting it into Discord (or anywhere) fast.

1. Press **Shift + PrintScreen**. (On macOS it's **Cmd + Shift + 6**.)
2. Drag a box around what you want to record. A single click records the whole screen. Press **Esc** or right-click to cancel.
3. A dashed red border marks the area, and a small control bar shows the timer. Press the hotkey again, or click **■ Stop**, to finish. Click **✕** to throw the recording away.
4. The editor opens with a preview where you can:
   - **trim** the start and end
   - pick **MP4**, **GIF** or **WebM**
   - tick **Fit for Discord**, which keeps the file under the 10 MB free upload limit by lowering bitrate, resolution or GIF frame rate as needed
   - **Copy to clipboard** (Ctrl+C), which puts the *file* on the clipboard. Press Ctrl+V in Discord, Slack, Telegram or Explorer to paste it as an attachment.
   - **Save** (Ctrl+S) to `Videos\Recordo`, or **Save as…** somewhere else

For one-step sharing, go to the tray menu and choose **After recording → Copy MP4 (or GIF) to clipboard**. Each recording is then shrunk to fit Discord and put on the clipboard as soon as you stop, without opening the editor.

## Quick start (Windows)

- **`run.bat`** starts Recordo in the tray. On the first run it installs the dependencies.
- **`run-and-update.bat`** closes a running Recordo, pulls the latest code, updates the dependencies and starts it again.

You need [Node.js](https://nodejs.org) installed for both.

## Tray menu

Right-click the red dot in the tray. Left-click starts or stops a recording.

- Frame rate: 15, 30 or 60 fps
- Record system audio (Windows, loopback)
- What happens after recording
- Launch at login
- Open the recordings folder or the settings file

You can change these in `config.json` (under the tray menu's **Open settings file**). Restart Recordo after editing it.

| key | default | |
|---|---|---|
| `hotkey` | `Shift+PrintScreen` | any [Electron accelerator](https://www.electronjs.org/docs/latest/api/accelerator) |
| `discordLimitMB` | `10` | set to `50` / `500` for Nitro Basic / Nitro |
| `outputDir` | `Videos/Recordo` | |
| `gifFps`, `gifMaxWidth` | `15`, `720` | GIF defaults |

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
- `src/renderer/toolbar.js` is the control bar, and it also does the capture. It grabs the display with `getDisplayMedia`, crops it to the selected region on a canvas (DPI-aware), and records it with `MediaRecorder` (VP9 WebM). Chunks are streamed to disk every second.
- The border and the control bar use `setContentProtection(true)`, so they never show up in the recording.
- When you stop, the WebM is remuxed so it can be seeked. Exports go through `src/main/ffmpeg.js`: H.264 MP4, GIF with a generated palette, or VP9 WebM. "Fit for Discord" uses capped-CRF encoding and retries smaller if the file overshoots.
- Copying to the clipboard puts a file there: `Set-Clipboard -LiteralPath` on Windows, `osascript` on macOS, `wl-copy`/`xclip` with `text/uri-list` on Linux.

### Notes

- **Windows 11:** if *Settings → Accessibility → Keyboard → "Use the Print screen key to open screen capture"* is on, Windows takes PrintScreen for itself. Shift+PrintScreen usually still works. If it doesn't, Recordo shows a notification and you can pick another hotkey in `config.json`.
- **macOS:** grant Screen Recording permission the first time you record.
- **Linux:** Wayland sessions show the system's screen picker. X11 works directly.
