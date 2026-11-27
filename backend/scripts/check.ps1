param([string]$GoExe='go')
$ErrorActionPreference='Stop'
& $GoExe test -count=1 ./...
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& $GoExe vet ./...
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& $GoExe mod verify
exit $LASTEXITCODE
