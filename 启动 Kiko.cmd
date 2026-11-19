@echo off
setlocal
cd /d "%~dp0"
title Kiko
chcp 65001 >nul
where node >nul 2>&1
if errorlevel 1 (
  echo Kiko needs Node.js 22.12 or newer.
  echo Install the LTS version from https://nodejs.org/ and try again.
  pause
  exit /b 1
)
node "%~dp0scripts\start.mjs" %*
set "KIKO_EXIT=%errorlevel%"
if not "%KIKO_EXIT%"=="0" (
  echo.
  echo Startup failed. See .cache\startup.log for details.
  pause
)
exit /b %KIKO_EXIT%
