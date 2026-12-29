import { InputRouteSchema, type InputRoute } from '@urgency/contracts';
import { QwenStreamingTask, type TaskContext } from './task.js';
import {
  systemClock,
  type AsrClock,
  type AsrDiagnostic,
  type AsrLease,
  type AsrTaskHandle,
  type AudioFrame,
  type LeaseProvider,
  type RealtimeAsrOptions,
  type TaskStartOptions,
} from './types.js';

interface RouteState {
  current: QwenStreamingTask | undefined;
  next: QwenStreamingTask | undefined;
  lease: AsrLease | undefined;
  nextLease: AsrLease | undefined;
  overlapHandle: unknown;
  overlapEndsAt: number | undefined;
  rotationGeneration: number;
  renewing: boolean;
}

function routeKey(): RouteState {
  return {
    current: undefined,
    next: undefined,
    lease: undefined,
    nextLease: undefined,
    overlapHandle: undefined,
    overlapEndsAt: undefined,
    rotationGeneration: 0,
    renewing: false,
  };
}

function leaseExpiry(lease: AsrLease): number | undefined {
  const parsed = Date.parse(lease.expiresAt);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function defaultIdFactory(): string {
  const candidate = globalThis.crypto?.randomUUID?.();
  if (candidate) return candidate;
  return 'asr-' + String(Date.now()) + '-' + String(Math.random()).slice(2);
}

/**
 * Coordinates one local meeting's two independent ASR routes. It only fans out
 * frames that are live at the call site; no audio is retained for replay.
 */
export class RealtimeAsrSession {
  private readonly options: RealtimeAsrOptions;
  private readonly clock: AsrClock;
  private readonly routes = new Map<InputRoute, RouteState>();
  private readonly draining = new Set<QwenStreamingTask>();
  private sessionMonotonicOriginNs: bigint | undefined;
  private paused = false;
  private stopped = false;

  constructor(options: RealtimeAsrOptions) {
    this.clock = options.clock ?? systemClock;
    this.options = {
      ...options,
      clock: this.clock,
      idFactory: options.idFactory ?? defaultIdFactory,
      sessionStartedAtMs: options.sessionStartedAtMs ?? this.clock.now(),
    };
    if (!options.sessionId.trim()) throw new Error('sessionId is required');
    if (!options.endpoint.trim()) throw new Error('endpoint is required');
    if (!options.region.trim()) throw new Error('region is required');
    if (options.sessionGeneration < 0 || !Number.isSafeInteger(options.sessionGeneration)) {
      throw new Error('sessionGeneration must be a non-negative safe integer');
    }
  }

  /** Start the first task on a route; audio remains blocked until task-started. */
  startRoute(route: InputRoute, lease: AsrLease, startOptions?: TaskStartOptions): AsrTaskHandle {
    this.assertRoute(route);
    this.assertLive();
    const state = this.state(route);
    if (state.current) return this.rotateRoute(route, lease);
    this.validateLease(route, lease);
    const generation =
      startOptions?.taskRotationGeneration ?? Math.max(1, state.rotationGeneration + 1);
    const task = this.createTask(route, lease, generation);
    state.current = task;
    state.lease = lease;
    state.rotationGeneration = generation;
    this.watchCurrent(route, task);
    void task.ready.catch(() => undefined);
    task.start();
    return task;
  }

  /** Prepare a replacement task; overlap begins only after its task-started event. */
  rotateRoute(route: InputRoute, nextLease: AsrLease): AsrTaskHandle {
    this.assertRoute(route);
    this.assertLive();
    const state = this.state(route);
    if (!state.current) return this.startRoute(route, nextLease);
    this.validateLease(route, nextLease);
    if (state.next) {
      state.next.stop('disconnect');
      state.next = undefined;
      state.nextLease = undefined;
    }
    if (this.taskCount() >= 4) {
      this.diagnose({ code: 'route_limit', inputRoute: route, detail: 'maximum_four_tasks' });
      throw new Error('maximum of four ASR tasks is active');
    }
    const generation = state.rotationGeneration + 1;
    const task = this.createTask(route, nextLease, generation);
    state.next = task;
    state.nextLease = nextLease;
    state.rotationGeneration = generation;
    this.watchCurrent(route, task);
    void task.ready.then(
      () => {
        if (state.next !== task || this.stopped || this.paused) return;
        this.beginOverlap(state, task);
      },
      () => {
        if (state.next !== task) return;
        state.next = undefined;
        state.nextLease = undefined;
        this.diagnose({
          code: 'rotation_failed',
          inputRoute: route,
          taskId: task.taskId,
          taskRotationGeneration: task.taskRotationGeneration,
          detail: 'replacement_task_not_ready',
        });
      },
    );
    void task.ready.catch(() => undefined);
    task.start();
    return task;
  }

  /** Alias used by callers that receive a freshly issued next lease. */
  prepareNextLease(route: InputRoute, lease: AsrLease): AsrTaskHandle {
    return this.rotateRoute(route, lease);
  }

  /**
   * Feed one live PCM frame. A stale frame is dropped before any socket send;
   * the other task on the route is unaffected if one task is slow or broken.
   */
  sendFrame(frame: AudioFrame): void {
    this.assertRoute(frame.inputRoute);
    if (frame.sessionGeneration !== this.options.sessionGeneration) {
      this.diagnose({
        code: 'stale_generation',
        inputRoute: frame.inputRoute,
        detail: 'frame_generation_mismatch',
      });
      return;
    }
    if (this.stopped) {
      this.diagnose({ code: 'stopped', inputRoute: frame.inputRoute, detail: 'session_stopped' });
      return;
    }
    if (this.paused) {
      this.diagnose({
        code: 'session_paused',
        inputRoute: frame.inputRoute,
        detail: 'audio_dropped_while_paused',
      });
      return;
    }
    const state = this.state(frame.inputRoute);
    if (
      !frame.isSilence &&
      frame.monotonicTimeNs !== undefined &&
      this.sessionMonotonicOriginNs === undefined
    ) {
      this.sessionMonotonicOriginNs = frame.monotonicTimeNs;
    }
    const tasks = [state.current, state.next].filter(
      (task): task is QwenStreamingTask => task !== undefined,
    );
    for (const task of tasks) task.sendFrame(frame, this.sessionMonotonicOriginNs);
  }

  /** Run expiry checks from an injected clock or a session loop. */
  tick(): void {
    if (this.stopped || this.paused) return;
    const provider = this.options.leaseProvider;
    if (!provider) return;
    for (const route of ['microphone', 'systemAudio'] as const) {
      const state = this.state(route);
      if (!state.current || state.next || !state.lease || state.renewing) continue;
      const expiry = leaseExpiry(state.lease);
      if (expiry === undefined) {
        this.diagnose({ code: 'lease_invalid', inputRoute: route, detail: 'invalid_expiration' });
        continue;
      }
      const renewBefore = this.options.renewBeforeMs ?? 300_000;
      if (this.clock.now() < expiry - renewBefore) continue;
      state.renewing = true;
      const sourceTask = state.current;
      const sourceRotationGeneration = state.rotationGeneration;
      this.diagnose({
        code: 'lease_expiring',
        inputRoute: route,
        taskId: sourceTask.taskId,
        taskRotationGeneration: sourceTask.taskRotationGeneration,
        detail: 'requesting_next_lease',
      });
      let acquisition: Promise<AsrLease>;
      try {
        acquisition = provider.acquire({
          inputRoute: route,
          sessionId: this.options.sessionId,
          sessionGeneration: this.options.sessionGeneration,
          previousLeaseId: state.lease.leaseId,
        });
      } catch {
        state.renewing = false;
        this.diagnose({
          code: 'rotation_failed',
          inputRoute: route,
          detail: 'lease_acquire_failed',
        });
        continue;
      }
      void acquisition.then(
        (lease) => {
          state.renewing = false;
          if (
            !this.stopped &&
            !this.paused &&
            this.routes.get(route) === state &&
            state.current === sourceTask &&
            state.rotationGeneration === sourceRotationGeneration
          ) {
            try {
              this.rotateRoute(route, lease);
            } catch {
              this.diagnose({
                code: 'rotation_failed',
                inputRoute: route,
                detail: 'replacement_start_failed',
              });
            }
          }
        },
        () => {
          state.renewing = false;
          this.diagnose({
            code: 'rotation_failed',
            inputRoute: route,
            detail: 'lease_acquire_failed',
          });
        },
      );
    }
  }

  pause(): void {
    if (this.stopped || this.paused) return;
    this.paused = true;
    this.stopAll('pause');
  }

  resume(): void {
    if (this.stopped) return;
    this.paused = false;
  }

  emergencyStop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.stopAll('emergencyStop');
  }

  disconnect(route: InputRoute): void {
    this.assertRoute(route);
    const state = this.state(route);
    state.current?.stop('disconnect');
    state.next?.stop('disconnect');
    for (const task of this.draining) {
      if (task.inputRoute === route) task.stop('disconnect');
    }
    this.clearOverlap(state);
    state.current = undefined;
    state.next = undefined;
    state.lease = undefined;
    state.nextLease = undefined;
    state.renewing = false;
  }

  stop(): void {
    this.emergencyStop();
  }

  isPaused(): boolean {
    return this.paused;
  }

  isStopped(): boolean {
    return this.stopped;
  }

  activeTaskCount(route?: InputRoute): number {
    if (route) {
      const state = this.state(route);
      return (
        Number(state.current !== undefined) +
        Number(state.next !== undefined) +
        [...this.draining].filter((task) => task.inputRoute === route).length
      );
    }
    return this.taskCount();
  }

  private beginOverlap(state: RouteState, replacement: QwenStreamingTask): void {
    const old = state.current;
    if (state.next !== replacement || this.stopped || this.paused) return;
    if (!old) {
      this.promote(state, replacement);
      return;
    }
    const overlapMs = Math.max(0, this.options.overlapMs ?? 30_000);
    state.overlapEndsAt = this.clock.now() + overlapMs;
    if (overlapMs === 0) {
      this.promote(state, replacement);
      return;
    }
    state.overlapHandle = this.clock.setTimeout(() => {
      if (state.next === replacement) this.promote(state, replacement);
    }, overlapMs);
  }

  private promote(state: RouteState, replacement: QwenStreamingTask): void {
    if (state.next !== replacement) return;
    const old = state.current;
    this.clearOverlap(state);
    state.current = replacement;
    state.lease = state.nextLease;
    state.next = undefined;
    state.nextLease = undefined;
    if (old && old !== replacement && !old.isTerminal()) {
      this.draining.add(old);
      void old.finish().then(
        () => this.draining.delete(old),
        () => this.draining.delete(old),
      );
    }
  }

  private watchCurrent(route: InputRoute, task: QwenStreamingTask): void {
    void task.finished.then(
      () => this.removeFinishedTask(route, task),
      () => this.removeFinishedTask(route, task),
    );
  }

  private removeFinishedTask(route: InputRoute, task: QwenStreamingTask): void {
    this.draining.delete(task);
    const state = this.state(route);
    if (state.current === task) {
      state.current = undefined;
      state.lease = undefined;
      if (state.next) this.promote(state, state.next);
    }
    if (state.next === task) {
      this.clearOverlap(state);
      state.next = undefined;
      state.nextLease = undefined;
      if (state.current) {
        this.diagnose({
          code: 'rotation_failed',
          inputRoute: route,
          taskId: task.taskId,
          taskRotationGeneration: task.taskRotationGeneration,
          detail: 'replacement_task_failed',
        });
      }
    }
  }

  private createTask(
    route: InputRoute,
    lease: AsrLease,
    taskRotationGeneration: number,
  ): QwenStreamingTask {
    const idFactory = this.options.idFactory ?? defaultIdFactory;
    const context: TaskContext = {
      options: this.options,
      route,
      lease,
      taskRotationGeneration,
      taskId: idFactory(),
      operationId: idFactory(),
      taskStartedAtMs: this.clock.now(),
      sessionStartedAtMs: this.options.sessionStartedAtMs ?? this.clock.now(),
    };
    return new QwenStreamingTask(context);
  }

  private stopAll(reason: 'pause' | 'emergencyStop' | 'disconnect'): void {
    for (const state of this.routes.values()) {
      this.clearOverlap(state);
      state.current?.stop(reason);
      state.next?.stop(reason);
      for (const task of this.draining) task.stop(reason);
      state.current = undefined;
      state.next = undefined;
      state.lease = undefined;
      state.nextLease = undefined;
      state.renewing = false;
    }
    this.draining.clear();
  }

  private clearOverlap(state: RouteState): void {
    if (state.overlapHandle !== undefined) {
      this.clock.clearTimeout(state.overlapHandle);
      state.overlapHandle = undefined;
    }
    state.overlapEndsAt = undefined;
  }

  private state(route: InputRoute): RouteState {
    let state = this.routes.get(route);
    if (!state) {
      state = routeKey();
      this.routes.set(route, state);
    }
    return state;
  }

  private taskCount(): number {
    let count = 0;
    for (const state of this.routes.values())
      count += Number(state.current !== undefined) + Number(state.next !== undefined);
    return count + this.draining.size;
  }

  private validateLease(route: InputRoute, lease: AsrLease): void {
    const expiry = leaseExpiry(lease);
    if (
      !lease.leaseId.trim() ||
      !lease.credential.trim() ||
      expiry === undefined ||
      expiry <= this.clock.now()
    ) {
      this.diagnose({
        code: 'lease_invalid',
        inputRoute: route,
        detail: 'lease_id_credential_or_expiry_invalid',
      });
      throw new Error('ASR lease is invalid or expired');
    }
    if (lease.service !== 'asr30' && lease.service !== 'asr31') {
      this.diagnose({ code: 'lease_invalid', inputRoute: route, detail: 'lease_service_invalid' });
      throw new Error('ASR lease service is invalid');
    }
  }

  private assertRoute(route: InputRoute): void {
    if (!InputRouteSchema.safeParse(route).success) throw new Error('inputRoute is invalid');
  }

  private assertLive(): void {
    if (this.stopped) throw new Error('ASR session is stopped');
    if (this.paused) throw new Error('ASR session is paused');
  }

  private diagnose(diagnostic: AsrDiagnostic): void {
    try {
      this.options.onDiagnostic?.(diagnostic);
    } catch {
      // Diagnostics never interrupt routing.
    }
  }
}

export type { LeaseProvider };
