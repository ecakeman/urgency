import { z } from 'zod';

/** Version of the serialized contract shape exchanged by workspace packages. */
export const CONTRACT_FORMAT_VERSION = 1 as const;

const FormatVersionSchema = z.literal(CONTRACT_FORMAT_VERSION);
const IdentifierSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0);
const NonBlankTextSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0);
const TimestampSchema = z.iso.datetime({ offset: true });
const GenerationSchema = z.number().int().nonnegative();
const PositiveRevisionSchema = z.number().int().positive();
const NonEmptyUniqueIdentifiersSchema = z
  .array(IdentifierSchema)
  .min(1)
  .refine((values) => new Set(values).size === values.length, 'Identifiers must be unique');

const EventEnvelopeFields = {
  formatVersion: FormatVersionSchema,
  sessionId: IdentifierSchema,
  sessionGeneration: GenerationSchema,
  eventId: IdentifierSchema,
  occurredAt: TimestampSchema,
};

/** Stable identities distinguish a whole session from an ASR task rotation. */
export const SessionIdentitySchema = z
  .object({
    sessionId: IdentifierSchema,
    sessionGeneration: GenerationSchema,
  })
  .strict();
export type SessionIdentity = z.infer<typeof SessionIdentitySchema>;

export const InputRouteSchema = z.enum(['microphone', 'systemAudio']);
export type InputRoute = z.infer<typeof InputRouteSchema>;

export const InputRouteStatusSchema = z.enum([
  'starting',
  'capturing',
  'silent',
  'device_missing',
  'permission_denied',
  'device_changed',
  'transport_overrun',
  'stopped',
  'fault',
]);
export type InputRouteStatus = z.infer<typeof InputRouteStatusSchema>;

/** A route snapshot is session-scoped; taskRotationGeneration is not sessionGeneration. */
export const InputRouteStateSchema = z
  .object({
    formatVersion: FormatVersionSchema,
    sessionId: IdentifierSchema,
    sessionGeneration: GenerationSchema,
    inputRoute: InputRouteSchema,
    status: InputRouteStatusSchema,
    taskId: IdentifierSchema.nullable(),
    taskRotationGeneration: GenerationSchema.nullable(),
    updatedAt: TimestampSchema,
  })
  .strict()
  .superRefine((route, context) => {
    if ((route.taskId === null) !== (route.taskRotationGeneration === null)) {
      context.addIssue({
        code: 'custom',
        path: ['taskRotationGeneration'],
        message: 'taskId and taskRotationGeneration must either both be present or both be null',
      });
    }
  });
export type InputRouteState = z.infer<typeof InputRouteStateSchema>;

const MeetingLocatorSchema = z
  .object({
    kind: z.literal('meetingTranscript'),
    inputRoute: InputRouteSchema,
    taskId: IdentifierSchema,
    taskRotationGeneration: GenerationSchema,
    utteranceId: IdentifierSchema,
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().nonnegative(),
  })
  .strict()
  .refine((locator) => locator.endMs >= locator.startMs, {
    path: ['endMs'],
    message: 'endMs must not precede startMs',
  });

const UserUtteranceLocatorSchema = z
  .object({
    kind: z.literal('userUtterance'),
    inputRoute: z.literal('microphone'),
    taskId: IdentifierSchema,
    taskRotationGeneration: GenerationSchema,
    utteranceId: IdentifierSchema,
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().nonnegative(),
  })
  .strict()
  .refine((locator) => locator.endMs >= locator.startMs, {
    path: ['endMs'],
    message: 'endMs must not precede startMs',
  });

const UserEntryLocatorSchema = z
  .object({
    kind: z.literal('userEntry'),
    entryId: IdentifierSchema,
    occurredAt: TimestampSchema,
  })
  .strict();

const DocumentLocatorSchema = z
  .object({
    kind: z.literal('document'),
    documentId: IdentifierSchema,
    documentVersionId: IdentifierSchema,
    page: z.number().int().positive().optional(),
    sectionPath: NonBlankTextSchema.optional(),
    anchor: NonBlankTextSchema.optional(),
  })
  .strict()
  .refine(
    (locator) =>
      locator.page !== undefined ||
      locator.sectionPath !== undefined ||
      locator.anchor !== undefined,
    { message: 'A document source needs a page, sectionPath, or anchor' },
  );

const DerivedLocatorSchema = z
  .object({
    kind: z.literal('derived'),
    basedOnSourceIds: NonEmptyUniqueIdentifiersSchema,
  })
  .strict();

