@echo off
rem Recordo: pull the latest code, update dependencies, restart the app.
setlocal
cd /d "%~dp0"
set "ELECTRON=%~dp0node_modules\electron\dist\electron.exe"

where npm >nul 2>nul || (echo Node.js is required: https://nodejs.org & pause & exit /b 1)

echo Stopping running Recordo...
powershell -NoProfile -Command "Get-Process electron -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $env:ELECTRON } | Stop-Process -Force"

echo Pulling latest changes...
git pull --ff-only || (echo git pull failed - commit or stash local changes first. & pause & exit /b 1)

echo Updating dependencies...
call npm install || (echo npm install failed. & pause & exit /b 1)

if not exist "%ELECTRON%" (
  echo Downloading Electron runtime...
  node node_modules\electron\install.js || (echo Electron download failed. & pause & exit /b 1)
)
if not exist "%~dp0node_modules\ffmpeg-static\ffmpeg.exe" (
  echo Downloading ffmpeg...
  node node_modules\ffmpeg-static\install.js || (echo ffmpeg download failed. & pause & exit /b 1)
)

echo Starting Recordo...
start "" "%ELECTRON%" "%~dp0."
exit /b 0
