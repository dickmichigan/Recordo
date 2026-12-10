@echo off
rem Recordo quick start: launches the tray app (installs dependencies on first run).
setlocal
cd /d "%~dp0"
set "ELECTRON=%~dp0node_modules\electron\dist\electron.exe"

if not exist "%ELECTRON%" goto setup
if not exist "%~dp0node_modules\ffmpeg-static\ffmpeg.exe" goto setup
goto launch

:setup
where npm >nul 2>nul || (echo Node.js is required: https://nodejs.org & pause & exit /b 1)
echo Installing dependencies...
call npm install || (echo npm install failed. & pause & exit /b 1)
call :binaries || (pause & exit /b 1)

:launch
start "" "%ELECTRON%" "%~dp0."
exit /b 0

:binaries
rem npm 11+ skips install scripts by default, so fetch the two binaries directly.
if not exist "%ELECTRON%" (
  echo Downloading Electron runtime...
  node node_modules\electron\install.js || (echo Electron download failed. & exit /b 1)
)
if not exist "%~dp0node_modules\ffmpeg-static\ffmpeg.exe" (
  echo Downloading ffmpeg...
  node node_modules\ffmpeg-static\install.js || (echo ffmpeg download failed. & exit /b 1)
)
exit /b 0
