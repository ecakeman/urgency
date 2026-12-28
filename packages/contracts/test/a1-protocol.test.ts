import { describe, expect, it } from 'vitest';
import {
  CONTRACT_FORMAT_VERSION,
  InputRouteStateSchema,
  LocalEventSchema,
  LocalErrorSchema,
  ModelRequestResultSchema,
  ModelRequestSchema,
  RendererCardSchema,
  RendererErrorSchema,
  RendererSourceReferenceSchema,
  RendererStateSchema,
  RendererViewSchema,
  ResponseCardSchema,
  SourceSchema,
  toRendererCard,
  toRendererError,
} from '@urgency/contracts';

const createdAt = '2026-12-28T10:00:00.000Z';
const updatedAt = '2026-12-28T10:00:05.000Z';
const completedAt = '2026-12-28T10:00:10.000Z';

function envelope(overrides: Record<string, unknown> = {}) {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sessionId: 'session-a',
    sessionGeneration: 4,
    eventId: 'event-a',
    occurredAt: createdAt,
    ...overrides,
  };
}

function partial(overrides: Record<string, unknown> = {}) {
  return {
    ...envelope(),
    type: 'asr.utterance.partial',
    inputRoute: 'systemAudio',
    taskId: 'task-system-1',
    taskRotationGeneration: 12,
    utteranceId: 'utterance-1',
    revision: 1,
    text: 'The release depends on integration testing.',
    ...overrides,
  };
}

function final(overrides: Record<string, unknown> = {}) {
  return {
    ...envelope({ eventId: 'event-final' }),
    type: 'asr.utterance.final',
    inputRoute: 'systemAudio',
    taskId: 'task-system-1',
    taskRotationGeneration: 12,
    utteranceId: 'utterance-1',
    revision: 2,
    text: 'The release depends on integration testing.',
    startMs: 800,
    endMs: 1_450,
    ...overrides,
  };
}

function meetingQuote(
  options: {
    sourceId?: string;
    inputRoute?: 'microphone' | 'systemAudio';
    participantId?: string | null;
    sessionId?: string;
    sessionGeneration?: number;
  } = {},
) {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sourceId: options.sourceId ?? 'quote-1',
    sessionId: options.sessionId ?? 'session-a',
    sessionGeneration: options.sessionGeneration ?? 4,
    text: 'The release depends on integration testing.',
    availability: 'available',
    sourceKind: 'meetingQuote',
    locator: {
      kind: 'meetingTranscript',
      inputRoute: options.inputRoute ?? 'systemAudio',
      taskId: 'task-system-1',
      taskRotationGeneration: 12,
      utteranceId: 'utterance-1',
      startMs: 800,
      endMs: 1_450,
    },
    attribution: { kind: 'meetingParticipant', participantId: options.participantId ?? null },
    fidelity: 'verbatim',
    authorizationStatus: 'authorized',
  };
}

function userUtterance(
  options: { inputRoute?: 'microphone' | 'systemAudio'; sourceId?: string } = {},
) {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sourceId: options.sourceId ?? 'user-1',
    sessionId: 'session-a',
    sessionGeneration: 4,
    text: 'I will confirm the test window today.',
    availability: 'available',
    sourceKind: 'userUtterance',
    locator: {
      kind: 'userUtterance',
      inputRoute: options.inputRoute ?? 'microphone',
      taskId: 'task-mic-1',
      taskRotationGeneration: 3,
      utteranceId: 'utterance-user-1',
      startMs: 1_500,
      endMs: 2_100,
    },
    attribution: { kind: 'user', actorId: 'local-user' },
    fidelity: 'verbatim',
    authorizationStatus: 'authorized',
  };
}

function userSupplement() {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sourceId: 'supplement-1',
    sessionId: 'session-a',
    sessionGeneration: 4,
    text: 'The customer-facing note is optional.',
    availability: 'available',
    sourceKind: 'userSupplement',
    locator: { kind: 'userEntry', entryId: 'entry-1', occurredAt: createdAt },
    attribution: { kind: 'user', actorId: 'local-user' },
    fidelity: 'verbatim',
    authorizationStatus: 'authorized',
  };
}

