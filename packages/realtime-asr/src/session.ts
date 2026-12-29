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
}

interface SharedRenewal {
  readonly leaseId: string;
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
  private sharedCurrentLease: AsrLease | undefined;
  private sharedNextLease: AsrLease | undefined;
  private sharedRenewal: SharedRenewal | undefined;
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
    if (state.next) return state.next;
    this.validateLease(route, lease);
    if (this.taskCount() >= 4) {
      this.diagnose({ code: 'route_limit', inputRoute: route, detail: 'maximum_four_tasks' });
      throw new Error('maximum of four ASR tasks is active');
    }
    const sharedLease = this.sharedCurrentLease;
    const sharedLeaseExpiration = sharedLease ? leaseExpiry(sharedLease) : undefined;
    let taskLease = lease;
    let replaceExpiredSharedLease = false;
    if (
      sharedLease &&
      sharedLeaseExpiration !== undefined &&
      sharedLeaseExpiration > this.clock.now()
    ) {
      taskLease = sharedLease;
    } else if (sharedLease) {
      const oldLeaseStillInUse = [...this.routes.values()].some(
        (routeState) =>
          (routeState.current !== undefined && routeState.lease?.leaseId === sharedLease.leaseId) ||
          (routeState.next !== undefined && routeState.nextLease?.leaseId === sharedLease.leaseId),
      );
      if (oldLeaseStillInUse && sharedLease.leaseId !== lease.leaseId) {
        if (this.sharedNextLease && this.sharedNextLease.leaseId !== lease.leaseId) {
          throw new Error('ASR routes must share one next lease');
        }
        this.sharedNextLease = lease;
        replaceExpiredSharedLease = true;
      } else {
        this.sharedCurrentLease = lease;
        this.sharedNextLease = undefined;
      }
    } else {
      this.sharedCurrentLease = lease;
    }
    this.validateLease(route, taskLease);
    const generation =
      startOptions?.taskRotationGeneration ?? Math.max(1, state.rotationGeneration + 1);
    const task = this.createTask(route, taskLease, generation);
    state.current = task;
    state.lease = taskLease;
    state.rotationGeneration = generation;
    this.watchCurrent(route, task);
    void task.ready.catch(() => undefined);
    task.start();
    if (replaceExpiredSharedLease) this.startSharedNextRoutes();
    return task;
  }

  /** Prepare a replacement task; overlap begins only after its task-started event. */
  rotateRoute(route: InputRoute, nextLease: AsrLease): AsrTaskHandle {
    this.assertRoute(route);
    this.assertLive();
    const state = this.state(route);
    if (!state.current) return this.startRoute(route, nextLease);
    this.validateLease(route, nextLease);
    if (this.sharedNextLease && this.sharedNextLease.leaseId !== nextLease.leaseId) {
      throw new Error('ASR routes must share one next lease');
    }
    if (state.next) {
      state.next.stop('disconnect');
      state.next = undefined;
      state.nextLease = undefined;
      this.clearUnusedSharedNextLease();
    }
    if (this.taskCount() >= 4) {
      this.diagnose({ code: 'route_limit', inputRoute: route, detail: 'maximum_four_tasks' });
      throw new Error('maximum of four ASR tasks is active');
    }
    if (!this.sharedNextLease) this.sharedNextLease = nextLease;
    nextLease = this.sharedNextLease;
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
        this.clearUnusedSharedNextLease();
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

  /** Run one shared current/next ASR lease expiry check from an injected clock. */
  tick(): void {
    if (this.stopped || this.paused) return;
    if (this.sharedNextLease) {
      this.startSharedNextRoutes();
      return;
    }
    if (this.sharedRenewal) return;
    const provider = this.options.leaseProvider;
    const currentLease = this.sharedCurrentLease;
    if (!provider || !currentLease) return;
    const expiry = leaseExpiry(currentLease);
    if (expiry === undefined) {
      this.diagnose({
        code: 'lease_invalid',
        inputRoute: 'microphone',
        detail: 'invalid_expiration',
      });
      return;
    }
    const renewBefore = this.options.renewBeforeMs ?? 300_000;
    if (this.clock.now() < expiry - renewBefore) return;
    const activeRoute = (['microphone', 'systemAudio'] as const).find((route) => {
      const state = this.routes.get(route);
      return state?.current !== undefined && state.lease?.leaseId === currentLease.leaseId;
    });
    if (!activeRoute) {
      const preparingCurrentLease = [...this.routes.values()].some(
        (state) => state.next !== undefined && state.nextLease?.leaseId === currentLease.leaseId,
      );
      if (!preparingCurrentLease) this.sharedCurrentLease = undefined;
      return;
    }
    const renewal: SharedRenewal = { leaseId: currentLease.leaseId };
    this.sharedRenewal = renewal;
    const sourceTask = this.routes.get(activeRoute)?.current;
    this.diagnose({
      code: 'lease_expiring',
      inputRoute: activeRoute,
      ...(sourceTask
        ? {
            taskId: sourceTask.taskId,
            taskRotationGeneration: sourceTask.taskRotationGeneration,
          }
        : {}),
      detail: 'requesting_next_lease',
    });
    let acquisition: Promise<AsrLease>;
    try {
      acquisition = provider.acquire({
        inputRoute: activeRoute,
        sessionId: this.options.sessionId,
        sessionGeneration: this.options.sessionGeneration,
        previousLeaseId: currentLease.leaseId,
      });
    } catch {
      if (this.sharedRenewal !== renewal) return;
      this.sharedRenewal = undefined;
      this.diagnose({
        code: 'rotation_failed',
        inputRoute: activeRoute,
        detail: 'lease_acquire_failed',
      });
      return;
    }
    void Promise.resolve(acquisition).then(
      (lease) => {
        if (this.sharedRenewal !== renewal) return;
        this.sharedRenewal = undefined;
        if (this.stopped || this.paused || this.sharedCurrentLease?.leaseId !== renewal.leaseId)
          return;
        const route = (['microphone', 'systemAudio'] as const).find((candidate) => {
          const routeState = this.routes.get(candidate);
          return routeState?.current !== undefined && routeState.lease?.leaseId === renewal.leaseId;
        });
        if (!route) {
          this.sharedCurrentLease = undefined;
          this.clearUnusedSharedNextLease();
          return;
        }
        try {
          this.validateLease(route, lease);
          this.sharedNextLease = lease;
          this.startSharedNextRoutes();
        } catch {
          this.sharedNextLease = undefined;
          this.diagnose({
            code: 'rotation_failed',
            inputRoute: route,
            detail: 'replacement_start_failed',
          });
        }
      },
      () => {
        if (this.sharedRenewal !== renewal) return;
        this.sharedRenewal = undefined;
        const route = (['microphone', 'systemAudio'] as const).find((candidate) => {
          const routeState = this.routes.get(candidate);
          return routeState?.current !== undefined && routeState.lease?.leaseId === renewal.leaseId;
        });
        if (!route) return;
        this.diagnose({
          code: 'rotation_failed',
          inputRoute: route,
          detail: 'lease_acquire_failed',
        });
      },
    );
  }

  pause(): void {
    if (this.stopped || this.paused) return;
    this.paused = true;
    this.stopAll('pause');
  }

  /** Stop one input route intentionally while preserving its final task usage. */
  stopRoute(route: InputRoute): void {
    this.assertRoute(route);
    if (this.stopped) return;
    const state = this.routes.get(route);
    if (!state) return;

    const tasks = new Set<QwenStreamingTask>([
      ...this.draining,
      ...(state.current ? [state.current] : []),
      ...(state.next ? [state.next] : []),
    ]);
    this.clearOverlap(state);
    state.current = undefined;
    state.next = undefined;
    state.lease = undefined;
    state.nextLease = undefined;

    for (const task of tasks) {
      if (task.inputRoute !== route) continue;
      task.stop('pause');
      if (task.isSettlingOnly()) {
        this.draining.add(task);
        void task.finished.then(
          () => this.draining.delete(task),
          () => this.draining.delete(task),
        );
      } else {
        this.draining.delete(task);
      }
    }

    this.reconcileSharedLeases();
    this.clearUnusedSharedNextLease();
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
    for (const task of [...this.draining]) {
      if (task.inputRoute === route) {
        task.stop('disconnect');
        this.draining.delete(task);
      }
    }
    this.clearOverlap(state);
    state.current = undefined;
    state.next = undefined;
    state.lease = undefined;
    state.nextLease = undefined;
    if (
      this.sharedRenewal &&
      ![...this.routes.values()].some(
        (routeState) =>
          (routeState.current !== undefined &&
            routeState.lease?.leaseId === this.sharedRenewal?.leaseId) ||
          (routeState.next !== undefined &&
            routeState.nextLease?.leaseId === this.sharedRenewal?.leaseId),
      )
    ) {
      this.sharedRenewal = undefined;
    }
    this.reconcileSharedLeases();
    this.clearUnusedSharedNextLease();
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
    this.reconcileSharedLeases();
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
      if (state.next?.isReady()) this.promote(state, state.next);
    }
    if (state.next === task) {
      this.clearOverlap(state);
      state.next = undefined;
      state.nextLease = undefined;
      if (
        this.sharedNextLease &&
        ![...this.routes.values()].some(
          (routeState) => routeState.nextLease?.leaseId === this.sharedNextLease?.leaseId,
        )
      ) {
        this.sharedNextLease = undefined;
      }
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
    this.reconcileSharedLeases();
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
    const tasks = new Set<QwenStreamingTask>(this.draining);
    for (const state of this.routes.values()) {
      this.clearOverlap(state);
      if (state.current) tasks.add(state.current);
      if (state.next) tasks.add(state.next);
      state.current = undefined;
      state.next = undefined;
      state.lease = undefined;
      state.nextLease = undefined;
    }
    this.draining.clear();
    for (const task of tasks) {
      task.stop(reason);
      if (task.isSettlingOnly()) {
        this.draining.add(task);
        void task.finished.then(
          () => this.draining.delete(task),
          () => this.draining.delete(task),
        );
      }
    }
    this.sharedCurrentLease = undefined;
    this.sharedNextLease = undefined;
    this.sharedRenewal = undefined;
  }

  private clearUnusedSharedNextLease(): void {
    if (!this.sharedNextLease) return;
    const nextLeaseId = this.sharedNextLease.leaseId;
    const hasPreparedTask = [...this.routes.values()].some(
      (state) => state.nextLease?.leaseId === nextLeaseId,
    );
    const hasRouteAwaitingNext =
      this.sharedCurrentLease !== undefined &&
      [...this.routes.values()].some(
        (state) =>
          state.current !== undefined &&
          state.lease?.leaseId === this.sharedCurrentLease?.leaseId &&
          state.next === undefined,
      );
    if (!hasPreparedTask && !hasRouteAwaitingNext) this.sharedNextLease = undefined;
    this.reconcileSharedLeases();
  }

  private reconcileSharedLeases(): void {
    const renewal = this.sharedRenewal;
    if (
      renewal &&
      ![...this.routes.values()].some(
        (state) =>
          (state.current !== undefined && state.lease?.leaseId === renewal.leaseId) ||
          (state.next !== undefined && state.nextLease?.leaseId === renewal.leaseId),
      )
    ) {
      this.sharedRenewal = undefined;
    }
    const currentLease = this.sharedCurrentLease;
    if (!currentLease) return;
    const oldLeaseIsActive = [...this.routes.values()].some(
      (state) =>
        (state.current !== undefined && state.lease?.leaseId === currentLease.leaseId) ||
        (state.next !== undefined && state.nextLease?.leaseId === currentLease.leaseId),
    );
    if (oldLeaseIsActive) return;
    const nextLease = this.sharedNextLease;
    if (nextLease) {
      const nextLeaseIsActive = [...this.routes.values()].some(
        (state) =>
          (state.current !== undefined && state.lease?.leaseId === nextLease.leaseId) ||
          (state.next !== undefined && state.nextLease?.leaseId === nextLease.leaseId),
      );
      if (nextLeaseIsActive) {
        this.sharedCurrentLease = nextLease;
        this.sharedNextLease = undefined;
        return;
      }
      this.sharedNextLease = undefined;
    }
    this.sharedCurrentLease = undefined;
  }

  private startSharedNextRoutes(): void {
    const currentLease = this.sharedCurrentLease;
    const nextLease = this.sharedNextLease;
    if (!currentLease || !nextLease) return;
    for (const route of ['microphone', 'systemAudio'] as const) {
      const state = this.routes.get(route);
      if (
        !state?.current ||
        state.lease?.leaseId !== currentLease.leaseId ||
        state.next !== undefined
      ) {
        continue;
      }
      try {
        this.rotateRoute(route, nextLease);
      } catch {
        // rotateRoute reports capacity and protocol failures without exposing credentials.
      }
    }
    this.clearUnusedSharedNextLease();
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
