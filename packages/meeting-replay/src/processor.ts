import {
  CONTRACT_FORMAT_VERSION,
  LocalEventSchema,
  ModelRequestSchema,
  RendererCardSchema,
  RendererStateSchema,
  SourceSchema,
  toRendererCard,
  toRendererError,
  type LocalEvent,
  type ModelRequest,
  type RendererCard,
  type RendererState,
  type Source,
} from '@urgency/contracts';

type FinalEvent = Extract<LocalEvent, { type: 'asr.utterance.final' }>;
type SegmentEndedEvent = Extract<LocalEvent, { type: 'asr.segment.ended' }>;
export type ReplayStepStatus = 'applied' | 'ignored' | 'rejected';
export type ReplayTrigger = 'meeting-final' | 'user-turn-ended';

export type ReplayCardChange =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'published' | 'continued' | 'retained';
      readonly cardId: string;
      readonly focusGeneration: number;
    };

export type ReplayTraceEntry = {
  readonly sequence: number;
  readonly eventId: string;
  readonly eventType: string;
  readonly sessionGeneration?: number;
  readonly status: ReplayStepStatus;
  readonly reason?: string;
  readonly requestId?: string;
  readonly cardId?: string;
  readonly focusGeneration?: number;
};

export type ReplayStep = {
  readonly status: ReplayStepStatus;
  readonly projection: Readonly<RendererState> | null;
  readonly trace: readonly ReplayTraceEntry[];
  readonly cardChange: ReplayCardChange;
  /** A registered request is surfaced as metadata only; its result is a later event. */
  readonly request?: ModelRequest;
};

export type ReplayDecisionContext = {
  readonly trigger: ReplayTrigger;
  readonly finals: readonly FinalEvent[];
  readonly sources: readonly Source[];
  readonly projection: Readonly<RendererState>;
};

export type ReplayOpportunity =
  | { readonly kind: 'none' }
  | { readonly kind: 'request'; readonly request: ModelRequest; readonly requestEventId: string };

export type ReplayProcessorOptions = {
  /** Bind one final transcript to an immutable, verbatim A1 source object. */
  readonly bindFinalSource: (event: FinalEvent) => Source;
  /** Synthetic decision only; model outcomes must arrive later as LocalEvent values. */
  readonly decideOpportunity: (context: ReplayDecisionContext) => ReplayOpportunity;
};

export interface MeetingReplayProcessor {
  apply(input: unknown): ReplayStep;
  getProjection(): Readonly<RendererState> | null;
}

type ApplyResult = {
  status: ReplayStepStatus;
  reason?: string;
  cardChange?: ReplayCardChange;
  requestId?: string;
  request?: ModelRequest;
};

type TurnState = {
  readonly id: number;
  readonly finals: FinalEvent[];
  readonly sources: Source[];
};

type UtteranceProgress = { revision: number; final?: FinalEvent; source?: Source };

