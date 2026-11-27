@echo off
setlocal
chcp 65001 >nul
echo Brand Review Tool - Local Log Setup
echo.
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0native\configure.ps1"
if errorlevel 1 (
  echo.
  echo Setup failed. Keep this window open and send the error to support.
  if /I not "%~1"=="--quiet" pause
  exit /b 1
)
echo.
echo Setup completed. Follow the installation guide to load the extension.
if /I "%~1"=="--quiet" exit /b 0
start "" "%~dp0安装使用说明.html"
pause
