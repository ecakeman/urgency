import { z } from 'zod';
import {
  FormatVersionSchema,
  GenerationSchema,
  IdentifierSchema,
  NonBlankTextSchema,
  NonEmptyUniqueIdentifiersSchema,
  TimestampSchema,
} from './shared.js';
import { SourceSchema, type Source } from './sources.js';

export const ContinuationSchema = z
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

export type CardTimeFields = {
  status: CardStatus;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
};

export function validateCardTimes(card: CardTimeFields, context: z.RefinementCtx): void {
  const createdAt = Date.parse(card.createdAt);
  const updatedAt = Date.parse(card.updatedAt);
  if (updatedAt < createdAt) {
    context.addIssue({
      code: 'custom',
      path: ['updatedAt'],
      message: 'updatedAt must not precede createdAt',
    });
  }
  if (card.status === 'current' && card.expiresAt !== null) {
    const expiresAt = Date.parse(card.expiresAt);
    if (expiresAt < createdAt || expiresAt < updatedAt) {
      context.addIssue({
        code: 'custom',
        path: ['expiresAt'],
        message: 'A current card cannot expire before it was created or last updated',
      });
    }
  }
}

/** One card is one focus; the strict shape rejects parallel candidates. */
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
    validateCardTimes(card, context);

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
          const basis = sourcesById.get(sourceId);
          if (
            sourceId === source.sourceId ||
            basis === undefined ||
            basis.sourceKind === 'aiSummary'
          ) {
            context.addIssue({
              code: 'custom',
              path: ['sources', index, 'locator', 'basedOnSourceIds'],
              message:
                'AI summaries must cite existing primary sources and cannot cite themselves or another summary',
            });
          }
        }
      }
      if (source.sourceKind === 'userCorrection' && source.correctsSourceId === source.sourceId) {
        context.addIssue({
          code: 'custom',
          path: ['sources', index, 'correctsSourceId'],
          message: 'A correction cannot correct itself',
        });
      }
      const correctedSource =
        source.sourceKind === 'userCorrection'
          ? sourcesById.get(source.correctsSourceId)
          : undefined;
      if (source.sourceKind === 'userCorrection' && correctedSource === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['sources', index, 'correctsSourceId'],
          message: 'A correction must point to a source present on this card',
        });
      }
      if (
        source.sourceKind === 'userCorrection' &&
        (correctedSource?.sourceKind === 'aiSummary' ||
          correctedSource?.sourceKind === 'userCorrection')
      ) {
        context.addIssue({
          code: 'custom',
          path: ['sources', index, 'correctsSourceId'],
          message:
            'A correction can target only an original source, never another correction or summary',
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
export type CurrentResponseCard = Omit<ResponseCard, 'status'> & { status: 'current' };
export type HistoricalResponseCard = Omit<ResponseCard, 'status'> & {
  status: 'historical' | 'expired';
};