const MeetingAttributionSchema = z
  .object({ kind: z.literal('meetingParticipant'), participantId: IdentifierSchema })
  .strict();
const UserAttributionSchema = z
  .object({ kind: z.literal('user'), actorId: IdentifierSchema })
  .strict();
const MaterialAttributionSchema = z
  .object({
    kind: z.enum(['user', 'administrator']),
    actorId: IdentifierSchema,
  })
  .strict();
const SystemAttributionSchema = z.object({ kind: z.literal('system') }).strict();

const SourceIdentityFields = {
  formatVersion: FormatVersionSchema,
  sourceId: IdentifierSchema,
  sessionId: IdentifierSchema,
  sessionGeneration: GenerationSchema,
  text: NonBlankTextSchema,
  availability: z.literal('available'),
};

/**
 * Source kinds encode who said or supplied the content. A model summary is always
 * explicitly derived and cites source IDs; unavailable or unauthorized material
 * is represented by a LocalError, never by a publishable source.
 */
export const MeetingQuoteSourceSchema = z
  .object({
    ...SourceIdentityFields,
    sourceKind: z.literal('meetingQuote'),
    locator: MeetingLocatorSchema,
    attribution: MeetingAttributionSchema,
    fidelity: z.literal('verbatim'),
    authorizationStatus: z.literal('authorized'),
  })
  .strict();

export const UserUtteranceSourceSchema = z
  .object({
    ...SourceIdentityFields,
    sourceKind: z.literal('userUtterance'),
    locator: UserUtteranceLocatorSchema,
    attribution: UserAttributionSchema,
    fidelity: z.literal('verbatim'),
    authorizationStatus: z.literal('authorized'),
  })
  .strict();

export const UserSupplementSourceSchema = z
  .object({
    ...SourceIdentityFields,
    sourceKind: z.literal('userSupplement'),
    locator: UserEntryLocatorSchema,
    attribution: UserAttributionSchema,
    fidelity: z.literal('verbatim'),
    authorizationStatus: z.literal('authorized'),
  })
  .strict();

export const UserCorrectionSourceSchema = z
  .object({
    ...SourceIdentityFields,
    sourceKind: z.literal('userCorrection'),
    locator: UserEntryLocatorSchema,
    attribution: UserAttributionSchema,
    fidelity: z.literal('verbatim'),
    authorizationStatus: z.literal('authorized'),
    correctsSourceId: IdentifierSchema,
  })
  .strict();

export const AuthorizedMaterialSourceSchema = z
  .object({
    ...SourceIdentityFields,
    sourceKind: z.literal('authorizedMaterial'),
    locator: DocumentLocatorSchema,
    attribution: MaterialAttributionSchema,
    fidelity: z.literal('verbatim'),
    authorizationStatus: z.literal('authorized'),
  })
  .strict();

export const AiSummarySourceSchema = z
  .object({
    ...SourceIdentityFields,
    sourceKind: z.literal('aiSummary'),
    locator: DerivedLocatorSchema,
    attribution: SystemAttributionSchema,
    fidelity: z.literal('modelDerived'),
    authorizationStatus: z.literal('derived'),
  })
  .strict();

export const SourceSchema = z.discriminatedUnion('sourceKind', [
  MeetingQuoteSourceSchema,
  UserUtteranceSourceSchema,
  UserSupplementSourceSchema,
  UserCorrectionSourceSchema,
  AuthorizedMaterialSourceSchema,
  AiSummarySourceSchema,
]);
export type Source = z.infer<typeof SourceSchema>;
export type SourceKind = Source['sourceKind'];

const ContinuationSchema = z
  .object({
    continuationId: IdentifierSchema,
    naturalSupplement: NonBlankTextSchema,
    speakableExpression: NonBlankTextSchema,
    sourceIds: NonEmptyUniqueIdentifiersSchema,
    createdAt: TimestampSchema,
  })
  .strict();
export type Continuation = z.infer<typeof ContinuationSchema>;

export const CardStatusSchema = z.enum(['current', 'historical', 'expired']);
export type CardStatus = z.infer<typeof CardStatusSchema>;

