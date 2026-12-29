import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import type { Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import {
  CAPTURE_CONTROL_FORMAT_VERSION,
  CAPTURE_FRAME_VERSION,
  CaptureTransportError,
  encodeCaptureControlLine,
  encodeCaptureFrame,
  type CaptureControlStatus,
  type CaptureFrame,
} from '@urgency/capture-transport';
import {
  CaptureHostController,
  CaptureSessionPipeReceiver,
  enumerateCaptureDevices,
  pipeName,
  type CaptureSessionControlPort,
  type CaptureTaskNotice,
} from '../src/index.js';

class FakeSocket extends EventEmitter {
  destroyed = false;
  connect(): void {
    this.emit('connect');
  }
  push(bytes: Uint8Array): void {
    if (!this.destroyed) this.emit('data', Buffer.from(bytes));
  }
  end(): void {
    this.emit('end');
  }
  destroy(): this {
    this.destroyed = true;
    this.emit('close');
    return this;
  }
}

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly commands: Array<{ command: string; inputRoute: string }> = [];
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  allowExit = true;

  constructor() {
    super();
    this.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
        const message = JSON.parse(line) as { command: string; inputRoute: string };
        this.commands.push(message);
        if (message.command === 'exit' && this.allowExit) {
          this.exitCode = 0;
          this.emit('exit', 0, null);
        }
      }
    });
  }

  kill(): boolean {
    this.killed = true;
    this.signalCode = 'SIGTERM';
    this.emit('exit', null, 'SIGTERM');
    return true;
  }
}

function makeFrame(
  inputRoute: CaptureFrame['inputRoute'],
  generation = 9,
  monotonicTimeNs = BigInt(generation),
): CaptureFrame {
  const pcm = new Uint8Array(3_200);
  pcm[0] = inputRoute === 'microphone' ? 1 : 2;
  return {
    version: CAPTURE_FRAME_VERSION,
    inputRoute,
    sessionGeneration: generation,
    monotonicTimeNs,
    sampleRateHz: 16_000,
    channelCount: 1,
    bitsPerSample: 16,
    pcm,
  };
}

function task(
  inputRoute: CaptureFrame['inputRoute'],
  taskId: string,
  generation = 9,
): CaptureTaskNotice {
  return { sessionId: 'session-test', sessionGeneration: generation, inputRoute, taskId };
}

function status(
  inputRoute: CaptureControlStatus['inputRoute'],
  value: CaptureControlStatus['status'],
  generation = 9,
): string {
  return encodeCaptureControlLine({
    formatVersion: CAPTURE_CONTROL_FORMAT_VERSION,
    sessionId: 'session-test',
    sessionGeneration: generation,
    inputRoute,
    type: 'status',
    status: value,
  });
}

function makeController(generation = 9, pipeId = 'a'.repeat(32)) {
  const child = new FakeChild();
  const spawn = vi.fn((file: string, args: readonly string[], options: SpawnOptions) => {
    void file;
    void args;
    void options;
    return child as unknown as ChildProcess;
  });
  const controller = new CaptureHostController(
    {
      executable: 'capture-host.exe',
      sessionId: 'session-test',
      sessionGeneration: generation,
      source: 'synthetic',
    },
    { platform: 'win32', spawn, pipeId },
  );
  return { controller, child, spawn };
}

function makeSession(
  sink: (route: CaptureFrame['inputRoute'], frame: CaptureFrame) => void | Promise<void>,
  control: CaptureSessionControlPort,
  generation = 9,
  pipeId = 'a'.repeat(32),
) {
  const sockets = new Map<string, FakeSocket>();
  const connectPipe = vi.fn((path: string) => {
    const route = path.endsWith('-microphone') ? 'microphone' : 'systemAudio';
    const socket = new FakeSocket();
    sockets.set(route, socket);
    return socket as unknown as Socket;
  });
  const session = new CaptureSessionPipeReceiver(
    { sessionId: 'session-test', sessionGeneration: generation, pipeId },
    { onFrame: sink },
    control,
    { platform: 'win32', connectPipe },
  );
  return { session, sockets, connectPipe };
}