function userCorrection(correctsSourceId = 'quote-1', sourceId = 'correction-1') {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sourceId,
    sessionId: 'session-a',
    sessionGeneration: 4,
    text: 'Correction: the test window is Thursday.',
    availability: 'available',
    sourceKind: 'userCorrection',
    locator: { kind: 'userEntry', entryId: 'entry-correction', occurredAt: updatedAt },
    attribution: { kind: 'user', actorId: 'local-user' },
    fidelity: 'verbatim',
    authorizationStatus: 'authorized',
    correctsSourceId,
  };
}

function material(overrides: Record<string, unknown> = {}) {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sourceId: 'material-1',
    sessionId: 'session-a',
    sessionGeneration: 4,
    text: 'The change window is four hours.',
    availability: 'available',
    sourceKind: 'authorizedMaterial',
    locator: {
      kind: 'document',
      documentId: 'doc-1',
      documentVersionId: 'doc-v1',
      page: 3,
      capturedAt: createdAt,
    },
    attribution: { kind: 'material', uploadedByUserId: 'local-user', author: null },
    fidelity: 'verbatim',
    authorizationStatus: 'authorized',
    ...overrides,
  };
}

function aiSummary(sourceId = 'summary-1', basedOnSourceIds = ['quote-1']) {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sourceId,
    sessionId: 'session-a',
    sessionGeneration: 4,
    text: 'Testing blocks the release.',
    availability: 'available',
    sourceKind: 'aiSummary',
    locator: { kind: 'derived', basedOnSourceIds },
    attribution: { kind: 'system' },
    fidelity: 'modelDerived',
    authorizationStatus: 'derived',
  };
}

function responseCard(overrides: Record<string, unknown> = {}) {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sessionId: 'session-a',
    sessionGeneration: 4,
    cardId: 'card-1',
    focusGeneration: 7,
    status: 'current',
    focus: 'Confirm whether the test window fits the release date.',
    naturalSupplement: 'The release depends on the agreed integration test window.',
    speakableExpression: 'Can we confirm the integration test window before setting the date?',
    sources: [meetingQuote()],
    continuations: [],
    createdAt,
    updatedAt,
    expiresAt: completedAt,
    ...overrides,
  };
}

function modelRequest(overrides: Record<string, unknown> = {}) {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sessionId: 'session-a',
    sessionGeneration: 4,
    cardId: 'card-1',
    focusGeneration: 7,
    requestId: 'request-1',
    requestKind: 'newFocus',
    sourceIds: ['quote-1'],
    createdAt,
    ...overrides,
  };
}

function localError(overrides: Record<string, unknown> = {}) {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sessionId: 'session-a',
    sessionGeneration: 4,
    errorId: 'error-1',
    code: 'provider_failure',
    message: 'INTERNAL: private source text must not reach the renderer',
    retryable: false,
    occurredAt: updatedAt,
    requestId: 'request-1',
    sourceId: 'quote-1',
    ...overrides,
  };
}

function rendererCard(overrides: Record<string, unknown> = {}) {
  return toRendererCard(ResponseCardSchema.parse(responseCard(overrides)));
}

function rendererState(overrides: Record<string, unknown> = {}) {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sessionId: 'session-a',
    sessionGeneration: 4,
    status: 'observing',
    inputRoutes: [],
    view: { kind: 'noCard' },
    history: [],
    updatedAt,
    ...overrides,
  };
}

function routeState(overrides: Record<string, unknown> = {}) {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sessionId: 'session-a',
    sessionGeneration: 4,
    inputRoute: 'microphone',
    permissionStatus: 'granted',
    deviceStatus: 'available',
    connectionStatus: 'connected',
    captureStatus: 'capturing',
    asrStatus: 'streaming',
    updatedAt,
    ...overrides,
  };
}

