import type { LocalEvent, ModelRequest, Source } from '@urgency/contracts';

type FinalEvent = Extract<LocalEvent, { type: 'asr.utterance.final' }>;

type Trigger = 'meeting-final' | 'user-turn-ended';

export type DecisionFixture =
  | { trigger: Trigger; kind: 'none' }
  | {
      trigger: Trigger;
      kind: 'request';
      requestEventId: string;
      request: ModelRequest;
    };

export type ReplayScenarioInput = {
  events: readonly LocalEvent[];
  decisions: readonly DecisionFixture[];
};

const formatVersion = 1 as const;
const sessionId = (name: string): string => `fixture-${name}`;
const at = (second: number): string => `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z`;

function envelope(id: string, eventId: string, second: number, generation = 1) {
  return {
    formatVersion,
    sessionId: id,
    sessionGeneration: generation,
    eventId,
    occurredAt: at(second),
  };
}

function route(id: string, inputRoute: 'microphone' | 'systemAudio', generation = 1) {
  return {
    formatVersion,
    sessionId: id,
    sessionGeneration: generation,
    inputRoute,
    permissionStatus: 'granted',
    deviceStatus: 'available',
    connectionStatus: 'connected',
    captureStatus: 'capturing',
    asrStatus: 'streaming',
    updatedAt: at(0),
  } as const;
}

function sessionStart(name: string, generation = 1, eventId = `${name}-start`): LocalEvent {
  const id = sessionId(name);
  return {
    ...envelope(id, eventId, 0, generation),
    type: 'session.started',
    inputRoutes: [route(id, 'microphone', generation), route(id, 'systemAudio', generation)],
  };
}

function finalEvent(
  name: string,
  eventId: string,
  second: number,
  inputRoute: 'microphone' | 'systemAudio',
  utteranceId: string,
  text: string,
  startMs: number,
  endMs: number,
  revision = 1,
  generation = 1,
): FinalEvent {
  return {
    ...envelope(sessionId(name), eventId, second, generation),
    type: 'asr.utterance.final',
    inputRoute,
    taskId: `${inputRoute}-task-${generation}`,
    taskRotationGeneration: 0,
    utteranceId,
    revision,
    text,
    startMs,
    endMs,
  };
}

function partialEvent(
  name: string,
  eventId: string,
  second: number,
  utteranceId: string,
  revision: number,
  text: string,
): LocalEvent {
  return {
    ...envelope(sessionId(name), eventId, second),
    type: 'asr.utterance.partial',
    inputRoute: 'microphone',
    taskId: 'microphone-task-1',
    taskRotationGeneration: 0,
    utteranceId,
    revision,
    text,
  };
}

function speechStartedEvent(
  name: string,
  eventId: string,
  second: number,
  utteranceId: string,
): LocalEvent {
  return {
    ...envelope(sessionId(name), eventId, second),
    type: 'microphone.speechStarted',
    inputRoute: 'microphone',
    taskId: 'microphone-task-1',
    taskRotationGeneration: 0,
    utteranceId,
  };
}

function segmentEndedEvent(
  name: string,
  eventId: string,
  second: number,
  utteranceId: string,
): LocalEvent {
  return {
    ...envelope(sessionId(name), eventId, second),
    type: 'asr.segment.ended',
    inputRoute: 'microphone',
    taskId: 'microphone-task-1',
    taskRotationGeneration: 0,
    utteranceId,
  };
}

function routeChangedEvent(
  name: string,
  eventId: string,
  second: number,
  routeState: Extract<LocalEvent, { type: 'input.route.statusChanged' }>['route'],
): LocalEvent {
  return {
    ...envelope(sessionId(name), eventId, second),
    type: 'input.route.statusChanged',
    route: routeState,
  };
}

function sessionEndedEvent(name: string, eventId: string, second: number): LocalEvent {
  return { ...envelope(sessionId(name), eventId, second), type: 'session.ended', reason: 'user' };
}

export function sourceIdForFinal(event: FinalEvent): string {
  return `source-${event.inputRoute}-${event.taskId}-${event.utteranceId}`;
}

export function sourceForFinal(event: FinalEvent): Source {
  const shared = {
    formatVersion,
    sourceId: sourceIdForFinal(event),
    sessionId: event.sessionId,
    sessionGeneration: event.sessionGeneration,
    text: event.text,
    availability: 'available' as const,
    fidelity: 'verbatim' as const,
    authorizationStatus: 'authorized' as const,
  };

  if (event.inputRoute === 'microphone') {
    return {
      ...shared,
      sourceKind: 'userUtterance',
      attribution: { kind: 'user', actorId: 'fixture-user' },
      locator: {
        kind: 'userUtterance',
        inputRoute: 'microphone',
        taskId: event.taskId,
        taskRotationGeneration: event.taskRotationGeneration,
        utteranceId: event.utteranceId,
        startMs: event.startMs,
        endMs: event.endMs,
      },
    };
  }
  return {
    ...shared,
    sourceKind: 'meetingQuote',
    attribution: { kind: 'meetingParticipant', participantId: null },
    locator: {
      kind: 'meetingTranscript',
      inputRoute: 'systemAudio',
      taskId: event.taskId,
      taskRotationGeneration: event.taskRotationGeneration,
      utteranceId: event.utteranceId,
      startMs: event.startMs,
      endMs: event.endMs,
    },
  };
}

