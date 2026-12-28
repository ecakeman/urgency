import { z } from 'zod';
import {
  CardStatusSchema,
  ResponseCardSchema,
  validateCardTimes,
  type ResponseCard,
} from './cards.js';
import { SourceKindSchema } from './sources.js';
import {
  AsrStatusSchema,
  CaptureStatusSchema,
  ConnectionStatusSchema,
  DeviceStatusSchema,
  FormatVersionSchema,
  IdentifierSchema,
  InputRouteSchema,
  LocalErrorSchema,
  NonBlankTextSchema,
  NonEmptyUniqueIdentifiersSchema,
  PermissionStatusSchema,
  TimestampSchema,
  sameSession,
  validateInputRouteAvailability,
  type LocalError,
} from './shared.js';

export const RendererSessionStatusSchema = z.enum([
  'observing',
  'user-speaking',
  'paused',
  'ended',
]);
export type RendererSessionStatus = z.infer<typeof RendererSessionStatusSchema>;

/** UI-safe route facts; task IDs and transition state stay in the Node process. */
export const RendererInputRouteSchema = z
  .object({
    inputRoute: InputRouteSchema,
    permissionStatus: PermissionStatusSchema,
    deviceStatus: DeviceStatusSchema,
    connectionStatus: ConnectionStatusSchema,
    captureStatus: CaptureStatusSchema,
    asrStatus: AsrStatusSchema,
    updatedAt: TimestampSchema,
  })
  .strict()
  .superRefine(validateInputRouteAvailability);
export type RendererInputRoute = z.infer<typeof RendererInputRouteSchema>;

export const RendererSourceReferenceSchema = z
  .object({
    sourceId: IdentifierSchema,
    sourceKind: SourceKindSchema,
  })
  .strict();
export type RendererSourceReference = z.infer<typeof RendererSourceReferenceSchema>;

export const RendererContinuationSchema = z
  .object({
    continuationId: IdentifierSchema,
    naturalSupplement: NonBlankTextSchema,
    speakableExpression: NonBlankTextSchema,
    sourceIds: NonEmptyUniqueIdentifiersSchema,
    createdAt: TimestampSchema,
  })
  .strict();
export type RendererContinuation = z.infer<typeof RendererContinuationSchema>;

/** Public card projection omits raw source text, attribution IDs, and document IDs. */
export const RendererCardSchema = z
  .object({
    formatVersion: FormatVersionSchema,
    sessionId: IdentifierSchema,
    sessionGeneration: z.number().int().nonnegative(),
    cardId: IdentifierSchema,
    focusGeneration: z.number().int().nonnegative(),
    status: CardStatusSchema,
    focus: NonBlankTextSchema,
    naturalSupplement: NonBlankTextSchema,
    speakableExpression: NonBlankTextSchema,
    sources: z.array(RendererSourceReferenceSchema).min(1),
    continuations: z.array(RendererContinuationSchema),
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
    expiresAt: TimestampSchema.nullable(),
  })
  .strict()
  .superRefine((card, context) => {
    validateCardTimes(card, context);
    const sourceIds = new Set<string>();
    card.sources.forEach((source, index) => {
      if (sourceIds.has(source.sourceId)) {
        context.addIssue({
          code: 'custom',
          path: ['sources', index, 'sourceId'],
          message: 'Renderer source references must be unique',
        });
      }
      sourceIds.add(source.sourceId);
    });
    const continuationIds = new Set<string>();
    card.continuations.forEach((continuation, index) => {
      if (continuationIds.has(continuation.continuationId)) {
        context.addIssue({
          code: 'custom',
          path: ['continuations', index, 'continuationId'],
          message: 'Renderer continuation IDs must be unique',
        });
      }
      continuationIds.add(continuation.continuationId);
      if (continuation.sourceIds.some((sourceId) => !sourceIds.has(sourceId))) {
        context.addIssue({
          code: 'custom',
          path: ['continuations', index, 'sourceIds'],
          message: 'Renderer continuation references must exist on this card',
        });
      }
    });
  });
