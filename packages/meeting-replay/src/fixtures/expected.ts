import type { ReplayScenarioId } from './inputs.js';

type StepStatus = 'applied' | 'ignored' | 'rejected';
type ViewKind = 'noCard' | 'response' | 'continuation' | 'error';
type SessionStatus = 'observing' | 'user-speaking' | 'paused' | 'ended';
type CardChange =
  | { kind: 'none' }
  | { kind: 'published' | 'continued' | 'retained'; cardId: string; focusGeneration: number };
type Projection = {
  sessionGeneration: number;
  sessionStatus: SessionStatus;
  viewKind: ViewKind;
  cardId: string | null;
  focusGeneration: number | null;
  continuationCount: number;
};

export type ExpectedTrace = {
  eventId: string;
  eventType: string;
  status: StepStatus;
  sessionGeneration: number;
  reason?: string;
  requestId?: string;
  cardId?: string;
  focusGeneration?: number;
};

export type ExpectedStep = {
  eventId: string;
  status: StepStatus;
  cardChange: CardChange;
  trace: readonly ExpectedTrace[];
  cardProjectionUnchanged: boolean;
  projection: Projection;
};

const none = { kind: 'none' } as const;
const cardChange = (kind: 'published' | 'continued' | 'retained', cardId: string): CardChange => ({
  kind,
  cardId,
  focusGeneration: 1,
});
const state = (
  generation: number,
  sessionStatus: SessionStatus,
  viewKind: ViewKind,
  cardId: string | null = null,
  continuationCount = 0,
): Projection => ({
  sessionGeneration: generation,
  sessionStatus,
  viewKind,
  cardId,
  focusGeneration: cardId === null ? null : 1,
  continuationCount,
});
const empty = (generation: number, status: SessionStatus = 'observing') =>
  state(generation, status, 'noCard');
const response = (generation: number, cardId: string, status: SessionStatus = 'observing') =>
  state(generation, status, 'response', cardId);
const continuedView = (generation: number, cardId: string) =>
  state(generation, 'observing', 'continuation', cardId, 1);
const errorView = (
  generation: number,
  cardId: string,
  count: number,
  status: SessionStatus = 'observing',
) => state(generation, status, 'error', cardId, count);

function trace(
  eventId: string,
  eventType: string,
  status: StepStatus,
  generation: number,
  fields: Omit<ExpectedTrace, 'eventId' | 'eventType' | 'status' | 'sessionGeneration'> = {},
): ExpectedTrace {
  return { eventId, eventType, status, sessionGeneration: generation, ...fields };
}

type EventOptions = {
  status?: StepStatus;
  reason?: string;
  requestId?: string;
  traceGeneration?: number;
  change?: CardChange;
  unchanged?: boolean;
};

function eventStep(
  eventId: string,
  eventType: string,
  projection: Projection,
  options: EventOptions = {},
): ExpectedStep {
  const status = options.status ?? 'applied';
  const change = options.change ?? none;
  const fields = {
    ...(options.reason === undefined ? {} : { reason: options.reason }),
    ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
    ...(change.kind === 'none'
      ? {}
      : { cardId: change.cardId, focusGeneration: change.focusGeneration }),
  };
  return {
    eventId,
    status,
    cardChange: change,
    trace: [
      trace(
        eventId,
        eventType,
        status,
        options.traceGeneration ?? projection.sessionGeneration,
        fields,
      ),
    ],
    cardProjectionUnchanged: options.unchanged ?? true,
    projection,
  };
}

function requestedStep(
  eventId: string,
  eventType: string,
  requestEventId: string,
  requestId: string,
  projection: Projection,
): ExpectedStep {
  const applied = trace(
    requestEventId,
    'generation.requested',
    'applied',
    projection.sessionGeneration,
    {
      requestId,
    },
  );
  const event = trace(eventId, eventType, 'applied', projection.sessionGeneration, { requestId });
  return {
    eventId,
    status: 'applied',
    cardChange: none,
    trace: [applied, event],
    projection,
    cardProjectionUnchanged: true,
  };
}