function request(
  name: string,
  requestId: string,
  requestKind: 'newFocus' | 'continuation',
  cardId: string,
  focusGeneration: number,
  sourceIds: string[],
  createdAt: string,
  generation = 1,
): ModelRequest {
  return {
    formatVersion,
    sessionId: sessionId(name),
    sessionGeneration: generation,
    cardId,
    focusGeneration,
    requestId,
    requestKind,
    sourceIds,
    createdAt,
  };
}

function focusResultEvent(
  name: string,
  eventId: string,
  second: number,
  modelRequest: ModelRequest,
  primarySources: Source[],
): LocalEvent {
  const timestamp = at(second);
  return {
    ...envelope(sessionId(name), eventId, second, modelRequest.sessionGeneration),
    type: 'generation.result',
    result: {
      formatVersion,
      request: modelRequest,
      completedAt: timestamp,
      outcome: {
        kind: 'newFocus',
        card: {
          formatVersion,
          sessionId: modelRequest.sessionId,
          sessionGeneration: modelRequest.sessionGeneration,
          cardId: modelRequest.cardId,
          focusGeneration: modelRequest.focusGeneration,
          status: 'current',
          focus: 'fixture-focus',
          naturalSupplement: 'fixture-supplement',
          speakableExpression: 'fixture-expression',
          sources: primarySources,
          continuations: [],
          createdAt: modelRequest.createdAt,
          updatedAt: modelRequest.createdAt,
          expiresAt: null,
        },
      },
    },
  };
}

function continuationResultEvent(
  name: string,
  eventId: string,
  second: number,
  modelRequest: ModelRequest,
  userSourceId: string,
): LocalEvent {
  const timestamp = at(second);
  return {
    ...envelope(sessionId(name), eventId, second),
    type: 'generation.result',
    result: {
      formatVersion,
      request: modelRequest,
      completedAt: timestamp,
      outcome: {
        kind: 'continuation',
        continuation: {
          continuationId: 'fixture-continuation-1',
          naturalSupplement: 'fixture-follow-up',
          speakableExpression: 'fixture-follow-up-expression',
          sourceIds: [userSourceId],
          createdAt: timestamp,
        },
      },
    },
  };
}

function failedResultEvent(
  name: string,
  eventId: string,
  second: number,
  modelRequest: ModelRequest,
): LocalEvent {
  const timestamp = at(second);
  return {
    ...envelope(sessionId(name), eventId, second),
    type: 'generation.result',
    result: {
      formatVersion,
      request: modelRequest,
      completedAt: timestamp,
      outcome: {
        kind: 'failed',
        error: {
          formatVersion,
          sessionId: modelRequest.sessionId,
          sessionGeneration: modelRequest.sessionGeneration,
          errorId: `${name}-service-error`,
          code: 'provider_failure',
          message: 'fixture-only failure detail',
          retryable: true,
          occurredAt: timestamp,
          requestId: modelRequest.requestId,
        },
      },
    },
  };
}

const positiveName = 'positive-duplicate';
const positiveMeetingFinal = finalEvent(
  positiveName,
  'positive-final',
  1,
  'systemAudio',
  'positive-utterance',
  'fixture-meeting-final',
  0,
  900,
);
const positiveSource = sourceForFinal(positiveMeetingFinal);
const positiveRequest = request(
  positiveName,
  'positive-request',
  'newFocus',
  'positive-card',
  1,
  [positiveSource.sourceId],
  at(1),
);
const positiveResult = focusResultEvent(positiveName, 'positive-result', 2, positiveRequest, [
  positiveSource,
]);
const positiveConflictingDuplicate = {
  ...positiveMeetingFinal,
  text: 'fixture-conflicting-duplicate-payload',
} satisfies LocalEvent;

const quietName = 'no-opportunity';
const quietFinal = finalEvent(
  quietName,
  'quiet-final',
  1,
  'systemAudio',
  'quiet-utterance',
  'fixture-no-opportunity',
  20,
  700,
);

