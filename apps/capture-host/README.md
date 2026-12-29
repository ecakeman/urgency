# Windows capture host

`urgency-capture-host.exe` is the self-contained `win-x64` .NET 10 helper for C1-A. It uses NAudio 3.4.0 WASAPI and keeps microphone and default playback loopback in separate lanes. The helper has no network client, key input, audio file output, replay buffer, or resend API. `--source synthetic` emits deterministic 440 Hz / 880 Hz PCM. `synthetic-silence-recovery`, `synthetic-permission-denied`, and `synthetic-device-change` are deterministic harness-only injections; they do not change Windows permission or device settings.

## Node launch

```text
urgency-capture-host.exe run \
  --session-id <non-empty id> \
  --generation <non-negative integer> \
  --pipe-id <32 lowercase hex characters> \
  [--source wasapi|synthetic|synthetic-silence-recovery|synthetic-permission-denied|synthetic-device-change] \
  [--microphone-device default|<device id>] \
  [--system-audio-device default|<device id>]
```

The helper creates two current-user named pipes named `urgency-capture-<pipe-id>-microphone` and `urgency-capture-<pipe-id>-systemAudio`. Node connects directly to both pipes; Electron Main does not copy audio frames. The control/status stream is the helper's stdin/stdout as UTF-8 JSON Lines. A control EOF stops both lanes and exits the helper. `--list-devices --route all|microphone|systemAudio` prints a JSON device list and does not start capture.

## Control and status lines

Every line is bounded to 4096 characters, has `formatVersion: 1`, and carries the exact `sessionId`, `sessionGeneration`, and `inputRoute` bound at launch. Unknown or missing fields are rejected. Commands are: `start`, `stop`, `pause`, `resume`, `selectDevice` (with `deviceId`), and `exit`. Status values are `starting`, `capturing`, `silent`, `device_missing`, `permission_denied`, `device_changed`, `transport_overrun`, `stopped`, and `fault`. `start`/`resume` are independent per route; a route fault does not make the other route healthy or unhealthy.

The launch generation is immutable for a helper lifetime. On `device_changed`, `device_missing`, or a helper fault, the caller must stop/close that helper and launch the affected route (or a new helper session) with a new generation before accepting new frames. The helper rejects old generation commands and never emits frames after its pipe is closed.

Example command:

```json
{"formatVersion":1,"sessionId":"session-1","sessionGeneration":4,"inputRoute":"microphone","type":"command","command":"start"}
```

## Audio frame wire format

Each pipe is a byte stream of fixed records. A record is a little-endian `uint32` length prefix (`3224`) followed by a `3224` byte record. The record fields are: version `uint8=1` at offset 0; route `uint8` (`0=microphone`, `1=systemAudio`) at offset 1; session generation `uint64` at offset 2; monotonic time in nanoseconds `uint64` at offset 10; sample rate `uint32=16000` at offset 18; channels `uint8=1` at offset 22; bits per sample `uint8=16` at offset 23; and 3200 bytes of signed little-endian PCM16 mono payload at offset 24. The target frame is 100 ms. The helper allows at most two in-flight frames per route. If the consumer is too slow, that route emits `transport_overrun` and stops; it does not silently continue or queue unbounded data. Frames have no block ID, ACK, persistence, or replay semantics.

## Build and local verification

The project locks `NAudio.Wasapi` 3.4.0 and its transitive `NAudio.Core` 3.4.0 / `System.Numerics.Tensors` 9.0.0 dependencies in `packages.lock.json`. The WASAPI callback converts into a per-route preallocated pool of two wire frames; an epoch check rejects frames from a stopped source before enqueue or pipe write. Publish with the repository's .NET 10.0.405 SDK and `-r win-x64 -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true`. `tools/run-capture-host-harness.ps1 -Mode --self-test` runs only synthetic signals and self-created processes: device enumeration shape, format conversion, current-user pipe ACL, independent controls, slow-consumer route isolation, silence-to-audio recovery, permission and device-change injection, invalid-device status, restart/generation, control EOF, and forced process restart. `-Mode --sustain -DurationSeconds <n>` records process resource samples for a synthetic two-lane run. These checks do not claim real device, Electron, ASR, 30/60-minute, installer, or Windows compatibility gates.
