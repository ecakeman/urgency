$ErrorActionPreference = 'Stop'
$roundIndex = 0

try {
  [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
  $processors = @(Get-CimInstance -ClassName Win32_Processor -Property Name, NumberOfCores)
  $computer = Get-CimInstance -ClassName Win32_ComputerSystem -Property TotalPhysicalMemory
  $windows = Get-CimInstance -ClassName Win32_OperatingSystem -Property Caption, BuildNumber
  $servicing = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -Name DisplayVersion, UBR
  $framework = Get-ItemPropertyValue -LiteralPath 'HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full' -Name Release
  $soundDeviceCount = @(Get-CimInstance -ClassName Win32_SoundDevice -Property Status).Count
  $audioEndpointCount = @(Get-CimInstance -ClassName Win32_PnPEntity -Filter "PNPClass = 'AudioEndpoint'" -Property PNPClass).Count
  $sourcePath = Join-Path $PSScriptRoot 'a7-windows-baseline.cs'
  Add-Type -LiteralPath $sourcePath

  $rounds = @(for ($roundIndex = 1; $roundIndex -le 3; $roundIndex++) {
    [Urgency.A7.WindowsBaseline]::Run(5, 30)
  })

  $report = [ordered]@{
    protocol = 'A7-two-local-pipes-plus-independent-process-probe-v1'
    environment = [ordered]@{
      windowsCaption = [string]$windows.Caption
      windowsRelease = [string]$servicing.DisplayVersion
      windowsBuild = [int]$windows.BuildNumber
      windowsBuildRevision = [int]$servicing.UBR
      powershellVersion = $PSVersionTable.PSVersion.ToString()
      measurementProcessBits = [IntPtr]::Size * 8
      clrVersion = [Environment]::Version.ToString()
      dotNetFrameworkRelease = [int]$framework
      processorModel = ([string]$processors[0].Name).Trim()
      physicalCpuPackages = $processors.Count
      physicalCores = ($processors | Measure-Object -Property NumberOfCores -Sum).Sum
      logicalProcessors = [Environment]::ProcessorCount
      physicalMemoryBytes = [long]$computer.TotalPhysicalMemory
      soundDeviceCount = $soundDeviceCount
      audioEndpointCount = $audioEndpointCount
    }
    method = [ordered]@{
      rounds = $rounds.Count
      warmupSecondsEachRound = 5
      measureSecondsEachRound = 30
      pipeRateHzPerRoute = 10
      syntheticBytesPerPipeFrame = 3200
      pipeFramesPerRoutePerRound = 300
      responseProbeRateHz = 20
      responseProbeSamplesPerRound = 600
      privateBytesSamplePeriodSeconds = 1
      pipeDirection = 'collector-server-write-to-receiver-client-read'
      identityFieldsReported = $false
    }
    rounds = $rounds
  }

  $roundIndex = 0
  $report | ConvertTo-Json -Depth 6
}
catch {
  $failureType = $_.Exception.GetBaseException().GetType().Name
  [Console]::Error.WriteLine("A7 measurement failed; round=$roundIndex; exceptionType=$failureType")
  exit 1
}
