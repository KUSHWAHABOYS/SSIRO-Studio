@echo off
chcp 65001 >nul
title TheHistoFy Studio Pro — Launcher
cd /d "%~dp0"

echo ============================================================
echo   TheHistoFy Studio Pro — 1-Click Local Broadcast Studio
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
if %errorlevel%==0 (
  echo [2/3] Starting Free Cloudflare HTTPS Tunnel for remote guests...
  start "TheHistoFy Cloudflared Tunnel" cmd /k "echo Copy the https://....trycloudflare.com URL shown below and paste it inside Host Invite modal: & cloudflared tunnel --url http://localhost:3000"
) else (
  echo [2/3] Cloudflared not found ^(Optional^).
  echo       Local / same-Wi-Fi guests can join directly.
  echo       For remote internet guests, install once: winget install Cloudflare.cloudflared
)

echo [3/3] Starting TheHistoFy Studio Server on http://localhost:3000 ...
start "" cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:3000/host"
node server.js
pause
