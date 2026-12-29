import {
  RendererStateSchema,
  type InputRoute,
  type LocalError,
  type ModelRequest,
  type RendererState,
  type Source,
} from '@urgency/contracts';
import {
  deepFreeze,
  eventKey,
  getCurrentCard,
  isRouteHealthy,
  sourceInputRoute,
  sourceTaskKey,
  taskKey,
  toCardView,
} from './helpers.js';
import {
  NO_CARD_CHANGE,
  type ApplyResult,
  type ReplayCardChange,
  type ReplayProcessorOptions,
  type ReplayStep,
  type ReplayStepStatus,
  type ReplayTraceEntry,
  type TurnState,
  type UtteranceProgress,
} from './types.js';

export class ReplayRuntime {
  state: RendererState | null = null;
  readonly options: ReplayProcessorOptions;
  readonly seenEventIds = new Map<string, string>();
  readonly latestSessionGenerationById = new Map<string, number>();
  readonly seenRequests = new Map<string, string>();
  readonly allocatedCardIds = new Set<string>();
  readonly sources = new Map<string, Source>();
  readonly unavailableSources = new Set<string>();
  readonly pendingRequests = new Map<string, ModelRequest>();
  readonly utterances = new Map<string, UtteranceProgress>();
  readonly retiredUtterances = new Set<string>();
  readonly retiredTasks = new Set<string>();
  readonly unhealthyRoutes = new Set<InputRoute>();
  turn: TurnState | null = null;
  nextTraceSequence = 1;
  latestFocusGeneration: number | null = null;

  constructor(options: ReplayProcessorOptions) {
    this.options = options;
  }

  getProjection(): Readonly<RendererState> | null {
    return this.snapshot();
  }

  isCurrentRouteHealthy(state: RendererState, inputRoute: 'microphone' | 'systemAudio'): boolean {
    return !this.unhealthyRoutes.has(inputRoute) && isRouteHealthy(state, inputRoute);
  }

  rejectCurrentEvent(reason: string): ApplyResult {
    if (this.state !== null && this.state.status !== 'ended' && this.state.status !== 'paused') {
      this.setPublicError('serviceUnavailable', 'none', this.state.updatedAt);
    }
    return { status: 'rejected', reason, cardChange: this.retainedCardChange() };
  }

  setPublicError(
    code: 'inputUnavailable' | 'serviceUnavailable' | 'sessionPaused' | 'sessionEnded',
    recoveryAction: 'checkInput' | 'retry' | 'resume' | 'close' | 'none',
    occurredAt: string,
  ): void {
    if (this.state === null) return;
    const lastCard = getCurrentCard(this.state);
    this.state.view = { kind: 'error', error: { code, recoveryAction, occurredAt }, lastCard };
  }

  restoreNormalView(): void {
    if (this.state === null || this.state.status === 'paused' || this.state.status === 'ended')
      return;
    const card = getCurrentCard(this.state);
    this.state.view = card === null ? { kind: 'noCard' } : toCardView(card);
  }

  retainedCardChange(): ReplayCardChange {
    const card = this.state === null ? null : getCurrentCard(this.state);
    return card === null
      ? NO_CARD_CHANGE
      : { kind: 'retained', cardId: card.cardId, focusGeneration: card.focusGeneration };
  }

  maxTimestamp(left: string, right: string): string {
    return Date.parse(left) >= Date.parse(right) ? left : right;
  }

  traceEntry(
    eventId: string,
    eventType: string,
    sessionGeneration: number | undefined,
    status: ReplayStepStatus,
    reason?: string,
    requestId?: string,
    cardChange?: ReplayCardChange,
    sequence?: number,
  ): ReplayTraceEntry {
    const card = cardChange?.kind === 'none' || cardChange === undefined ? undefined : cardChange;
    return {
      sequence: sequence ?? this.nextTraceSequence++,
      eventId,
      eventType,
      ...(sessionGeneration === undefined ? {} : { sessionGeneration }),
      status,
      ...(reason === undefined ? {} : { reason }),
      ...(requestId === undefined ? {} : { requestId }),
      ...(card === undefined ? {} : { cardId: card.cardId, focusGeneration: card.focusGeneration }),
    };
  }

