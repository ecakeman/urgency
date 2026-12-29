import { z } from 'zod';
import {
  normalized,
  cleanTranscriptText,
  extractConditionPairs,
  extractRequestObject,
  rolesMentioned,
  valuesMentioned,
} from './analysis.js';
import type { GenerationContext, ModelDraft } from '../types.js';

const SourceIdsSchema = z
  .array(z.string().min(1))
  .min(1)
  .refine((sourceIds) => new Set(sourceIds).size === sourceIds.length);

export const NewFocusDraftSchema = z
  .object({
    kind: z.literal('newFocus'),
    focus: z.string().trim().min(1).max(1200),
    naturalSupplement: z.string().trim().min(1).max(2000),
    speakableExpression: z.string().trim().min(1).max(2000),
    sourceIds: SourceIdsSchema,
  })
  .strict();

export const ContinuationDraftSchema = z
  .object({
    kind: z.literal('continuation'),
    naturalSupplement: z.string().trim().min(1).max(2000),
    speakableExpression: z.string().trim().min(1).max(2000),
    sourceIds: SourceIdsSchema,
  })
  .strict();

const NoSupplementDraftSchema = z
  .object({
    kind: z.literal('noSupplement'),
    reason: z.enum(['responseComplete', 'nothingHelpful']),
  })
  .strict();

export const ModelDraftSchema = z.discriminatedUnion('kind', [
  NewFocusDraftSchema,
  ContinuationDraftSchema,
  NoSupplementDraftSchema,
]);

const VAGUE_COPY =
  /(?:合成(?:场景|用户发言)\s*[:：]|^(?:需要(?:先)?(?:对齐|澄清)(?:[:：]|$)|请自行核实)|(?:原话|转写|模型|系统)(?:提出|提到|认为)|相关.{0,24}(?:其他约束|等事项)|(?:这个|该)条件.{0,12}(?:下一步|后续)|(?:你|用户)(?:已经|刚才).{0,12}(?:本轮回应|本轮内容|说过的内容)|确认清楚.{0,12}(?:回复|继续)(?:下一步|后续))/u;
const GENERIC_WORDS = new Set([
  '需要',
  '确认',
  '明确',
  '相关',
  '当前',
  '本轮',
  '回应',
  '安排',
  '条件',
  '信息',
  '是否',
  '具体',
  '已经',
  '可以',
  '提供',
  '发过来',
]);

export function semanticTerms(text: string): string[] {
  const result = new Set<string>();
  for (const segment of text.match(/[\p{Script=Han}A-Za-z\d]{2,}/gu) ?? []) {
    const chars = Array.from(segment);
    if (chars.length <= 10 && chars.length >= 3 && !GENERIC_WORDS.has(segment)) result.add(segment);
    for (let index = 0; index + 2 < chars.length; index += 1) {
      const triple = chars.slice(index, index + 3).join('');
      if (!GENERIC_WORDS.has(triple)) result.add(triple);
    }
    for (let index = 0; index + 1 < chars.length; index += 1) {
      const pair = chars.slice(index, index + 2).join('');
      if (!GENERIC_WORDS.has(pair)) result.add(pair);
    }
  }
  return [...result];
}

function issue(message: string, parsed: ModelDraft): { parsed: ModelDraft; issues: string[] } {
  return { parsed, issues: [message] };
}

