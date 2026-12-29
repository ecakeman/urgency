import { randomBytes } from 'node:crypto';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { GenerationSchema, IdentifierSchema, type InputRoute } from '@urgency/contracts';
import {
  CAPTURE_CONTROL_FORMAT_VERSION,
  CaptureTransportError,
  decodeCaptureControlLine,
  encodeCaptureControlLine,
  type CaptureControlBinding,
  type CaptureControlCommand,
  type CaptureControlStatus,
  type CapturePipeStatus,
} from '@urgency/capture-transport';

export type CaptureHostSource =
  | 'wasapi'
  | 'synthetic'
  | 'synthetic-silence-recovery'
  | 'synthetic-permission-denied'
  | 'synthetic-device-change';
export type CaptureRecognitionStatus = 'waiting_task' | 'ready' | 'stopped' | 'fault';
export type CapturePipeConnectionStatus = CapturePipeStatus | 'connecting';

export interface CaptureHostLaunchOptions {
  readonly executable: string;
  readonly sessionId: string;
  readonly sessionGeneration: number;
  readonly source?: CaptureHostSource;
  readonly microphoneDeviceId?: string;
  readonly systemAudioDeviceId?: string;
  readonly cwd?: string;
}

export interface CaptureTaskNotice {
  readonly sessionId: string;
  readonly sessionGeneration: number;
  readonly inputRoute: InputRoute;
  readonly taskId: string;
}

export interface CaptureRouteHealth {
  readonly inputRoute: InputRoute;
  readonly captureStatus: CaptureControlStatus['status'] | 'unknown';
  readonly pipeStatus: CapturePipeConnectionStatus;
  readonly recognitionStatus: CaptureRecognitionStatus;
  readonly healthy: boolean;
}

export type CaptureMainEvent =
  | { readonly type: 'status'; readonly status: CaptureControlStatus }
  | { readonly type: 'health'; readonly health: CaptureRouteHealth }
  | { readonly type: 'protocol-error'; readonly error: Error }
  | {
      readonly type: 'process-exit';
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }
  | {
      readonly type: 'route-fault';
      readonly sessionId: string;
      readonly sessionGeneration: number;
      readonly inputRoute: InputRoute;
      readonly reason: 'capture_protocol_error' | 'capture_failure' | 'transport_overrun';
    };

export interface CaptureMainDependencies {
  readonly platform?: NodeJS.Platform;
  readonly spawn?: (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  readonly pipeId?: string;
}

export interface CaptureDeviceDescriptor {
  readonly deviceId: string;
  readonly name: string;
  readonly state: string;
  readonly isDefault: boolean;
}

export interface CaptureDeviceLists {
  readonly microphone: readonly CaptureDeviceDescriptor[];
  readonly systemAudio: readonly CaptureDeviceDescriptor[];
}

interface MainRouteState {
  captureStatus: CaptureControlStatus['status'] | 'unknown';
  pipeStatus: CapturePipeConnectionStatus;
  recognitionStatus: CaptureRecognitionStatus;
  activeTasks: Set<string>;
  paused: boolean;
  startSent: boolean;
  lastFrameAt: number | undefined;
  healthExpiryTimer: NodeJS.Timeout | undefined;
  lastFrameTimestampNs: bigint | undefined;
  connectStartedAt: number;
  failureReported: boolean;
}

const ROUTES: readonly InputRoute[] = ['microphone', 'systemAudio'];
const SAFE_HOST_ENVIRONMENT_KEYS = ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE'] as const;
const MAX_DEVICE_LIST_BYTES = 256 * 1_024;

function assertPipeId(pipeId: string): void {
  if (!/^[0-9a-f]{32}$/u.test(pipeId)) {
    throw new TypeError('pipeId must be 32 lowercase hexadecimal characters');
  }
}

function safeHostEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of SAFE_HOST_ENVIRONMENT_KEYS) {
    const value = source[key];
    if (value !== undefined) {
      environment[key] = value;
    }
  }
  return environment;
}

