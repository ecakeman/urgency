$ErrorActionPreference = 'Stop'

if (-not [BitConverter]::IsLittleEndian) {
  throw 'This verifier requires a little-endian Windows host.'
}

$pipeName = 'urgency-a3-' + [Guid]::NewGuid().ToString('N')
$currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$pipeSecurity = [System.IO.Pipes.PipeSecurity]::new()
$pipeSecurity.SetAccessRuleProtection($true, $false)
$pipeSecurity.SetOwner($currentSid)
$pipeSecurity.AddAccessRule(
  [System.IO.Pipes.PipeAccessRule]::new(
    $currentSid,
    [System.IO.Pipes.PipeAccessRights]::FullControl,
    [System.Security.AccessControl.AccessControlType]::Allow
  )
)

$server = [System.IO.Pipes.NamedPipeServerStream]::new(
  $pipeName,
  [System.IO.Pipes.PipeDirection]::InOut,
  1,
  [System.IO.Pipes.PipeTransmissionMode]::Byte,
  [System.IO.Pipes.PipeOptions]::Asynchronous,
  4096,
  4096,
  $pipeSecurity
)
$client = $null

try {
  $rules = @($server.GetAccessControl().GetAccessRules(
    $true,
    $true,
    [System.Security.Principal.SecurityIdentifier]
  ))
  $currentAllowsPipe = @($rules | Where-Object {
    $_.IdentityReference.Value -eq $currentSid.Value -and
    $_.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow -and
    ($_.PipeAccessRights -band [System.IO.Pipes.PipeAccessRights]::FullControl) -eq [System.IO.Pipes.PipeAccessRights]::FullControl
  }).Count -gt 0
  $foreignRules = @($rules | Where-Object { $_.IdentityReference.Value -ne $currentSid.Value })
  if (-not $currentAllowsPipe -or $foreignRules.Count -ne 0) {
    throw 'Named pipe ACL is not restricted to the current user SID.'
  }

  $wire = [byte[]]::new(3228)
  [Array]::Copy([BitConverter]::GetBytes([uint32]3224), 0, $wire, 0, 4)
  $wire[4] = 1
  $wire[5] = 0
  [Array]::Copy([BitConverter]::GetBytes([uint64]12), 0, $wire, 6, 8)
  [Array]::Copy([BitConverter]::GetBytes([uint64]987654321), 0, $wire, 14, 8)
  [Array]::Copy([BitConverter]::GetBytes([uint32]16000), 0, $wire, 22, 4)
  $wire[26] = 1
  $wire[27] = 16
  for ($index = 28; $index -lt $wire.Length; $index++) {
    $wire[$index] = [byte](($index - 28) % 251)
  }

  $connection = $server.WaitForConnectionAsync()
  $client = [System.IO.Pipes.NamedPipeClientStream]::new(
    '.',
    $pipeName,
    [System.IO.Pipes.PipeDirection]::InOut,
    [System.IO.Pipes.PipeOptions]::Asynchronous
  )
  $client.Connect(5000)
  if (-not $connection.Wait(5000)) {
    throw 'Named pipe connection did not complete.'
  }

  $writeTask = $server.WriteAsync($wire, 0, $wire.Length)
  if (-not $writeTask.Wait(5000)) {
    throw 'Timed out writing the synthetic frame from capture server.'
  }
  $flushTask = $server.FlushAsync()
  if (-not $flushTask.Wait(5000)) {
    throw 'Timed out flushing the synthetic frame from capture server.'
  }
  $received = [byte[]]::new($wire.Length)
  $totalRead = 0
  while ($totalRead -lt $received.Length) {
    $readTask = $client.ReadAsync($received, $totalRead, $received.Length - $totalRead)
    if (-not $readTask.Wait(5000)) {
      throw 'Timed out reading the synthetic frame from the local receiver client.'
    }
    $read = $readTask.Result
    if ($read -le 0) {
      throw 'Named pipe closed before the synthetic frame arrived.'
    }
    $totalRead += $read
  }
  for ($index = 0; $index -lt $wire.Length; $index++) {
    if ($wire[$index] -ne $received[$index]) {
      throw 'Synthetic frame bytes changed in the local pipe.'
    }
  }

  'random_pipe_name=PASS'
  'current_user_sid_only_acl=PASS'
  'synthetic_frame_transfer=PASS'
}
finally {
  if ($null -ne $client) {
    $client.Dispose()
  }
  $server.Dispose()
}