export type RendererCard = z.infer<typeof RendererCardSchema>;

export function toRendererCard(card: ResponseCard): RendererCard {
  const parsed = ResponseCardSchema.parse(card);
  return RendererCardSchema.parse({
    formatVersion: parsed.formatVersion,
    sessionId: parsed.sessionId,
    sessionGeneration: parsed.sessionGeneration,
    cardId: parsed.cardId,
    focusGeneration: parsed.focusGeneration,
    status: parsed.status,
    focus: parsed.focus,
    naturalSupplement: parsed.naturalSupplement,
    speakableExpression: parsed.speakableExpression,
    sources: parsed.sources.map((source) => ({
      sourceId: source.sourceId,
      sourceKind: source.sourceKind,
    })),
    continuations: parsed.continuations,
    createdAt: parsed.createdAt,
    updatedAt: parsed.updatedAt,
    expiresAt: parsed.expiresAt,
  });
}

export const RendererErrorCodeSchema = z.enum([
  'inputUnavailable',
  'sourceUnavailable',
  'serviceUnavailable',
  'sessionPaused',
  'sessionEnded',
]);
export const RendererRecoveryActionSchema = z.enum([
  'checkInput',
  'reviewSources',
  'retry',
  'resume',
  'close',
  'none',
]);
export const RendererErrorSchema = z
  .object({
    code: RendererErrorCodeSchema,
    recoveryAction: RendererRecoveryActionSchema,
    occurredAt: TimestampSchema,
  })
  .strict()
  .superRefine((error, context) => {
    const requiredAction = {
      inputUnavailable: 'checkInput',
      sourceUnavailable: 'reviewSources',
      sessionPaused: 'resume',
      sessionEnded: 'close',
    } as const;
    if (
      error.code in requiredAction &&
      error.recoveryAction !== requiredAction[error.code as keyof typeof requiredAction]
    ) {
      context.addIssue({
        code: 'custom',
        path: ['recoveryAction'],
        message: 'Recovery action does not match the public error code',
      });
    }
    if (
      error.code === 'serviceUnavailable' &&
      error.recoveryAction !== 'retry' &&
      error.recoveryAction !== 'none'
    ) {
      context.addIssue({
        code: 'custom',
        path: ['recoveryAction'],
        message: 'A service error can only offer retry or no action',
      });
    }
  });
export type RendererError = z.infer<typeof RendererErrorSchema>;

export function toRendererError(value: LocalError): RendererError {
  const error = LocalErrorSchema.parse(value);
  let code: z.infer<typeof RendererErrorCodeSchema> = 'serviceUnavailable';
  let recoveryAction: z.infer<typeof RendererRecoveryActionSchema> = error.retryable
    ? 'retry'
    : 'none';
  if (error.code === 'input_unhealthy' || error.code === 'asr_interrupted') {
    code = 'inputUnavailable';
    recoveryAction = 'checkInput';
  } else if (
    error.code === 'source_missing' ||
    error.code === 'source_unauthorized' ||
    error.code === 'source_unlocatable' ||
    error.code === 'source_conflict'
  ) {
    code = 'sourceUnavailable';
    recoveryAction = 'reviewSources';
  } else if (error.code === 'session_paused') {
    code = 'sessionPaused';
    recoveryAction = 'resume';
  } else if (error.code === 'session_ended') {
    code = 'sessionEnded';
    recoveryAction = 'close';
  }
  return RendererErrorSchema.parse({ code, recoveryAction, occurredAt: error.occurredAt });
}

