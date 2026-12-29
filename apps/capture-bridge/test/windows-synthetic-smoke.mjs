import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { CaptureHostController, pipeName } from '../dist/index.js';

const executable = process.argv[2];
const utilityModule = process.argv[3];
if (process.platform !== 'win32' || !executable || !utilityModule) {
  throw new Error(
    'usage: node windows-synthetic-smoke.mjs <capture-host.exe> <utility-worker.mjs>',
  );
}
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
async function waitFor(predicate, label, timeoutMs = 10000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('timeout:' + label);
    await sleep(10);
  }
}
function line(child, value) {
  child.stdin.write(JSON.stringify(value) + '\n');
}
function task(sessionId, route, taskId, sessionGeneration) {
  return { sessionId, sessionGeneration, inputRoute: route, taskId };
}
async function runSession(sessionGeneration, blockMicrophone) {
  const sessionId = 'windows-split-smoke-' + sessionGeneration;
  const controller = new CaptureHostController({
    executable,
    sessionId,
    sessionGeneration,
    source: 'synthetic',
  });
  const utility = spawn(
    process.execPath,
    [utilityModule, sessionId, String(sessionGeneration), controller.pipeId],
    {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    },
  );
  const counts = { microphone: 0, systemAudio: 0 };
  const mainCounts = { microphone: 0, systemAudio: 0 };
  const captureStatus = { microphone: 'unknown', systemAudio: 'unknown' };
  const pipeStatus = { microphone: 'connecting', systemAudio: 'connecting' };
  const health = { microphone: undefined, systemAudio: undefined, sinkBlocked: false };
  const utilityErrors = [];
  const utilityPipeErrors = [];
  const reader = createInterface({ input: utility.stdout });
  reader.on('line', (raw) => {
    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      utilityErrors.push('invalid_json');
      return;
    }
    if (event.type === 'pipe-status') {
      pipeStatus[event.inputRoute] = event.status;
      controller.updatePipeStatus(event.inputRoute, event.status);
    } else if (event.type === 'frame') {
      counts[event.inputRoute] += 1;
    } else if (event.type === 'frame-meta') {
      mainCounts[event.inputRoute] += 1;
      controller.noteFrameReceived(
        event.inputRoute,
        sessionGeneration,
        BigInt(event.monotonicTimeNs),
      );
    } else if (event.type === 'pause-requested') {
      controller.pauseRoute(event.inputRoute);
    } else if (event.type === 'resume-requested') {
      controller.resumeRoute(event.inputRoute);
    } else if (event.type === 'health') {
      health[event.health.inputRoute] = event.health;
    } else if (event.type === 'sink-blocked') {
      health.sinkBlocked = true;
    } else if (event.type === 'route-fault') {
      controller.updatePipeStatus(
        event.inputRoute,
        event.reason === 'transport_overrun' ? 'transport_overrun' : 'fault',
      );
    } else if (event.type === 'protocol-error') {
      utilityErrors.push(event.reason);
    } else if (event.type === 'pipe-error') {
      utilityPipeErrors.push({ inputRoute: event.inputRoute, code: event.code });
    }
  });
  controller.on('status', (event) => {
    captureStatus[event.status.inputRoute] = event.status.status;
    line(utility, { type: 'capture-status', status: event.status });
  });
  controller.on('route-fault', (event) => line(utility, { ...event, type: 'host-failure' }));
  try {
    controller.start();
    await waitFor(
      () => pipeStatus.microphone === 'open' && pipeStatus.systemAudio === 'open',
      'pipes_open',
    );
    for (const route of ['microphone', 'systemAudio']) {
      const currentTask = task(
        sessionId,
        route,
        route + '-' + sessionGeneration,
        sessionGeneration,
      );
      line(utility, { type: 'task-started', task: currentTask });
      controller.markTaskStarted(currentTask);
    }
    if (blockMicrophone) line(utility, { type: 'block-sink', inputRoute: 'microphone' });
    if (blockMicrophone) {
      await waitFor(() => health.sinkBlocked, 'sink_blocked');
    } else {
      await waitFor(
        () =>
          counts.microphone >= 3 &&
          counts.systemAudio >= 3 &&
          mainCounts.microphone === counts.microphone &&
          mainCounts.systemAudio === counts.systemAudio &&
          health.microphone?.healthy &&
          health.systemAudio?.healthy,
        'dual_route_frames_and_health',
      );
    }
    if (!blockMicrophone) {
      line(utility, { type: 'pause', inputRoute: 'microphone' });
      await waitFor(() => captureStatus.microphone === 'stopped', 'microphone_paused');
      const before = counts.systemAudio;
      await waitFor(() => counts.systemAudio >= before + 3, 'system_audio_keeps_running');
      if (health.microphone?.healthy || !health.systemAudio?.healthy)
        throw new Error('pause_health_not_isolated');
      line(utility, { type: 'resume', inputRoute: 'microphone' });
      const resumedAt = counts.microphone;
      await waitFor(
        () => counts.microphone >= resumedAt + 3 && health.microphone?.healthy,
        'microphone_resumed',
      );
    } else {
      await waitFor(() => pipeStatus.microphone === 'transport_overrun', 'microphone_overrun');
      const before = counts.systemAudio;
      await waitFor(() => counts.systemAudio >= before + 3, 'system_route_survives_overrun');
      if (health.microphone?.healthy || !health.systemAudio?.healthy)
        throw new Error('overrun_health_not_isolated');
      if (mainCounts.microphone !== 2 || counts.microphone !== 1)
        throw new Error('overrun_frame_counts_unexpected');
      if (
        utilityPipeErrors.length !== 1 ||
        utilityPipeErrors[0]?.inputRoute !== 'microphone' ||
        utilityPipeErrors[0]?.code !== 'transport_overrun' ||
        utilityErrors.length !== 0
      ) {
        throw new Error('overrun_misclassified_as_protocol_error');
      }
    }
    if (!blockMicrophone && utilityErrors.length !== 0)
      throw new Error('unexpected_utility_protocol_error');
    return { counts, mainCounts, utilityErrors, utilityPipeErrors };
  } finally {
    if (utility.exitCode === null && utility.signalCode === null) {
      try {
        line(utility, { type: 'stop' });
        await waitFor(
          () => utility.exitCode !== null || utility.signalCode !== null,
          'utility_cleanup',
          2_000,
        );
      } catch {
        utility.kill();
        await Promise.race([new Promise((resolve) => utility.once('exit', resolve)), sleep(2_000)]);
      }
    }
    await controller.stop();
    reader.close();
  }
}

