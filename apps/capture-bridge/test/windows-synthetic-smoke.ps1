param(
  [Parameter(Mandatory = $true)][string]$NodeExecutable,
  [Parameter(Mandatory = $true)][string]$SmokeModule,
  [Parameter(Mandatory = $true)][string]$UtilityModule,
  [Parameter(Mandatory = $true)][string]$CaptureHostExecutable
)

$ErrorActionPreference = 'Stop'
& $NodeExecutable --version
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& $NodeExecutable $SmokeModule $CaptureHostExecutable $UtilityModule
exit $LASTEXITCODE
