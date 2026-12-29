import {
  CONTRACT_FORMAT_VERSION,
  IdentifierSchema,
  NonBlankTextSchema,
  TimestampSchema,
} from '@urgency/contracts';
import { z } from 'zod';
import { findConflictEvidence } from './content/analysis.js';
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

const DECISION_CUES = /(?:决定|确认|敲定|通过|定为|批准|暂停|继续上线|更换方案|调整为|更新为)/u;
const OPEN_OR_QUESTION =
  /(?:[?？]|是否|能否|可否|要不要|请(?:你|您)?确认|请(?:你|您)?决定|需要(?:进一步)?确认|待确认|尚未|还没有|未能|未获|取决于|前提(?:是|在于)?)/u;
const CONDITIONAL_OR_FUTURE =
  /(?:如果|若|一旦|取决于|前提(?:是|在于)?|我(?:们)?会|我(?:们)?将|计划|准备|打算|预计|拟定|考虑|建议|可以先|之后再|届时)/u;
const EXPLICITLY_COMPLETED =
  /(?:已(?:经)?决定|决定了|正式决定|(?:会议|会上|双方|团队|项目组|管理层|委员会|公司|负责人|我(?:们)?)决定|已(?:经)?确认|确认了|已敲定|敲定了|已(?:经)?通过|通过了|已(?:经)?批准|批准了|确定为|定为)/u;
const REPORTED_SPEECH =
  /(?:据说|听说|转述|有人(?:刚才)?(?:说|表示|提到|确认|说明|指出)|(?:同事|对方|某人|他人|他|她).{0,12}(?:说|表示|提到|确认|说明|指出|认为))/u;
const NEGATED_COMMITMENT =
  /(?:不会|不(?:会|将|负责|确认|提交|安排|提供|完成)|没有答应|没答应|未答应|没有承诺|未承诺|拒绝|不打算|不准备)/u;

function decisionDisposition(
  text: string,
  conflict: boolean,
): 'confirmed' | 'proposed' | 'unresolved' | null {
  if (conflict) return 'unresolved';
  if (!DECISION_CUES.test(text)) return null;
  if (REPORTED_SPEECH.test(text)) return 'unresolved';
  if (OPEN_OR_QUESTION.test(text)) return 'unresolved';
  if (CONDITIONAL_OR_FUTURE.test(text)) return 'proposed';
  if (EXPLICITLY_COMPLETED.test(text)) return 'confirmed';
  // A bare “确认/决定” can describe an activity; it is not proof of a decision.
  return null;
}

function isActionItem(text: string): boolean {
  return (
    !NEGATED_COMMITMENT.test(text) &&
    /(?:待办|我(?:们)?会|我(?:们)?将|我承诺|我负责(?:安排|跟进|完成|提供|确认|提交|复核|处理|交付)|由.{1,16}负责.{0,16}(?:安排|跟进|完成|提供|确认|提交|复核|处理|交付)|跟进.{0,12}(?:完成|提供|确认|提交|复核)|安排.{0,12}(?:完成|提供|确认|提交|复核)|需要.{0,12}(?:完成|提供|确认|提交|复核)|请(?:你|您)?(?:完成|提供|确认|提交|复核))/u.test(
      text,
    )
  );
}

function isUserCommitment(text: string): boolean {
  return (
    !NEGATED_COMMITMENT.test(text) &&
    /(?:我(?:们)?会|我(?:们)?将|我承诺|我负责|由我负责)/u.test(text) &&
    /(?:完成|提供|确认|提交|复核|跟进|安排|处理|交付|发送|发来)/u.test(text)
  );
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
  const evidence = records.map(({ source }) => ({
    sourceId: source.sourceId,
    sourceKind: source.sourceKind,
    attribution: source.attribution,
    textExcerpt: source.text,
    locator: source.locator,
  }));
  const conflictSourceIds = new Set<string>();
  for (let index = 1; index < evidence.length; index += 1) {
    for (const source of findConflictEvidence(evidence.slice(0, index + 1))) {
      conflictSourceIds.add(source.sourceId);
    }
  }
  const decisions = records.flatMap(({ source }) => {
    const disposition = decisionDisposition(source.text, conflictSourceIds.has(source.sourceId));
    return disposition === null
      ? []
      : [{ text: excerpt(source.text), sourceIds: [source.sourceId], disposition }];
  });
  const actionItems = records.flatMap(({ source }) => {
    if (!isActionItem(source.text)) return [];
    const owner =
      source.sourceKind === 'userUtterance' && isUserCommitment(source.text)
        ? source.attribution.actorId
        : null;
    return [{ text: excerpt(source.text), sourceIds: [source.sourceId], owner }];
  });
  const unresolvedQuestions = records.flatMap(({ source }) => {
    if (!OPEN_OR_QUESTION.test(source.text) && !conflictSourceIds.has(source.sourceId)) return [];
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

export function buildMeetingSummarySafely(
  input: SummaryInput,
  builder: (value: SummaryInput) => MeetingSummary = buildMeetingSummary,
): MeetingSummary | null {
  try {
    return builder(input);
  } catch {
    return null;
  }
}