const pathCodePoints = Array.from(pipeName('a'.repeat(32), 'microphone'))
  .slice(0, 4)
  .map((value) => value.charCodeAt(0));
if (pathCodePoints.join(',') !== '92,92,46,92') throw new Error('windows_pipe_prefix_invalid');
const healthy = await runSession(701, false);
const slow = await runSession(702, true);
if (healthy.utilityErrors.length || slow.utilityErrors.length)
  throw new Error('utility_protocol_error');
if (
  healthy.mainCounts.microphone !== healthy.counts.microphone ||
  healthy.mainCounts.systemAudio !== healthy.counts.systemAudio
) {
  throw new Error('healthy_frame_counts_do_not_match');
}
process.stdout.write(
  'windows_split_capture=PASS healthy_frames=' +
    healthy.counts.microphone +
    '/' +
    healthy.counts.systemAudio +
    ' main_frames=' +
    healthy.mainCounts.microphone +
    '/' +
    healthy.mainCounts.systemAudio +
    ' slow_route_frames=' +
    slow.counts.microphone +
    '/' +
    slow.counts.systemAudio +
    ' slow_main_frames=' +
    slow.mainCounts.microphone +
    '/' +
    slow.mainCounts.systemAudio +
    ' pause_resume=PASS overrun_isolation=PASS protocol_error_separate=PASS pipe_prefix=PASS\n',
);
