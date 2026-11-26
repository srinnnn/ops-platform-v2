param()
$ErrorActionPreference='Stop'
$root=(Resolve-Path -LiteralPath $PSScriptRoot).Path
$list=Join-Path $root 'checksums.sha256'
if(-not (Test-Path -LiteralPath $list)){throw '缺少包校验清单'}
$entries=Get-Content -LiteralPath $list -Encoding UTF8
if(-not $entries.Count){throw '包校验清单为空'}
foreach($line in $entries){
  if($line -notmatch '^([a-f0-9]{64})  (.+)$'){throw '包校验清单格式错误'}
  $expected=$Matches[1]
  $relative=$Matches[2]
  $candidate=[System.IO.Path]::GetFullPath((Join-Path $root $relative))
  if(-not $candidate.StartsWith($root+[System.IO.Path]::DirectorySeparatorChar,[System.StringComparison]::OrdinalIgnoreCase)){
    throw '包校验路径越界'
  }
  if(-not (Test-Path -LiteralPath $candidate -PathType Leaf)){throw "包文件缺失：$relative"}
  $actual=(Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash.ToLowerInvariant()
  if($actual -ne $expected){throw "包文件校验失败：$relative"}
}
Write-Host "开发包文件完整性检查通过：$($entries.Count) 个文件。"
