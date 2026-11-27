[CmdletBinding(SupportsShouldProcess=$true)]
param(
    [ValidatePattern('^[a-p]{32}$')][string]$ExtensionId,
    [string]$ToolDirectory
)
$ErrorActionPreference='Stop'
if (!$ToolDirectory) { $ToolDirectory=Split-Path -Parent $PSScriptRoot }
$resolvedTool=(Resolve-Path -LiteralPath $ToolDirectory).Path
$hostName='com.rapido.review.logs'
$hostExe=Join-Path $resolvedTool 'RapidoReviewLogHost.exe'
$manifestPath=Join-Path $resolvedTool ($hostName+'.json')
$extensionManifest=Join-Path $resolvedTool 'manifest.json'
if (!(Test-Path -LiteralPath $extensionManifest)) { $extensionManifest=Join-Path $resolvedTool 'src\manifest.json' }
if (!$ExtensionId) {
    $extension=Get-Content -LiteralPath $extensionManifest -Raw -Encoding UTF8 | ConvertFrom-Json
    if (!$extension.key) { throw '插件未配置固定ID，请提供 -ExtensionId。' }
    $sha=[Security.Cryptography.SHA256]::Create()
    try { $digest=$sha.ComputeHash([Convert]::FromBase64String($extension.key)) } finally { $sha.Dispose() }
    $ExtensionId=-join ($digest[0..15] | ForEach-Object { [string][char](97+($_ -shr 4)); [string][char](97+($_ -band 15)) })
}
if (!(Test-Path -LiteralPath $hostExe)) { throw '缺少 RapidoReviewLogHost.exe，请使用完整工具目录。' }
if ($PSCmdlet.ShouldProcess($resolvedTool,'配置 RAPIDO 本机日志组件，仅注册当前用户的 Edge/Chrome 通信入口')) {
    $hostManifest=@{name=$hostName;description='品牌复核工具本机日志组件';path=$hostExe;type='stdio';allowed_origins=@("chrome-extension://$ExtensionId/")}
    $utf8=New-Object System.Text.UTF8Encoding($false)
    [IO.File]::WriteAllText($manifestPath,($hostManifest|ConvertTo-Json -Depth 4),$utf8)
    [IO.Directory]::CreateDirectory((Join-Path $resolvedTool '日志')) | Out-Null
    foreach ($browserKey in @('Software\Microsoft\Edge\NativeMessagingHosts','Software\Google\Chrome\NativeMessagingHosts')) {
        $registration=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("$browserKey\$hostName")
        try { $registration.SetValue('',$manifestPath,[Microsoft.Win32.RegistryValueKind]::String) } finally { $registration.Dispose() }
    }
    Write-Output "已配置：$hostExe"
    Write-Output "插件ID：$ExtensionId"
    Write-Output "新任务日志自动保存在：$(Join-Path $resolvedTool '日志')"
    Write-Output '旧日志未移动、未删除；请重新加载插件并刷新工作台。'
}