  snapshot(): Readonly<RendererState> | null {
    if (this.state === null) return null;
    return deepFreeze(RendererStateSchema.parse(this.state));
  }

  makeStep(
    status: ReplayStepStatus,
    trace: ReplayTraceEntry[],
    cardChange: ReplayCardChange,
    request?: ModelRequest,
  ): ReplayStep {
    return deepFreeze({
      status,
      projection: this.snapshot(),
      trace,
      cardChange,
      ...(request === undefined ? {} : { request }),
    });
  }

  cancelPendingForSource(sourceId: string): void {
    for (const [requestId, request] of this.pendingRequests) {
      if (request.sourceIds.includes(sourceId)) this.pendingRequests.delete(requestId);
    }
  }

  cancelPendingRequests(requests: readonly ModelRequest[]): void {
    const identities = new Set(
      requests.map(
        (request) => `${request.sessionId}:${request.sessionGeneration}:${request.requestId}`,
      ),
    );
    for (const [requestId, pending] of this.pendingRequests) {
      const identity = `${pending.sessionId}:${pending.sessionGeneration}:${requestId}`;
      if (identities.has(identity)) this.pendingRequests.delete(requestId);
    }
  }

  cancelPendingForRoute(inputRoute: InputRoute): void {
    for (const [requestId, request] of this.pendingRequests) {
      if (
        request.sourceIds.some((sourceId) => {
          const source = this.sources.get(sourceId);
          return source !== undefined && sourceInputRoute(source) === inputRoute;
        })
      ) {
        this.pendingRequests.delete(requestId);
      }
    }
  }

  retireRouteUtterances(inputRoute: InputRoute): void {
    // ASR rotation can overlap; only a route failure retires its task identities.
    for (const [key, progress] of this.utterances) {
      if (progress.inputRoute === inputRoute) {
        this.retiredUtterances.add(key);
        this.retiredTasks.add(
          taskKey(progress.inputRoute, progress.taskId, progress.taskRotationGeneration),
        );
      }
    }
    for (const source of this.sources.values()) {
      if (sourceInputRoute(source) === inputRoute) {
        const task = sourceTaskKey(source);
        if (task !== null) this.retiredTasks.add(task);
      }
    }
    if (inputRoute === 'microphone' && this.turn !== null) {
      for (const final of this.turn.finals) this.retiredUtterances.add(eventKey(final));
      for (const key of this.turn.segmentEndedUtterances) this.retiredUtterances.add(key);
      this.turn = null;
    }
  }

  retireAllUtterances(): void {
    for (const [key, progress] of this.utterances) {
      this.retiredUtterances.add(key);
      this.retiredTasks.add(
        taskKey(progress.inputRoute, progress.taskId, progress.taskRotationGeneration),
      );
    }
    for (const source of this.sources.values()) {
      const task = sourceTaskKey(source);
      if (task !== null) this.retiredTasks.add(task);
    }
    if (this.turn !== null) {
      for (const final of this.turn.finals) this.retiredUtterances.add(eventKey(final));
      for (const key of this.turn.segmentEndedUtterances) this.retiredUtterances.add(key);
    }
    this.turn = null;
  }

  isTaskRetired(event: {
    inputRoute: InputRoute;
    taskId: string;
    taskRotationGeneration: number;
  }): boolean {
    return this.retiredTasks.has(
      taskKey(event.inputRoute, event.taskId, event.taskRotationGeneration),
    );
  }

  invalidateFromError(error: LocalError): void {
    if (error.requestId !== undefined) this.pendingRequests.delete(error.requestId);
    if (error.sourceId !== undefined) {
      this.unavailableSources.add(error.sourceId);
      this.cancelPendingForSource(error.sourceId);
    }
    if (
      error.inputRoute !== undefined &&
      (error.code === 'input_unhealthy' || error.code === 'asr_interrupted')
    ) {
      this.unhealthyRoutes.add(error.inputRoute);
      this.cancelPendingForRoute(error.inputRoute);
      this.retireRouteUtterances(error.inputRoute);
    }
  }
}