function parseDeviceList(output: string): CaptureDeviceLists {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output) as unknown;
  } catch {
    throw new CaptureTransportError('invalid_control', 'Device list is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new CaptureTransportError('invalid_control', 'Device list must be an object');
  }
  const envelope = parsed as Record<string, unknown>;
  if (
    Object.keys(envelope).sort().join(',') !== 'devices,formatVersion,route,type' ||
    envelope.formatVersion !== CAPTURE_CONTROL_FORMAT_VERSION ||
    envelope.type !== 'devices' ||
    envelope.route !== 'all' ||
    typeof envelope.devices !== 'object' ||
    envelope.devices === null ||
    Array.isArray(envelope.devices)
  ) {
    throw new CaptureTransportError('invalid_control', 'Device list envelope is invalid');
  }
  const devices = envelope.devices as Record<string, unknown>;
  if (Object.keys(devices).sort().join(',') !== 'microphone,systemAudio') {
    throw new CaptureTransportError('invalid_control', 'Device list routes are invalid');
  }
  const parseRoute = (value: unknown): CaptureDeviceDescriptor[] => {
    if (!Array.isArray(value) || value.length > 128) {
      throw new CaptureTransportError('invalid_control', 'Device list route is invalid');
    }
    return value.map((entry) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        throw new CaptureTransportError('invalid_control', 'Device entry is invalid');
      }
      const record = entry as Record<string, unknown>;
      if (
        Object.keys(record).sort().join(',') !== 'deviceId,isDefault,name,state' ||
        typeof record.deviceId !== 'string' ||
        !IdentifierSchema.safeParse(record.deviceId).success ||
        typeof record.name !== 'string' ||
        record.name.length > 512 ||
        typeof record.state !== 'string' ||
        record.state.length > 64 ||
        typeof record.isDefault !== 'boolean'
      ) {
        throw new CaptureTransportError('invalid_control', 'Device entry fields are invalid');
      }
      return Object.freeze({
        deviceId: record.deviceId,
        name: record.name,
        state: record.state,
        isDefault: record.isDefault,
      });
    });
  };
  return Object.freeze({
    microphone: Object.freeze(parseRoute(devices.microphone)),
    systemAudio: Object.freeze(parseRoute(devices.systemAudio)),
  });
}

/** Main-process adapter: owns helper launch, stdout status and control stdin; it never opens PCM pipes. */
export class CaptureHostController extends EventEmitter {
  readonly sessionId: string;
  readonly sessionGeneration: number;
  readonly pipeId: string;
  private readonly options: CaptureHostLaunchOptions;
  private readonly platform: NodeJS.Platform;
  private readonly spawnProcess: NonNullable<CaptureMainDependencies['spawn']>;
  private readonly routes: Record<InputRoute, MainRouteState>;
  private child: ChildProcess | undefined;
  private stdoutPending = '';
  private startedOnce = false;
  private stopping = false;
  private stopPromise: Promise<void> | undefined;

  constructor(options: CaptureHostLaunchOptions, dependencies: CaptureMainDependencies = {}) {
    super();
    if (!IdentifierSchema.safeParse(options.sessionId).success || options.sessionId.length > 128) {
      throw new TypeError('sessionId must be a non-blank identifier of at most 128 characters');
    }
    if (
      !GenerationSchema.safeParse(options.sessionGeneration).success ||
      !Number.isSafeInteger(options.sessionGeneration)
    ) {
      throw new TypeError('sessionGeneration must be a non-negative safe integer');
    }
    this.options = options;
    this.platform = dependencies.platform ?? process.platform;
    this.spawnProcess =
      dependencies.spawn ?? ((file, args, spawnOptions) => spawn(file, args, spawnOptions));
    this.sessionId = options.sessionId;
    this.sessionGeneration = options.sessionGeneration;
    this.pipeId = dependencies.pipeId ?? randomBytes(16).toString('hex');
    assertPipeId(this.pipeId);
    this.routes = { microphone: this.newRouteState(), systemAudio: this.newRouteState() };
  }

