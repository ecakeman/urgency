import {
  CONTRACT_FORMAT_VERSION,
  type InputRouteState,
  type LocalEvent,
  type Source,
} from '@urgency/contracts';

export const sessionId = 'synthetic-session-1';
export const sessionGeneration = 7;
export const systemTaskId = 'synthetic-system-task-2';
export const microphoneTaskId = 'synthetic-microphone-task-4';
export const systemUtteranceId = 'synthetic-system-utterance-1';
export const microphoneUtteranceId = 'synthetic-microphone-utterance-3';
export const systemSourceId = 'synthetic-meeting-source-1';
export const microphoneSourceId = 'synthetic-user-source-1';

type FinalEvent = Extract<LocalEvent, { type: 'asr.utterance.final' }>;
type PartialEvent = Extract<LocalEvent, { type: 'asr.utterance.partial' }>;
type SpeechStartedEvent = Extract<LocalEvent, { type: 'microphone.speechStarted' }>;
type SegmentEndedEvent = Extract<LocalEvent, { type: 'asr.segment.ended' }>;
type SessionStartedEvent = Extract<LocalEvent, { type: 'session.started' }>;
type SessionPausedEvent = Extract<LocalEvent, { type: 'session.paused' }>;
type SessionEndedEvent = Extract<LocalEvent, { type: 'session.ended' }>;
type RouteStatusChangedEvent = Extract<LocalEvent, { type: 'input.route.statusChanged' }>;
const eventTime = '2026-01-05T09:00:00.000Z';

function envelope(eventId: string, generation = sessionGeneration) {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sessionId,
    sessionGeneration: generation,
    eventId,
    occurredAt: eventTime,
  };
}

function route(
  inputRoute: 'microphone' | 'systemAudio',
  overrides: Partial<
    Omit<
      InputRouteState,
      'formatVersion' | 'sessionId' | 'sessionGeneration' | 'inputRoute' | 'updatedAt'
    >
  > = {},
  identity: { sessionId?: string; sessionGeneration?: number } = {},
): InputRouteState {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sessionId: identity.sessionId ?? sessionId,
    sessionGeneration: identity.sessionGeneration ?? sessionGeneration,
    inputRoute,
    permissionStatus: 'granted',
    deviceStatus: 'available',
    connectionStatus: 'connected',
    captureStatus: 'capturing',
    asrStatus: 'streaming',
    updatedAt: eventTime,
    ...overrides,
  };
}

export const sessionStarted = (
  overrides: { sessionId?: string; sessionGeneration?: number; eventId?: string } = {},
): SessionStartedEvent => {
  const identity = {
    sessionId: overrides.sessionId ?? sessionId,
    sessionGeneration: overrides.sessionGeneration ?? sessionGeneration,
  };
  return {
    ...envelope(overrides.eventId ?? 'event-session-started', identity.sessionGeneration),
    ...identity,
    type: 'session.started',
    inputRoutes: [route('microphone', {}, identity), route('systemAudio', {}, identity)],
  };
};

export const systemAudioFinal = (overrides: Partial<FinalEvent> = {}): FinalEvent =>
  ({
    ...envelope('event-system-final'),
    type: 'asr.utterance.final',
    inputRoute: 'systemAudio',
    taskId: systemTaskId,
    taskRotationGeneration: 2,
    utteranceId: systemUtteranceId,
    revision: 2,
    text: 'The release date depends on integration testing.',
    startMs: 1_000,
    endMs: 2_400,
    ...overrides,
  }) as FinalEvent;

export const microphoneSpeechStarted = (
  overrides: Partial<SpeechStartedEvent> = {},
): SpeechStartedEvent =>
  ({
    ...envelope('event-microphone-speech-started'),
    type: 'microphone.speechStarted',
    inputRoute: 'microphone',
    taskId: microphoneTaskId,
    taskRotationGeneration: 4,
    utteranceId: microphoneUtteranceId,
    ...overrides,
  }) as SpeechStartedEvent;

export const microphonePartial = (overrides: Partial<PartialEvent> = {}): PartialEvent =>
  ({
    ...envelope('event-microphone-partial'),
    type: 'asr.utterance.partial',
    inputRoute: 'microphone',
    taskId: microphoneTaskId,
    taskRotationGeneration: 4,
    utteranceId: microphoneUtteranceId,
    revision: 1,
    text: 'I can confirm the test window',
    ...overrides,
  }) as PartialEvent;

