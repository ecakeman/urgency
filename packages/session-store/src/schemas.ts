import {
  FormatVersionSchema,
  GenerationSchema,
  IdentifierSchema,
  NonBlankTextSchema,
  NonEmptyUniqueIdentifiersSchema,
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
