[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory = $true)]
    [uri]$PortalOrigin,
    [string]$Runtime,
    [string]$StateDir = (Join-Path $env:LOCALAPPDATA 'OpsP4Review\sessions'),
    [uri]$AnfLocalOrigin = 'http://127.0.0.1:8765',
    [uri]$BapeLocalOrigin = 'http://127.0.0.1:18769'
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') {
    throw 'This installer requires Windows.'
}

function Get-TrustedOrigin([uri]$Value, [string]$Scheme) {
    if (-not $Value.IsAbsoluteUri -or $Value.Scheme -ne $Scheme -or $Value.AbsolutePath -ne '/' -or
        $Value.UserInfo -or $Value.Query -or $Value.Fragment) {
        throw 'Provide a literal origin with no path, credentials, query or fragment.'
    }
    return $Value.GetLeftPart([System.UriPartial]::Authority)
}

$portal = Get-TrustedOrigin $PortalOrigin 'https'
$anf = Get-TrustedOrigin $AnfLocalOrigin 'http'
$bape = Get-TrustedOrigin $BapeLocalOrigin 'http'
foreach ($origin in @($AnfLocalOrigin, $BapeLocalOrigin)) {
    if ($origin.Host -notin @('127.0.0.1', '[::1]') -or $origin.IsDefaultPort) {
        throw 'Local tools must use a literal loopback address and dedicated port.'
    }
}
if (-not $Runtime) {
    $Runtime = Join-Path $PSScriptRoot 'v24-runtime'
}
$release = (Resolve-Path -LiteralPath $Runtime).ProviderPath
$pythonExe = (Resolve-Path -LiteralPath (Join-Path $release 'runtime\python\python.exe')).ProviderPath
$run = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'run.py')).ProviderPath
$state = [IO.Path]::GetFullPath($StateDir)
foreach ($argument in @($portal, $anf, $bape, $release, $pythonExe, $run, $state)) {
    if ($argument -match '["%\x00-\x1f]' -or $argument.EndsWith('\')) {
        throw 'Unsupported character or ending in the handler configuration.'
    }
}

& $pythonExe -I -S -B $run --runtime $release check
if ($LASTEXITCODE -ne 0) {
    throw 'Approved desktop runtime check failed.'
}
$schemeKey = 'HKCU:\Software\Classes\ops-p4-review'
$commandKey = Join-Path $schemeKey 'shell\open\command'
$command = '"{0}" -I -S -B "{1}" --runtime "{2}" portable --portal-origin "{3}" --root "{4}" --anf-local-origin "{5}" --bape-local-origin "{6}" -- "%1"' -f $pythonExe, $run, $release, $portal, $state, $anf, $bape
if ($PSCmdlet.ShouldProcess('Current user ops-p4-review protocol handler', 'Install')) {
    New-Item -Path $schemeKey -Force | Out-Null
    Set-Item -LiteralPath $schemeKey -Value 'URL:P4 Review Assistant'
    New-ItemProperty -LiteralPath $schemeKey -Name 'URL Protocol' -Value '' -PropertyType String -Force | Out-Null
    New-Item -Path $commandKey -Force | Out-Null
    Set-Item -LiteralPath $commandKey -Value $command
}
