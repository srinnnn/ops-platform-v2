param(
  [Parameter(Mandatory=$true)][ValidatePattern('^[a-p]{32}$')][string]$ExtensionId,
  [switch]$CheckOnly
)
$ErrorActionPreference='Stop'
$projectRoot=(Resolve-Path -LiteralPath $PSScriptRoot).Path
if(Test-Path -LiteralPath (Join-Path $projectRoot 'checksums.sha256')){
  & (Join-Path $projectRoot 'verify-package.ps1')
}
$hostExecutable=Join-Path $projectRoot 'native\rituals-native.exe'
if(-not (Test-Path -LiteralPath $hostExecutable)){
  $hostExecutable=Join-Path $projectRoot 'dist\client\rituals-native\rituals-native.exe'
}
if(-not (Test-Path -LiteralPath $hostExecutable)){
  $hostExecutable=Join-Path $projectRoot '.venv\Scripts\rituals-native.exe'
}
$extensionPath=Join-Path $projectRoot 'extension\dist\manifest.json'
if(-not (Test-Path -LiteralPath $extensionPath)){
  $extensionPath=Join-Path $projectRoot 'extension\manifest.json'
}
if(-not (Test-Path -LiteralPath $hostExecutable)){throw '先在开发机执行 build-client.ps1 或安装 Python 开发组件'}
if(-not (Test-Path -LiteralPath $extensionPath)){throw '先在 extension 目录执行 npm.cmd run build'}
if($CheckOnly){Write-Host '安装前检查通过；未修改注册表或本地配置。';return}
$target=Join-Path $env:LOCALAPPDATA 'RitualsPriceAudit'
New-Item -ItemType Directory -Force -Path $target | Out-Null
$config=@{
  allowed_origins=@("chrome-extension://$ExtensionId/")
  device_id=([guid]::NewGuid().ToString('N'))
  storage='local'
}
$configPath=Join-Path $target 'client.json'
if(Test-Path -LiteralPath $configPath){
  $existing=Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if($existing.device_id){$config.device_id=[string]$existing.device_id}
}
$utf8NoBom=New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($configPath,($config | ConvertTo-Json -Depth 4),$utf8NoBom)
$hostManifest=@{
  name='com.rituals.price_audit'; description='Rituals price audit local verifier'
  path=$hostExecutable; type='stdio'; allowed_origins=@("chrome-extension://$ExtensionId/")
}
$manifestPath=Join-Path $target 'native-host.json'
[System.IO.File]::WriteAllText($manifestPath,($hostManifest | ConvertTo-Json -Depth 4),$utf8NoBom)
$registryPath='HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.rituals.price_audit'
New-Item -Path $registryPath -Force | Out-Null
Set-Item -Path $registryPath -Value $manifestPath
Write-Host '本地组件已登记。请在 chrome://extensions/ 重新加载插件并刷新商品后台页面。'
Write-Host "扩展目录：$(Split-Path -Parent $extensionPath)"
Write-Host '审计仅保存在本机 LOCALAPPDATA\RitualsPriceAudit；请按公司规则定期独立备份。'
