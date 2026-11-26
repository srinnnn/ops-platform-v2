Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$Project = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Push-Location $Project
try {
  & pnpm run build
  if ($LASTEXITCODE -ne 0) { throw '前端或扩展构建失败' }
  $Python = Join-Path $Project '.venv\Scripts\python.exe'
  if (-not (Test-Path -LiteralPath $Python)) { throw '缺少 .venv，请先执行安装步骤' }
  & $Python -m PyInstaller --noconfirm --clean (Join-Path $Project 'BioreReview.spec')
  if ($LASTEXITCODE -ne 0) { throw 'Windows 程序打包失败' }
  Write-Host "构建完成：$Project\dist\BioreReview\BioreReview.exe"
  Write-Host "扩展目录：$Project\extension\dist"
} finally {
  Pop-Location
}
