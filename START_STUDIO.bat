@echo off
chcp 65001 >nul
title TheHistoFy Studio Pro - Launcher
cd /d "%~dp0"

echo ============================================================
echo   TheHistoFy Studio Pro - 1-Click Local Broadcast Studio
echo ============================================================
echo.

where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js is not installed on this PC.
  echo Please install Node.js LTS from https://nodejs.org/
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [1/3] Installing required packages ^(npm install^)...
  call npm install
  if errorlevel 1 (
    echo [ERROR] npm install failed. Check internet connection.
    pause
    exit /b 1
  )
)

where cloudflared >nul 2>&1
if errorlevel 1 (
  if not exist "cloudflared.exe" (
    echo [2/3] Downloading free Cloudflare tunnel ^(one time, ~40MB^)...
    powershell -NoProfile -Command "try { Invoke-WebRequest -Uri 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' -OutFile 'cloudflared.exe' -UseBasicParsing } catch { Write-Host 'Download failed' }"
  )
)
if exist "cloudflared.exe" (echo [2/3] Cloudflare tunnel ready - link will appear in the Invite box automatically.) else (echo [2/3] No tunnel: only same Wi-Fi guests can join.)

echo [3/3] Starting TheHistoFy Studio Server on http://localhost:3000 ...
start "" cmd /c "timeout /t 3 /nobreak >nul & start http://localhost:3000/host"
node server.js
pause