export function validateDraft(
  draft: unknown,
  context: GenerationContext,
): { parsed: ModelDraft | null; issues: string[] } {
  const parsed = ModelDraftSchema.safeParse(draft);
  if (!parsed.success)
    return { parsed: null, issues: ['draft does not match the strict output contract'] };
  const value = parsed.data as ModelDraft;
  if (context.request.requestKind === 'newFocus' && value.kind !== 'newFocus') {
    return { parsed: value, issues: ['new-focus request requires one new-focus card'] };
  }
  if (context.request.requestKind === 'continuation' && value.kind === 'newFocus') {
    return { parsed: value, issues: ['continuation request cannot replace the current focus'] };
  }
  if (value.kind === 'noSupplement') return { parsed: value, issues: [] };
  const allowedIds = new Set(context.request.sourceIds);
  if (value.sourceIds.some((sourceId) => !allowedIds.has(sourceId))) {
    return issue('draft cites a source outside the frozen request snapshot', value);
  }
  const citedEvidence = context.evidence.filter((item) => value.sourceIds.includes(item.sourceId));
  const citedText = citedEvidence.map((item) => cleanTranscriptText(item.textExcerpt)).join(' ');
  const outputText =
    value.kind === 'newFocus'
      ? value.focus + ' ' + value.naturalSupplement + ' ' + value.speakableExpression
      : value.naturalSupplement + ' ' + value.speakableExpression;
  if (VAGUE_COPY.test(outputText))
    return issue('draft uses generic filler instead of meeting-specific content', value);

  if (value.kind === 'newFocus') {
    const focus = normalized(value.focus);
    const anchors = semanticTerms(citedText);
    const covered = anchors.filter((term) => normalized(outputText).includes(normalized(term)));
    const exactLongAnchor = anchors.some(
      (term) => term.length >= 4 && normalized(focus).includes(normalized(term)),
    );
    if (!exactLongAnchor && covered.length < 2) {
      return issue('draft does not retain enough topic and action detail from its source', value);
    }
    const object = extractRequestObject(citedText);
    if (object !== null) {
      const requestAnchors = semanticTerms(object).filter((term) => term.length >= 2);
      if (!requestAnchors.some((term) => normalized(outputText).includes(normalized(term)))) {
        return issue('draft omits the concrete object of the request', value);
      }
    }
    const requiredValues = valuesMentioned(citedText);
    if (requiredValues.some((mentioned) => !valuesMentioned(outputText).includes(mentioned))) {
      return issue('draft omits a date, threshold, or amount from its cited source', value);
    }
    const requiredRoles = rolesMentioned(citedText);
    if (
      requiredRoles.some(
        (role) =>
          !outputText.includes(role) && !(role.endsWith('负责人') && /由谁负责/u.test(outputText)),
      )
    ) {
      return issue('draft omits an explicit decision or action role', value);
    }
    const condition = extractConditionPairs(citedText)[0];
    if (condition !== undefined) {
      const conditionTerms = semanticTerms(condition.condition).filter((term) => term.length >= 3);
      const impactTerms = semanticTerms(condition.consequence).filter((term) => term.length >= 3);
      if (
        !conditionTerms.some((term) => normalized(outputText).includes(normalized(term))) ||
        !impactTerms.some((term) => normalized(outputText).includes(normalized(term)))
      ) {
        return issue('draft drops the condition or its decision impact', value);
      }
      if (
        condition.question &&
        /(?:若|如果|当).{0,70}(?:就|则|需要|必须)/u.test(outputText) &&
        normalized(outputText).includes(normalized(condition.condition)) &&
        normalized(outputText).includes(normalized(condition.consequence))
      ) {
        return issue('draft turns an open conditional question into a settled consequence', value);
      }
    }
  } else {
    const currentCard = context.currentCard;
    const currentTurn = citedEvidence
      .filter((item) => item.sourceKind === 'userUtterance')
      .map((item) => item.textExcerpt)
      .join(' ');
    if (currentCard === null || currentTurn.length === 0) {
      return issue('continuation lacks the current card or stable user turn', value);
    }
    const requiredTerms = semanticTerms(currentCard.focus).filter((term) => term.length >= 3);
    const hasOpenItem = requiredTerms.some((term) =>
      normalized(outputText).includes(normalized(term)),
    );
    if (!hasOpenItem) return issue('continuation does not name the concrete omitted item', value);
    const userTerms = semanticTerms(currentTurn).filter((term) => term.length >= 3);
    if (!userTerms.some((term) => normalized(value.naturalSupplement).includes(normalized(term)))) {
      return issue('continuation does not acknowledge what the user actually said', value);
    }
  }

  const evidenceVerbatim = normalized(citedText);
  const unsupportedNumbers = valuesMentioned(outputText).filter(
    (mentioned) => !valuesMentioned(citedText).includes(mentioned),
  );
  if (unsupportedNumbers.length > 0)
    return issue('draft introduces a number or date absent from its cited evidence', value);
  const unsupportedAssertion = outputText.match(
    /[^。！？!?]{0,80}(?:确定为|已签字|已经签字|承诺|同意了|已经完成|完成交付|由[^。！？!?]{1,20}负责(?:安排|执行|交付|完成))[^。！？!?]{0,80}/u,
  )?.[0];
  if (
    unsupportedAssertion !== undefined &&
    !evidenceVerbatim.includes(normalized(unsupportedAssertion))
  ) {
    return issue(
      'draft makes an attribution, commitment, or concrete fact unsupported by evidence',
      value,
    );
  }
  return { parsed: value, issues: [] };
}