  start(): void {
    if (this.platform !== 'win32') {
      throw new Error('capture host requires Windows named pipes');
    }
    if (this.startedOnce) {
      throw new Error(
        'capture host controller instances cannot be restarted; use a new generation',
      );
    }
    this.startedOnce = true;
    const args = [
      'run',
      '--session-id',
      this.sessionId,
      '--generation',
      String(this.sessionGeneration),
      '--pipe-id',
      this.pipeId,
      '--source',
      this.options.source ?? 'wasapi',
      '--microphone-device',
      this.options.microphoneDeviceId ?? 'default',
      '--system-audio-device',
      this.options.systemAudioDeviceId ?? 'default',
    ];
    this.child = this.spawnProcess(this.options.executable, args, {
      cwd: this.options.cwd,
      env: safeHostEnvironment(),
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    this.child.stdout?.setEncoding('utf8');
    this.child.stdout?.on('data', (chunk: string) => this.onStdout(chunk));
    this.child.stdout?.on('error', (error: Error) => this.failAll(error));
    this.child.on('error', (error: Error) => this.failAll(error));
    this.child.on('exit', (code, signal) => {
      this.closeRoutes(this.stopping ? 'stopped' : 'fault');
      this.emitEvent({ type: 'process-exit', code, signal });
    });
  }

  markTaskStarted(task: CaptureTaskNotice): void {
    if (this.stopping) {
      throw new CaptureTransportError(
        'stopped',
        'Cannot start an ASR task while capture is stopping',
      );
    }
    this.assertTask(task);
    const route = this.routes[task.inputRoute];
    if (
      route.failureReported ||
      ['closed', 'fault', 'transport_overrun'].includes(route.pipeStatus)
    ) {
      throw new CaptureTransportError('stopped', 'Cannot start an ASR task on an unavailable pipe');
    }
    if (!route.activeTasks.has(task.taskId) && route.activeTasks.size >= 2) {
      throw new CaptureTransportError('transport_overrun', 'A route accepts at most two ASR tasks');
    }
    route.activeTasks.add(task.taskId);
    route.recognitionStatus = 'ready';
    this.emitHealth(task.inputRoute);
    this.maybeStart(task.inputRoute);
  }

  markTaskFinished(task: CaptureTaskNotice): void {
    this.assertTask(task);
    const route = this.routes[task.inputRoute];
    const removed = route.activeTasks.delete(task.taskId);
    if (removed && route.activeTasks.size === 0) {
      route.startSent = false;
      route.recognitionStatus = 'stopped';
      this.clearHealthExpiry(route);
      route.lastFrameAt = undefined;
      this.tryCommand(task.inputRoute, 'stop');
    }
    this.emitHealth(task.inputRoute);
  }

  updatePipeStatus(inputRoute: InputRoute, status: CapturePipeConnectionStatus): void {
    const route = this.routes[inputRoute];
    route.pipeStatus = status;
    if (status === 'open') {
      this.maybeStart(inputRoute);
    } else {
      this.clearHealthExpiry(route);
      route.lastFrameAt = undefined;
    }
    if (status === 'fault' || status === 'closed' || status === 'transport_overrun') {
      route.activeTasks.clear();
      route.recognitionStatus = 'fault';
      route.startSent = false;
    }
    this.emitHealth(inputRoute);
  }

  noteFrameReceived(
    inputRoute: InputRoute,
    sessionGeneration: number,
    monotonicTimeNs: bigint,
  ): void {
    if (sessionGeneration !== this.sessionGeneration) {
      throw new CaptureTransportError('stale_generation', 'Frame metadata generation is stale');
    }
    if (monotonicTimeNs < 0n || monotonicTimeNs > (1n << 64n) - 1n) {
      throw new CaptureTransportError('invalid_frame', 'Frame metadata timestamp is invalid');
    }
    const route = this.routes[inputRoute];
    if (route.paused || route.activeTasks.size === 0 || route.pipeStatus !== 'open') {
      return;
    }
    if (route.lastFrameTimestampNs !== undefined && monotonicTimeNs <= route.lastFrameTimestampNs) {
      this.failRoute(
        inputRoute,
        new CaptureTransportError('invalid_frame', 'Frame timestamps are not increasing'),
      );
      return;
    }
    route.lastFrameTimestampNs = monotonicTimeNs;
    route.lastFrameAt = performance.now();
    this.scheduleHealthExpiry(inputRoute, route);
    this.emitHealth(inputRoute);
  }

  pauseRoute(inputRoute: InputRoute): void {
    const route = this.routes[inputRoute];
    route.paused = true;
    route.startSent = false;
    this.clearHealthExpiry(route);
    route.lastFrameAt = undefined;
    this.tryCommand(inputRoute, 'pause');
    this.emitHealth(inputRoute);
  }

  resumeRoute(inputRoute: InputRoute): void {
    const route = this.routes[inputRoute];
    if (route.activeTasks.size === 0 || route.pipeStatus !== 'open' || route.failureReported) {
      throw new Error('cannot resume route before task-started and open pipe');
    }
    route.paused = false;
    route.startSent = true;
    this.clearHealthExpiry(route);
    route.lastFrameAt = undefined;
    this.tryCommand(inputRoute, 'resume');
  }

  health(inputRoute: InputRoute): CaptureRouteHealth {
    const route = this.routes[inputRoute];
    return {
      inputRoute,
      captureStatus: route.captureStatus,
      pipeStatus: route.pipeStatus,
      recognitionStatus: route.recognitionStatus,
      healthy:
        (route.captureStatus === 'capturing' || route.captureStatus === 'silent') &&
        route.pipeStatus === 'open' &&
        route.recognitionStatus === 'ready' &&
        route.activeTasks.size > 0 &&
        !route.paused &&
        route.captureStatus === 'capturing' &&
        route.lastFrameAt !== undefined &&
        performance.now() - route.lastFrameAt <= 1_000,
    };
  }

  stop(gracePeriodMs = 2_000): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    this.stopPromise = this.stopInternal(gracePeriodMs);
    return this.stopPromise;
  }

  private async stopInternal(gracePeriodMs: number): Promise<void> {
    const child = this.child;
    if (!child) {
      return;
    }
    this.stopping = true;
    for (const inputRoute of ROUTES) {
      const route = this.routes[inputRoute];
      route.paused = true;
      route.activeTasks.clear();
      route.startSent = false;
      route.recognitionStatus = 'stopped';
      this.tryCommand(inputRoute, 'stop');
      this.emitHealth(inputRoute);
    }
    this.tryCommand('microphone', 'exit');
    let stopTimer: NodeJS.Timeout | undefined;
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
      } else {
        child.once('exit', () => resolve());
      }
    });
    await Promise.race([
      exited,
      new Promise<void>((resolve) => {
        stopTimer = setTimeout(
          () => {
            child.kill();
            resolve();
          },
          Math.max(0, gracePeriodMs),
        );
      }),
    ]);
    if (stopTimer) {
      clearTimeout(stopTimer);
    }
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    }
    this.closeRoutes('stopped');
    this.child = undefined;
  }

  private onStdout(chunk: string): void {
    this.stdoutPending += chunk;
    let newline = this.stdoutPending.indexOf('\n');
    while (newline >= 0) {
      const line = this.stdoutPending.slice(0, newline);
      this.stdoutPending = this.stdoutPending.slice(newline + 1);
      if (line.length > 4_096) {
        this.failAll(
          new CaptureTransportError('invalid_control', 'Capture status line exceeded its bound'),
        );
        newline = this.stdoutPending.indexOf('\n');
        continue;
      }
      try {
        const parsed = JSON.parse(line) as { inputRoute?: unknown };
        if (parsed.inputRoute !== 'microphone' && parsed.inputRoute !== 'systemAudio') {
          throw new CaptureTransportError('invalid_control', 'Capture status route is invalid');
        }
        const binding: CaptureControlBinding = {
          sessionId: this.sessionId,
          sessionGeneration: this.sessionGeneration,
          inputRoute: parsed.inputRoute,
        };
        const status = decodeCaptureControlLine(line, binding);
        if (status.type !== 'status') {
          throw new CaptureTransportError(
            'invalid_control',
            'Helper stdout must contain status messages',
          );
        }
        this.applyStatus(status);
        this.emitEvent({ type: 'status', status });
      } catch (error) {
        const normalized = error instanceof Error ? error : new Error(String(error));
        const route = this.routeFromLine(line);
        if (route) {
          this.failRoute(route, normalized);
        } else {
          this.failAll(normalized);
        }
      }
      newline = this.stdoutPending.indexOf('\n');
    }
    if (this.stdoutPending.length > 4_096) {
      this.stdoutPending = '';
      this.failAll(
        new CaptureTransportError('invalid_control', 'Capture status line exceeded its bound'),
      );
    }
  }

  private routeFromLine(line: string): InputRoute | undefined {
    try {
      const parsed = JSON.parse(line) as { inputRoute?: unknown };
      return parsed.inputRoute === 'microphone' || parsed.inputRoute === 'systemAudio'
        ? parsed.inputRoute
        : undefined;
    } catch {
      return undefined;
    }
  }

  private applyStatus(status: CaptureControlStatus): void {
    const route = this.routes[status.inputRoute];
    route.captureStatus = status.status;
    if (status.status === 'starting' || status.status === 'stopped' || status.status === 'silent') {
      this.clearHealthExpiry(route);
      route.lastFrameAt = undefined;
    }
    if (
      status.status === 'transport_overrun' ||
      status.status === 'fault' ||
      status.status === 'device_missing' ||
      status.status === 'permission_denied' ||
      status.status === 'device_changed'
    ) {
      this.failRoute(
        status.inputRoute,
        new CaptureTransportError(
          status.status === 'transport_overrun' ? 'transport_overrun' : 'stopped',
          `Capture helper reported ${status.status}`,
        ),
      );
    }
    this.emitHealth(status.inputRoute);
  }

  private maybeStart(inputRoute: InputRoute): void {
    const route = this.routes[inputRoute];
    if (
      !route.paused &&
      route.activeTasks.size > 0 &&
      route.pipeStatus === 'open' &&
      !route.startSent
    ) {
      route.startSent = true;
      this.tryCommand(inputRoute, 'start');
    }
  }

  private tryCommand(
    inputRoute: InputRoute,
    command: Exclude<CaptureControlCommand['command'], 'selectDevice'>,
  ): void {
    try {
      const stdin = this.child?.stdin;
      if (!stdin || stdin.destroyed) {
        throw new Error('capture host control stream is unavailable');
      }
      const message: CaptureControlCommand = {
        formatVersion: CAPTURE_CONTROL_FORMAT_VERSION,
        sessionId: this.sessionId,
        sessionGeneration: this.sessionGeneration,
        inputRoute,
        type: 'command',
        command,
      };
      stdin.write(encodeCaptureControlLine(message));
    } catch (error) {
      this.failRoute(inputRoute, error);
    }
  }

  private failRoute(inputRoute: InputRoute, error: unknown): void {
    const route = this.routes[inputRoute];
    if (route.failureReported) {
      return;
    }
    route.failureReported = true;
    route.paused = true;
    route.pipeStatus =
      error instanceof CaptureTransportError && error.code === 'transport_overrun'
        ? 'transport_overrun'
        : 'fault';
    route.activeTasks.clear();
    route.startSent = false;
    route.recognitionStatus = 'fault';
    this.clearHealthExpiry(route);
    route.lastFrameAt = undefined;
    this.emitEvent({
      type: 'route-fault',
      sessionId: this.sessionId,
      sessionGeneration: this.sessionGeneration,
      inputRoute,
      reason:
        error instanceof CaptureTransportError && error.code === 'transport_overrun'
          ? 'transport_overrun'
          : error instanceof CaptureTransportError && error.code === 'invalid_control'
            ? 'capture_protocol_error'
            : 'capture_failure',
    });
    this.tryCommand(inputRoute, 'stop');
    if (
      error instanceof CaptureTransportError &&
      error.code !== 'transport_overrun' &&
      error.code !== 'stopped'
    ) {
      this.emitEvent({ type: 'protocol-error', error });
    }
    this.emitHealth(inputRoute);
  }

  private failAll(error: unknown): void {
    const normalized = error instanceof Error ? error : new Error(String(error));
    for (const inputRoute of ROUTES) {
      this.failRoute(inputRoute, normalized);
    }
  }

  private closeRoutes(reason: 'stopped' | 'fault'): void {
    for (const inputRoute of ROUTES) {
      const route = this.routes[inputRoute];
      route.pipeStatus = 'closed';
      route.captureStatus = reason === 'stopped' ? 'stopped' : 'fault';
      route.activeTasks.clear();
      route.paused = true;
      this.clearHealthExpiry(route);
      route.lastFrameAt = undefined;
      route.recognitionStatus = reason;
      this.emitHealth(inputRoute);
    }
  }

  private assertTask(task: CaptureTaskNotice): void {
    if (task.sessionId !== this.sessionId) {
      throw new CaptureTransportError('session_mismatch', 'ASR task belongs to another session');
    }
    if (task.sessionGeneration !== this.sessionGeneration) {
      throw new CaptureTransportError('stale_generation', 'ASR task generation is stale');
    }
    if (!IdentifierSchema.safeParse(task.taskId).success) {
      throw new TypeError('taskId must be a non-blank identifier');
    }
  }

  private emitHealth(inputRoute: InputRoute): void {
    this.emitEvent({ type: 'health', health: this.health(inputRoute) });
  }

  private scheduleHealthExpiry(inputRoute: InputRoute, route: MainRouteState): void {
    this.clearHealthExpiry(route);
    if (route.lastFrameAt === undefined) return;
    const frameAt = route.lastFrameAt;
    route.healthExpiryTimer = setTimeout(() => {
      route.healthExpiryTimer = undefined;
      if (route.lastFrameAt === frameAt) {
        route.lastFrameAt = undefined;
        this.emitHealth(inputRoute);
      }
    }, 1_001);
    route.healthExpiryTimer.unref();
  }

  private clearHealthExpiry(route: MainRouteState): void {
    if (route.healthExpiryTimer) clearTimeout(route.healthExpiryTimer);
    route.healthExpiryTimer = undefined;
  }

  private emitEvent(event: CaptureMainEvent): void {
    this.emit(event.type, event);
    this.emit('event', event);
  }

  private newRouteState(): MainRouteState {
    return {
      captureStatus: 'unknown',
      pipeStatus: 'connecting',
      recognitionStatus: 'waiting_task',
      activeTasks: new Set(),
      paused: false,
      startSent: false,
      lastFrameAt: undefined,
      healthExpiryTimer: undefined,
      lastFrameTimestampNs: undefined,
      connectStartedAt: performance.now(),
      failureReported: false,
    };
  }
}