const staleName = 'stale-generation';
const staleOldFinal = finalEvent(
  staleName,
  'stale-old-final',
  1,
  'systemAudio',
  'stale-utterance',
  'fixture-stale-source',
  30,
  710,
  1,
  1,
);
const staleOldSource = sourceForFinal(staleOldFinal);
const staleOldRequest = request(
  staleName,
  'stale-old-request',
  'newFocus',
  'stale-old-card',
  1,
  [staleOldSource.sourceId],
  at(1),
);
const staleOldResult = focusResultEvent(staleName, 'stale-old-result', 2, staleOldRequest, [
  staleOldSource,
]);
const staleCurrentFinal = finalEvent(
  staleName,
  'stale-current-final',
  3,
  'systemAudio',
  'stale-current-utterance',
  'fixture-current-generation-final',
  1000,
  1800,
  1,
  2,
);
const staleCurrentSource = sourceForFinal(staleCurrentFinal);
const staleCurrentRequest = request(
  staleName,
  'stale-current-request',
  'newFocus',
  'stale-new-card',
  1,
  [staleCurrentSource.sourceId],
  at(3),
  2,
);
const staleCurrentResult = focusResultEvent(
  staleName,
  'stale-current-result',
  4,
  staleCurrentRequest,
  [staleCurrentSource],
);

const turnName = 'partial-continuation-terminal';
const turnMeetingFinal = finalEvent(
  turnName,
  'turn-meeting-final',
  1,
  'systemAudio',
  'turn-meeting-utterance',
  'fixture-meeting-quote',
  50,
  900,
);
const turnMeetingSource = sourceForFinal(turnMeetingFinal);
const turnFocusRequest = request(
  turnName,
  'turn-focus-request',
  'newFocus',
  'turn-card',
  1,
  [turnMeetingSource.sourceId],
  at(1),
);
const turnFocusResult = focusResultEvent(turnName, 'turn-focus-result', 2, turnFocusRequest, [
  turnMeetingSource,
]);
const turnUserFinal = finalEvent(
  turnName,
  'turn-user-final',
  8,
  'microphone',
  'turn-user-utterance',
  'fixture-user-final',
  1200,
  2400,
  3,
);
const turnUserSource = sourceForFinal(turnUserFinal);
const turnContinuationRequest = request(
  turnName,
  'turn-continuation-request',
  'continuation',
  'turn-card',
  1,
  [turnMeetingSource.sourceId, turnUserSource.sourceId],
  at(9),
);
const turnContinuationResult = continuationResultEvent(
  turnName,
  'turn-continuation-result',
  10,
  turnContinuationRequest,
  turnUserSource.sourceId,
);
const lateContinuationResult = continuationResultEvent(
  turnName,
  'turn-late-result',
  13,
  turnContinuationRequest,
  turnUserSource.sourceId,
);

const unhealthyName = 'unhealthy-turn-end';
const unhealthyMeetingFinal = finalEvent(
  unhealthyName,
  'unhealthy-meeting-final',
  1,
  'systemAudio',
  'unhealthy-meeting-utterance',
  'fixture-meeting-quote',
  0,
  900,
);
const unhealthyMeetingSource = sourceForFinal(unhealthyMeetingFinal);
const unhealthyFocusRequest = request(
  unhealthyName,
  'unhealthy-focus-request',
  'newFocus',
  'unhealthy-card',
  1,
  [unhealthyMeetingSource.sourceId],
  at(1),
);
const unhealthyFocusResult = focusResultEvent(
  unhealthyName,
  'unhealthy-focus-result',
  2,
  unhealthyFocusRequest,
  [unhealthyMeetingSource],
);
const unhealthyUserFinal = finalEvent(
  unhealthyName,
  'unhealthy-user-final',
  6,
  'microphone',
  'unhealthy-user-utterance',
  'fixture-user-final',
  1000,
  1900,
  2,
);
const unhealthyRoute = {
  ...route(sessionId(unhealthyName), 'microphone'),
  connectionStatus: 'disconnected',
  captureStatus: 'stopped',
  asrStatus: 'interrupted',
  updatedAt: at(7),
} satisfies Extract<LocalEvent, { type: 'input.route.statusChanged' }>['route'];
const ended = sessionEndedEvent(turnName, 'turn-ended', 12);

const failedTurnName = 'continuation-failure';
const failedMeetingFinal = finalEvent(
  failedTurnName,
  'failed-meeting-final',
  1,
  'systemAudio',
  'failed-meeting-utterance',
  'fixture-meeting-quote',
  0,
  900,
);
const failedMeetingSource = sourceForFinal(failedMeetingFinal);
const failedFocusRequest = request(
  failedTurnName,
  'failed-focus-request',
  'newFocus',
  'failed-card',
  1,
  [failedMeetingSource.sourceId],
  at(1),
);
const failedFocusResult = focusResultEvent(
  failedTurnName,
  'failed-focus-result',
  2,
  failedFocusRequest,
  [failedMeetingSource],
);
const failedUserFinal = finalEvent(
  failedTurnName,
  'failed-user-final',
  6,
  'microphone',
  'failed-user-utterance',
  'fixture-user-final',
  1000,
  1900,
  2,
);
const failedUserSource = sourceForFinal(failedUserFinal);
const failedContinuationRequest = request(
  failedTurnName,
  'failed-continuation-request',
  'continuation',
  'failed-card',
  1,
  [failedMeetingSource.sourceId, failedUserSource.sourceId],
  at(8),
);
const failedContinuationResult = failedResultEvent(
  failedTurnName,
  'failed-continuation-result',
  9,
  failedContinuationRequest,
);

