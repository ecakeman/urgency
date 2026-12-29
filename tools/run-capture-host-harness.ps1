param(
  [Parameter(Mandatory = $true)][ValidateSet('--self-test', '--sustain')][string]$Mode,
  [int]$DurationSeconds = 0
)

$ErrorActionPreference = 'Stop'
$harness = Join-Path $PSScriptRoot 'capture-host-harness/artifacts/win-x64/CaptureHostHarness.exe'
if (-not (Test-Path -LiteralPath $harness -PathType Leaf)) {
  throw 'CaptureHostHarness.exe was not published.'
}
$arguments = @($Mode)
if ($Mode -eq '--sustain') {
  if ($DurationSeconds -le 0) {
    throw 'DurationSeconds must be positive for --sustain.'
  }
  $arguments += [string]$DurationSeconds
}

& $harness @arguments
exit $LASTEXITCODE