/** One card is one focus; candidates are not part of this contract. */
export const ResponseCardSchema = z
  .object({
    formatVersion: FormatVersionSchema,
    sessionId: IdentifierSchema,
    sessionGeneration: GenerationSchema,
    cardId: IdentifierSchema,
    focusGeneration: GenerationSchema,
    status: CardStatusSchema,
    focus: NonBlankTextSchema,
    naturalSupplement: NonBlankTextSchema,
    speakableExpression: NonBlankTextSchema,
    sources: z.array(SourceSchema).min(1),
    continuations: z.array(ContinuationSchema),
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
    expiresAt: TimestampSchema.nullable(),
  })
  .strict()
  .superRefine((card, context) => {
    if (Date.parse(card.updatedAt) < Date.parse(card.createdAt)) {
      context.addIssue({
        code: 'custom',
        path: ['updatedAt'],
        message: 'updatedAt must not precede createdAt',
      });
    }

    const sourcesById = new Map<string, Source>();
    card.sources.forEach((source, index) => {
      if (
        source.sessionId !== card.sessionId ||
        source.sessionGeneration !== card.sessionGeneration
      ) {
        context.addIssue({
          code: 'custom',
          path: ['sources', index],
          message: 'A card cannot cite a source from another session generation',
        });
      }
      if (sourcesById.has(source.sourceId)) {
        context.addIssue({
          code: 'custom',
          path: ['sources', index, 'sourceId'],
          message: 'Source IDs must be unique within a card',
        });
      } else {
        sourcesById.set(source.sourceId, source);
      }
    });

    card.sources.forEach((source, index) => {
      if (source.sourceKind === 'aiSummary') {
        for (const sourceId of source.locator.basedOnSourceIds) {
          if (sourceId === source.sourceId || !sourcesById.has(sourceId)) {
            context.addIssue({
              code: 'custom',
              path: ['sources', index, 'locator', 'basedOnSourceIds'],
              message: 'AI summaries must cite other sources present on this card',
            });
          }
        }
      }
      if (source.sourceKind === 'userCorrection' && !sourcesById.has(source.correctsSourceId)) {
        context.addIssue({
          code: 'custom',
          path: ['sources', index, 'correctsSourceId'],
          message: 'A correction must point to a source present on this card',
        });
      }
    });

    card.continuations.forEach((continuation, index) => {
      for (const sourceId of continuation.sourceIds) {
        if (!sourcesById.has(sourceId)) {
          context.addIssue({
            code: 'custom',
            path: ['continuations', index, 'sourceIds'],
            message: 'A continuation can cite only sources present on its card',
          });
        }
      }
    });
    if (
      new Set(card.continuations.map((continuation) => continuation.continuationId)).size !==
      card.continuations.length
    ) {
      context.addIssue({
        code: 'custom',
        path: ['continuations'],
        message: 'Continuation IDs must be unique within a card',
      });
    }
  });
export type ResponseCard = z.infer<typeof ResponseCardSchema>;

export const LocalErrorCodeSchema = z.enum([
  'unsupported_version',
  'invalid_contract',
  'duplicate_event_conflict',
  'session_mismatch',
  'stale_session_generation',
  'stale_task_rotation_generation',
  'stale_focus_generation',
  'stale_request',
  'source_missing',
  'source_unauthorized',
  'source_unlocatable',
  'source_conflict',
  'input_unhealthy',
  'asr_interrupted',
  'provider_failure',
  'session_paused',
  'session_ended',
  'timeout',
  'internal',
]);
export type LocalErrorCode = z.infer<typeof LocalErrorCodeSchema>;

export const LocalErrorSchema = z
  .object({
    formatVersion: FormatVersionSchema,
    sessionId: IdentifierSchema,
    sessionGeneration: GenerationSchema,
    errorId: IdentifierSchema,
    code: LocalErrorCodeSchema,
    message: NonBlankTextSchema,
    retryable: z.boolean(),
    occurredAt: TimestampSchema,
    requestId: IdentifierSchema.optional(),
    sourceId: IdentifierSchema.optional(),
    inputRoute: InputRouteSchema.optional(),
  })
  .strict();
export type LocalError = z.infer<typeof LocalErrorSchema>;

export const RequestKindSchema = z.enum(['newFocus', 'continuation']);
export type RequestKind = z.infer<typeof RequestKindSchema>;

/** A request is bound to one card/focus snapshot and a fixed set of source IDs. */
export const ModelRequestSchema = z
  .object({
    formatVersion: FormatVersionSchema,
    sessionId: IdentifierSchema,
    sessionGeneration: GenerationSchema,
    cardId: IdentifierSchema,
    focusGeneration: GenerationSchema,
    requestId: IdentifierSchema,
    requestKind: RequestKindSchema,
    sourceIds: NonEmptyUniqueIdentifiersSchema,
    createdAt: TimestampSchema,
  })
  .strict();
