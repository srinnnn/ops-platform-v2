@echo off
cd /d "%~dp0"
if exist "D:\python\python.exe" (
  "D:\python\python.exe" deployment\package.py
) else (
  py -3 deployment\package.py
)
if errorlevel 1 exit /b 1
echo deploy.zip created.
pause
