@echo off
chcp 65001 >nul
cd /d "%~dp0"
powershell.exe -NoProfile -Command "if (Get-NetTCPConnection -LocalPort 8766 -State Listen -ErrorAction SilentlyContinue) { exit 1 }"
if errorlevel 1 (
  echo 端口 8766 已被占用，请先关闭旧工作台后再启动新版。
  pause
  exit /b 1
)
if not exist "image_naming_ui\data\logs" mkdir "image_naming_ui\data\logs"
echo 正在启动工作台...
start "" /B "D:\python\python.exe" "%~dp0image_naming_ui\launch.py" --host 127.0.0.1 --port 8766 >"image_naming_ui\data\logs\local-startup.log" 2>&1
powershell.exe -NoProfile -Command "$ready=$false; for($i=0;$i -lt 30;$i++){try{$r=Invoke-WebRequest 'http://127.0.0.1:8766/healthz' -UseBasicParsing -TimeoutSec 1; if($r.StatusCode -eq 200){$ready=$true;break}}catch{}; Start-Sleep -Seconds 1}; if(-not $ready){exit 1}"
if errorlevel 1 (
  echo 启动未完成，请查看 image_naming_ui\data\logs\local-startup.log
  pause
  exit /b 1
)
start "" http://127.0.0.1:8766/
echo 工作台已启动：http://127.0.0.1:8766/
pause
