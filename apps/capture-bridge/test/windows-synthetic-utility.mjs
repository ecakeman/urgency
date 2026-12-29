import { createInterface } from 'node:readline';
import { CaptureSessionPipeReceiver, pipeName } from '../dist/index.js';

const sessionId = process.argv[2];
const sessionGeneration = Number(process.argv[3]);
const pipeId = process.argv[4];
if (
  process.platform !== 'win32' ||
  !sessionId ||
  !Number.isSafeInteger(sessionGeneration) ||
  !pipeId
) {
  throw new Error('utility_worker_arguments_invalid');
}
const prefix = Array.from(pipeName(pipeId, 'microphone'))
  .slice(0, 4)
  .map((value) => value.charCodeAt(0));
if (prefix.join(',') !== '92,92,46,92') throw new Error('windows_pipe_prefix_invalid');
const write = (event) => process.stdout.write(JSON.stringify(event) + '\n');
let blockRoute;
let releaseBlocked;
let blockPromise;
const receiver = new CaptureSessionPipeReceiver(
  { sessionId, sessionGeneration, pipeId },
  {
    async onFrame(inputRoute, frame) {
      if (
        frame.sessionGeneration !== sessionGeneration ||
        frame.inputRoute !== inputRoute ||
        frame.sampleRateHz !== 16000 ||
        frame.channelCount !== 1 ||
        frame.bitsPerSample !== 16 ||
        frame.pcm.byteLength !== 3200
      ) {
        throw new Error('frame_contract_invalid');
      }
      write({
        type: 'frame',
        inputRoute,
        sessionGeneration,
        monotonicTimeNs: frame.monotonicTimeNs.toString(),
      });
      if (inputRoute === blockRoute) {
        blockRoute = undefined;
        write({ type: 'sink-blocked', inputRoute });
        await blockPromise;
      }
    },
  },
  {
    taskStarted() {},
    taskFinished() {},
    pipeStatusChanged(id, generation, inputRoute, status) {
      if (id !== sessionId || generation !== sessionGeneration)
        throw new Error('pipe_identity_invalid');
      write({
        type: 'pipe-status',
        sessionId: id,
        sessionGeneration: generation,
        inputRoute,
        status,
      });
    },
    frameReceived(id, generation, inputRoute, monotonicTimeNs) {
      if (id !== sessionId || generation !== sessionGeneration)
        throw new Error('frame_identity_invalid');
      write({ type: 'frame-meta', inputRoute, monotonicTimeNs: monotonicTimeNs.toString() });
    },
    pauseRequested(id, generation, inputRoute) {
      if (id !== sessionId || generation !== sessionGeneration)
        throw new Error('pause_identity_invalid');
      write({ type: 'pause-requested', inputRoute });
    },
    resumeRequested(id, generation, inputRoute) {
      if (id !== sessionId || generation !== sessionGeneration)
        throw new Error('resume_identity_invalid');
      write({ type: 'resume-requested', inputRoute });
    },
  },
);
receiver.on('health', (event) => write({ type: 'health', health: event.health }));
receiver.on('pipe-error', (event) =>
  write({ type: 'pipe-error', inputRoute: event.inputRoute, code: event.error.code }),
);
receiver.on('route-end', (event) =>
  write({ type: 'route-end', inputRoute: event.inputRoute, reason: event.reason }),
);
receiver.on('protocol-error', () =>
  write({ type: 'protocol-error', reason: 'invalid_capture_protocol' }),
);
receiver.start();
const input = createInterface({ input: process.stdin });
input.on('line', (raw) => {
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    write({ type: 'protocol-error', reason: 'invalid_parent_message' });
    return;
  }
  try {
    if (message.type === 'task-started') receiver.markTaskStarted(message.task);
    else if (message.type === 'task-finished') receiver.markTaskFinished(message.task);
    else if (message.type === 'capture-status') receiver.applyCaptureStatus(message.status);
    else if (message.type === 'host-failure')
      receiver.applyHostFailure(
        message.sessionId,
        message.sessionGeneration,
        message.inputRoute,
        message.reason,
      );
    else if (message.type === 'pause') receiver.pauseRoute(message.inputRoute);
    else if (message.type === 'resume') receiver.resumeRoute(message.inputRoute);
    else if (message.type === 'block-sink') {
      blockRoute = message.inputRoute;
      blockPromise = new Promise((resolve) => {
        releaseBlocked = resolve;
      });
    } else if (message.type === 'release-sink') {
      releaseBlocked?.();
      releaseBlocked = undefined;
    } else if (message.type === 'stop') {
      void receiver.stop().then(() => {
        write({ type: 'stopped' });
        input.close();
        process.exit(0);
      });
    } else {
      write({ type: 'protocol-error', reason: 'unknown_parent_message' });
    }
  } catch (error) {
    write({
      type: 'protocol-error',
      reason: error instanceof Error ? error.name : 'capture_control_error',
    });
  }
});
