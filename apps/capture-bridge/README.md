# Capture bridge

The adapter has two process-owned parts. Electron Main constructs CaptureHostController and owns the C# helper process, control stdin, status stdout and session generation. The Node utility process constructs CaptureSessionPipeReceiver; it alone uses node:net to open the two named pipes, decode frames and call the injected ASR sink. PCM and pipe bytes never pass through Main or Renderer. Main starts or resumes a route only after the corresponding pipe is open and a matching task-started notice exists.

## Start and device enumeration

Main calls enumerateCaptureDevices with the helper executable and optional working directory. The function invokes only the fixed --list-devices --route all command, checks the versioned response and bounds the output. Device names and IDs are returned to the trusted caller and are not logged.

Main constructs CaptureHostController with executable, sessionId, sessionGeneration and optional source, microphoneDeviceId, systemAudioDeviceId and cwd. The controller generates pipeId from 16 random bytes and passes only a Windows environment allowlist to the helper. It does not pass process.env. The helper launch arguments are the B host README run arguments. A controller instance is one generation and cannot restart; recovery creates a new controller, generation and pipe ID.

The utility constructs CaptureSessionPipeReceiver with the same sessionId, sessionGeneration and pipeId. Main-to-utility IPC carries only versioned control/status metadata, pipe identity and task lifecycle; it never carries PCM. The utility reports pipe open/fault/closed and frame time metadata back to Main. It validates session and generation on each crossing.

## Task, frame and health contract

The utility calls markTaskStarted only after a matching ASR task-started event. It reports that event to Main, which starts capture after the route pipe is open. Up to two overlapping task IDs per route are accepted. When the last task finishes, forwarding stops and queued frames are discarded. A later task must start a fresh live capture interval; buffered bytes observed while no task is active are decoded only to preserve stream framing and are discarded.

The injected CaptureFrameSink.onFrame(inputRoute, frame) is the ASR port. A frame has the strict B1 version, route, generation, monotonic timestamp, 16 kHz mono PCM16 format and 3200-byte PCM payload. The decoder validates route and generation against the named pipe and requires strictly increasing timestamps within each route generation. The two-frame limit includes a frame whose sink promise is pending and queued frames. Pause, task finish, terminal pipe failure and stop invalidate pending deliveries and clear queued frames. A sink call already entered before pause cannot be recalled, but no queued or same-tick microtask may enter the sink after the pause/stop gate. A slow sink overrun faults only its route; the other pipe continues.

Capture status, pipe status and ASR task readiness remain separate. The silent capture status is observable but healthy is false while silent; capturing becomes healthy only with an open pipe, an active matching task and a recent frame. A paused route remains closed to frames through late capturing or silent statuses until explicit resume has verified the route pipe and task. Main route-fault events must be forwarded to the utility's applyHostFailure method so malformed host status fails closed on both sides. Pipe EOF, malformed frames and process exit clear queued data and report route end. No reconnect, replay, ACK, PCM logging or disk persistence exists.

The pipe name prefix is the literal Windows path \\.\pipe\urgency-capture- followed by the 32 lowercase hexadecimal pipe ID, then -microphone or -systemAudio. The pipe ID is not accepted from Renderer input.

## Windows synthetic split-process smoke

The Windows runner starts the Main controller and a separate Node utility child process. The utility connects directly to both pipes and forwards only metadata in its test IPC. It uses only the B helper's synthetic source and checks the exact pipe prefix, task-start gating, dual-route delivery, route-local pause/resume, continued system-audio delivery during microphone pause, slow microphone sink isolation and independent process shutdown. Build and run with the repository Node v22.23.1 and pnpm 10.12.1:

1. pnpm install --frozen-lockfile
2. pnpm --filter @urgency/capture-bridge build
3. pnpm --filter @urgency/capture-bridge smoke:windows:bundle
4. On Windows, invoke test/windows-synthetic-smoke.ps1 with NodeExecutable, SmokeModule, UtilityModule and CaptureHostExecutable paths.

The bundle and helper are local test artifacts under ignored artifacts directories. These checks do not claim real WASAPI devices, real ASR, installer/signing, target-machine compatibility or the full C1-A 30/60-minute gates.