export type ModelRequest = z.infer<typeof ModelRequestSchema>;

const SuccessfulRequestResultSchema = z
  .object({
    formatVersion: FormatVersionSchema,
    sessionId: IdentifierSchema,
    sessionGeneration: GenerationSchema,
    cardId: IdentifierSchema,
    focusGeneration: GenerationSchema,
    requestId: IdentifierSchema,
    requestKind: RequestKindSchema,
    status: z.literal('succeeded'),
    sourceIds: NonEmptyUniqueIdentifiersSchema,
    card: ResponseCardSchema,
    completedAt: TimestampSchema,
  })
  .strict()
  .superRefine((result, context) => {
    if (
      result.card.sessionId !== result.sessionId ||
      result.card.sessionGeneration !== result.sessionGeneration ||
      result.card.cardId !== result.cardId ||
      result.card.focusGeneration !== result.focusGeneration ||
      result.card.status !== 'current'
    ) {
      context.addIssue({
        code: 'custom',
        path: ['card'],
        message:
          'A successful result must contain the current card bound to the same session, focus, and card IDs',
      });
    }
    const cardSourceIds = new Set(result.card.sources.map((source) => source.sourceId));
    for (const sourceId of result.sourceIds) {
      if (!cardSourceIds.has(sourceId)) {
        context.addIssue({
          code: 'custom',
          path: ['sourceIds'],
          message: 'The result card must retain every source used by its request',
        });
        break;
      }
    }
  });

const FailedRequestResultSchema = z
  .object({
    formatVersion: FormatVersionSchema,
    sessionId: IdentifierSchema,
    sessionGeneration: GenerationSchema,
    cardId: IdentifierSchema,
    focusGeneration: GenerationSchema,
    requestId: IdentifierSchema,
    requestKind: RequestKindSchema,
    status: z.literal('failed'),
    sourceIds: NonEmptyUniqueIdentifiersSchema,
    error: LocalErrorSchema,
    completedAt: TimestampSchema,
  })
  .strict()
  .superRefine((result, context) => {
    if (
      result.error.sessionId !== result.sessionId ||
      result.error.sessionGeneration !== result.sessionGeneration ||
      result.error.requestId !== result.requestId
    ) {
      context.addIssue({
        code: 'custom',
        path: ['error'],
        message: 'A request error must match its request session and request ID',
      });
    }
  });

export const ModelRequestResultSchema = z.discriminatedUnion('status', [
  SuccessfulRequestResultSchema,
  FailedRequestResultSchema,
]);
export type ModelRequestResult = z.infer<typeof ModelRequestResultSchema>;

const InputRouteStatusChangedEventSchema = z
  .object({
    ...EventEnvelopeFields,
    type: z.literal('input.route.statusChanged'),
    inputRoute: InputRouteSchema,
    status: InputRouteStatusSchema,
    taskId: IdentifierSchema.nullable(),
    taskRotationGeneration: GenerationSchema.nullable(),
  })
  .strict()
  .superRefine((event, context) => {
    if ((event.taskId === null) !== (event.taskRotationGeneration === null)) {
      context.addIssue({
        code: 'custom',
        path: ['taskRotationGeneration'],
        message: 'taskId and taskRotationGeneration must either both be present or both be null',
      });
    }
  });

const SessionStartedEventSchema = z
  .object({
    ...EventEnvelopeFields,
    type: z.literal('session.started'),
    inputRoutes: z.array(InputRouteStateSchema).max(2),
  })
  .strict()
  .superRefine((event, context) => {
    const routes = new Set<InputRoute>();
    event.inputRoutes.forEach((route, index) => {
      if (
        route.sessionId !== event.sessionId ||
        route.sessionGeneration !== event.sessionGeneration
      ) {
        context.addIssue({
          code: 'custom',
          path: ['inputRoutes', index],
          message: 'A session event cannot contain a route from another session generation',
        });
      }
      if (routes.has(route.inputRoute)) {
        context.addIssue({
          code: 'custom',
          path: ['inputRoutes', index, 'inputRoute'],
          message: 'Input routes must be unique',
        });
      }
      routes.add(route.inputRoute);
    });
  });

