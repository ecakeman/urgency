import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { createConnection, type Socket } from 'node:net';
import { GenerationSchema, IdentifierSchema, type InputRoute } from '@urgency/contracts';
import {
  CaptureFrameStreamDecoder,
  CaptureTransportError,
  MAX_IN_FLIGHT_FRAMES,
  type CaptureControlStatus,
  type CaptureFrame,
} from '@urgency/capture-transport';
import {
  type CapturePipeConnectionStatus,
  type CaptureRecognitionStatus,
  type CaptureRouteHealth,
  type CaptureTaskNotice,
} from './main.js';

export interface CaptureFrameSink {
  readonly onFrame: (inputRoute: InputRoute, frame: CaptureFrame) => void | Promise<void>;
  readonly onRouteEnd?: (inputRoute: InputRoute, reason: 'eof' | 'fault' | 'stopped') => void;
}

/** Narrow metadata-only channel to Electron Main. No PCM, pipe bytes or credentials cross it. */
export interface CaptureSessionControlPort {
  readonly taskStarted: (task: CaptureTaskNotice) => void;
  readonly taskFinished: (task: CaptureTaskNotice) => void;
  readonly pipeStatusChanged: (
    sessionId: string,
    generation: number,
    inputRoute: InputRoute,
    status: CapturePipeConnectionStatus,
  ) => void;
  readonly frameReceived: (
    sessionId: string,
    generation: number,
    inputRoute: InputRoute,
    monotonicTimeNs: bigint,
  ) => void;
  readonly pauseRequested: (sessionId: string, generation: number, inputRoute: InputRoute) => void;
  readonly resumeRequested: (sessionId: string, generation: number, inputRoute: InputRoute) => void;
}

export interface CaptureSessionReceiverOptions {
  readonly sessionId: string;
  readonly sessionGeneration: number;
  readonly pipeId: string;
}

export interface CaptureSessionDependencies {
  readonly platform?: NodeJS.Platform;
  readonly connectPipe?: (path: string) => Socket;
}

export type CaptureSessionEvent =
  | { readonly type: 'health'; readonly health: CaptureRouteHealth }
  | { readonly type: 'pipe-error'; readonly inputRoute: InputRoute; readonly error: Error }
  | { readonly type: 'protocol-error'; readonly error: Error }
  | {
      readonly type: 'route-end';
      readonly inputRoute: InputRoute;
      readonly reason: 'eof' | 'fault' | 'stopped';
    };

interface SessionRouteState {
  captureStatus: CaptureControlStatus['status'] | 'unknown';
  pipeStatus: CapturePipeConnectionStatus;
  recognitionStatus: CaptureRecognitionStatus;
  socket: Socket | undefined;
  decoder: CaptureFrameStreamDecoder;
  pendingFrames: CaptureFrame[];
  framesInFlight: number;
  activeTasks: Set<string>;
  paused: boolean;
  acceptFrames: boolean;
  sendBusy: boolean;
  lastFrameAt: number | undefined;
  healthExpiryTimer: NodeJS.Timeout | undefined;
  lastFrameTimestampNs: bigint | undefined;
  deliveryGeneration: number;
  connectStartedAt: number;
  reconnectTimer: NodeJS.Timeout | undefined;
  failureReported: boolean;
  endReported: boolean;
}

const ROUTES: readonly InputRoute[] = ['microphone', 'systemAudio'];

