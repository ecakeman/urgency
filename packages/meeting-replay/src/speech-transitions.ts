import {
  CONTRACT_FORMAT_VERSION,
  LocalEventSchema,
  ModelRequestSchema,
  SourceSchema,
  type LocalEvent,
  type Source,
} from '@urgency/contracts';
import { deepFreeze, eventIdentityKey, eventKey, stableStringify } from './helpers.js';
import { RequestTransitions } from './request-transitions.js';
import { ReplayRuntime } from './runtime.js';
import type {
  ApplyResult,
  ReplayOpportunity,
  ReplayTraceEntry,
  ReplayTrigger,
  TurnState,
} from './types.js';
import { NO_CARD_CHANGE } from './types.js';

type FinalEvent = Extract<LocalEvent, { type: 'asr.utterance.final' }>;
type SpeechIdentity = {
  inputRoute: 'microphone';
  taskId: string;
  taskRotationGeneration: number;
  utteranceId: string;
};
type SegmentEndedEvent = Extract<LocalEvent, { type: 'asr.segment.ended' }>;
type StableTurnSentence = { final: FinalEvent; source: Source };

function stableTurnSentencesInSpeechOrder(turn: TurnState): StableTurnSentence[] {
  const sentenceByUtterance = new Map<string, StableTurnSentence>();
  const startOrder = new Map([...turn.startedUtterances].map((key, index) => [key, index]));
  turn.finals.forEach((final, index) => {
    const source = turn.sources[index];
    if (source !== undefined) sentenceByUtterance.set(eventKey(final), { final, source });
  });
  // Final delivery may be out of order; session-monotonic offsets recover speech order.
  return [...sentenceByUtterance.entries()]
    .sort(
      ([leftKey, left], [rightKey, right]) =>
        left.final.startMs - right.final.startMs ||
        (startOrder.get(leftKey) ?? Number.MAX_SAFE_INTEGER) -
          (startOrder.get(rightKey) ?? Number.MAX_SAFE_INTEGER),
    )
    .map(([, sentence]) => sentence);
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

export class SpeechTransitions {
  constructor(
    private readonly runtime: ReplayRuntime,
    private readonly requests: RequestTransitions,
  ) {}

  beginTurn(event: SpeechIdentity): ApplyResult {
    const state = this.runtime.state;
    if (state === null) return { status: 'ignored', reason: 'noActiveSession' };
    if (state.status === 'ended' || state.status === 'paused') {
      return {
        status: 'ignored',
        reason: state.status === 'ended' ? 'terminalSession' : 'sessionPaused',
      };
    }
    const key = eventKey(event);
    if (this.runtime.retiredUtterances.has(key) || this.runtime.isTaskRetired(event)) {
      return { status: 'ignored', reason: 'retiredUtterance' };
    }
    if (!this.runtime.isCurrentRouteHealthy(state, 'microphone')) {
      return { status: 'ignored', reason: 'inputUnhealthy' };
    }
    if (state.status !== 'user-speaking' || this.runtime.turn === null) {
      this.runtime.turn = {
        finals: [],
        sources: [],
        startedUtterances: new Set(),
        segmentEndedUtterances: new Set(),
      };
    }
    this.runtime.turn.startedUtterances.add(key);
    const current = this.runtime.utterances.get(key);
    if (current === undefined) {
      this.runtime.utterances.set(key, {
        revision: 0,
        inputRoute: event.inputRoute,
        taskId: event.taskId,
        taskRotationGeneration: event.taskRotationGeneration,
        utteranceId: event.utteranceId,
      });
    }
    this.runtime.pendingRequests.clear();
    state.status = 'user-speaking';
    this.runtime.restoreNormalView();
    return { status: 'applied', cardChange: this.runtime.retainedCardChange() };
  }

  applyPartial(event: Extract<LocalEvent, { type: 'asr.utterance.partial' }>): ApplyResult {
    const state = this.runtime.state;
    if (state === null) return { status: 'ignored', reason: 'noActiveSession' };
    if (state.status === 'ended' || state.status === 'paused') {
      return {
        status: 'ignored',
        reason: state.status === 'ended' ? 'terminalSession' : 'sessionPaused',
      };
    }
    const key = eventKey(event);
    if (this.runtime.retiredUtterances.has(key) || this.runtime.isTaskRetired(event)) {
      return { status: 'ignored', reason: 'retiredUtterance' };
    }
    const current = this.runtime.utterances.get(key);
    if (
      current?.final !== undefined ||
      (current !== undefined && event.revision <= current.revision)
    ) {
      return { status: 'ignored', reason: 'staleUtteranceRevision' };
    }
    this.runtime.utterances.set(key, {
      revision: event.revision,
      inputRoute: event.inputRoute,
      taskId: event.taskId,
      taskRotationGeneration: event.taskRotationGeneration,
      utteranceId: event.utteranceId,
    });
    if (event.inputRoute === 'microphone') {
      return this.beginTurn({
        inputRoute: event.inputRoute,
        taskId: event.taskId,
        taskRotationGeneration: event.taskRotationGeneration,
        utteranceId: event.utteranceId,
      });
    }
    return { status: 'applied' };
  }

  applyFinal(event: FinalEvent, trace: ReplayTraceEntry[]): ApplyResult {
    const state = this.runtime.state;
    if (state === null) return { status: 'ignored', reason: 'noActiveSession' };
    if (state.status === 'ended' || state.status === 'paused') {
      return {
        status: 'ignored',
        reason: state.status === 'ended' ? 'terminalSession' : 'sessionPaused',
      };
    }
    const key = eventKey(event);
    if (this.runtime.retiredUtterances.has(key) || this.runtime.isTaskRetired(event)) {
      return { status: 'ignored', reason: 'retiredUtterance' };
    }
    const current = this.runtime.utterances.get(key);
    if (
      current?.final !== undefined ||
      (current !== undefined && event.revision < current.revision)
    ) {
      return { status: 'ignored', reason: 'staleUtteranceRevision' };
    }
    if (!this.runtime.isCurrentRouteHealthy(state, event.inputRoute)) {
      this.runtime.utterances.set(key, {
        revision: event.revision,
        inputRoute: event.inputRoute,
        taskId: event.taskId,
        taskRotationGeneration: event.taskRotationGeneration,
        utteranceId: event.utteranceId,
        final: event,
      });
      this.runtime.retiredUtterances.add(key);
      if (event.inputRoute === 'microphone') {
        state.status = 'user-speaking';
        this.runtime.cancelPendingForRoute('microphone');
        this.runtime.retireRouteUtterances('microphone');
      }
      return {
        status: 'applied',
        reason: 'finalInputUnhealthy',
        cardChange: this.runtime.retainedCardChange(),
      };
    }

    let source: Source;
    try {
      const parsedSource = SourceSchema.parse(this.runtime.options.bindFinalSource(event));
      if (!bindSourceMatchesFinal(parsedSource, event)) {
        return this.runtime.rejectCurrentEvent('sourceBindingMismatch');
      }
      const existing = this.runtime.sources.get(parsedSource.sourceId);
      if (existing !== undefined && stableStringify(existing) !== stableStringify(parsedSource)) {
        return this.runtime.rejectCurrentEvent('sourceIdConflict');
      }
      source = parsedSource;
      this.runtime.sources.set(source.sourceId, source);
    } catch {
      return this.runtime.rejectCurrentEvent('sourceBindingInvalid');
    }

    this.runtime.utterances.set(key, {
      revision: event.revision,
      inputRoute: event.inputRoute,
      taskId: event.taskId,
      taskRotationGeneration: event.taskRotationGeneration,
      utteranceId: event.utteranceId,
      final: event,
    });
    if (event.inputRoute === 'microphone') {
      const turn = this.runtime.turn ?? {
        finals: [],
        sources: [],
        startedUtterances: new Set<string>(),
        segmentEndedUtterances: new Set<string>(),
      };
      this.runtime.turn = turn;
      turn.startedUtterances.add(key);
      state.status = 'user-speaking';
      this.runtime.pendingRequests.clear();
      turn.finals.push(event);
      turn.sources.push(source);
      const latestUtterance = [...turn.startedUtterances].at(-1);
      const everyUtteranceIsStable = [...turn.startedUtterances].every(
        (utteranceKey) => this.runtime.utterances.get(utteranceKey)?.final !== undefined,
      );
      if (
        latestUtterance !== undefined &&
        turn.segmentEndedUtterances.has(latestUtterance) &&
        everyUtteranceIsStable &&
        this.runtime.isCurrentRouteHealthy(state, 'microphone')
      ) {
        return this.completeTurn(trace);
      }
      return { status: 'applied', cardChange: this.runtime.retainedCardChange() };
    }

    if (state.status !== 'observing' || !this.runtime.isCurrentRouteHealthy(state, 'systemAudio')) {
      return {
        status: 'applied',
        reason: 'finalStoredWithoutOpportunity',
        cardChange: this.runtime.retainedCardChange(),
      };
    }
    return this.evaluateOpportunity('meeting-final', [event], [source], event, trace);
  }

  endSegment(event: SegmentEndedEvent, trace: ReplayTraceEntry[]): ApplyResult {
    if (event.inputRoute !== 'microphone') {
      return { status: 'ignored', reason: 'boundaryNotMicrophone' };
    }
    const key = eventKey(event);
    if (this.runtime.retiredUtterances.has(key) || this.runtime.isTaskRetired(event)) {
      return { status: 'ignored', reason: 'retiredUtteranceBoundary' };
    }
    if (this.runtime.state?.status !== 'user-speaking' || this.runtime.turn === null) {
      this.runtime.retiredUtterances.add(key);
      return { status: 'ignored', reason: 'noActiveSpeechTurn' };
    }
    const latestUtterance = [...this.runtime.turn.startedUtterances].at(-1);
    if (latestUtterance !== key) {
      return { status: 'ignored', reason: 'supersededUtteranceBoundary' };
    }
    if (!this.runtime.isCurrentRouteHealthy(this.runtime.state, 'microphone')) {
      this.runtime.retireRouteUtterances('microphone');
      this.runtime.retiredUtterances.add(key);
      return {
        status: 'ignored',
        reason: 'inputUnhealthy',
        cardChange: this.runtime.retainedCardChange(),
      };
    }
    this.runtime.turn.segmentEndedUtterances.add(key);
    const progress = this.runtime.utterances.get(key);
    if (progress?.final === undefined)
      return { status: 'applied', reason: 'boundaryWaitingForFinal' };
    return this.completeTurn(trace);
  }

  private completeTurn(trace: ReplayTraceEntry[]): ApplyResult {
    if (
      this.runtime.state?.status !== 'user-speaking' ||
      this.runtime.turn === null ||
      this.runtime.turn.finals.length === 0
    ) {
      return { status: 'ignored', reason: 'incompleteSpeechTurn' };
    }
    if (!this.runtime.isCurrentRouteHealthy(this.runtime.state, 'microphone')) {
      return {
        status: 'ignored',
        reason: 'inputUnhealthy',
        cardChange: this.runtime.retainedCardChange(),
      };
    }
    const turn = this.runtime.turn;
    const latestUtterance = [...turn.startedUtterances].at(-1);
    const orderedSentences = stableTurnSentencesInSpeechOrder(turn);
    if (
      latestUtterance === undefined ||
      !turn.segmentEndedUtterances.has(latestUtterance) ||
      orderedSentences.length !== turn.startedUtterances.size
    ) {
      return { status: 'ignored', reason: 'incompleteSpeechTurn' };
    }
    this.runtime.turn = null;
    for (const { final } of orderedSentences) {
      this.runtime.retiredUtterances.add(eventKey(final));
    }
    for (const key of turn.startedUtterances) this.runtime.retiredUtterances.add(key);
    for (const key of turn.segmentEndedUtterances) this.runtime.retiredUtterances.add(key);
    this.runtime.state.status = 'observing';
    this.runtime.restoreNormalView();
    const latestObservedFinal = orderedSentences.reduce(
      (latest, sentence) =>
        Date.parse(sentence.final.occurredAt) > Date.parse(latest.occurredAt)
          ? sentence.final
          : latest,
      orderedSentences[0]!.final,
    );
    return this.evaluateOpportunity(
      'user-turn-ended',
      orderedSentences.map(({ final }) => final),
      orderedSentences.map(({ source }) => source),
      latestObservedFinal,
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
    if (this.runtime.state === null) return { status: 'rejected', reason: 'noActiveSession' };
    let decision: ReplayOpportunity;
    try {
      decision = this.runtime.options.decideOpportunity({
        trigger,
        finals: deepFreeze([...finals]),
        sources: deepFreeze([...sources]),
        projection: this.runtime.snapshot()!,
      });
    } catch {
      return this.runtime.rejectCurrentEvent('opportunityDecisionFailed');
    }
    if (decision.kind === 'none')
      return { status: 'applied', cardChange: this.runtime.retainedCardChange() };
    const request = ModelRequestSchema.safeParse(decision.request);
    if (!request.success) return this.runtime.rejectCurrentEvent('requestPlanInvalid');
    if (trigger === 'meeting-final' && request.data.requestKind !== 'newFocus') {
      return this.runtime.rejectCurrentEvent('meetingFinalRequiresNewFocus');
    }
    if (trigger === 'user-turn-ended' && request.data.requestKind !== 'continuation') {
      return this.runtime.rejectCurrentEvent('userTurnRequiresContinuation');
    }
    if (Date.parse(request.data.createdAt) < Date.parse(sourceEvent.occurredAt)) {
      return this.runtime.rejectCurrentEvent('requestPrecedesTrigger');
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
    if (!requestEvent.success) return this.runtime.rejectCurrentEvent('requestEventInvalid');

    const signature = stableStringify(requestEvent.data);
    const requestEventIdentityKey = eventIdentityKey(requestEvent.data);
    const previous = this.runtime.seenEventIds.get(requestEventIdentityKey);
    if (previous !== undefined) {
      const samePayload = previous === signature;
      trace.push(
        this.runtime.traceEntry(
          requestEvent.data.eventId,
          requestEvent.data.type,
          requestEvent.data.sessionGeneration,
          samePayload ? 'ignored' : 'rejected',
          samePayload ? 'duplicateEvent' : 'duplicateEventConflict',
          request.data.requestId,
        ),
      );
      if (!samePayload)
        this.runtime.setPublicError('serviceUnavailable', 'none', sourceEvent.occurredAt);
      return {
        status: samePayload ? 'applied' : 'rejected',
        reason: samePayload ? 'duplicateRequestEvent' : 'duplicateRequestEventConflict',
      };
    }
    this.runtime.seenEventIds.set(requestEventIdentityKey, signature);
    const registered = this.requests.registerRequest(request.data);
    trace.push(
      this.runtime.traceEntry(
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
}
