import { z } from 'zod';
import { ContinuationSchema, ResponseCardSchema } from './cards.js';
import {
  FormatVersionSchema,
  GenerationSchema,
  IdentifierSchema,
  LocalErrorSchema,
  NonEmptyUniqueIdentifiersSchema,
  TimestampSchema,
  sameSession,
} from './shared.js';

export const RequestKindSchema = z.enum(['newFocus', 'continuation']);
export type RequestKind = z.infer<typeof RequestKindSchema>;

/** One async operation is pinned to a target card/focus and a source snapshot. */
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

const NewFocusOutcomeSchema = z
  .object({ kind: z.literal('newFocus'), card: ResponseCardSchema })
  .strict();
const ContinuationOutcomeSchema = z
  .object({ kind: z.literal('continuation'), continuation: ContinuationSchema })
  .strict();
const NoSupplementOutcomeSchema = z
  .object({
    kind: z.literal('noSupplement'),
    reason: z.enum(['responseComplete', 'nothingHelpful']),
  })
  .strict();
const FailedOutcomeSchema = z
  .object({ kind: z.literal('failed'), error: LocalErrorSchema })
  .strict();

export const RequestOutcomeSchema = z.discriminatedUnion('kind', [
  NewFocusOutcomeSchema,
  ContinuationOutcomeSchema,
  NoSupplementOutcomeSchema,
  FailedOutcomeSchema,
]);
export type RequestOutcome = z.infer<typeof RequestOutcomeSchema>;

/**
 * Results carry the request snapshot so the receiver can compare it with its
 * pending request before applying any outcome. No-supplement is a valid result.
 */
export const ModelRequestResultSchema = z
  .object({
    formatVersion: FormatVersionSchema,
    request: ModelRequestSchema,
    outcome: RequestOutcomeSchema,
    completedAt: TimestampSchema,
  })
  .strict()
  .superRefine((result, context) => {
    const request = result.request;
    if (Date.parse(result.completedAt) < Date.parse(request.createdAt)) {
      context.addIssue({
        code: 'custom',
        path: ['completedAt'],
        message: 'completedAt must not precede request creation',
      });
    }

    if (result.outcome.kind === 'newFocus') {
      const card = result.outcome.card;
      if (request.requestKind !== 'newFocus') {
        context.addIssue({
          code: 'custom',
          path: ['outcome', 'kind'],
          message: 'A new-focus result needs a new-focus request',
        });
      }
      if (
        !sameSession(card, request) ||
        card.cardId !== request.cardId ||
        card.focusGeneration !== request.focusGeneration ||
        card.status !== 'current'
      ) {
        context.addIssue({
          code: 'custom',
          path: ['outcome', 'card'],
          message: 'New-focus card identity must match its request',
        });
      }
      if (card.continuations.length !== 0) {
        context.addIssue({
          code: 'custom',
          path: ['outcome', 'card', 'continuations'],
          message: 'A new-focus result cannot contain a continuation',
        });
      }
      const primarySourceIds = new Set(
        card.sources
          .filter((source) => source.sourceKind !== 'aiSummary')
          .map((source) => source.sourceId),
      );
      if (
        primarySourceIds.size !== request.sourceIds.length ||
        request.sourceIds.some((sourceId) => !primarySourceIds.has(sourceId))
      ) {
        context.addIssue({
          code: 'custom',
          path: ['outcome', 'card', 'sources'],
          message: 'A new card must contain exactly the primary sources from its request snapshot',
        });
      }
      if (Date.parse(card.createdAt) < Date.parse(request.createdAt)) {
        context.addIssue({
          code: 'custom',
          path: ['outcome', 'card', 'createdAt'],
          message: 'Card creation cannot precede its request',
        });
      }
    }

    if (result.outcome.kind === 'continuation') {
      if (request.requestKind !== 'continuation') {
        context.addIssue({
          code: 'custom',
          path: ['outcome', 'kind'],
          message: 'A continuation result needs a continuation request',
        });
      }
      if (Date.parse(result.outcome.continuation.createdAt) < Date.parse(request.createdAt)) {
        context.addIssue({
          code: 'custom',
          path: ['outcome', 'continuation', 'createdAt'],
          message: 'Continuation creation cannot precede its request',
        });
      }
      if (
        result.outcome.continuation.sourceIds.some(
          (sourceId) => !request.sourceIds.includes(sourceId),
        )
      ) {
        context.addIssue({
          code: 'custom',
          path: ['outcome', 'continuation', 'sourceIds'],
          message: 'A continuation can cite only sources from its request snapshot',
        });
      }
    }

    if (result.outcome.kind === 'noSupplement' && request.requestKind !== 'continuation') {
      context.addIssue({
        code: 'custom',
        path: ['outcome', 'kind'],
        message: 'No-supplement is valid only for a continuation request',
      });
    }

    if (result.outcome.kind === 'failed') {
      const error = result.outcome.error;
      if (!sameSession(error, request) || error.requestId !== request.requestId) {
        context.addIssue({
          code: 'custom',
          path: ['outcome', 'error'],
          message: 'Request error identity must match its request',
        });
      }
    }
  });
export type ModelRequestResult = z.infer<typeof ModelRequestResultSchema>;
