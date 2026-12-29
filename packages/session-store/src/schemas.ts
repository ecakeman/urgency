import {
  FormatVersionSchema,
  GenerationSchema,
  IdentifierSchema,
  LocalEventSchema,
  NonBlankTextSchema,
  NonEmptyUniqueIdentifiersSchema,
  RendererStateSchema,
  ResponseCardSchema,
  SourceSchema,
  TimestampSchema,
} from '@urgency/contracts';
import { z } from 'zod';

export const SessionStatusSchema = z.enum(['observing', 'paused', 'ended']);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const SessionRecordSchema = z
  .object({
    sessionId: IdentifierSchema,
    sessionGeneration: GenerationSchema,
    startedAt: TimestampSchema,
    updatedAt: TimestampSchema,
    status: SessionStatusSchema,
  })
  .strict()
  .superRefine((session, context) => {
    if (Date.parse(session.updatedAt) < Date.parse(session.startedAt)) {
      context.addIssue({
        code: 'custom',
        path: ['updatedAt'],
        message: 'updatedAt must not precede startedAt',
      });
    }
  });
export type SessionRecord = z.infer<typeof SessionRecordSchema>;

export const SessionRecoveryStateSchema = z
  .object({
    sessionId: IdentifierSchema,
    sessionGeneration: GenerationSchema,
    savedAt: TimestampSchema,
    status: SessionStatusSchema,
    currentCardId: IdentifierSchema.nullable(),
    focusGeneration: GenerationSchema.nullable(),
  })
  .strict()
  .superRefine((state, context) => {
    if ((state.currentCardId === null) !== (state.focusGeneration === null)) {
      context.addIssue({
        code: 'custom',
        path: ['currentCardId'],
        message: 'Card ID and focus generation must either both be present or both be null',
      });
    }
  });
export type SessionRecoveryState = z.infer<typeof SessionRecoveryStateSchema>;

const SummaryClaimSchema = z
  .object({
    text: NonBlankTextSchema,
    sourceIds: NonEmptyUniqueIdentifiersSchema,
  })
  .strict();

const SummaryDecisionSchema = z
  .object({
    text: NonBlankTextSchema,
    sourceIds: NonEmptyUniqueIdentifiersSchema,
    disposition: z.enum(['confirmed', 'proposed', 'unresolved']),
  })
  .strict();

const SummaryActionSchema = z
  .object({
    text: NonBlankTextSchema,
    sourceIds: NonEmptyUniqueIdentifiersSchema,
    owner: NonBlankTextSchema.nullable(),
  })
  .strict();

export const MeetingSummarySchema = z
  .object({
    formatVersion: FormatVersionSchema,
    summaryId: IdentifierSchema,
    sessionId: IdentifierSchema,
    sessionGeneration: GenerationSchema,
    createdAt: TimestampSchema,
    topics: z.array(SummaryClaimSchema),
    discussionPoints: z.array(SummaryClaimSchema),
    decisions: z.array(SummaryDecisionSchema),
    actionItems: z.array(SummaryActionSchema),
    unresolvedQuestions: z.array(SummaryClaimSchema),
  })
  .strict();
export type MeetingSummary = z.infer<typeof MeetingSummarySchema>;

