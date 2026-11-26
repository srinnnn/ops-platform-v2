param(
 [ValidateNotNullOrEmpty()][string]$CoreRepository=(Join-Path $PSScriptRoot '../../ops-core'),
 [ValidateNotNullOrEmpty()][string]$GoExe='go',
 [ValidateNotNullOrEmpty()][string]$ArtifactRoot=(Join-Path ([IO.Path]::GetTempPath()) 'ops-portal/core-fixture'),
 [ValidateNotNullOrEmpty()][string]$GoCache,
 [ValidateNotNullOrEmpty()][string]$GoModCache,
 [switch]$ReceiptMode,
 [switch]$BuildOnly
)
$ErrorActionPreference='Stop'
$sourceCommit='e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd'
if (-not (Test-Path -LiteralPath $CoreRepository -PathType Container)) { throw 'CORE_REPOSITORY_NOT_FOUND' }
$CoreRepository=(Resolve-Path -LiteralPath $CoreRepository).ProviderPath
$coreCheckout=& git -C $CoreRepository rev-parse --show-toplevel
if ($LASTEXITCODE -ne 0) {throw 'CORE_REPOSITORY_REQUIRED'}
if (Test-Path -LiteralPath $GoExe -PathType Leaf) {
 $GoExe=(Resolve-Path -LiteralPath $GoExe).ProviderPath
} else {
 $goCommand=Get-Command -Name $GoExe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
 if (-not $goCommand) { throw 'EXISTING_GO_TOOLCHAIN_REQUIRED' }
 $GoExe=$goCommand.Source
}
$root=$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ArtifactRoot)
$portalCheckout=Split-Path -Parent $PSScriptRoot
$portalCommit=(& git -C $portalCheckout rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0 -or $portalCommit -notmatch '^[0-9a-f]{40}$') { throw 'PORTAL_COMMIT_REQUIRED' }
foreach ($checkout in @($coreCheckout,$portalCheckout)) {
 $checkoutRoot=[IO.Path]::GetFullPath($checkout).TrimEnd([char[]]'/\')
 if ($root.TrimEnd([char[]]'/\').Equals($checkoutRoot,[StringComparison]::OrdinalIgnoreCase) -or $root.StartsWith($checkoutRoot+[IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase)) { throw 'ARTIFACT_ROOT_MUST_BE_OUTSIDE_CHECKOUTS' }
}
if (Test-Path -LiteralPath $root -PathType Leaf) { throw 'ARTIFACT_ROOT_MUST_BE_DIRECTORY' }
if ($PSBoundParameters.ContainsKey('GoCache')) { $env:GOCACHE=$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($GoCache) }
if ($PSBoundParameters.ContainsKey('GoModCache')) { $env:GOMODCACHE=$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($GoModCache) }
$run=Join-Path $root ([DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss')+'-'+[guid]::NewGuid().ToString('N').Substring(0,8))
$source=Join-Path $run 'source'
New-Item -ItemType Directory -Path $source -Force | Out-Null
$archive=Join-Path $run 'core-source.tar'
& git -C $CoreRepository archive --format=tar --output=$archive $sourceCommit
if ($LASTEXITCODE -ne 0) {throw 'PINNED_CORE_SOURCE_UNAVAILABLE'}
& tar -xf $archive -C $source
if ($LASTEXITCODE -ne 0) {throw 'ARCHIVE_EXTRACTION_FAILED'}
$cmd=Join-Path $source 'cmd\portal-fixture'
New-Item -ItemType Directory -Path $cmd | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'core-fixture\main.go') -Destination (Join-Path $cmd 'main.go')
$env:GOTOOLCHAIN='local'; $env:GOPROXY='off'; $env:GOFLAGS='-mod=readonly'; $env:CGO_ENABLED='0'
$env:OPS_CORE_TEST_MYSQL_CONFIG='';$env:OPS_CORE_TEST_POSTGRESQL_CONFIG=''
$binary=Join-Path $run 'portal-fixture.exe'
Push-Location $source
try { & $GoExe build -o $binary ./cmd/portal-fixture; if ($LASTEXITCODE -ne 0) {throw 'FIXTURE_BUILD_FAILED'} } finally {Pop-Location}
$runtime=Join-Path $run 'runtime'
$binaryArgument=$binary.Replace("'","''")
$runtimeArgument=$runtime.Replace("'","''")
$receiptArgs=@()
if ($ReceiptMode) { $receiptArgs += '-operation-receipts' }
@{source_commit=$sourceCommit;portal_commit=$portalCommit;synthetic_only=$true;operation_receipts=[bool]$ReceiptMode;binary=$binary;sha256=(Get-FileHash -LiteralPath $binary -Algorithm SHA256).Hash;runtime=$runtime;core_target='http://127.0.0.1:19444';portal_origin='https://localhost:19443';command="& '$binaryArgument' -runtime '$runtimeArgument' $($receiptArgs -join ' ')"} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $run 'fixture-manifest.json') -Encoding utf8
Write-Output "FIXTURE_MANIFEST=$(Join-Path $run 'fixture-manifest.json')"
Write-Output "PORTAL_TLS_CERT=$(Join-Path $runtime 'localhost-cert.pem')"
Write-Output "PORTAL_TLS_KEY=$(Join-Path $runtime 'localhost-key.pem')"
if ($BuildOnly) { & $binary -runtime $runtime -cert-only; exit $LASTEXITCODE }
# Foreground service: Ctrl+C stops only this owned fixture and closes SQLite.
& $binary -runtime $runtime @receiptArgs
exit $LASTEXITCODE