describe('LocalEventSchema', () => {
  it('accepts partials without a stable quote interval and finals with a session-relative interval', () => {
    expect(LocalEventSchema.safeParse(partial()).success).toBe(true);
    expect(LocalEventSchema.safeParse(final()).success).toBe(true);
  });

  it.each([
    ['sessionId', partial({ sessionId: undefined })],
    ['sessionGeneration', partial({ sessionGeneration: undefined })],
    ['eventId', partial({ eventId: undefined })],
    ['inputRoute', partial({ inputRoute: undefined })],
    ['taskId', partial({ taskId: undefined })],
    ['taskRotationGeneration', partial({ taskRotationGeneration: undefined })],
    ['utteranceId', partial({ utteranceId: undefined })],
    ['wrong version', partial({ formatVersion: 2 })],
    ['unknown field', partial({ debug: 'not part of the wire contract' })],
    ['unknown event kind', partial({ type: 'asr.utterance.interim' })],
    ['blank event identity', partial({ eventId: '   ' })],
    ['blank transcript', partial({ text: '  ' })],
    ['unknown route', partial({ inputRoute: 'desktopAudio' })],
  ])('rejects missing or invalid %s', (_name, message) => {
    expect(LocalEventSchema.safeParse(message).success).toBe(false);
  });

  it.each([
    ['missing start', final({ startMs: undefined })],
    ['missing end', final({ endMs: undefined })],
    ['negative start', final({ startMs: -1 })],
    ['unsafe start', final({ startMs: Number.MAX_SAFE_INTEGER + 1 })],
    ['reversed interval', final({ startMs: 1_451, endMs: 1_450 })],
  ])('rejects a final with %s timing', (_name, message) => {
    expect(LocalEventSchema.safeParse(message).success).toBe(false);
  });

  it('keeps session and ASR task generations independent in a single event', () => {
    expect(
      LocalEventSchema.safeParse(partial({ sessionGeneration: 1, taskRotationGeneration: 23 }))
        .success,
    ).toBe(true);
  });

  it('rejects an event whose nested request belongs to another session generation', () => {
    expect(
      LocalEventSchema.safeParse(
        envelope({
          type: 'generation.requested',
          request: modelRequest({ sessionGeneration: 5 }),
        }),
      ).success,
    ).toBe(false);
  });
});

describe('SourceSchema', () => {
  it.each([
    ['system-mix quote with unknown participant', meetingQuote()],
    ['microphone user utterance', userUtterance()],
    ['user supplement', userSupplement()],
    ['user correction', userCorrection()],
    ['located authorized material with unknown author', material()],
    ['model-derived summary', aiSummary()],
  ])('accepts %s', (_name, source) => {
    expect(SourceSchema.safeParse(source).success).toBe(true);
  });

  it.each([
    ['meeting quote assigned to the microphone', meetingQuote({ inputRoute: 'microphone' })],
    ['user utterance assigned to system mix', userUtterance({ inputRoute: 'systemAudio' })],
    ['system mix invents a participant', meetingQuote({ participantId: 'unverified-speaker' })],
    ['material marked unauthorized', material({ authorizationStatus: 'unauthorized' })],
    ['material marked unavailable', material({ availability: 'unavailable' })],
    [
      'material without a page, section, or anchor',
      material({
        locator: {
          kind: 'document',
          documentId: 'doc-1',
          documentVersionId: 'doc-v1',
          capturedAt: createdAt,
        },
      }),
    ],
    [
      'material without uploader attribution',
      material({ attribution: { kind: 'material', author: null } }),
    ],
    ['summary citing itself', aiSummary('summary-self', ['summary-self'])],
    ['correction citing itself', userCorrection('correction-self', 'correction-self')],
  ])('rejects %s', (_name, source) => {
    expect(SourceSchema.safeParse(source).success).toBe(false);
  });
});