/** Enumerate endpoints through a fixed local command with an allowlisted child environment. */
export function enumerateCaptureDevices(
  options: Pick<CaptureHostLaunchOptions, 'executable' | 'cwd'>,
  dependencies: Pick<CaptureMainDependencies, 'platform' | 'spawn'> = {},
): Promise<CaptureDeviceLists> {
  const platform = dependencies.platform ?? process.platform;
  if (platform !== 'win32') {
    return Promise.reject(new Error('capture device enumeration requires Windows'));
  }
  const spawnProcess =
    dependencies.spawn ?? ((file, args, spawnOptions) => spawn(file, args, spawnOptions));
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawnProcess(options.executable, ['--list-devices', '--route', 'all'], {
        cwd: options.cwd,
        env: safeHostEnvironment(),
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch (error) {
      reject(error);
      return;
    }
    const stdout = child.stdout;
    if (!stdout) {
      child.kill();
      reject(new Error('capture host device-list output is unavailable'));
      return;
    }
    stdout.setEncoding('utf8');
    let output = '';
    let settled = false;
    const fail = (error: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const timeout = setTimeout(() => {
      child.kill();
      fail(new Error('capture host device enumeration timed out'));
    }, 10_000);
    stdout.on('data', (chunk: string) => {
      output += chunk;
      if (Buffer.byteLength(output, 'utf8') > MAX_DEVICE_LIST_BYTES) {
        child.kill();
        fail(new CaptureTransportError('invalid_control', 'Device list exceeded its size bound'));
      }
    });
    stdout.on('error', fail);
    child.on('error', fail);
    child.on('close', (code) => {
      if (settled) {
        return;
      }
      if (code !== 0) {
        fail(new Error('capture host device enumeration failed'));
        return;
      }
      try {
        const devices = parseDeviceList(output);
        settled = true;
        clearTimeout(timeout);
        resolve(devices);
      } catch (error) {
        fail(error);
      }
    });
  });
}