export const expectedSteps = {
  'positive-duplicate': [
    eventStep('positive-duplicate-start', 'session.started', empty(1)),
    requestedStep(
      'positive-final',
      'asr.utterance.final',
      'positive-requested-event',
      'positive-request',
      empty(1),
    ),
    eventStep('positive-result', 'generation.result', response(1, 'positive-card'), {
      change: cardChange('published', 'positive-card'),
      unchanged: false,
    }),
    eventStep('positive-final', 'asr.utterance.final', response(1, 'positive-card'), {
      status: 'ignored',
      reason: 'duplicateEvent',
    }),
    eventStep('positive-final', 'asr.utterance.final', errorView(1, 'positive-card', 0), {
      status: 'rejected',
      reason: 'duplicateEventConflict',
    }),
  ],
  'no-opportunity': [
    eventStep('no-opportunity-start', 'session.started', empty(1)),
    eventStep('quiet-final', 'asr.utterance.final', empty(1)),
  ],
  'stale-generation': [
    eventStep('stale-generation-start', 'session.started', empty(1)),
    requestedStep(
      'stale-old-final',
      'asr.utterance.final',
      'stale-old-request-event',
      'stale-old-request',
      empty(1),
    ),
    eventStep('stale-generation-start-v2', 'session.started', empty(2)),
    requestedStep(
      'stale-current-final',
      'asr.utterance.final',
      'stale-current-request-event',
      'stale-current-request',
      empty(2),
    ),
    eventStep('stale-current-result', 'generation.result', response(2, 'stale-new-card'), {
      change: cardChange('published', 'stale-new-card'),
      unchanged: false,
    }),
    eventStep('stale-old-result', 'generation.result', response(2, 'stale-new-card'), {
      status: 'ignored',
      reason: 'staleSessionGeneration',
      traceGeneration: 1,
    }),
  ],
  'unhealthy-turn-end': [
    eventStep('unhealthy-turn-end-start', 'session.started', empty(1)),
    requestedStep(
      'unhealthy-meeting-final',
      'asr.utterance.final',
      'unhealthy-focus-requested-event',
      'unhealthy-focus-request',
      empty(1),
    ),
    eventStep('unhealthy-focus-result', 'generation.result', response(1, 'unhealthy-card'), {
      change: cardChange('published', 'unhealthy-card'),
      unchanged: false,
    }),
    eventStep(
      'unhealthy-speech-started',
      'microphone.speechStarted',
      response(1, 'unhealthy-card', 'user-speaking'),
      {
        change: cardChange('retained', 'unhealthy-card'),
      },
    ),
    eventStep(
      'unhealthy-partial',
      'asr.utterance.partial',
      response(1, 'unhealthy-card', 'user-speaking'),
      {
        change: cardChange('retained', 'unhealthy-card'),
      },
    ),
    eventStep(
      'unhealthy-user-final',
      'asr.utterance.final',
      response(1, 'unhealthy-card', 'user-speaking'),
      {
        change: cardChange('retained', 'unhealthy-card'),
      },
    ),
    eventStep(
      'unhealthy-route-down',
      'input.route.statusChanged',
      errorView(1, 'unhealthy-card', 0, 'user-speaking'),
      {
        change: cardChange('retained', 'unhealthy-card'),
      },
    ),
    eventStep(
      'unhealthy-segment-ended',
      'asr.segment.ended',
      errorView(1, 'unhealthy-card', 0, 'user-speaking'),
      {
        status: 'ignored',
        reason: 'inputUnhealthy',
        change: cardChange('retained', 'unhealthy-card'),
      },
    ),
  ],
  'partial-continuation-terminal': [
    eventStep('partial-continuation-terminal-start', 'session.started', empty(1)),
    requestedStep(
      'turn-meeting-final',
      'asr.utterance.final',
      'turn-focus-requested-event',
      'turn-focus-request',
      empty(1),
    ),
    eventStep('turn-focus-result', 'generation.result', response(1, 'turn-card'), {
      change: cardChange('published', 'turn-card'),
      unchanged: false,
    }),
    eventStep(
      'turn-speech-started',
      'microphone.speechStarted',
      response(1, 'turn-card', 'user-speaking'),
      {
        change: cardChange('retained', 'turn-card'),
      },
    ),
    eventStep(
      'turn-partial-1',
      'asr.utterance.partial',
      response(1, 'turn-card', 'user-speaking'),
      {
        change: cardChange('retained', 'turn-card'),
      },
    ),
    eventStep(
      'turn-partial-2',
      'asr.utterance.partial',
      response(1, 'turn-card', 'user-speaking'),
      {
        change: cardChange('retained', 'turn-card'),
      },
    ),
    eventStep('turn-user-final', 'asr.utterance.final', response(1, 'turn-card', 'user-speaking'), {
      change: cardChange('retained', 'turn-card'),
    }),
    requestedStep(
      'turn-segment-ended',
      'asr.segment.ended',
      'turn-continuation-requested-event',
      'turn-continuation-request',
      response(1, 'turn-card'),
    ),
    eventStep('turn-continuation-result', 'generation.result', continuedView(1, 'turn-card'), {
      change: cardChange('continued', 'turn-card'),
      unchanged: false,
    }),
    eventStep('turn-ended', 'session.ended', errorView(1, 'turn-card', 1, 'ended'), {
      change: cardChange('retained', 'turn-card'),
    }),
    eventStep('turn-late-result', 'generation.result', errorView(1, 'turn-card', 1, 'ended'), {
      status: 'ignored',
      reason: 'staleRequestResult',
    }),
  ],
  'continuation-failure': [
    eventStep('continuation-failure-start', 'session.started', empty(1)),
    requestedStep(
      'failed-meeting-final',
      'asr.utterance.final',
      'failed-focus-requested-event',
      'failed-focus-request',
      empty(1),
    ),
    eventStep('failed-focus-result', 'generation.result', response(1, 'failed-card'), {
      change: cardChange('published', 'failed-card'),
      unchanged: false,
    }),
    eventStep(
      'failed-speech-started',
      'microphone.speechStarted',
      response(1, 'failed-card', 'user-speaking'),
      {
        change: cardChange('retained', 'failed-card'),
      },
    ),
    eventStep(
      'failed-partial',
      'asr.utterance.partial',
      response(1, 'failed-card', 'user-speaking'),
      {
        change: cardChange('retained', 'failed-card'),
      },
    ),
    eventStep(
      'failed-user-final',
      'asr.utterance.final',
      response(1, 'failed-card', 'user-speaking'),
      {
        change: cardChange('retained', 'failed-card'),
      },
    ),
    requestedStep(
      'failed-segment-ended',
      'asr.segment.ended',
      'failed-continuation-requested-event',
      'failed-continuation-request',
      response(1, 'failed-card'),
    ),
    eventStep('failed-continuation-result', 'generation.result', errorView(1, 'failed-card', 0), {
      change: cardChange('retained', 'failed-card'),
      reason: 'requestFailed',
    }),
  ],
} satisfies Record<ReplayScenarioId, readonly ExpectedStep[]>;