const SessionResumedEventSchema = z
  .object({
    ...EventEnvelopeFields,
    type: z.literal('session.resumed'),
    inputRoutes: z.array(InputRouteStateSchema).max(2),
  })
  .strict()
  .superRefine((event, context) => {
    const routes = new Set<InputRoute>();
    event.inputRoutes.forEach((route, index) => {
      if (
        route.sessionId !== event.sessionId ||
        route.sessionGeneration !== event.sessionGeneration
      ) {
        context.addIssue({
          code: 'custom',
          path: ['inputRoutes', index],
          message: 'A session event cannot contain a route from another session generation',
        });
      }
      if (routes.has(route.inputRoute)) {
        context.addIssue({
          code: 'custom',
          path: ['inputRoutes', index, 'inputRoute'],
          message: 'Input routes must be unique',
        });
      }
      routes.add(route.inputRoute);
    });
  });

const SessionPausedEventSchema = z
  .object({
    ...EventEnvelopeFields,
    type: z.literal('session.paused'),
    reason: z.enum(['user', 'inputFailure', 'serviceFailure']),
  })
  .strict();
const SessionEmergencyStoppedEventSchema = z
  .object({ ...EventEnvelopeFields, type: z.literal('session.emergencyStopped') })
  .strict();
const SessionEndedEventSchema = z
  .object({
    ...EventEnvelopeFields,
    type: z.literal('session.ended'),
    reason: z.enum(['user', 'emergencyStop']),
  })
  .strict();

const MicrophoneSpeechStartedEventSchema = z
  .object({
    ...EventEnvelopeFields,
    type: z.literal('microphone.speechStarted'),
    inputRoute: z.literal('microphone'),
    taskId: IdentifierSchema,
    taskRotationGeneration: GenerationSchema,
    utteranceId: IdentifierSchema,
  })
  .strict();

const AsrPartialEventSchema = z
  .object({
    ...EventEnvelopeFields,
    type: z.literal('asr.utterance.partial'),
    inputRoute: InputRouteSchema,
    taskId: IdentifierSchema,
    taskRotationGeneration: GenerationSchema,
    utteranceId: IdentifierSchema,
    revision: PositiveRevisionSchema,
    text: NonBlankTextSchema,
  })
  .strict();
const AsrFinalEventSchema = z
  .object({
    ...EventEnvelopeFields,
    type: z.literal('asr.utterance.final'),
    inputRoute: InputRouteSchema,
    taskId: IdentifierSchema,
    taskRotationGeneration: GenerationSchema,
    utteranceId: IdentifierSchema,
    revision: PositiveRevisionSchema,
    text: NonBlankTextSchema,
  })
  .strict();
const AsrSegmentEndedEventSchema = z
  .object({
    ...EventEnvelopeFields,
    type: z.literal('asr.segment.ended'),
    inputRoute: InputRouteSchema,
    taskId: IdentifierSchema,
    taskRotationGeneration: GenerationSchema,
    utteranceId: IdentifierSchema,
  })
  .strict();

const GenerationRequestedEventSchema = z
  .object({
    ...EventEnvelopeFields,
    type: z.literal('generation.requested'),
    request: ModelRequestSchema,
  })
  .strict()
  .superRefine((event, context) => {
    if (
      event.request.sessionId !== event.sessionId ||
      event.request.sessionGeneration !== event.sessionGeneration
    ) {
      context.addIssue({
        code: 'custom',
        path: ['request'],
        message: 'A request must match its event session identity',
      });
    }
  });
const GenerationResultEventSchema = z
  .object({
    ...EventEnvelopeFields,
    type: z.literal('generation.result'),
    result: ModelRequestResultSchema,
  })
  .strict()
  .superRefine((event, context) => {
    if (
      event.result.sessionId !== event.sessionId ||
      event.result.sessionGeneration !== event.sessionGeneration
    ) {
      context.addIssue({
        code: 'custom',
        path: ['result'],
        message: 'A result must match its event session identity',
      });
    }
  });
const ErrorReportedEventSchema = z
  .object({ ...EventEnvelopeFields, type: z.literal('error.reported'), error: LocalErrorSchema })
  .strict()
  .superRefine((event, context) => {
    if (
      event.error.sessionId !== event.sessionId ||
      event.error.sessionGeneration !== event.sessionGeneration
    ) {
      context.addIssue({
        code: 'custom',
        path: ['error'],
        message: 'An error must match its event session identity',
      });
    }
  });