export const microphoneFinal = (overrides: Partial<FinalEvent> = {}): FinalEvent =>
  ({
    ...envelope('event-microphone-final'),
    type: 'asr.utterance.final',
    inputRoute: 'microphone',
    taskId: microphoneTaskId,
    taskRotationGeneration: 4,
    utteranceId: microphoneUtteranceId,
    revision: 2,
    text: 'I can confirm the test window this afternoon.',
    startMs: 2_500,
    endMs: 3_800,
    ...overrides,
  }) as FinalEvent;

export const microphoneSegmentEnded = (
  overrides: Partial<SegmentEndedEvent> = {},
): SegmentEndedEvent =>
  ({
    ...envelope('event-microphone-segment-ended'),
    type: 'asr.segment.ended',
    inputRoute: 'microphone',
    taskId: microphoneTaskId,
    taskRotationGeneration: 4,
    utteranceId: microphoneUtteranceId,
    ...overrides,
  }) as SegmentEndedEvent;

export const microphoneDisconnected = (): RouteStatusChangedEvent =>
  ({
    ...envelope('event-microphone-disconnected'),
    type: 'input.route.statusChanged',
    route: route('microphone', {
      connectionStatus: 'disconnected',
      captureStatus: 'stopped',
      asrStatus: 'interrupted',
    }),
  }) as RouteStatusChangedEvent;

export const routeStatusChanged = (
  inputRoute: 'microphone' | 'systemAudio',
  overrides: Partial<
    Omit<
      InputRouteState,
      'formatVersion' | 'sessionId' | 'sessionGeneration' | 'inputRoute' | 'updatedAt'
    >
  > = {},
  options: { eventId: string; occurredAt: string; routeUpdatedAt: string },
): RouteStatusChangedEvent =>
  ({
    ...envelope(options.eventId),
    occurredAt: options.occurredAt,
    type: 'input.route.statusChanged',
    route: { ...route(inputRoute, overrides), updatedAt: options.routeUpdatedAt },
  }) as RouteStatusChangedEvent;

export const sessionPaused = (): SessionPausedEvent =>
  ({
    ...envelope('event-session-paused'),
    type: 'session.paused',
    reason: 'user',
  }) as SessionPausedEvent;

export const sessionEnded = (overrides: Partial<SessionEndedEvent> = {}): SessionEndedEvent =>
  ({
    ...envelope('event-session-ended'),
    type: 'session.ended',
    reason: 'user',
    ...overrides,
  }) as SessionEndedEvent;

export function sourceForFinal(event: FinalEvent): Source {
  const identity = {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sourceId: sourceIdForFinal(event),
    sessionId: event.sessionId,
    sessionGeneration: event.sessionGeneration,
    text: event.text,
    availability: 'available' as const,
    locator: {
      kind:
        event.inputRoute === 'microphone'
          ? ('userUtterance' as const)
          : ('meetingTranscript' as const),
      inputRoute: event.inputRoute,
      taskId: event.taskId,
      taskRotationGeneration: event.taskRotationGeneration,
      utteranceId: event.utteranceId,
      startMs: event.startMs,
      endMs: event.endMs,
    },
    fidelity: 'verbatim' as const,
    authorizationStatus: 'authorized' as const,
  };
  return event.inputRoute === 'microphone'
    ? ({
        ...identity,
        sourceKind: 'userUtterance',
        attribution: { kind: 'user', actorId: 'synthetic-user' },
      } as Source)
    : ({
        ...identity,
        sourceKind: 'meetingQuote',
        attribution: { kind: 'meetingParticipant', participantId: null },
      } as Source);
}

export function sourceIdForFinal(event: FinalEvent): string {
  if (event.utteranceId === systemUtteranceId && event.inputRoute === 'systemAudio') {
    return systemSourceId;
  }
  if (event.utteranceId === microphoneUtteranceId && event.inputRoute === 'microphone') {
    return microphoneSourceId;
  }
  return `synthetic-${event.inputRoute}-${event.taskId}-${event.utteranceId}`;
}
