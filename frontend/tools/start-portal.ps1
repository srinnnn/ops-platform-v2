param([Parameter(Mandatory=$true)][string]$FixtureManifest)
$ErrorActionPreference='Stop'
$manifest=Get-Content -Raw -LiteralPath $FixtureManifest | ConvertFrom-Json
if ($manifest.synthetic_only -ne $true -or $manifest.portal_origin -ne 'https://localhost:19443' -or $manifest.core_target -ne 'http://127.0.0.1:19444') { throw 'APPROVED_LOCAL_FIXTURE_REQUIRED' }
$env:PORTAL_TLS_CERT=Join-Path $manifest.runtime 'localhost-cert.pem'
$env:PORTAL_TLS_KEY=Join-Path $manifest.runtime 'localhost-key.pem'
$env:PORTAL_CORE_TARGET=$manifest.core_target
$env:VITE_CORE_OPERATION_RECEIPTS=if ($manifest.operation_receipts -eq $true) { 'true' } else { 'false' }
$env:VITE_CORE_OPERATION_RECEIPT_UPLOADS=$env:VITE_CORE_OPERATION_RECEIPTS
foreach($item in @($env:PORTAL_TLS_CERT,$env:PORTAL_TLS_KEY)) { if(-not (Test-Path -LiteralPath $item -PathType Leaf)){throw 'START_FIXTURE_OR_GENERATE_LOCAL_CERT_FIRST'} }
$frontend=Join-Path (Split-Path $PSScriptRoot -Parent) 'frontend'
pnpm --dir $frontend dev
exit $LASTEXITCODE