/** Strict, versioned inputs to the single-writer Node session process. */
export const LocalEventSchema = z.discriminatedUnion('type', [
  SessionStartedEventSchema,
  SessionResumedEventSchema,
  SessionPausedEventSchema,
  SessionEmergencyStoppedEventSchema,
  SessionEndedEventSchema,
  InputRouteStatusChangedEventSchema,
  MicrophoneSpeechStartedEventSchema,
  AsrPartialEventSchema,
  AsrFinalEventSchema,
  AsrSegmentEndedEventSchema,
  GenerationRequestedEventSchema,
  GenerationResultEventSchema,
  ErrorReportedEventSchema,
]);
export type LocalEvent = z.infer<typeof LocalEventSchema>;

export const RendererSessionStatusSchema = z.enum([
  'observing',
  'userSpeaking',
  'paused',
  'ended',
  'error',
]);
export type RendererSessionStatus = z.infer<typeof RendererSessionStatusSchema>;

export const RendererStateSchema = z
  .object({
    formatVersion: FormatVersionSchema,
    sessionId: IdentifierSchema,
    sessionGeneration: GenerationSchema,
    status: RendererSessionStatusSchema,
    inputRoutes: z.array(InputRouteStateSchema).max(2),
    currentCard: ResponseCardSchema.nullable(),
    history: z.array(ResponseCardSchema),
    pendingRequests: z.array(ModelRequestSchema),
    lastError: LocalErrorSchema.nullable(),
    updatedAt: TimestampSchema,
  })
  .strict()
  .superRefine((state, context) => {
    const routes = new Set<InputRoute>();
    state.inputRoutes.forEach((route, index) => {
      if (
        route.sessionId !== state.sessionId ||
        route.sessionGeneration !== state.sessionGeneration
      ) {
        context.addIssue({
          code: 'custom',
          path: ['inputRoutes', index],
          message: 'Route state must match the renderer session',
        });
      }
      if (routes.has(route.inputRoute)) {
        context.addIssue({
          code: 'custom',
          path: ['inputRoutes', index, 'inputRoute'],
          message: 'Input routes must be unique',
        });
      }
      routes.add(route.inputRoute);
    });

    if (state.currentCard !== null) {
      if (state.currentCard.status !== 'current') {
        context.addIssue({
          code: 'custom',
          path: ['currentCard', 'status'],
          message: 'currentCard must have current status',
        });
      }
      if (
        state.currentCard.sessionId !== state.sessionId ||
        state.currentCard.sessionGeneration !== state.sessionGeneration
      ) {
        context.addIssue({
          code: 'custom',
          path: ['currentCard'],
          message: 'Current card must match the renderer session',
        });
      }
    }

    const cardIds = new Set<string>();
    if (state.currentCard !== null) cardIds.add(state.currentCard.cardId);
    state.history.forEach((card, index) => {
      if (card.status === 'current') {
        context.addIssue({
          code: 'custom',
          path: ['history', index, 'status'],
          message: 'History cards cannot be current',
        });
      }
      if (
        card.sessionId !== state.sessionId ||
        card.sessionGeneration !== state.sessionGeneration
      ) {
        context.addIssue({
          code: 'custom',
          path: ['history', index],
          message: 'History card must match the renderer session',
        });
      }
      if (cardIds.has(card.cardId)) {
        context.addIssue({
          code: 'custom',
          path: ['history', index, 'cardId'],
          message: 'A card cannot appear twice or be current and historical',
        });
      }
      cardIds.add(card.cardId);
    });

    const requestIds = new Set<string>();
    state.pendingRequests.forEach((request, index) => {
      if (
        request.sessionId !== state.sessionId ||
        request.sessionGeneration !== state.sessionGeneration
      ) {
        context.addIssue({
          code: 'custom',
          path: ['pendingRequests', index],
          message: 'Request must match the renderer session',
        });
      }
      if (requestIds.has(request.requestId)) {
        context.addIssue({
          code: 'custom',
          path: ['pendingRequests', index, 'requestId'],
          message: 'Pending request IDs must be unique',
        });
      }
      requestIds.add(request.requestId);
    });

    if (
      state.lastError !== null &&
      (state.lastError.sessionId !== state.sessionId ||
        state.lastError.sessionGeneration !== state.sessionGeneration)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['lastError'],
        message: 'Last error must match the renderer session',
      });
    }
  });
export type RendererState = z.infer<typeof RendererStateSchema>;