const NO_CARD_CHANGE: ReplayCardChange = Object.freeze({ kind: 'none' });
const SESSION_TERMINAL_CODES = new Set(['sessionEnded']);

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = asRecord(value);
  if (record !== null) {
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

function deepFreeze<T>(value: T): Readonly<T> {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function eventKey(event: {
  inputRoute: string;
  taskId: string;
  taskRotationGeneration: number;
  utteranceId: string;
}): string {
  return JSON.stringify([
    event.inputRoute,
    event.taskId,
    event.taskRotationGeneration,
    event.utteranceId,
  ]);
}

function sessionKey(event: { sessionId: string; sessionGeneration: number }): string {
  return JSON.stringify([event.sessionId, event.sessionGeneration]);
}

function isRouteHealthy(state: RendererState, inputRoute: 'microphone' | 'systemAudio'): boolean {
  const route = state.inputRoutes.find((candidate) => candidate.inputRoute === inputRoute);
  return (
    route !== undefined &&
    route.permissionStatus === 'granted' &&
    route.deviceStatus === 'available' &&
    route.connectionStatus === 'connected' &&
    (route.captureStatus === 'capturing' || route.captureStatus === 'silent') &&
    route.asrStatus === 'streaming'
  );
}

function hasInputFailure(state: RendererState): boolean {
  return state.inputRoutes.some(
    (route) =>
      route.permissionStatus === 'denied' ||
      route.deviceStatus === 'missing' ||
      route.connectionStatus === 'disconnected' ||
      route.captureStatus === 'overrun' ||
      route.captureStatus === 'fault' ||
      route.asrStatus === 'interrupted' ||
      route.asrStatus === 'failed',
  );
}

function getCurrentCard(state: RendererState): RendererCard | null {
  if (state.view.kind === 'response' || state.view.kind === 'continuation') return state.view.card;
  if (state.view.kind === 'error') return state.view.lastCard;
  return null;
}

function toCardView(card: RendererCard): RendererState['view'] {
  return card.continuations.length === 0
    ? { kind: 'response', card }
    : { kind: 'continuation', card };
}

function bindSourceMatchesFinal(source: Source, event: FinalEvent): boolean {
  if (
    source.sessionId !== event.sessionId ||
    source.sessionGeneration !== event.sessionGeneration
  ) {
    return false;
  }
  if (source.text !== event.text) return false;
  if (event.inputRoute === 'systemAudio') {
    return (
      source.sourceKind === 'meetingQuote' &&
      source.locator.kind === 'meetingTranscript' &&
      source.locator.inputRoute === event.inputRoute &&
      source.locator.taskId === event.taskId &&
      source.locator.taskRotationGeneration === event.taskRotationGeneration &&
      source.locator.utteranceId === event.utteranceId &&
      source.locator.startMs === event.startMs &&
      source.locator.endMs === event.endMs &&
      source.attribution.participantId === null
    );
  }
  return (
    source.sourceKind === 'userUtterance' &&
    source.locator.kind === 'userUtterance' &&
    source.locator.inputRoute === event.inputRoute &&
    source.locator.taskId === event.taskId &&
    source.locator.taskRotationGeneration === event.taskRotationGeneration &&
    source.locator.utteranceId === event.utteranceId &&
    source.locator.startMs === event.startMs &&
    source.locator.endMs === event.endMs
  );
}

class ReplayProcessor implements MeetingReplayProcessor {
  private state: RendererState | null = null;
  private readonly options: ReplayProcessorOptions;
  private readonly seenEventIds = new Map<string, string>();
  private readonly seenSessionIdentities = new Set<string>();
  private readonly latestSessionGenerationById = new Map<string, number>();
  private readonly seenRequests = new Map<string, string>();
  private readonly sources = new Map<string, Source>();
  private readonly pendingRequests = new Map<string, ModelRequest>();
  private readonly utterances = new Map<string, UtteranceProgress>();
  private readonly endedSegments = new Set<string>();
  private turn: TurnState | null = null;
  private nextTurnId = 1;
  private nextTraceSequence = 1;
  private latestFocusGeneration: number | null = null;

  constructor(options: ReplayProcessorOptions) {
    this.options = options;
  }

  getProjection(): Readonly<RendererState> | null {
    return this.snapshot();
  }

  apply(input: unknown): ReplayStep {
    const trace: ReplayTraceEntry[] = [];
    const metadata = asRecord(input);
    const parsed = LocalEventSchema.safeParse(input);
    if (!parsed.success) {
      if (this.state !== null && this.state.status !== 'ended' && this.state.status !== 'paused') {
        this.setPublicError('serviceUnavailable', 'none', this.state.updatedAt);
      }
      trace.push(
        this.traceEntry(
          'invalid-event',
          'invalid',
          typeof metadata?.sessionGeneration === 'number' &&
            Number.isSafeInteger(metadata.sessionGeneration) &&
            metadata.sessionGeneration >= 0
            ? metadata.sessionGeneration
            : undefined,
          'rejected',
          'invalidContract',
        ),
      );
      return this.makeStep('rejected', trace, NO_CARD_CHANGE);
    }

    const event = parsed.data;
    const signature = stableStringify(event);
    const previous = this.seenEventIds.get(event.eventId);
    if (previous !== undefined) {
      const samePayload = previous === signature;
      if (
        !samePayload &&
        this.state !== null &&
        this.state.status !== 'ended' &&
        this.state.status !== 'paused'
      ) {
        this.setPublicError('serviceUnavailable', 'none', event.occurredAt);
      }
      trace.push(
        this.traceEntry(
          event.eventId,
          event.type,
          event.sessionGeneration,
          samePayload ? 'ignored' : 'rejected',
          samePayload ? 'duplicateEvent' : 'duplicateEventConflict',
        ),
      );
      return this.makeStep(samePayload ? 'ignored' : 'rejected', trace, NO_CARD_CHANGE);
    }
    this.seenEventIds.set(event.eventId, signature);

    if (event.type === 'session.started') {
      const result = this.startSession(event);
      trace.push(
        this.traceEntry(
          event.eventId,
          event.type,
          event.sessionGeneration,
          result.status,
          result.reason,
        ),
      );
      return this.makeStep(
        result.status,
        trace,
        result.cardChange ?? NO_CARD_CHANGE,
        result.request,
      );
    }

    if (this.state === null) {
      const result: ApplyResult = { status: 'ignored', reason: 'noActiveSession' };
      trace.push(
        this.traceEntry(
          event.eventId,
          event.type,
          event.sessionGeneration,
          result.status,
          result.reason,
        ),
      );
      return this.makeStep(result.status, trace, NO_CARD_CHANGE);
    }
    if (event.sessionId !== this.state.sessionId) {
      const result: ApplyResult = { status: 'ignored', reason: 'staleSession' };
      trace.push(
        this.traceEntry(
          event.eventId,
          event.type,
          event.sessionGeneration,
          result.status,
          result.reason,
        ),
      );
      return this.makeStep(result.status, trace, NO_CARD_CHANGE);
    }
    if (event.sessionGeneration !== this.state.sessionGeneration) {
      const result: ApplyResult = { status: 'ignored', reason: 'staleSessionGeneration' };
      trace.push(
        this.traceEntry(
          event.eventId,
          event.type,
          event.sessionGeneration,
          result.status,
          result.reason,
        ),
      );
      return this.makeStep(result.status, trace, NO_CARD_CHANGE);
    }

    this.state.updatedAt = this.maxTimestamp(this.state.updatedAt, event.occurredAt);
    const result = this.handleEvent(event, trace);
    trace.push(
      this.traceEntry(
        event.eventId,
        event.type,
        event.sessionGeneration,
        result.status,
        result.reason,
        result.requestId,
        result.cardChange,
      ),
    );
    return this.makeStep(result.status, trace, result.cardChange ?? NO_CARD_CHANGE, result.request);
  }

  private startSession(event: Extract<LocalEvent, { type: 'session.started' }>): ApplyResult {
    const identityKey = sessionKey(event);
    const latestGeneration = this.latestSessionGenerationById.get(event.sessionId);
    if (latestGeneration !== undefined && event.sessionGeneration <= latestGeneration) {
      return {
        status: 'ignored',
        reason:
          event.sessionGeneration === latestGeneration ||
          this.seenSessionIdentities.has(identityKey)
            ? 'sessionAlreadyStarted'
            : 'staleSessionGeneration',
      };
    }
    if (this.state !== null) this.seenSessionIdentities.add(sessionKey(this.state));
    this.seenSessionIdentities.add(identityKey);
    this.latestSessionGenerationById.set(event.sessionId, event.sessionGeneration);
    this.pendingRequests.clear();
    this.seenRequests.clear();
    this.sources.clear();
    this.utterances.clear();
    this.endedSegments.clear();
    this.turn = null;
    this.latestFocusGeneration = null;
    this.state = {
      formatVersion: CONTRACT_FORMAT_VERSION,
      sessionId: event.sessionId,
      sessionGeneration: event.sessionGeneration,
      status: 'observing',
      inputRoutes: event.inputRoutes.map((route) => ({
        inputRoute: route.inputRoute,
        permissionStatus: route.permissionStatus,
        deviceStatus: route.deviceStatus,
        connectionStatus: route.connectionStatus,
        captureStatus: route.captureStatus,
        asrStatus: route.asrStatus,
        updatedAt: route.updatedAt,
      })),
      view: { kind: 'noCard' },
      history: [],
      updatedAt: event.occurredAt,
    };
    if (hasInputFailure(this.state)) {
      this.setPublicError('inputUnavailable', 'checkInput', event.occurredAt);
    }
    return { status: 'applied' };
  }

  private handleEvent(
    event: Exclude<LocalEvent, { type: 'session.started' }>,
    trace: ReplayTraceEntry[],
  ): ApplyResult {
    const state = this.state;
    if (state === null) return { status: 'ignored', reason: 'noActiveSession' };
    switch (event.type) {
      case 'session.resumed':
        if (this.state?.status !== 'paused')
          return { status: 'ignored', reason: 'sessionNotPaused' };
        this.state.status = 'observing';
        this.state.inputRoutes = event.inputRoutes.map((route) => ({
          inputRoute: route.inputRoute,
          permissionStatus: route.permissionStatus,
          deviceStatus: route.deviceStatus,
          connectionStatus: route.connectionStatus,
          captureStatus: route.captureStatus,
          asrStatus: route.asrStatus,
          updatedAt: route.updatedAt,
        }));
        this.restoreNormalView();
        if (hasInputFailure(this.state))
          this.setPublicError('inputUnavailable', 'checkInput', event.occurredAt);
        return { status: 'applied', cardChange: this.retainedCardChange() };
      case 'session.paused':
        if (state.status === 'ended') return { status: 'ignored', reason: 'terminalSession' };
        state.status = 'paused';
        this.pendingRequests.clear();
        this.turn = null;
        this.setPublicError('sessionPaused', 'resume', event.occurredAt);
        return { status: 'applied', cardChange: this.retainedCardChange() };
      case 'session.emergencyStopped':
      case 'session.ended':
        if (state.status === 'ended') return { status: 'ignored', reason: 'terminalSession' };
        state.status = 'ended';
        this.pendingRequests.clear();
        this.turn = null;
        this.setPublicError('sessionEnded', 'close', event.occurredAt);
        return { status: 'applied', cardChange: this.retainedCardChange() };
      case 'input.route.statusChanged':
        if (state.status === 'ended') return { status: 'ignored', reason: 'terminalSession' };
        state.inputRoutes = [
          ...state.inputRoutes.filter((route) => route.inputRoute !== event.route.inputRoute),
          {
            inputRoute: event.route.inputRoute,
            permissionStatus: event.route.permissionStatus,
            deviceStatus: event.route.deviceStatus,
            connectionStatus: event.route.connectionStatus,
            captureStatus: event.route.captureStatus,
            asrStatus: event.route.asrStatus,
            updatedAt: event.route.updatedAt,
          },
        ];
        if (hasInputFailure(state)) {
          if (state.status !== 'paused')
            this.setPublicError('inputUnavailable', 'checkInput', event.occurredAt);
          return { status: 'applied', cardChange: this.retainedCardChange() };
        }
        if (state.status !== 'paused') this.restoreNormalView();
        return { status: 'applied', cardChange: NO_CARD_CHANGE };
      case 'microphone.speechStarted':
        return this.beginTurn();
      case 'asr.utterance.partial':
        return this.applyPartial(event);
      case 'asr.utterance.final':
        return this.applyFinal(event, trace);
      case 'asr.segment.ended':
        return this.endSegment(event, trace);
      case 'generation.requested':
        return this.registerRequest(event.request);
      case 'generation.result':
        return this.applyResult(event.result);
      case 'error.reported':
        return this.applyError(event.error);
      default:
        return { status: 'rejected', reason: 'unsupportedEvent' };
    }
  }

  private beginTurn(): ApplyResult {
    const state = this.state;
    if (state === null) return { status: 'ignored', reason: 'noActiveSession' };
    if (state.status === 'ended' || state.status === 'paused') {
      return {
        status: 'ignored',
        reason: state.status === 'ended' ? 'terminalSession' : 'sessionPaused',
      };
    }
    if (state.status !== 'user-speaking') {
      this.turn = { id: this.nextTurnId++, finals: [], sources: [] };
    }
    this.pendingRequests.clear();
    state.status = 'user-speaking';
    this.restoreNormalView();
    return { status: 'applied', cardChange: this.retainedCardChange() };
  }

  private applyPartial(event: Extract<LocalEvent, { type: 'asr.utterance.partial' }>): ApplyResult {
    const state = this.state;
    if (state === null) return { status: 'ignored', reason: 'noActiveSession' };
    if (state.status === 'ended' || state.status === 'paused') {
      return {
        status: 'ignored',
        reason: state.status === 'ended' ? 'terminalSession' : 'sessionPaused',
      };
    }
    const key = eventKey(event);
    const current = this.utterances.get(key);
    if (
      current?.final !== undefined ||
      (current !== undefined && event.revision <= current.revision)
    ) {
      return { status: 'ignored', reason: 'staleUtteranceRevision' };
    }
    this.utterances.set(key, { revision: event.revision });
    if (event.inputRoute === 'microphone') return this.beginTurn();
    return { status: 'applied' };
  }

  private applyFinal(event: FinalEvent, trace: ReplayTraceEntry[]): ApplyResult {
    const state = this.state;
    if (state === null) return { status: 'ignored', reason: 'noActiveSession' };
    if (state.status === 'ended' || state.status === 'paused') {
      return {
        status: 'ignored',
        reason: state.status === 'ended' ? 'terminalSession' : 'sessionPaused',
      };
    }
    const key = eventKey(event);
    const current = this.utterances.get(key);
    if (
      current?.final !== undefined ||
      (current !== undefined && event.revision < current.revision)
    ) {
      return { status: 'ignored', reason: 'staleUtteranceRevision' };
    }

    let source: Source;
    try {
      const parsedSource = SourceSchema.parse(this.options.bindFinalSource(event));
      if (!bindSourceMatchesFinal(parsedSource, event)) {
        return this.rejectCurrentEvent('sourceBindingMismatch');
      }
      const existing = this.sources.get(parsedSource.sourceId);
      if (existing !== undefined && stableStringify(existing) !== stableStringify(parsedSource)) {
        return this.rejectCurrentEvent('sourceIdConflict');
      }
      source = parsedSource;
      this.sources.set(source.sourceId, source);
    } catch {
      return this.rejectCurrentEvent('sourceBindingInvalid');
    }

    this.utterances.set(key, { revision: event.revision, final: event, source });
    if (event.inputRoute === 'microphone') {
      if (this.turn === null) this.turn = { id: this.nextTurnId++, finals: [], sources: [] };
      state.status = 'user-speaking';
      this.pendingRequests.clear();
      this.turn.finals.push(event);
      this.turn.sources.push(source);
      if (this.endedSegments.has(key) && isRouteHealthy(state, 'microphone')) {
        return this.completeTurn(trace);
      }
      return { status: 'applied', cardChange: this.retainedCardChange() };
    }

    if (state.status !== 'observing' || !isRouteHealthy(state, 'systemAudio')) {
      return {
        status: 'applied',
        reason: 'finalStoredWithoutOpportunity',
        cardChange: this.retainedCardChange(),
      };
    }
    return this.evaluateOpportunity('meeting-final', [event], [source], event, trace);
  }

  private endSegment(event: SegmentEndedEvent, trace: ReplayTraceEntry[]): ApplyResult {
    if (event.inputRoute !== 'microphone') return { status: 'applied' };
    const key = eventKey(event);
    this.endedSegments.add(key);
    const progress = this.utterances.get(key);
    if (progress?.final === undefined)
      return { status: 'applied', reason: 'boundaryWaitingForFinal' };
    if (this.state?.status !== 'user-speaking' || this.turn === null) {
      return { status: 'ignored', reason: 'noActiveSpeechTurn' };
    }
    if (!isRouteHealthy(this.state, 'microphone')) {
      return { status: 'ignored', reason: 'inputUnhealthy', cardChange: this.retainedCardChange() };
    }
    return this.completeTurn(trace);
  }

  private completeTurn(trace: ReplayTraceEntry[]): ApplyResult {
    if (
      this.state?.status !== 'user-speaking' ||
      this.turn === null ||
      this.turn.finals.length === 0
    ) {
      return { status: 'ignored', reason: 'incompleteSpeechTurn' };
    }
    if (!isRouteHealthy(this.state, 'microphone')) {
      return { status: 'ignored', reason: 'inputUnhealthy', cardChange: this.retainedCardChange() };
    }
    const turn = this.turn;
    this.turn = null;
    this.state.status = 'observing';
    this.restoreNormalView();
    return this.evaluateOpportunity(
      'user-turn-ended',
      turn.finals,
      turn.sources,
      turn.finals.at(-1)!,
      trace,
    );
  }

  private evaluateOpportunity(
    trigger: ReplayTrigger,
    finals: readonly FinalEvent[],
    sources: readonly Source[],
    sourceEvent: FinalEvent,
    trace: ReplayTraceEntry[],
  ): ApplyResult {
    if (this.state === null) return { status: 'rejected', reason: 'noActiveSession' };
    let decision: ReplayOpportunity;
    try {
      decision = this.options.decideOpportunity({
        trigger,
        finals: deepFreeze([...finals]),
        sources: deepFreeze([...sources]),
        projection: this.snapshot()!,
      });
    } catch {
      return this.rejectCurrentEvent('opportunityDecisionFailed');
    }
    if (decision.kind === 'none')
      return { status: 'applied', cardChange: this.retainedCardChange() };
    const request = ModelRequestSchema.safeParse(decision.request);
    if (!request.success) return this.rejectCurrentEvent('requestPlanInvalid');
    if (trigger === 'meeting-final' && request.data.requestKind !== 'newFocus') {
      return this.rejectCurrentEvent('meetingFinalRequiresNewFocus');
    }
    if (trigger === 'user-turn-ended' && request.data.requestKind !== 'continuation') {
      return this.rejectCurrentEvent('userTurnRequiresContinuation');
    }
    if (Date.parse(request.data.createdAt) < Date.parse(sourceEvent.occurredAt)) {
      return this.rejectCurrentEvent('requestPrecedesTrigger');
    }
    const requestEvent = LocalEventSchema.safeParse({
      formatVersion: CONTRACT_FORMAT_VERSION,
      sessionId: request.data.sessionId,
      sessionGeneration: request.data.sessionGeneration,
      eventId: decision.requestEventId,
      occurredAt: request.data.createdAt,
      type: 'generation.requested',
      request: request.data,
    });
    if (!requestEvent.success) return this.rejectCurrentEvent('requestEventInvalid');

    const signature = stableStringify(requestEvent.data);
    const previous = this.seenEventIds.get(requestEvent.data.eventId);
    if (previous !== undefined) {
      const samePayload = previous === signature;
      trace.push(
        this.traceEntry(
          requestEvent.data.eventId,
          requestEvent.data.type,
          requestEvent.data.sessionGeneration,
          samePayload ? 'ignored' : 'rejected',
          samePayload ? 'duplicateEvent' : 'duplicateEventConflict',
          request.data.requestId,
        ),
      );
      if (!samePayload) this.setPublicError('serviceUnavailable', 'none', sourceEvent.occurredAt);
      return {
        status: samePayload ? 'applied' : 'rejected',
        reason: samePayload ? 'duplicateRequestEvent' : 'duplicateRequestEventConflict',
      };
    }
    this.seenEventIds.set(requestEvent.data.eventId, signature);
    const registered = this.registerRequest(request.data);
    trace.push(
      this.traceEntry(
        requestEvent.data.eventId,
        requestEvent.data.type,
        requestEvent.data.sessionGeneration,
        registered.status,
        registered.reason,
        request.data.requestId,
        registered.cardChange,
      ),
    );
    return {
      status: registered.status === 'ignored' ? 'rejected' : registered.status,
      ...(registered.reason === undefined ? {} : { reason: registered.reason }),
      ...(registered.status === 'applied' ? { requestId: request.data.requestId } : {}),
      cardChange: registered.cardChange ?? NO_CARD_CHANGE,
      ...(registered.request === undefined ? {} : { request: registered.request }),
    };
  }

  private registerRequest(request: ModelRequest): ApplyResult {
    if (this.state === null || this.state.status !== 'observing' || this.turn !== null) {
      return { status: 'ignored', reason: 'sessionNotObserving' };
    }
    if (
      request.sessionId !== this.state.sessionId ||
      request.sessionGeneration !== this.state.sessionGeneration
    ) {
      return { status: 'ignored', reason: 'staleRequestSession' };
    }
    if (request.sourceIds.some((sourceId) => !this.sources.has(sourceId))) {
      return this.rejectCurrentEvent('requestSourceUnavailable');
    }
    const requestSignature = stableStringify(request);
    const priorRequest = this.seenRequests.get(request.requestId);
    if (priorRequest !== undefined) {
      const same = priorRequest === requestSignature;
      return {
        status: same ? 'ignored' : 'rejected',
        reason: same ? 'duplicateRequestId' : 'requestIdConflict',
      };
    }
    const current = getCurrentCard(this.state);
    if (request.requestKind === 'newFocus') {
      const focusGeneration = this.latestFocusGeneration ?? current?.focusGeneration ?? -1;
      if (request.focusGeneration <= focusGeneration || request.cardId === current?.cardId) {
        return { status: 'ignored', reason: 'staleFocusGeneration' };
      }
      for (const [requestId, pending] of this.pendingRequests) {
        if (pending.requestKind === 'newFocus' || pending.requestKind === 'continuation') {
          this.pendingRequests.delete(requestId);
        }
      }
      this.latestFocusGeneration = request.focusGeneration;
    } else {
      if (
        current === null ||
        current.cardId !== request.cardId ||
        current.focusGeneration !== request.focusGeneration
      ) {
        return { status: 'ignored', reason: 'staleContinuationFocus' };
      }
      for (const [requestId, pending] of this.pendingRequests) {
        if (pending.requestKind === 'continuation' && pending.cardId === request.cardId) {
          this.pendingRequests.delete(requestId);
        }
      }
    }
    this.seenRequests.set(request.requestId, requestSignature);
    this.pendingRequests.set(request.requestId, request);
    return { status: 'applied', requestId: request.requestId, request };
  }

  private applyResult(
    result: Extract<LocalEvent, { type: 'generation.result' }>['result'],
  ): ApplyResult {
    const pending = this.pendingRequests.get(result.request.requestId);
    if (pending === undefined || stableStringify(pending) !== stableStringify(result.request)) {
      return { status: 'ignored', reason: 'staleRequestResult' };
    }
    if (this.state?.status !== 'observing' || this.turn !== null) {
      this.pendingRequests.delete(result.request.requestId);
      return { status: 'ignored', reason: 'sessionNotObserving' };
    }
    this.pendingRequests.delete(result.request.requestId);
    const current = getCurrentCard(this.state);
    if (result.outcome.kind === 'failed') {
      const publicError = toRendererError(result.outcome.error);
      if (publicError.code === 'sessionPaused' || SESSION_TERMINAL_CODES.has(publicError.code)) {
        return this.rejectCurrentEvent('requestReturnedLifecycleError');
      }
      this.state.view = { kind: 'error', error: publicError, lastCard: current };
      return { status: 'applied', reason: 'requestFailed', cardChange: this.retainedCardChange() };
    }
    if (result.outcome.kind === 'noSupplement') {
      this.restoreNormalView();
      return {
        status: 'applied',
        reason: result.outcome.reason,
        cardChange: this.retainedCardChange(),
      };
    }
    if (result.outcome.kind === 'newFocus') {
      if (
        pending.requestKind !== 'newFocus' ||
        result.outcome.card.focusGeneration <= (current?.focusGeneration ?? -1)
      ) {
        return { status: 'ignored', reason: 'staleFocusResult' };
      }
      if (current !== null) {
        this.state.history = [
          ...this.state.history,
          RendererCardSchema.parse({ ...current, status: 'historical' }),
        ];
      }
      const card = toRendererCard(result.outcome.card);
      this.state.view = { kind: 'response', card };
      this.latestFocusGeneration = card.focusGeneration;
      for (const [requestId, other] of this.pendingRequests) {
        if (other.requestKind === 'newFocus' && other.focusGeneration <= card.focusGeneration) {
          this.pendingRequests.delete(requestId);
        }
      }
      return {
        status: 'applied',
        cardChange: {
          kind: 'published',
          cardId: card.cardId,
          focusGeneration: card.focusGeneration,
        },
      };
    }
    if (
      pending.requestKind !== 'continuation' ||
      current === null ||
      current.cardId !== pending.cardId ||
      current.focusGeneration !== pending.focusGeneration
    ) {
      return { status: 'ignored', reason: 'staleContinuationResult' };
    }
    if (Date.parse(result.completedAt) < Date.parse(current.updatedAt)) {
      return {
        status: 'ignored',
        reason: 'continuationPredatesCurrentCard',
        cardChange: this.retainedCardChange(),
      };
    }
    const expiry = current.expiresAt === null ? null : Date.parse(current.expiresAt);
    const completedAt = Date.parse(result.completedAt);
    if (expiry !== null && expiry < completedAt) {
      this.restoreNormalView();
      return {
        status: 'ignored',
        reason: 'currentCardExpired',
        cardChange: this.retainedCardChange(),
      };
    }
    const updated = RendererCardSchema.parse({
      ...current,
      continuations: [...current.continuations, result.outcome.continuation],
      updatedAt: result.completedAt,
    });
    this.state.view = { kind: 'continuation', card: updated };
    return {
      status: 'applied',
      cardChange: {
        kind: 'continued',
        cardId: updated.cardId,
        focusGeneration: updated.focusGeneration,
      },
    };
  }

  private applyError(error: Extract<LocalEvent, { type: 'error.reported' }>['error']): ApplyResult {
    if (this.state?.status === 'ended') return { status: 'ignored', reason: 'terminalSession' };
    const publicError = toRendererError(error);
    if (this.state?.status === 'paused' && publicError.code !== 'sessionEnded') {
      return { status: 'ignored', reason: 'sessionPaused' };
    }
    const card = getCurrentCard(this.state!);
    if (publicError.code === 'sessionPaused') {
      this.state!.status = 'paused';
      this.pendingRequests.clear();
      this.turn = null;
    } else if (publicError.code === 'sessionEnded') {
      this.state!.status = 'ended';
      this.pendingRequests.clear();
      this.turn = null;
    }
    this.state!.view = { kind: 'error', error: publicError, lastCard: card };
    return { status: 'applied', cardChange: this.retainedCardChange() };
  }

  private rejectCurrentEvent(reason: string): ApplyResult {
    if (this.state !== null && this.state.status !== 'ended' && this.state.status !== 'paused') {
      this.setPublicError('serviceUnavailable', 'none', this.state.updatedAt);
    }
    return { status: 'rejected', reason, cardChange: this.retainedCardChange() };
  }

  private setPublicError(
    code: 'inputUnavailable' | 'serviceUnavailable' | 'sessionPaused' | 'sessionEnded',
    recoveryAction: 'checkInput' | 'retry' | 'resume' | 'close' | 'none',
    occurredAt: string,
  ): void {
    if (this.state === null) return;
    const lastCard = getCurrentCard(this.state);
    this.state.view = { kind: 'error', error: { code, recoveryAction, occurredAt }, lastCard };
  }

  private restoreNormalView(): void {
    if (this.state === null || this.state.status === 'paused' || this.state.status === 'ended')
      return;
    const card = getCurrentCard(this.state);
    this.state.view = card === null ? { kind: 'noCard' } : toCardView(card);
  }

  private retainedCardChange(): ReplayCardChange {
    const card = this.state === null ? null : getCurrentCard(this.state);
    return card === null
      ? NO_CARD_CHANGE
      : { kind: 'retained', cardId: card.cardId, focusGeneration: card.focusGeneration };
  }

  private maxTimestamp(left: string, right: string): string {
    return Date.parse(left) >= Date.parse(right) ? left : right;
  }

  private traceEntry(
    eventId: string,
    eventType: string,
    sessionGeneration: number | undefined,
    status: ReplayStepStatus,
    reason?: string,
    requestId?: string,
    cardChange?: ReplayCardChange,
  ): ReplayTraceEntry {
    const card = cardChange?.kind === 'none' || cardChange === undefined ? undefined : cardChange;
    return {
      sequence: this.nextTraceSequence++,
      eventId,
      eventType,
      ...(sessionGeneration === undefined ? {} : { sessionGeneration }),
      status,
      ...(reason === undefined ? {} : { reason }),
      ...(requestId === undefined ? {} : { requestId }),
      ...(card === undefined ? {} : { cardId: card.cardId, focusGeneration: card.focusGeneration }),
    };
  }

  private snapshot(): Readonly<RendererState> | null {
    if (this.state === null) return null;
    return deepFreeze(RendererStateSchema.parse(this.state));
  }

  private makeStep(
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
}

export function createReplayProcessor(options: ReplayProcessorOptions): MeetingReplayProcessor {
  return new ReplayProcessor(options);
}
