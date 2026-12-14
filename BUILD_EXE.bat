@echo off
chcp 65001 >nul
title TheHistoFy Studio Pro - Build Installer
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js not found. Install Node.js LTS from https://nodejs.org/ and run again.
  pause
  exit /b 1
)
echo [1/2] Installing packages...
call npm install
if errorlevel 1 ( echo npm install failed & pause & exit /b 1 )
echo [2/2] Building Windows installer ^(this takes a few minutes^)...
call npm run build:exe
if errorlevel 1 ( echo Build failed & pause & exit /b 1 )
echo.
echo Done! Installer is inside the "dist" folder.
echo The installed app sets itself up on first run: free tunnel is downloaded automatically
echo and video quality is picked to match this PC.
pause