function wireControl(controller: CaptureHostController): CaptureSessionControlPort {
  return {
    taskStarted: (notice) => controller.markTaskStarted(notice),
    taskFinished: (notice) => controller.markTaskFinished(notice),
    pipeStatusChanged: (_id, generation, route, statusValue) => {
      if (generation !== controller.sessionGeneration)
        throw new CaptureTransportError('stale_generation', 'pipe update stale');
      controller.updatePipeStatus(route, statusValue);
    },
    frameReceived: (_id, generation, route, time) =>
      controller.noteFrameReceived(route, generation, time),
    pauseRequested: (_id, _generation, route) => controller.pauseRoute(route),
    resumeRequested: (_id, _generation, route) => controller.resumeRoute(route),
  };
}

function emitStatus(
  child: FakeChild,
  route: CaptureControlStatus['inputRoute'],
  value: CaptureControlStatus['status'],
  generation = 9,
): void {
  child.stdout.write(status(route, value, generation));
}

function forwardCaptureStatus(
  controller: CaptureHostController,
  session: CaptureSessionPipeReceiver,
): void {
  controller.on('status', (event: { status: CaptureControlStatus }) =>
    session.applyCaptureStatus(event.status),
  );
}

async function flushEvents(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function finishEnumeration(child: FakeChild, output: string, code = 0): Promise<void> {
  child.stdout.end(output);
  await new Promise<void>((resolve) => child.stdout.once('end', () => resolve()));
  child.emit('close', code, null);
}

describe('Main capture controller and separate Node utility pipe receiver', () => {
  it('generates a random pipe id and passes only an allowlisted OS environment to the helper', async () => {
    const randomA = new CaptureHostController(
      { executable: 'capture-host.exe', sessionId: 'random-a', sessionGeneration: 9 },
      { platform: 'win32' },
    );
    const randomB = new CaptureHostController(
      { executable: 'capture-host.exe', sessionId: 'random-b', sessionGeneration: 10 },
      { platform: 'win32' },
    );
    expect(randomA.pipeId).toMatch(/^[0-9a-f]{32}$/u);
    expect(randomB.pipeId).toMatch(/^[0-9a-f]{32}$/u);
    expect(randomA.pipeId).not.toBe(randomB.pipeId);

    const original = process.env.CAPTURE_BRIDGE_TEST_SECRET;
    process.env.CAPTURE_BRIDGE_TEST_SECRET = 'must-not-be-inherited';
    try {
      const { controller, child, spawn } = makeController();
      controller.start();
      expect(spawn).toHaveBeenCalledOnce();
      const spawnOptions = spawn.mock.calls[0]?.[2];
      expect(spawnOptions?.env).not.toHaveProperty('CAPTURE_BRIDGE_TEST_SECRET');
      expect(
        Object.keys(spawnOptions?.env ?? {}).every((key) =>
          ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE'].includes(key),
        ),
      ).toBe(true);
      expect(child.commands).toHaveLength(0);
      await controller.stop();
    } finally {
      if (original === undefined) delete process.env.CAPTURE_BRIDGE_TEST_SECRET;
      else process.env.CAPTURE_BRIDGE_TEST_SECRET = original;
    }
  });

  it('enumerates devices in Main with a fixed helper command and strict JSON shape', async () => {
    const child = new FakeChild();
    const spawn = vi.fn((file: string, args: readonly string[], options: SpawnOptions) => {
      void file;
      void args;
      void options;
      return child as unknown as ChildProcess;
    });
    const found = enumerateCaptureDevices(
      { executable: 'capture-host.exe' },
      { platform: 'win32', spawn },
    );
    await finishEnumeration(
      child,
      JSON.stringify({
        formatVersion: 1,
        type: 'devices',
        route: 'all',
        devices: {
          microphone: [
            { deviceId: 'mic-1', name: 'Test microphone', state: 'Active', isDefault: true },
          ],
          systemAudio: [
            { deviceId: 'speaker-1', name: 'Test output', state: 'Active', isDefault: true },
          ],
        },
      }),
    );
    await expect(found).resolves.toMatchObject({
      microphone: [{ deviceId: 'mic-1', isDefault: true }],
      systemAudio: [{ deviceId: 'speaker-1', isDefault: true }],
    });
    expect(spawn.mock.calls[0]?.[1]).toEqual(['--list-devices', '--route', 'all']);
  });

  it('connects Node utility directly to both named pipes; Main sends start only after pipe and task readiness', async () => {
    const delivered: CaptureFrame[] = [];
    const { controller, child } = makeController();
    controller.start();
    const { session, sockets, connectPipe } = makeSession((_route, frame) => {
      delivered.push(frame);
    }, wireControl(controller));
    forwardCaptureStatus(controller, session);
    session.start();
    expect(connectPipe).toHaveBeenCalledWith(pipeName('a'.repeat(32), 'microphone'));
    expect(connectPipe).toHaveBeenCalledWith(pipeName('a'.repeat(32), 'systemAudio'));
    sockets.get('microphone')?.connect();
    sockets.get('systemAudio')?.connect();
    expect(child.commands.filter((message) => message.command === 'start')).toHaveLength(0);

    session.markTaskStarted(task('microphone', 'mic-1'));
    session.markTaskStarted(task('systemAudio', 'system-1'));
    expect(child.commands.filter((message) => message.command === 'start')).toHaveLength(2);
    emitStatus(child, 'microphone', 'capturing');
    emitStatus(child, 'systemAudio', 'capturing');
    const microphone = encodeCaptureFrame(makeFrame('microphone', 9, 1n));
    const system = encodeCaptureFrame(makeFrame('systemAudio', 9, 1n));
    sockets.get('microphone')?.push(microphone);
    sockets.get('systemAudio')?.push(system);
    await flushEvents();
    expect(delivered.map((frame) => frame.inputRoute).sort()).toEqual([
      'microphone',
      'systemAudio',
    ]);
    expect(controller.health('microphone').healthy).toBe(true);
    expect(controller.health('systemAudio').healthy).toBe(true);
    await session.stop();
    await controller.stop();
  });

  it('keeps capture, pipe and ASR readiness independent; silence is not healthy', async () => {
    const { controller, child } = makeController();
    controller.start();
    const { session, sockets } = makeSession(() => undefined, wireControl(controller));
    const utilityHealth: boolean[] = [];
    session.on('health', (event: { health: { healthy: boolean } }) =>
      utilityHealth.push(event.health.healthy),
    );
    forwardCaptureStatus(controller, session);
    session.start();
    sockets.get('microphone')?.connect();
    session.markTaskStarted(task('microphone', 'mic-health'));
    emitStatus(child, 'microphone', 'capturing');
    expect(controller.health('microphone')).toMatchObject({
      captureStatus: 'capturing',
      pipeStatus: 'open',
      recognitionStatus: 'ready',
      healthy: false,
    });
    sockets.get('microphone')?.push(encodeCaptureFrame(makeFrame('microphone', 9, 1n)));
    await flushEvents();
    expect(controller.health('microphone').healthy).toBe(true);
    expect(session.health('microphone').healthy).toBe(true);
    expect(utilityHealth).toContain(true);
    emitStatus(child, 'microphone', 'silent');
    session.applyCaptureStatus({
      formatVersion: 1,
      sessionId: 'session-test',
      sessionGeneration: 9,
      inputRoute: 'microphone',
      type: 'status',
      status: 'silent',
    });
    expect(controller.health('microphone').healthy).toBe(false);
    await session.stop();
    await controller.stop();
  });

  it('publishes utility and Main health on the first frame and again when it expires', async () => {
    vi.useFakeTimers();
    try {
      const { controller, child } = makeController();
      const mainHealth: boolean[] = [];
      controller.on('health', (event: { health: { healthy: boolean } }) =>
        mainHealth.push(event.health.healthy),
      );
      controller.start();
      controller.updatePipeStatus('microphone', 'open');
      controller.markTaskStarted(task('microphone', 'main-health-expiry'));
      emitStatus(child, 'microphone', 'capturing');
      controller.noteFrameReceived('microphone', 9, 1n);
      expect(mainHealth.at(-1)).toBe(true);
      await vi.advanceTimersByTimeAsync(1_001);
      expect(mainHealth.at(-1)).toBe(false);
      await controller.stop();

      const noOpControl: CaptureSessionControlPort = {
        taskStarted: () => undefined,
        taskFinished: () => undefined,
        pipeStatusChanged: () => undefined,
        frameReceived: () => undefined,
        pauseRequested: () => undefined,
        resumeRequested: () => undefined,
      };
      const { session, sockets } = makeSession(() => undefined, noOpControl);
      const utilityHealth: boolean[] = [];
      session.on('health', (event: { health: { healthy: boolean } }) =>
        utilityHealth.push(event.health.healthy),
      );
      session.start();
      sockets.get('microphone')?.connect();
      session.markTaskStarted(task('microphone', 'utility-health-expiry'));
      session.applyCaptureStatus({
        formatVersion: 1,
        sessionId: 'session-test',
        sessionGeneration: 9,
        inputRoute: 'microphone',
        type: 'status',
        status: 'capturing',
      });
      sockets.get('microphone')?.push(encodeCaptureFrame(makeFrame('microphone', 9, 1n)));
      expect(utilityHealth.at(-1)).toBe(true);
      await vi.advanceTimersByTimeAsync(1_001);
      expect(utilityHealth.at(-1)).toBe(false);
      await session.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows only current and next task overlap and does not stop after the first task finishes', async () => {
    const { controller, child } = makeController();
    controller.start();
    const { session, sockets } = makeSession(() => undefined, wireControl(controller));
    forwardCaptureStatus(controller, session);
    session.start();
    sockets.get('microphone')?.connect();
    session.markTaskStarted(task('microphone', 'current'));
    session.markTaskStarted(task('microphone', 'next'));
    expect(() => session.markTaskStarted(task('microphone', 'third'))).toThrow(
      CaptureTransportError,
    );
    session.markTaskFinished(task('microphone', 'current'));
    expect(child.commands.filter((message) => message.command === 'stop')).toHaveLength(0);
    emitStatus(child, 'microphone', 'capturing');
    sockets.get('microphone')?.push(encodeCaptureFrame(makeFrame('microphone', 9, 1n)));
    await flushEvents();
    expect(controller.health('microphone').recognitionStatus).toBe('ready');
    session.markTaskFinished(task('microphone', 'next'));
    expect(child.commands.filter((message) => message.command === 'stop')).toHaveLength(1);
    await session.stop();
    await controller.stop();
  });

  it('isolates a blocked ASR sink and rejects stale generation, wrong route and duplicate time', async () => {
    let release: (() => void) | undefined;
    const blocked: CaptureFrame[] = [];
    const { controller, child } = makeController();
    controller.start();
    const { session, sockets } = makeSession((route, frame) => {
      blocked.push(frame);
      if (route === 'microphone')
        return new Promise<void>((resolve) => {
          release = resolve;
        });
    }, wireControl(controller));
    const pipeErrors: Array<{ inputRoute: string; error: Error }> = [];
    const protocolErrors: Error[] = [];
    session.on('pipe-error', (event: { inputRoute: string; error: Error }) =>
      pipeErrors.push(event),
    );
    session.on('protocol-error', (event: { error: Error }) => protocolErrors.push(event.error));
    forwardCaptureStatus(controller, session);
    session.start();
    sockets.get('microphone')?.connect();
    sockets.get('systemAudio')?.connect();
    session.markTaskStarted(task('microphone', 'slow-mic'));
    session.markTaskStarted(task('systemAudio', 'system'));
    emitStatus(child, 'microphone', 'capturing');
    emitStatus(child, 'systemAudio', 'capturing');
    sockets.get('microphone')?.push(encodeCaptureFrame(makeFrame('microphone', 9, 1n)));
    await flushEvents();
    sockets
      .get('microphone')
      ?.push(
        Buffer.concat([
          Buffer.from(encodeCaptureFrame(makeFrame('microphone', 9, 2n))),
          Buffer.from(encodeCaptureFrame(makeFrame('microphone', 9, 3n))),
        ]),
      );
    sockets.get('systemAudio')?.push(encodeCaptureFrame(makeFrame('systemAudio', 9, 1n)));
    await flushEvents();
    expect(session.health('microphone').pipeStatus).toBe('transport_overrun');
    expect(pipeErrors).toHaveLength(1);
    expect(pipeErrors[0]?.error).toMatchObject({ code: 'transport_overrun' });
    expect(protocolErrors).toHaveLength(0);
    expect(session.health('systemAudio').healthy).toBe(true);
    expect(blocked.map((frame) => frame.inputRoute)).toContain('systemAudio');
    release?.();
    await session.stop();
    await controller.stop();

    const staleController = makeController(10);
    staleController.controller.start();
    const staleSession = makeSession(() => undefined, wireControl(staleController.controller), 10);
    staleSession.session.start();
    staleSession.sockets.get('microphone')?.connect();
    staleSession.session.markTaskStarted(task('microphone', 'fresh', 10));
    emitStatus(staleController.child, 'microphone', 'capturing', 10);
    staleSession.sockets
      .get('microphone')
      ?.push(encodeCaptureFrame(makeFrame('microphone', 9, 1n)));
    await flushEvents();
    expect(staleSession.session.health('microphone').healthy).toBe(false);
    await staleSession.session.stop();
    await staleController.controller.stop();
  });

  it('invalidates in-flight completion and does not forward buffered PCM after emergency stop', async () => {
    let release: (() => void) | undefined;
    const sent = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const { controller, child } = makeController();
    controller.start();
    const { session, sockets } = makeSession(sent, wireControl(controller));
    forwardCaptureStatus(controller, session);
    session.start();
    sockets.get('microphone')?.connect();
    session.markTaskStarted(task('microphone', 'stop-task'));
    emitStatus(child, 'microphone', 'capturing');
    sockets.get('microphone')?.push(encodeCaptureFrame(makeFrame('microphone', 9, 1n)));
    await flushEvents();
    expect(sent).toHaveBeenCalledOnce();
    await session.stop();
    release?.();
    await flushEvents();
    expect(sent).toHaveBeenCalledOnce();
    expect(session.health('microphone').healthy).toBe(false);
    await controller.stop();
  });

  it('blocks a queued sink microtask when pause or stop lands in the same tick', async () => {
    const { controller, child } = makeController();
    controller.start();
    const delivered = vi.fn();
    const { session, sockets } = makeSession(delivered, wireControl(controller));
    session.start();
    sockets.get('microphone')?.connect();
    session.markTaskStarted(task('microphone', 'same-tick-pause'));
    emitStatus(child, 'microphone', 'capturing');
    sockets.get('microphone')?.push(encodeCaptureFrame(makeFrame('microphone', 9, 1n)));
    session.pauseRoute('microphone');
    emitStatus(child, 'microphone', 'capturing');
    session.applyCaptureStatus({
      formatVersion: 1,
      sessionId: 'session-test',
      sessionGeneration: 9,
      inputRoute: 'microphone',
      type: 'status',
      status: 'capturing',
    });
    await flushEvents();
    expect(delivered).not.toHaveBeenCalled();
    expect(session.health('microphone').healthy).toBe(false);

    const stopSession = makeSession(delivered, wireControl(controller));
    stopSession.session.start();
    stopSession.sockets.get('systemAudio')?.connect();
    stopSession.session.markTaskStarted(task('systemAudio', 'same-tick-stop'));
    stopSession.session.applyCaptureStatus({
      formatVersion: 1,
      sessionId: 'session-test',
      sessionGeneration: 9,
      inputRoute: 'systemAudio',
      type: 'status',
      status: 'capturing',
    });
    stopSession.sockets
      .get('systemAudio')
      ?.push(encodeCaptureFrame(makeFrame('systemAudio', 9, 2n)));
    const stopping = stopSession.session.stop();
    await flushEvents();
    expect(delivered).not.toHaveBeenCalled();
    await stopping;
    await session.stop();
    await controller.stop();
  });

  it('keeps the two-frame bound while a slow sink crosses pause and resume', async () => {
    let releaseFirst: (() => void) | undefined;
    let sinkCalls = 0;
    let active = 0;
    let peakActive = 0;
    const sink = vi.fn((route: CaptureFrame['inputRoute']) => {
      if (route !== 'microphone') return;
      sinkCalls += 1;
      active += 1;
      peakActive = Math.max(peakActive, active);
      if (sinkCalls === 1) {
        return new Promise<void>((resolve) => {
          releaseFirst = () => {
            active -= 1;
            resolve();
          };
        });
      }
      active -= 1;
    });
    const { controller } = makeController();
    controller.start();
    const { session, sockets } = makeSession(sink, wireControl(controller));
    session.start();
    sockets.get('microphone')?.connect();
    sockets.get('systemAudio')?.connect();
    session.markTaskStarted(task('microphone', 'slow-pause'));
    session.markTaskStarted(task('systemAudio', 'unaffected'));
    session.applyCaptureStatus({
      formatVersion: 1,
      sessionId: 'session-test',
      sessionGeneration: 9,
      inputRoute: 'microphone',
      type: 'status',
      status: 'capturing',
    });
    session.applyCaptureStatus({
      formatVersion: 1,
      sessionId: 'session-test',
      sessionGeneration: 9,
      inputRoute: 'systemAudio',
      type: 'status',
      status: 'capturing',
    });
    sockets.get('microphone')?.push(encodeCaptureFrame(makeFrame('microphone', 9, 1n)));
    await flushEvents();
    sockets.get('microphone')?.push(encodeCaptureFrame(makeFrame('microphone', 9, 2n)));
    session.pauseRoute('microphone');
    session.applyCaptureStatus({
      formatVersion: 1,
      sessionId: 'session-test',
      sessionGeneration: 9,
      inputRoute: 'microphone',
      type: 'status',
      status: 'capturing',
    });
    session.applyCaptureStatus({
      formatVersion: 1,
      sessionId: 'session-test',
      sessionGeneration: 9,
      inputRoute: 'microphone',
      type: 'status',
      status: 'silent',
    });
    expect(() => session.resumeRoute('microphone')).not.toThrow();
    session.applyCaptureStatus({
      formatVersion: 1,
      sessionId: 'session-test',
      sessionGeneration: 9,
      inputRoute: 'microphone',
      type: 'status',
      status: 'capturing',
    });
    sockets.get('microphone')?.push(encodeCaptureFrame(makeFrame('microphone', 9, 3n)));
    sockets.get('systemAudio')?.push(encodeCaptureFrame(makeFrame('systemAudio', 9, 1n)));
    await flushEvents();
    expect(session.health('systemAudio').healthy).toBe(true);
    expect(sinkCalls).toBe(1);
    releaseFirst?.();
    await flushEvents();
    expect(sinkCalls).toBe(2);
    expect(peakActive).toBe(1);
    await session.stop();
    await controller.stop();
  });

  it('keeps a partial pipe frame aligned across last-task finish and drops its stale PCM', async () => {
    const delivered: CaptureFrame[] = [];
    const { controller, child } = makeController();
    controller.start();
    const { session, sockets } = makeSession((_route, frame) => {
      delivered.push(frame);
    }, wireControl(controller));
    session.start();
    const mic = sockets.get('microphone');
    mic?.connect();
    session.markTaskStarted(task('microphone', 'partial-old'));
    session.applyCaptureStatus({
      formatVersion: 1,
      sessionId: 'session-test',
      sessionGeneration: 9,
      inputRoute: 'microphone',
      type: 'status',
      status: 'capturing',
    });
    const oldFrame = Buffer.from(encodeCaptureFrame(makeFrame('microphone', 9, 1n)));
    mic?.push(oldFrame.subarray(0, 50));
    session.markTaskFinished(task('microphone', 'partial-old'));
    mic?.push(oldFrame.subarray(50));
    session.markTaskStarted(task('microphone', 'partial-new'));
    session.applyCaptureStatus({
      formatVersion: 1,
      sessionId: 'session-test',
      sessionGeneration: 9,
      inputRoute: 'microphone',
      type: 'status',
      status: 'capturing',
    });
    mic?.push(encodeCaptureFrame(makeFrame('microphone', 9, 2n)));
    await flushEvents();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.monotonicTimeNs).toBe(2n);
    expect(session.health('microphone').healthy).toBe(true);
    await session.stop();
    await controller.stop();
    void child;
  });

  it('invalidates utility route after Main rejects a malformed host status and emits pipe-error by name', async () => {
    const { controller, child } = makeController();
    controller.start();
    const delivered: CaptureFrame[] = [];
    const { session, sockets } = makeSession((_route, frame) => {
      delivered.push(frame);
    }, wireControl(controller));
    controller.on(
      'route-fault',
      (event: {
        sessionId: string;
        sessionGeneration: number;
        inputRoute: 'microphone' | 'systemAudio';
        reason: string;
      }) => {
        session.applyHostFailure(
          event.sessionId,
          event.sessionGeneration,
          event.inputRoute,
          event.reason,
        );
      },
    );
    const pipeErrors: Error[] = [];
    const protocolErrors: Error[] = [];
    session.on('pipe-error', (event: { error: Error }) => pipeErrors.push(event.error));
    session.on('protocol-error', (event: { error: Error }) => protocolErrors.push(event.error));
    session.start();
    const mic = sockets.get('microphone');
    mic?.connect();
    session.markTaskStarted(task('microphone', 'fault-both'));
    session.applyCaptureStatus({
      formatVersion: 1,
      sessionId: 'session-test',
      sessionGeneration: 9,
      inputRoute: 'microphone',
      type: 'status',
      status: 'capturing',
    });
    emitStatus(child, 'microphone', 'capturing');
    child.stdout.write(
      '{"formatVersion":1,"sessionId":"session-test","sessionGeneration":9,"inputRoute":"microphone","type":"status","status":"capturing","unexpected":true}\n',
    );
    mic?.push(encodeCaptureFrame(makeFrame('microphone', 9, 1n)));
    await flushEvents();
    expect(controller.health('microphone').healthy).toBe(false);
    expect(session.health('microphone').healthy).toBe(false);
    expect(sockets.get('microphone')?.destroyed).toBe(true);
    expect(delivered).toHaveLength(0);
    expect(pipeErrors).toHaveLength(1);
    expect(protocolErrors).toHaveLength(1);
    expect(protocolErrors[0]).toMatchObject({ code: 'invalid_control' });
    await session.stop();
    await controller.stop();
  });

  it('uses the literal Windows named-pipe prefix code points', () => {
    expect(
      Array.from(pipeName('a'.repeat(32), 'microphone'))
        .slice(0, 4)
        .map((value) => value.charCodeAt(0)),
    ).toEqual([92, 92, 46, 92]);
  });

  it('force-stops an unresponsive helper within the bounded Main grace period', async () => {
    const { controller, child } = makeController();
    controller.start();
    child.allowExit = false;
    await controller.stop(0);
    expect(child.killed).toBe(true);
  });

  it('fails closed on malformed status identity and unsupported platform startup', async () => {
    const { controller, child } = makeController();
    const errors: unknown[] = [];
    controller.on('protocol-error', (event: { error: Error }) => errors.push(event.error));
    controller.start();
    child.stdout.write(
      encodeCaptureControlLine({
        formatVersion: 1,
        sessionId: 'another-session',
        sessionGeneration: 9,
        inputRoute: 'microphone',
        type: 'status',
        status: 'capturing',
      }),
    );
    expect(errors).toHaveLength(1);
    const nonWindows = new CaptureHostController(
      { executable: 'capture-host.exe', sessionId: 'session-test', sessionGeneration: 9 },
      { platform: 'linux' },
    );
    expect(() => nonWindows.start()).toThrow(/requires Windows/u);
    expect(pipeName('a'.repeat(32), 'microphone')).toContain('urgency-capture-');
    await controller.stop();
  });
});
