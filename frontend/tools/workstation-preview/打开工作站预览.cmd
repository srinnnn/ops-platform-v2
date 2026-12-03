@echo off
setlocal
where node >nul 2>nul || (echo Node.js 22 or newer is required. & pause & exit /b 1)
set "PORTAL_FIXTURE_BASE_PORT=19687"
node "%~dp0workstation-preview.mjs" --ensure "%~dp0dist"
if errorlevel 1 (pause & exit /b 1)
start "" "http://127.0.0.1:19687/__preview"