export function pipeName(pipeId: string, inputRoute: InputRoute): string {
  return String.raw`\\.\pipe\urgency-capture-${pipeId}-${inputRoute}`;
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

function assertPipeId(pipeId: string): void {
  if (!/^[0-9a-f]{32}$/u.test(pipeId)) {
    throw new TypeError('pipeId must be 32 lowercase hexadecimal characters');
  }
}

/** Node utility-process adapter: the only class that opens the two PCM named pipes. */
export class CaptureSessionPipeReceiver extends EventEmitter {
  readonly sessionId: string;
  readonly sessionGeneration: number;
  readonly pipeId: string;
  private readonly sink: CaptureFrameSink;
  private readonly control: CaptureSessionControlPort;
  private readonly platform: NodeJS.Platform;
  private readonly connectPipe: NonNullable<CaptureSessionDependencies['connectPipe']>;
  private readonly routes: Record<InputRoute, SessionRouteState>;
  private startedOnce = false;
  private stopping = false;
  private stopPromise: Promise<void> | undefined;

  constructor(
    options: CaptureSessionReceiverOptions,
    sink: CaptureFrameSink,
    control: CaptureSessionControlPort,
    dependencies: CaptureSessionDependencies = {},
  ) {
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
    assertPipeId(options.pipeId);
    this.sessionId = options.sessionId;
    this.sessionGeneration = options.sessionGeneration;
    this.pipeId = options.pipeId;
    this.sink = sink;
    this.control = control;
    this.platform = dependencies.platform ?? process.platform;
    this.connectPipe = dependencies.connectPipe ?? ((path) => createConnection({ path }));
    this.routes = { microphone: this.newRouteState(), systemAudio: this.newRouteState() };
  }

  start(): void {
    if (this.platform !== 'win32') {
      throw new Error('capture session receiver requires Windows named pipes');
    }
    if (this.startedOnce) {
      throw new Error(
        'capture session receiver instances cannot be restarted; use a new generation',
      );
    }
    this.startedOnce = true;
    for (const inputRoute of ROUTES) {
      this.connectRoute(inputRoute);
    }
  }

  markTaskStarted(task: CaptureTaskNotice): void {
    if (this.stopping) {
      throw new CaptureTransportError(
        'stopped',
        'Cannot start an ASR task while the session is stopping',
      );
    }
    this.assertTask(task);
    const route = this.routes[task.inputRoute];
    if (
      route.failureReported ||
      ['closed', 'fault', 'transport_overrun'].includes(route.pipeStatus)
    ) {
      throw new CaptureTransportError(
        'stopped',
        'Cannot start an ASR task on an unavailable capture route',
      );
    }
    if (!route.activeTasks.has(task.taskId) && route.activeTasks.size >= 2) {
      throw new CaptureTransportError(
        'transport_overrun',
        'A capture route accepts at most two overlapping tasks',
      );
    }
    route.activeTasks.add(task.taskId);
    route.recognitionStatus = 'ready';
    this.control.taskStarted(task);
    this.emitHealth(task.inputRoute);
  }

  markTaskFinished(task: CaptureTaskNotice): void {
    this.assertTask(task);
    const route = this.routes[task.inputRoute];
    const removed = route.activeTasks.delete(task.taskId);
    if (removed) {
      this.control.taskFinished(task);
    }
    if (removed && route.activeTasks.size === 0) {
      route.acceptFrames = false;
      route.recognitionStatus = 'stopped';
      this.clearPendingFrames(route, false);
    }
    this.emitHealth(task.inputRoute);
  }

  applyCaptureStatus(status: CaptureControlStatus): void {
    if (status.sessionId !== this.sessionId) {
      throw new CaptureTransportError(
        'session_mismatch',
        'Capture status belongs to another session',
      );
    }
    if (status.sessionGeneration !== this.sessionGeneration) {
      throw new CaptureTransportError('stale_generation', 'Capture status generation is stale');
    }
    if (status.inputRoute !== 'microphone' && status.inputRoute !== 'systemAudio') {
      throw new CaptureTransportError('wrong_route', 'Capture status route is invalid');
    }
    const route = this.routes[status.inputRoute];
    route.captureStatus = status.status;
    if (status.status === 'starting' || status.status === 'stopped' || status.status === 'silent') {
      this.clearHealthExpiry(route);
      route.acceptFrames = false;
      route.lastFrameAt = undefined;
    }
    if (status.status === 'silent') {
      this.clearPendingFrames(route, false);
    }
    if (
      !route.paused &&
      status.status === 'capturing' &&
      route.activeTasks.size > 0 &&
      route.pipeStatus === 'open'
    ) {
      route.acceptFrames = true;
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
    this.drainRoute(status.inputRoute);
    this.emitHealth(status.inputRoute);
  }

  applyHostFailure(
    sessionId: string,
    sessionGeneration: number,
    inputRoute: InputRoute,
    reason: string,
  ): void {
    if (sessionId !== this.sessionId) {
      throw new CaptureTransportError(
        'session_mismatch',
        'Capture failure belongs to another session',
      );
    }
    if (sessionGeneration !== this.sessionGeneration) {
      throw new CaptureTransportError('stale_generation', 'Capture failure generation is stale');
    }
    if (inputRoute !== 'microphone' && inputRoute !== 'systemAudio') {
      throw new CaptureTransportError('wrong_route', 'Capture failure route is invalid');
    }
    const code =
      reason === 'transport_overrun'
        ? 'transport_overrun'
        : reason === 'capture_protocol_error'
          ? 'invalid_control'
          : 'stopped';
    this.failRoute(
      inputRoute,
      new CaptureTransportError(code, 'Capture Main reported a terminal route failure'),
    );
  }

  pauseRoute(inputRoute: InputRoute): void {
    const route = this.routes[inputRoute];
    route.paused = true;
    route.acceptFrames = false;
    this.clearHealthExpiry(route);
    route.lastFrameAt = undefined;
    this.clearPendingFrames(route, false);
    try {
      this.control.pauseRequested(this.sessionId, this.sessionGeneration, inputRoute);
    } catch (error) {
      this.failRoute(inputRoute, error);
    }
    this.emitHealth(inputRoute);
  }

  resumeRoute(inputRoute: InputRoute): void {
    const route = this.routes[inputRoute];
    if (route.activeTasks.size === 0 || route.pipeStatus !== 'open' || route.failureReported) {
      throw new Error('cannot resume route before task-started and open pipe');
    }
    route.paused = false;
    route.acceptFrames = false;
    this.clearHealthExpiry(route);
    route.lastFrameAt = undefined;
    try {
      this.control.resumeRequested(this.sessionId, this.sessionGeneration, inputRoute);
    } catch (error) {
      this.failRoute(inputRoute, error);
      throw error;
    }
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
        route.acceptFrames &&
        route.captureStatus === 'capturing' &&
        route.lastFrameAt !== undefined &&
        performance.now() - route.lastFrameAt <= 1_000,
    };
  }

  stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    this.stopping = true;
    for (const inputRoute of ROUTES) {
      const route = this.routes[inputRoute];
      route.paused = true;
      route.acceptFrames = false;
      this.clearPendingFrames(route);
    }
    this.stopPromise = Promise.resolve().then(() => {
      for (const inputRoute of ROUTES) {
        const route = this.routes[inputRoute];
        route.activeTasks.clear();
        route.paused = true;
        route.acceptFrames = false;
        route.recognitionStatus = 'stopped';
        this.clearPendingFrames(route);
        route.socket?.destroy();
        route.pipeStatus = 'closed';
        this.notifyPipeStatus(inputRoute, 'closed');
        this.reportRouteEnd(inputRoute, 'stopped');
        this.emitHealth(inputRoute);
      }
    });
    return this.stopPromise;
  }

  private connectRoute(inputRoute: InputRoute): void {
    const route = this.routes[inputRoute];
    route.connectStartedAt = performance.now();
    this.tryConnectRoute(inputRoute);
  }

  private tryConnectRoute(inputRoute: InputRoute): void {
    const route = this.routes[inputRoute];
    if (this.stopping || route.pipeStatus !== 'connecting' || route.socket) {
      return;
    }
    let socket: Socket;
    try {
      socket = this.connectPipe(pipeName(this.pipeId, inputRoute));
    } catch (error) {
      this.scheduleReconnect(inputRoute, error);
      return;
    }
    route.socket = socket;
    socket.on('connect', () => {
      if (this.stopping || route.pipeStatus !== 'connecting' || route.socket !== socket) {
        socket.destroy();
        return;
      }
      route.pipeStatus = 'open';
      this.notifyPipeStatus(inputRoute, 'open');
      this.emitHealth(inputRoute);
    });
    socket.on('data', (chunk: Buffer) => {
      if (this.stopping || route.pipeStatus !== 'open') {
        return;
      }
      try {
        route.decoder.push(
          new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
          (frame) => this.acceptFrame(inputRoute, route, frame),
          () => route.framesInFlight < MAX_IN_FLIGHT_FRAMES,
        );
        this.drainRoute(inputRoute);
      } catch (error) {
        this.failRoute(inputRoute, error);
      }
    });
    socket.on('error', (error: Error) => {
      if (route.pipeStatus === 'connecting') {
        if (route.socket === socket) {
          route.socket = undefined;
        }
        this.scheduleReconnect(inputRoute, error);
      } else if (
        !this.stopping &&
        !(isNodeError(error) && error.code === 'ERR_STREAM_PREMATURE_CLOSE')
      ) {
        this.failRoute(inputRoute, error);
      }
    });
    socket.on('end', () => {
      if (this.stopping || ['closed', 'fault', 'transport_overrun'].includes(route.pipeStatus)) {
        return;
      }
      try {
        route.decoder.finish();
      } catch (error) {
        this.failRoute(inputRoute, error);
        return;
      }
      route.pipeStatus = 'closed';
      route.acceptFrames = false;
      route.activeTasks.clear();
      route.paused = true;
      route.recognitionStatus = 'fault';
      this.clearPendingFrames(route);
      this.notifyPipeStatus(inputRoute, 'closed');
      this.reportRouteEnd(inputRoute, 'eof');
      this.emitHealth(inputRoute);
    });
    socket.on('close', () => {
      if (route.pipeStatus === 'connecting' && !this.stopping) {
        if (route.socket === socket) {
          route.socket = undefined;
        }
        this.scheduleReconnect(inputRoute, new Error('capture pipe not ready'));
      } else if (route.pipeStatus === 'open' && !this.stopping) {
        this.failRoute(inputRoute, new Error('capture pipe closed without EOF'));
      }
    });
  }

  private acceptFrame(inputRoute: InputRoute, route: SessionRouteState, frame: CaptureFrame): void {
    if (frame.inputRoute !== inputRoute) {
      throw new CaptureTransportError('wrong_route', 'Frame route does not match its named pipe');
    }
    if (frame.sessionGeneration !== this.sessionGeneration) {
      throw new CaptureTransportError(
        'stale_generation',
        'Frame generation does not match the session',
      );
    }
    if (
      route.lastFrameTimestampNs !== undefined &&
      frame.monotonicTimeNs <= route.lastFrameTimestampNs
    ) {
      throw new CaptureTransportError(
        'invalid_frame',
        'Frame timestamps must increase within a generation',
      );
    }
    if (
      route.paused ||
      !route.acceptFrames ||
      route.activeTasks.size === 0 ||
      route.pipeStatus !== 'open'
    ) {
      return;
    }
    route.lastFrameTimestampNs = frame.monotonicTimeNs;
    route.pendingFrames.push(frame);
    route.framesInFlight += 1;
    if (route.activeTasks.size > 0 && route.acceptFrames && route.pipeStatus === 'open') {
      route.lastFrameAt = performance.now();
      this.scheduleHealthExpiry(inputRoute, route);
      this.emitHealth(inputRoute);
    }
    try {
      this.control.frameReceived(
        this.sessionId,
        this.sessionGeneration,
        inputRoute,
        frame.monotonicTimeNs,
      );
    } catch (error) {
      throw new CaptureTransportError(
        'stopped',
        error instanceof Error ? error.message : 'frame metadata IPC failed',
      );
    }
  }

  private drainRoute(inputRoute: InputRoute): void {
    const route = this.routes[inputRoute];
    if (route.sendBusy) {
      return;
    }
    let frame = route.pendingFrames.shift();
    while (
      frame &&
      (route.activeTasks.size === 0 || !route.acceptFrames || route.pipeStatus !== 'open')
    ) {
      route.framesInFlight -= 1;
      frame = route.pendingFrames.shift();
    }
    if (!frame) {
      return;
    }
    route.sendBusy = true;
    const deliveryGeneration = route.deliveryGeneration;
    Promise.resolve()
      .then(() => {
        if (
          route.deliveryGeneration !== deliveryGeneration ||
          route.paused ||
          !route.acceptFrames ||
          route.activeTasks.size === 0 ||
          route.pipeStatus !== 'open'
        ) {
          return;
        }
        return this.sink.onFrame(inputRoute, frame);
      })
      .then(
        () => {
          route.sendBusy = false;
          route.framesInFlight = Math.max(0, route.framesInFlight - 1);
          if (route.deliveryGeneration !== deliveryGeneration) {
            if (!route.paused) this.drainRoute(inputRoute);
            return;
          }
          this.drainRoute(inputRoute);
        },
        (error: unknown) => {
          route.sendBusy = false;
          route.framesInFlight = Math.max(0, route.framesInFlight - 1);
          if (route.deliveryGeneration !== deliveryGeneration) {
            if (!route.paused) this.drainRoute(inputRoute);
            return;
          }
          this.failRoute(inputRoute, error);
        },
      );
  }

  private scheduleReconnect(inputRoute: InputRoute, error: unknown): void {
    const route = this.routes[inputRoute];
    if (this.stopping || route.pipeStatus !== 'connecting' || route.reconnectTimer) {
      return;
    }
    if (performance.now() - route.connectStartedAt >= 10_000) {
      this.failRoute(inputRoute, error);
      return;
    }
    route.reconnectTimer = setTimeout(() => {
      route.reconnectTimer = undefined;
      this.tryConnectRoute(inputRoute);
    }, 50);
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
    route.acceptFrames = false;
    route.activeTasks.clear();
    route.recognitionStatus = 'fault';
    if (route.reconnectTimer) {
      clearTimeout(route.reconnectTimer);
      route.reconnectTimer = undefined;
    }
    this.clearPendingFrames(route);
    route.socket?.destroy();
    this.notifyPipeStatus(inputRoute, route.pipeStatus);
    this.reportRouteEnd(inputRoute, 'fault');
    const normalized = error instanceof Error ? error : new Error(String(error));
    this.emitEvent({ type: 'pipe-error', inputRoute, error: normalized });
    if (
      normalized instanceof CaptureTransportError &&
      normalized.code !== 'transport_overrun' &&
      normalized.code !== 'stopped'
    ) {
      this.emitEvent({ type: 'protocol-error', error: normalized });
    }
    this.emitHealth(inputRoute);
  }

  private clearPendingFrames(route: SessionRouteState, resetDecoder = true): void {
    route.deliveryGeneration += 1;
    this.clearHealthExpiry(route);
    if (resetDecoder) route.decoder.reset();
    route.pendingFrames.length = 0;
    route.framesInFlight = route.sendBusy ? 1 : 0;
    route.lastFrameAt = undefined;
  }

  private notifyPipeStatus(inputRoute: InputRoute, status: CapturePipeConnectionStatus): void {
    try {
      this.control.pipeStatusChanged(this.sessionId, this.sessionGeneration, inputRoute, status);
    } catch (error) {
      this.emitEvent({
        type: 'protocol-error',
        error: error instanceof Error ? error : new Error('pipe status IPC failed'),
      });
    }
  }

  private reportRouteEnd(inputRoute: InputRoute, reason: 'eof' | 'fault' | 'stopped'): void {
    const route = this.routes[inputRoute];
    if (route.endReported) {
      return;
    }
    route.endReported = true;
    try {
      this.sink.onRouteEnd?.(inputRoute, reason);
    } catch (error) {
      this.emitEvent({
        type: 'protocol-error',
        error: error instanceof Error ? error : new Error(String(error)),
      });
    }
    this.emitEvent({ type: 'route-end', inputRoute, reason });
  }

  private assertTask(task: CaptureTaskNotice): void {
    if (task.sessionId !== this.sessionId) {
      throw new CaptureTransportError('session_mismatch', 'ASR task belongs to another session');
    }
    if (task.sessionGeneration !== this.sessionGeneration) {
      throw new CaptureTransportError('stale_generation', 'ASR task generation is stale');
    }
    if (task.inputRoute !== 'microphone' && task.inputRoute !== 'systemAudio') {
      throw new CaptureTransportError('wrong_route', 'ASR task input route is invalid');
    }
    if (!IdentifierSchema.safeParse(task.taskId).success) {
      throw new TypeError('taskId must be a non-blank identifier');
    }
  }

  private emitHealth(inputRoute: InputRoute): void {
    this.emitEvent({ type: 'health', health: this.health(inputRoute) });
  }

  private scheduleHealthExpiry(inputRoute: InputRoute, route: SessionRouteState): void {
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

  private clearHealthExpiry(route: SessionRouteState): void {
    if (route.healthExpiryTimer) clearTimeout(route.healthExpiryTimer);
    route.healthExpiryTimer = undefined;
  }

  private emitEvent(event: CaptureSessionEvent): void {
    this.emit(event.type, event);
    this.emit('event', event);
  }

  private newRouteState(): SessionRouteState {
    return {
      captureStatus: 'unknown',
      pipeStatus: 'connecting',
      recognitionStatus: 'waiting_task',
      socket: undefined,
      decoder: new CaptureFrameStreamDecoder(),
      pendingFrames: [],
      framesInFlight: 0,
      activeTasks: new Set(),
      paused: false,
      acceptFrames: false,
      sendBusy: false,
      lastFrameAt: undefined,
      healthExpiryTimer: undefined,
      lastFrameTimestampNs: undefined,
      deliveryGeneration: 0,
      connectStartedAt: 0,
      reconnectTimer: undefined,
      failureReported: false,
      endReported: false,
    };
  }
}

export function randomCapturePipeId(): string {
  return randomBytes(16).toString('hex');
}