export const NodeSessionSnapshotSchema = z
  .object({
    rendererState: RendererStateSchema.nullable(),
    currentCard: ResponseCardSchema.nullable(),
    history: z.array(ResponseCardSchema),
    stableFinals: z
      .array(z.object({ event: LocalEventSchema, source: SourceSchema }).strict())
      .superRefine((records, context) => {
        const eventIds = new Set<string>();
        const sourceIds = new Set<string>();
        records.forEach(({ event, source }, index) => {
          if (event.type !== 'asr.utterance.final') {
            context.addIssue({
              code: 'custom',
              path: [index, 'event'],
              message: 'Only stable final events may be stored in a node snapshot',
            });
            return;
          }
          if (eventIds.has(event.eventId)) {
            context.addIssue({
              code: 'custom',
              path: [index, 'event', 'eventId'],
              message: 'Stable final event IDs must be unique',
            });
          }
          if (sourceIds.has(source.sourceId)) {
            context.addIssue({
              code: 'custom',
              path: [index, 'source', 'sourceId'],
              message: 'Stable final source IDs must be unique',
            });
          }
          eventIds.add(event.eventId);
          sourceIds.add(source.sourceId);
          if (
            source.sessionId !== event.sessionId ||
            source.sessionGeneration !== event.sessionGeneration ||
            source.text !== event.text
          ) {
            context.addIssue({
              code: 'custom',
              path: [index, 'source'],
              message: 'A stable final source must match its event identity and text',
            });
          }
        });
      }),
    summary: MeetingSummarySchema.nullable(),
  })
  .strict()
  .superRefine((snapshot, context) => {
    const state = snapshot.rendererState;
    const cards = [
      ...(snapshot.currentCard === null ? [] : [snapshot.currentCard]),
      ...snapshot.history,
    ];
    if (state === null) {
      if (cards.length > 0 || snapshot.stableFinals.length > 0 || snapshot.summary !== null) {
        context.addIssue({
          code: 'custom',
          path: ['rendererState'],
          message: 'A content-bearing snapshot requires renderer session identity',
        });
      }
      return;
    }

    const seenCards = new Set<string>();
    cards.forEach((card, index) => {
      if (
        card.sessionId !== state.sessionId ||
        card.sessionGeneration !== state.sessionGeneration
      ) {
        context.addIssue({
          code: 'custom',
          path: ['currentCard', index],
          message: 'Snapshot cards must match the renderer session',
        });
      }
      if (seenCards.has(card.cardId)) {
        context.addIssue({
          code: 'custom',
          path: ['history', index, 'cardId'],
          message: 'Snapshot card IDs must be unique',
        });
      }
      seenCards.add(card.cardId);
    });
    if (snapshot.currentCard !== null && snapshot.currentCard.status !== 'current') {
      context.addIssue({
        code: 'custom',
        path: ['currentCard', 'status'],
        message: 'The node snapshot current card must be current',
      });
    }
    snapshot.history.forEach((card, index) => {
      if (card.status === 'current') {
        context.addIssue({
          code: 'custom',
          path: ['history', index, 'status'],
          message: 'Node snapshot history cannot contain a current card',
        });
      }
    });
    const projectedCurrent =
      state.view.kind === 'response' || state.view.kind === 'continuation'
        ? state.view.card
        : state.view.kind === 'error'
          ? state.view.lastCard
          : null;
    if (projectedCurrent?.cardId !== snapshot.currentCard?.cardId) {
      context.addIssue({
        code: 'custom',
        path: ['currentCard'],
        message: 'The Node snapshot current card must match the renderer projection',
      });
    }
    if (
      state.history.map((card) => card.cardId).join('\0') !==
      snapshot.history.map((card) => card.cardId).join('\0')
    ) {
      context.addIssue({
        code: 'custom',
        path: ['history'],
        message: 'The Node snapshot history must match the renderer projection',
      });
    }
    snapshot.stableFinals.forEach(({ event, source }, index) => {
      if (
        event.type === 'asr.utterance.final' &&
        (event.sessionId !== state.sessionId ||
          event.sessionGeneration !== state.sessionGeneration ||
          source.sessionId !== state.sessionId ||
          source.sessionGeneration !== state.sessionGeneration)
      ) {
        context.addIssue({
          code: 'custom',
          path: ['stableFinals', index],
          message: 'Snapshot final records must match the renderer session',
        });
      }
    });
    if (
      snapshot.summary !== null &&
      (snapshot.summary.sessionId !== state.sessionId ||
        snapshot.summary.sessionGeneration !== state.sessionGeneration)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['summary'],
        message: 'Snapshot summary must match the renderer session',
      });
    }
  });
export type NodeSessionSnapshot = z.infer<typeof NodeSessionSnapshotSchema>;

const TokenUsageMetricsSchema = z
  .object({
    inputTokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    outputTokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict()
  .refine(
    (usage) => {
      const values = Object.values(usage);
      return values.length > 0 && values.every((value) => value !== undefined);
    },
    { message: 'Token usage must contain at least one defined final metric' },
  );

const AudioDurationUsageSchema = z
  .object({
    audioSeconds: z.number().finite().nonnegative(),
  })
  .strict();

const UsageMetricsSchema = z.union([TokenUsageMetricsSchema, AudioDurationUsageSchema]);

export const UsageOutboxInputSchema = z
  .object({
    operationId: IdentifierSchema,
    leaseId: IdentifierSchema,
    usage: UsageMetricsSchema,
    createdAt: TimestampSchema,
  })
  .strict();

export const UsageOutboxEntrySchema = UsageOutboxInputSchema.extend({
  sendStatus: z.literal('pending'),
}).strict();
export type UsageOutboxEntry = z.infer<typeof UsageOutboxEntrySchema>;
