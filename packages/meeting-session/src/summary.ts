import {
  CONTRACT_FORMAT_VERSION,
  IdentifierSchema,
  NonBlankTextSchema,
  TimestampSchema,
} from '@urgency/contracts';
import { z } from 'zod';
import type { StableFinalRecord } from './types.js';

const SummaryClaimSchema = z
  .object({ text: NonBlankTextSchema, sourceIds: z.array(IdentifierSchema).min(1) })
  .strict();
const SummaryDecisionSchema = z
  .object({
    text: NonBlankTextSchema,
    sourceIds: z.array(IdentifierSchema).min(1),
    disposition: z.enum(['confirmed', 'proposed', 'unresolved']),
  })
  .strict();
const SummaryActionSchema = z
  .object({
    text: NonBlankTextSchema,
    sourceIds: z.array(IdentifierSchema).min(1),
    owner: NonBlankTextSchema.nullable(),
  })
  .strict();

/** Mirrors the Node storage adapter's summary shape; this package does not persist it. */
export const MeetingSummarySchema = z
  .object({
    formatVersion: z.literal(CONTRACT_FORMAT_VERSION),
    summaryId: IdentifierSchema,
    sessionId: IdentifierSchema,
    sessionGeneration: z.number().int().nonnegative(),
    createdAt: TimestampSchema,
    topics: z.array(SummaryClaimSchema),
    discussionPoints: z.array(SummaryClaimSchema),
    decisions: z.array(SummaryDecisionSchema),
    actionItems: z.array(SummaryActionSchema),
    unresolvedQuestions: z.array(SummaryClaimSchema),
  })
  .strict();
export type MeetingSummary = z.infer<typeof MeetingSummarySchema>;

type SummaryInput = {
  sessionId: string;
  sessionGeneration: number;
  createdAt: string;
  records: readonly StableFinalRecord[];
};

function excerpt(text: string): string {
  const normalized = text.trim().replace(/\s+/gu, ' ');
  return normalized.length <= 220 ? normalized : `${normalized.slice(0, 217)}…`;
}

export function buildMeetingSummary(input: SummaryInput): MeetingSummary {
  const records = input.records.filter((record) => record.source.availability === 'available');
  const claims = records.map(({ source }) => ({
    text: excerpt(source.text),
    sourceIds: [source.sourceId],
  }));
  const topics = records
    .filter(({ source }) => source.sourceKind === 'meetingQuote')
    .map(({ source }) => ({ text: excerpt(source.text), sourceIds: [source.sourceId] }));
  const decisions = records.flatMap(({ source }) => {
    if (!/(?:决定|确认|敲定|通过|定为)/u.test(source.text)) return [];
    const disposition = /(?:尚未|还没有|未能|待确认)/u.test(source.text)
      ? ('unresolved' as const)
      : /(?:建议|考虑|可以先)/u.test(source.text)
        ? ('proposed' as const)
        : ('confirmed' as const);
    return [{ text: excerpt(source.text), sourceIds: [source.sourceId], disposition }];
  });
  const actionItems = records.flatMap(({ source }) => {
    if (!/(?:负责|跟进|安排|我会|需要.*(?:完成|提供|确认))/u.test(source.text)) return [];
    const owner =
      source.sourceKind === 'userUtterance' && /我(?:会|将|负责)/u.test(source.text)
        ? source.attribution.actorId
        : null;
    return [{ text: excerpt(source.text), sourceIds: [source.sourceId], owner }];
  });
  const unresolvedQuestions = records.flatMap(({ source }) => {
    if (!/(?:[?？]|是否|能否|可否|尚未确认|还没有确认|取决于)/u.test(source.text)) return [];
    return [{ text: excerpt(source.text), sourceIds: [source.sourceId] }];
  });
  return MeetingSummarySchema.parse({
    formatVersion: CONTRACT_FORMAT_VERSION,
    summaryId: `summary-${input.sessionId}-${input.sessionGeneration}`,
    sessionId: input.sessionId,
    sessionGeneration: input.sessionGeneration,
    createdAt: input.createdAt,
    topics,
    discussionPoints: claims,
    decisions,
    actionItems,
    unresolvedQuestions,
  });
}