describe('ResponseCardSchema', () => {
  it('accepts one complete current focus with same-session evidence', () => {
    expect(ResponseCardSchema.safeParse(responseCard()).success).toBe(true);
  });

  it.each([
    ['blank focus', responseCard({ focus: '  ' })],
    ['blank natural supplement', responseCard({ naturalSupplement: '  ' })],
    ['blank speakable expression', responseCard({ speakableExpression: '  ' })],
    ['no sources', responseCard({ sources: [] })],
    ['a parallel candidate field', responseCard({ candidates: ['other focus'] })],
    [
      'a source from another session generation',
      responseCard({ sources: [meetingQuote({ sessionGeneration: 5 })] }),
    ],
    [
      'a correction targeting another correction',
      responseCard({
        sources: [
          meetingQuote(),
          userCorrection('correction-2', 'correction-1'),
          userCorrection('quote-1', 'correction-2'),
        ],
      }),
    ],
    [
      'summaries forming a derivation cycle',
      responseCard({
        sources: [
          meetingQuote(),
          aiSummary('summary-a', ['summary-b']),
          aiSummary('summary-b', ['summary-a']),
        ],
      }),
    ],
    ['updated before created', responseCard({ createdAt: updatedAt, updatedAt: createdAt })],
    ['current expiry before update', responseCard({ expiresAt: createdAt })],
  ])('rejects %s', (_name, card) => {
    expect(ResponseCardSchema.safeParse(card).success).toBe(false);
  });

  it('accepts a correction that references an original source without replacing it', () => {
    expect(
      ResponseCardSchema.safeParse(responseCard({ sources: [meetingQuote(), userCorrection()] }))
        .success,
    ).toBe(true);
  });
});

describe('ModelRequestSchema and ModelRequestResultSchema', () => {
  it('requires a request identity and non-empty source snapshot', () => {
    expect(ModelRequestSchema.safeParse(modelRequest({ requestId: undefined })).success).toBe(
      false,
    );
    expect(ModelRequestSchema.safeParse(modelRequest({ sourceIds: [] })).success).toBe(false);
  });

  it('accepts a new-focus result with the exact primary-source snapshot and a derived summary', () => {
    const request = modelRequest();
    const card = responseCard({
      sources: [meetingQuote(), aiSummary()],
      createdAt: updatedAt,
      updatedAt: completedAt,
      expiresAt: null,
    });
    expect(
      ModelRequestResultSchema.safeParse({
        formatVersion: CONTRACT_FORMAT_VERSION,
        request,
        outcome: { kind: 'newFocus', card },
        completedAt,
      }).success,
    ).toBe(true);
  });

  it.each([
    [
      'a primary quote outside its request snapshot',
      responseCard({
        sources: [meetingQuote(), meetingQuote({ sourceId: 'quote-2' })],
        createdAt: updatedAt,
        updatedAt: completedAt,
        expiresAt: null,
      }),
    ],
    [
      'a card with an unrelated identity',
      responseCard({
        cardId: 'other-card',
        createdAt: updatedAt,
        updatedAt: completedAt,
        expiresAt: null,
      }),
    ],
    [
      'a card with a continuation in a new-focus result',
      responseCard({
        continuations: [
          {
            continuationId: 'continuation-1',
            naturalSupplement: 'Check timing.',
            speakableExpression: 'Can we verify the timing?',
            sourceIds: ['quote-1'],
            createdAt: completedAt,
          },
        ],
        createdAt: updatedAt,
        updatedAt: completedAt,
        expiresAt: null,
      }),
    ],
  ])('rejects %s', (_name, card) => {
    expect(
      ModelRequestResultSchema.safeParse({
        formatVersion: CONTRACT_FORMAT_VERSION,
        request: modelRequest(),
        outcome: { kind: 'newFocus', card },
        completedAt,
      }).success,
    ).toBe(false);
  });

  it('accepts a same-card continuation and an explicit no-supplement result', () => {
    const request = modelRequest({ requestKind: 'continuation' });
    const continuation = {
      continuationId: 'continuation-1',
      naturalSupplement: 'The test window still needs confirmation.',
      speakableExpression: 'Can we confirm the test window?',
      sourceIds: ['quote-1'],
      createdAt: updatedAt,
    };
    expect(
      ModelRequestResultSchema.safeParse({
        formatVersion: CONTRACT_FORMAT_VERSION,
        request,
        outcome: { kind: 'continuation', continuation },
        completedAt,
      }).success,
    ).toBe(true);
    expect(
      ModelRequestResultSchema.safeParse({
        formatVersion: CONTRACT_FORMAT_VERSION,
        request,
        outcome: { kind: 'noSupplement', reason: 'responseComplete' },
        completedAt,
      }).success,
    ).toBe(true);
  });

  it('rejects a continuation outside the request snapshot and no-supplement for new focus', () => {
    const continuationRequest = modelRequest({ requestKind: 'continuation' });
    const continuation = {
      continuationId: 'continuation-1',
      naturalSupplement: 'A further check is needed.',
      speakableExpression: 'Can we check this?',
      sourceIds: ['quote-outside-snapshot'],
      createdAt: updatedAt,
    };
    expect(
      ModelRequestResultSchema.safeParse({
        formatVersion: CONTRACT_FORMAT_VERSION,
        request: continuationRequest,
        outcome: { kind: 'continuation', continuation },
        completedAt,
      }).success,
    ).toBe(false);
    expect(
      ModelRequestResultSchema.safeParse({
        formatVersion: CONTRACT_FORMAT_VERSION,
        request: modelRequest(),
        outcome: { kind: 'noSupplement', reason: 'nothingHelpful' },
        completedAt,
      }).success,
    ).toBe(false);
  });

  it('requires a failed result to match its request identity', () => {
    const request = modelRequest();
    const matchingError = localError({ requestId: request.requestId });
    expect(
      ModelRequestResultSchema.safeParse({
        formatVersion: CONTRACT_FORMAT_VERSION,
        request,
        outcome: { kind: 'failed', error: matchingError },
        completedAt,
      }).success,
    ).toBe(true);
    expect(
      ModelRequestResultSchema.safeParse({
        formatVersion: CONTRACT_FORMAT_VERSION,
        request,
        outcome: { kind: 'failed', error: localError({ requestId: 'another-request' }) },
        completedAt,
      }).success,
    ).toBe(false);
  });
});