export const scenarioInputs = {
  'positive-duplicate': {
    events: [
      sessionStart(positiveName),
      positiveMeetingFinal,
      positiveResult,
      positiveMeetingFinal,
      positiveConflictingDuplicate,
    ],
    decisions: [
      {
        trigger: 'meeting-final',
        kind: 'request',
        requestEventId: 'positive-requested-event',
        request: positiveRequest,
      },
    ],
  },
  'no-opportunity': {
    events: [sessionStart(quietName), quietFinal],
    decisions: [{ trigger: 'meeting-final', kind: 'none' }],
  },
  'stale-generation': {
    events: [
      sessionStart(staleName),
      staleOldFinal,
      sessionStart(staleName, 2, 'stale-generation-start-v2'),
      staleCurrentFinal,
      staleCurrentResult,
      staleOldResult,
    ],
    decisions: [
      {
        trigger: 'meeting-final',
        kind: 'request',
        requestEventId: 'stale-old-request-event',
        request: staleOldRequest,
      },
      {
        trigger: 'meeting-final',
        kind: 'request',
        requestEventId: 'stale-current-request-event',
        request: staleCurrentRequest,
      },
    ],
  },
  'unhealthy-turn-end': {
    events: [
      sessionStart(unhealthyName),
      unhealthyMeetingFinal,
      unhealthyFocusResult,
      speechStartedEvent(unhealthyName, 'unhealthy-speech-started', 3, 'unhealthy-user-utterance'),
      partialEvent(
        unhealthyName,
        'unhealthy-partial',
        4,
        'unhealthy-user-utterance',
        1,
        'fixture-user-p',
      ),
      unhealthyUserFinal,
      routeChangedEvent(unhealthyName, 'unhealthy-route-down', 7, unhealthyRoute),
      segmentEndedEvent(unhealthyName, 'unhealthy-segment-ended', 8, 'unhealthy-user-utterance'),
    ],
    decisions: [
      {
        trigger: 'meeting-final',
        kind: 'request',
        requestEventId: 'unhealthy-focus-requested-event',
        request: unhealthyFocusRequest,
      },
    ],
  },
  'partial-continuation-terminal': {
    events: [
      sessionStart(turnName),
      turnMeetingFinal,
      turnFocusResult,
      speechStartedEvent(turnName, 'turn-speech-started', 3, 'turn-user-utterance'),
      partialEvent(turnName, 'turn-partial-1', 4, 'turn-user-utterance', 1, 'fixture-user-p'),
      partialEvent(turnName, 'turn-partial-2', 5, 'turn-user-utterance', 2, 'fixture-user-pa'),
      turnUserFinal,
      segmentEndedEvent(turnName, 'turn-segment-ended', 9, 'turn-user-utterance'),
      turnContinuationResult,
      ended,
      lateContinuationResult,
    ],
    decisions: [
      {
        trigger: 'meeting-final',
        kind: 'request',
        requestEventId: 'turn-focus-requested-event',
        request: turnFocusRequest,
      },
      {
        trigger: 'user-turn-ended',
        kind: 'request',
        requestEventId: 'turn-continuation-requested-event',
        request: turnContinuationRequest,
      },
    ],
  },
  'continuation-failure': {
    events: [
      sessionStart(failedTurnName),
      failedMeetingFinal,
      failedFocusResult,
      speechStartedEvent(failedTurnName, 'failed-speech-started', 3, 'failed-user-utterance'),
      partialEvent(
        failedTurnName,
        'failed-partial',
        4,
        'failed-user-utterance',
        1,
        'fixture-user-p',
      ),
      failedUserFinal,
      segmentEndedEvent(failedTurnName, 'failed-segment-ended', 8, 'failed-user-utterance'),
      failedContinuationResult,
    ],
    decisions: [
      {
        trigger: 'meeting-final',
        kind: 'request',
        requestEventId: 'failed-focus-requested-event',
        request: failedFocusRequest,
      },
      {
        trigger: 'user-turn-ended',
        kind: 'request',
        requestEventId: 'failed-continuation-requested-event',
        request: failedContinuationRequest,
      },
    ],
  },
} satisfies Record<string, ReplayScenarioInput>;

export type ReplayScenarioId = keyof typeof scenarioInputs;
