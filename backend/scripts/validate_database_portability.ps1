param(
 [Parameter(Mandatory=$true)][ValidateSet('mysql','postgres')][string]$Engine,
 [Parameter(Mandatory=$true)][string]$ApprovedConfigPath,
 [string]$GoPath='go'
)
$ErrorActionPreference='Stop'
$taskNames=@('GOTOOLCHAIN','GOPROXY','GOFLAGS','OPS_CORE_TEST_MYSQL_CONFIG','OPS_CORE_TEST_POSTGRESQL_CONFIG')
$taskPrevious=@{}
foreach($taskName in $taskNames){$taskPrevious[$taskName]=[Environment]::GetEnvironmentVariable($taskName,'Process')}
try {
 if (-not (Test-Path -LiteralPath $ApprovedConfigPath -PathType Leaf)){throw 'APPROVED_ISOLATED_CONFIGURATION_REQUIRED'}
 $env:GOTOOLCHAIN='local';$env:GOPROXY='off';$env:GOFLAGS='-mod=readonly'
 $env:OPS_CORE_TEST_MYSQL_CONFIG='';$env:OPS_CORE_TEST_POSTGRESQL_CONFIG=''
 if($Engine -eq 'mysql'){$env:OPS_CORE_TEST_MYSQL_CONFIG=(Resolve-Path -LiteralPath $ApprovedConfigPath).Path}else{$env:OPS_CORE_TEST_POSTGRESQL_CONFIG=(Resolve-Path -LiteralPath $ApprovedConfigPath).Path}
 & $GoPath test -count=1 -timeout=180s -v -run '^TestDatabasePortabilityIntegration$' ./internal/core
 if($LASTEXITCODE -ne 0){throw 'DATABASE_PORTABILITY_SUITE_FAILED'}
} finally {
 foreach($taskName in $taskNames){[Environment]::SetEnvironmentVariable($taskName,$taskPrevious[$taskName],'Process')}
}
