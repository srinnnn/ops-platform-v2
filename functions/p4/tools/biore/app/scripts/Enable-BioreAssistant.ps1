[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$executable = Join-Path $PSScriptRoot 'BioreReview.exe'
if (-not (Test-Path -LiteralPath $executable -PathType Leaf)) {
    throw '请先将碧柔复查助手完整解压到固定目录，再从该目录运行。'
}
$startup = [Environment]::GetFolderPath([Environment+SpecialFolder]::Startup)
$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $startup 'BioreReview.lnk'))
$shortcut.TargetPath = $executable
$shortcut.WorkingDirectory = $PSScriptRoot
$shortcut.WindowStyle = 7
$shortcut.Save()
Start-Process -FilePath $executable -WorkingDirectory $PSScriptRoot -WindowStyle Hidden
