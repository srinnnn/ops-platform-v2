param([switch]$PackageExisting)
$ErrorActionPreference='Stop'
$root=(Resolve-Path -LiteralPath $PSScriptRoot).Path
$python=Join-Path $root '.venv\Scripts\python.exe'
if(-not (Test-Path -LiteralPath $python)){throw '先在开发机创建 .venv 并安装 .[package]'}
$output=Join-Path $root 'dist\client'
$work=Join-Path $root 'build\pyinstaller'
if(-not $PackageExisting){
  & $python -m PyInstaller --noconfirm --clean --onedir --console `
    --name rituals-native --distpath $output --workpath $work `
    --specpath (Join-Path $root 'build') (Join-Path $root 'native_host_entry.py')
  if($LASTEXITCODE -ne 0){throw 'PyInstaller 构建失败'}
}
$exe=Join-Path $output 'rituals-native\rituals-native.exe'
if(-not (Test-Path -LiteralPath $exe)){throw '构建产物缺失'}
Write-Host "本地组件构建完成：$exe"
$extension=Join-Path $root 'extension\dist'
if(-not (Test-Path -LiteralPath (Join-Path $extension 'manifest.json'))){throw '先在 extension 目录执行 npm.cmd run build'}
$packageRoot=Join-Path $root ('dist\release-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory -Path $packageRoot | Out-Null
Copy-Item -LiteralPath (Join-Path $output 'rituals-native') -Destination (Join-Path $packageRoot 'native') -Recurse
Copy-Item -LiteralPath $extension -Destination (Join-Path $packageRoot 'extension') -Recurse
Copy-Item -LiteralPath (Join-Path $root 'install-native.ps1') -Destination $packageRoot
Copy-Item -LiteralPath (Join-Path $root 'verify-package.ps1') -Destination $packageRoot
Copy-Item -LiteralPath (Join-Path $root 'check-install.ps1') -Destination $packageRoot
Copy-Item -LiteralPath (Join-Path $root '00-照着做.txt') -Destination $packageRoot
$support=Join-Path $packageRoot '技术支持资料'
New-Item -ItemType Directory -Path $support | Out-Null
Copy-Item -LiteralPath (Join-Path $root 'docs\技术支持参考.md') -Destination $support
foreach($document in @('开发验收记录_0.6.0.md')){
  Copy-Item -LiteralPath (Join-Path $root $document) -Destination $support
}
$checksums=Get-ChildItem -LiteralPath $packageRoot -Recurse -File | Sort-Object FullName | ForEach-Object {
  $relative=$_.FullName.Substring($packageRoot.Length+1).Replace('\','/')
  '{0}  {1}' -f (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant(),$relative
}
$utf8NoBom=New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllLines((Join-Path $packageRoot 'checksums.sha256'),[string[]]$checksums,$utf8NoBom)
Write-Host "可复制开发包：$packageRoot"
Write-Host '业务人员请先打开 00-照着做.txt，从第1步顺着做。'