export const RendererViewSchema = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('noCard') }).strict(),
    z.object({ kind: z.literal('response'), card: RendererCardSchema }).strict(),
    z.object({ kind: z.literal('continuation'), card: RendererCardSchema }).strict(),
    z
      .object({
        kind: z.literal('error'),
        error: RendererErrorSchema,
        lastCard: RendererCardSchema.nullable(),
      })
      .strict(),
  ])
  .superRefine((view, context) => {
    if (view.kind === 'response' || view.kind === 'continuation') {
      if (view.card.status !== 'current') {
        context.addIssue({
          code: 'custom',
          path: ['card', 'status'],
          message: 'Displayed card must be current',
        });
      }
      if (view.kind === 'response' && view.card.continuations.length > 0) {
        context.addIssue({
          code: 'custom',
          path: ['card', 'continuations'],
          message: 'A card with a continuation must use the continuation view',
        });
      }
      if (view.kind === 'continuation' && view.card.continuations.length === 0) {
        context.addIssue({
          code: 'custom',
          path: ['card', 'continuations'],
          message: 'The continuation view needs at least one same-card continuation',
        });
      }
    }
    if (view.kind === 'error' && view.lastCard !== null && view.lastCard.status !== 'current') {
      context.addIssue({
        code: 'custom',
        path: ['lastCard', 'status'],
        message: 'An error may retain only the last current card',
      });
    }
  });
export type RendererView = z.infer<typeof RendererViewSchema>;

/** Explicit UI states prevent empty-card or missing-error inference. */
export const RendererStateSchema = z
  .object({
    formatVersion: FormatVersionSchema,
    sessionId: IdentifierSchema,
    sessionGeneration: z.number().int().nonnegative(),
    status: RendererSessionStatusSchema,
    inputRoutes: z.array(RendererInputRouteSchema).max(2),
    view: RendererViewSchema,
    history: z.array(RendererCardSchema),
    updatedAt: TimestampSchema,
  })
  .strict()
  .superRefine((state, context) => {
    const routeNames = new Set<string>();
    state.inputRoutes.forEach((route, index) => {
      if (routeNames.has(route.inputRoute)) {
        context.addIssue({
          code: 'custom',
          path: ['inputRoutes', index, 'inputRoute'],
          message: 'Renderer input routes must be unique',
        });
      }
      routeNames.add(route.inputRoute);
    });

    let currentCard: RendererCard | null = null;
    if (state.view.kind === 'response' || state.view.kind === 'continuation') {
      currentCard = state.view.card;
    }
    if (state.view.kind === 'error') {
      currentCard = state.view.lastCard;
      if (state.view.error.code === 'sessionPaused' && state.status !== 'paused') {
        context.addIssue({
          code: 'custom',
          path: ['status'],
          message: 'A sessionPaused error requires paused session status',
        });
      }
      if (state.view.error.code === 'sessionEnded' && state.status !== 'ended') {
        context.addIssue({
          code: 'custom',
          path: ['status'],
          message: 'A sessionEnded error requires ended session status',
        });
      }
      if (
        state.status === 'ended' &&
        state.view.error.recoveryAction !== 'close' &&
        state.view.error.recoveryAction !== 'none'
      ) {
        context.addIssue({
          code: 'custom',
          path: ['view', 'error', 'recoveryAction'],
          message: 'An ended session cannot offer a recovery or retry action',
        });
      }
    }

    const cardIds = new Set<string>();
    if (currentCard !== null) {
      if (!sameSession(state, currentCard)) {
        context.addIssue({
          code: 'custom',
          path: ['view'],
          message: 'Displayed card must match the renderer session',
        });
      }
      cardIds.add(currentCard.cardId);
    }
    state.history.forEach((card, index) => {
      if (card.status === 'current') {
        context.addIssue({
          code: 'custom',
          path: ['history', index, 'status'],
          message: 'History cards cannot be current',
        });
      }
      if (!sameSession(state, card)) {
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
          message: 'A card cannot be current and historical or repeated',
        });
      }
      cardIds.add(card.cardId);
    });
  });
export type RendererState = z.infer<typeof RendererStateSchema>;
