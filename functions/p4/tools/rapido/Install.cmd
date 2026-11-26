@echo off
setlocal
chcp 65001 >nul
echo RAPIDO Review - Local Log Setup
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0native\configure.ps1"
if errorlevel 1 (
 echo Setup failed.
 pause
 exit /b 1
)
echo Setup completed. Reload the browser extension.
pause