describe('input route and Renderer projections', () => {
  it('accepts explicit no-card silence and rejects ambiguous no-card or error views', () => {
    expect(RendererViewSchema.safeParse({ kind: 'noCard' }).success).toBe(true);
    expect(RendererViewSchema.safeParse({ kind: 'noCard', card: rendererCard() }).success).toBe(
      false,
    );
    expect(RendererViewSchema.safeParse({ kind: 'error', lastCard: null }).success).toBe(false);
    expect(
      RendererErrorSchema.safeParse({
        code: 'sessionEnded',
        recoveryAction: 'retry',
        occurredAt: updatedAt,
      }).success,
    ).toBe(false);
  });

  it('accepts independent connection, capture, and ASR facts for healthy and interrupted routes', () => {
    expect(InputRouteStateSchema.safeParse(routeState()).success).toBe(true);
    expect(
      InputRouteStateSchema.safeParse(
        routeState({
          connectionStatus: 'disconnected',
          captureStatus: 'stopped',
          asrStatus: 'interrupted',
        }),
      ).success,
    ).toBe(true);
    expect(
      InputRouteStateSchema.safeParse(
        routeState({ inputRoute: 'systemAudio', captureStatus: 'silent', asrStatus: 'streaming' }),
      ).success,
    ).toBe(true);
  });

  it.each([
    ['denied permission and capturing', routeState({ permissionStatus: 'denied' })],
    [
      'denied permission and silent capture',
      routeState({ permissionStatus: 'denied', captureStatus: 'silent' }),
    ],
    ['missing device and capturing', routeState({ deviceStatus: 'missing' })],
    [
      'missing device and silent capture',
      routeState({ deviceStatus: 'missing', captureStatus: 'silent' }),
    ],
  ])('rejects %s', (_name, route) => {
    expect(InputRouteStateSchema.safeParse(route).success).toBe(false);
  });

  it('projects only source references and fixed public errors', () => {
    const publicCard = rendererCard();
    expect(publicCard.sources).toEqual([{ sourceId: 'quote-1', sourceKind: 'meetingQuote' }]);
    expect(JSON.stringify(publicCard)).not.toContain('The release depends on integration testing.');
    expect(JSON.stringify(publicCard)).not.toContain('task-system-1');

    const publicError = toRendererError(LocalErrorSchema.parse(localError()));
    expect(publicError).toEqual({
      code: 'serviceUnavailable',
      recoveryAction: 'none',
      occurredAt: updatedAt,
    });
    expect(JSON.stringify(publicError)).not.toContain('INTERNAL');
    expect(
      RendererErrorSchema.safeParse({ ...publicError, message: 'raw internal error' }).success,
    ).toBe(false);
  });

  it.each([
    ['observing', { kind: 'noCard' }],
    ['user-speaking', { kind: 'response', card: rendererCard() }],
    [
      'paused',
      {
        kind: 'error',
        error: { code: 'sessionPaused', recoveryAction: 'resume', occurredAt: updatedAt },
        lastCard: rendererCard(),
      },
    ],
    [
      'ended',
      {
        kind: 'error',
        error: { code: 'sessionEnded', recoveryAction: 'close', occurredAt: updatedAt },
        lastCard: null,
      },
    ],
  ])('accepts the %s session state with its matching view', (status, view) => {
    expect(RendererStateSchema.safeParse(rendererState({ status, view })).success).toBe(true);
  });

  it('accepts an ordinary service error while retaining the current card and hiding retry when not retryable', () => {
    const card = rendererCard();
    expect(
      RendererStateSchema.safeParse(
        rendererState({
          view: {
            kind: 'error',
            error: { code: 'serviceUnavailable', recoveryAction: 'none', occurredAt: updatedAt },
            lastCard: card,
          },
        }),
      ).success,
    ).toBe(true);
    expect(
      toRendererError(LocalErrorSchema.parse(localError({ retryable: false }))).recoveryAction,
    ).toBe('none');
  });

  it('accepts a populated same-card continuation and rejects an empty continuation state', () => {
    const card = rendererCard({
      continuations: [
        {
          continuationId: 'continuation-1',
          naturalSupplement: 'The test window still needs confirmation.',
          speakableExpression: 'Can we confirm the test window?',
          sourceIds: ['quote-1'],
          createdAt: completedAt,
        },
      ],
    });
    expect(RendererViewSchema.safeParse({ kind: 'continuation', card }).success).toBe(true);
    expect(
      RendererStateSchema.safeParse(rendererState({ view: { kind: 'continuation', card } }))
        .success,
    ).toBe(true);
    expect(
      RendererStateSchema.safeParse(
        rendererState({
          view: { kind: 'continuation', card: rendererCard() },
        }),
      ).success,
    ).toBe(false);
  });

  it('rejects source text in a Renderer reference', () => {
    const reference = {
      sourceId: 'quote-1',
      sourceKind: 'meetingQuote',
      text: 'private transcript text',
    };
    expect(RendererSourceReferenceSchema.safeParse(reference).success).toBe(false);
    expect(
      RendererCardSchema.safeParse({
        ...rendererCard(),
        sources: [reference],
      }).success,
    ).toBe(false);
  });

  it.each([
    [
      'ended session with a paused/resume error',
      rendererState({
        status: 'ended',
        view: {
          kind: 'error',
          error: { code: 'sessionPaused', recoveryAction: 'resume', occurredAt: updatedAt },
          lastCard: null,
        },
      }),
    ],
    [
      'paused session with an ended/close error',
      rendererState({
        status: 'paused',
        view: {
          kind: 'error',
          error: { code: 'sessionEnded', recoveryAction: 'close', occurredAt: updatedAt },
          lastCard: null,
        },
      }),
    ],
    [
      'two appearances of one current card',
      rendererState({
        view: { kind: 'response', card: rendererCard() },
        history: [{ ...rendererCard(), status: 'historical' }],
      }),
    ],
    [
      'a second current card in history',
      rendererState({
        history: [rendererCard({ cardId: 'other-card', status: 'current' })],
      }),
    ],
  ])('rejects %s', (_name, state) => {
    expect(RendererStateSchema.safeParse(state).success).toBe(false);
  });

  it('rejects RendererCard updatedAt before createdAt', () => {
    const card = rendererCard();
    expect(
      RendererCardSchema.safeParse({ ...card, createdAt: updatedAt, updatedAt: createdAt }).success,
    ).toBe(false);
  });

  it('rejects a current RendererCard expiry before its last update', () => {
    const card = rendererCard();
    expect(RendererCardSchema.safeParse({ ...card, expiresAt: createdAt }).success).toBe(false);
  });
});
