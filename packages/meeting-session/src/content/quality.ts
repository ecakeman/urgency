import { z } from 'zod';
import {
  normalized,
  cleanTranscriptText,
  conflictDetails,
  extractConditionPairs,
  extractDeadlineAction,
  extractRequestObject,
  rolesMentioned,
  valuesMentioned,
} from './analysis.js';
import type { ContextEvidence, GenerationContext, ModelDraft } from '../types.js';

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

function claimKey(text: string): string {
  return normalized(text).replace(/已经/gu, '已');
}

type Attribution = { readonly person: string; readonly object: string; readonly action: string };

function attributions(text: string): Attribution[] {
  const result: Attribution[] = [];
  for (const match of text.matchAll(
    /([\p{Script=Han}]{2,4})(负责(?!人)|担任)([^，,。；;！？?]{1,24})/gu,
  )) {
    const person = match[1]!.trim();
    if (/(?:谁|哪位|哪个)/u.test(person)) continue;
    result.push({ person, action: match[2]!, object: match[3]!.trim() });
  }
  for (const match of text.matchAll(
    /([^，,。；;！？?]{1,24}?)由([\p{Script=Han}]{2,4})(负责|担任)/gu,
  )) {
    const person = match[2]!.trim();
    if (/(?:谁|哪位|哪个)/u.test(person)) continue;
    result.push({ person, action: match[3]!, object: match[1]!.trim() });
  }
  for (const match of text.matchAll(
    /([^，,。；;！？?]{1,24}?)(负责人|责任人|决策人|决策者|审批人)(?:是(?!否)|为)([\p{Script=Han}]{2,4})/gu,
  )) {
    const person = match[3]!.trim();
    if (/(?:谁|哪位|哪个)/u.test(person)) continue;
    result.push({ person, action: match[2]!, object: match[1]!.trim() });
  }
  return result;
}

function attributionAction(action: string): string {
  if (/(?:负责|负责人|责任人)/u.test(action)) return 'responsibility';
  if (/(?:决定|决策人|决策者)/u.test(action)) return 'decision';
  if (/(?:审批|审批人)/u.test(action)) return 'approval';
  return claimKey(action);
}

function attributionSupported(claim: string, citedText: string): boolean {
  const source = attributions(citedText);
  return attributions(claim).some((candidate) =>
    source.some((supported) => {
      const samePerson = claimKey(candidate.person) === claimKey(supported.person);
      const sameAction =
        attributionAction(candidate.action) === attributionAction(supported.action);
      const candidateObject = claimKey(candidate.object)
        .replace(/^(?:的|本次|当前)/u, '')
        .replace(/的$/u, '');
      const supportedObject = claimKey(supported.object)
        .replace(/^(?:的|本次|当前)/u, '')
        .replace(/的$/u, '');
      const sameObject = candidateObject.length >= 2 && candidateObject === supportedObject;
      return samePerson && sameAction && sameObject;
    }),
  );
}

function claimSupported(claim: string, citedText: string): boolean {
  return claimKey(citedText).includes(claimKey(claim)) || attributionSupported(claim, citedText);
}

function userCommitmentSupported(claim: string, userText: string): boolean {
  const key = claimKey(claim);
  const normalizedUserText = claimKey(userText);
  const perspectiveVariants = [
    key,
    key.replace(/^你刚才说会/u, '我会'),
    key.replace(/^你会/u, '我会'),
    key.replace(/^你已答应/u, '我答应').replace(/^你答应/u, '我答应'),
    key.replace(/^你承诺/u, '我承诺'),
    key.replace(/^你已承诺/u, '我承诺'),
    key.replace(/^用户已答应/u, '我答应').replace(/^用户答应/u, '我答应'),
    key.replace(/^用户已承诺/u, '我承诺').replace(/^用户承诺/u, '我承诺'),
    key.replace(/^本人承诺/u, '我承诺'),
  ];
  return perspectiveVariants.some((variant) => normalizedUserText.includes(variant));
}

function directRequestDeadline(text: string): string | null {
  const clauses = cleanTranscriptText(text).split(/[。！？!?；;,，]/u);
  for (const clause of clauses) {
    if (extractRequestObject(clause) === null) continue;
    const deadline = clause.match(
      /(?:在)?((?:下周|本周|周)[一二三四五六日天]|(?:下月|本月)?[零〇一二两三四五六七八九十百千万亿\d]+月[零〇一二两三四五六七八九十百千万亿\d]+日|\d{1,4}年\d{1,2}月\d{1,2}日)(之前|前|之内|内)(?=.{0,24}(?:确认|决定|明确|核准|敲定|提交|完成|落实|安排))/u,
    );
    if (deadline !== null) return deadline[1]! + deadline[2]!;
  }
  return null;
}

function canonicalValue(value: string): string {
  const chineseDigits: Readonly<Record<string, number>> = {
    零: 0,
    〇: 0,
    一: 1,
    二: 2,
    两: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
  };
  const chineseNumber = (input: string): number | null => {
    if (/^\d+(?:\.\d+)?$/u.test(input)) return Number(input);
    let total = 0;
    let section = 0;
    let current = 0;
    let decimalDigits = '';
    let decimal = false;
    let hasValue = false;
    for (const char of input) {
      if (char === '点') {
        decimal = true;
        continue;
      }
      if (Object.hasOwn(chineseDigits, char)) {
        hasValue = true;
        const digit = chineseDigits[char]!;
        if (decimal) decimalDigits += String(digit);
        else current = current * 10 + digit;
        continue;
      }
      const smallUnits: Readonly<Record<string, number>> = { 十: 10, 百: 100, 千: 1_000 };
      const bigUnits: Readonly<Record<string, number>> = { 万: 10_000, 亿: 100_000_000 };
      if (Object.hasOwn(smallUnits, char)) {
        hasValue = true;
        section += (current || 1) * smallUnits[char]!;
        current = 0;
      } else if (Object.hasOwn(bigUnits, char)) {
        hasValue = true;
        total += (section + current || 1) * bigUnits[char]!;
        section = 0;
        current = 0;
      } else {
        return null;
      }
    }
    if (!hasValue) return null;
    const integer = total + section + current;
    return decimalDigits.length === 0 ? integer : Number(`${integer}.${decimalDigits}`);
  };
  const percentage = value.match(/^百分之(.+)$/u);
  if (percentage !== null) {
    const number = chineseNumber(percentage[1]!);
    if (number !== null) return `${number}%`;
  }
  const percent = value.match(/^([零〇一二两三四五六七八九十百千万亿点\d.]+)%$/u);
  if (percent !== null) {
    const number = chineseNumber(percent[1]!);
    if (number !== null) return `${number}%`;
  }
  const date = value.match(
    /^([零〇一二两三四五六七八九十百千万亿\d]+)月([零〇一二两三四五六七八九十百千万亿\d]+)日$/u,
  );
  if (date !== null) {
    const month = chineseNumber(date[1]!);
    const day = chineseNumber(date[2]!);
    if (month !== null && day !== null) return `${month}月${day}日`;
  }
  return claimKey(value);
}

function phraseRepresented(text: string, phrase: string): boolean {
  const textKey = normalized(text);
  const phraseKey = normalized(phrase);
  if (textKey.includes(phraseKey)) return true;
  const phraseValues = valuesMentioned(phrase);
  const textValues = new Set(valuesMentioned(text).map(canonicalValue));
  if (phraseValues.some((value) => !textValues.has(canonicalValue(value)))) return false;
  const topicTerms = semanticTerms(phrase).filter(
    (term) =>
      term.length >= 3 &&
      !phraseValues.some((value) => {
        const valueKey = normalized(value);
        const termKey = normalized(term);
        return valueKey.includes(termKey) || termKey.includes(valueKey);
      }),
  );
  return topicTerms.length === 0
    ? phraseValues.length > 0
    : topicTerms.some((term) => textKey.includes(normalized(term)));
}

function claimIsQuestion(clause: string, claim: string): boolean {
  const start = clause.indexOf(claim);
  if (start < 0) return false;
  const before = clause.slice(Math.max(0, start - 16), start).trimEnd();
  const after = clause.slice(start + claim.length).trimStart();
  return (
    /(?:谁|哪位|哪个|哪天|几号|什么时候|什么时间|何时|哪里|什么地点|什么|是否|要不要|能否|可否|吗|呢)$/u.test(
      claim,
    ) ||
    /(?:是否|是不是|要不要|能否|可否)$/u.test(before) ||
    /^(?:吗|呢|对吗|是不是|是否|要不要|能否|可否|[？?])/u.test(after) ||
    /^(?:(?:在|于|具体|到底|究竟)){0,2}(?:什么时候|哪天|几号|什么时间|何时|哪位|哪个|谁|什么地点)/u.test(
      after,
    ) ||
    /^(?:还是|或者)(?:谁|哪位|哪个|哪天|几号|周[一二三四五六日天]|什么)/u.test(after) ||
    /(?:谁|哪位|哪个).{0,10}(?:负责|担任|决定|审批|安排)/u.test(claim) ||
    /^(?:谁|哪位|哪个).{0,10}(?:负责|担任|决定|审批|安排)/u.test(claim) ||
    /^(?:哪天|几号|什么时候|什么时间|何时|哪里|什么地点|什么).{0,12}(?:是|为|定在|安排在)/u.test(
      claim,
    )
  );
}

function keepsConditionalOutcomeOpen(
  clause: string,
  condition: string,
  consequence: string,
): boolean {
  const content = normalized(clause);
  const consequenceKey = normalized(consequence);
  if (!phraseRepresented(clause, condition)) return false;
  const conditionValues = valuesMentioned(condition).map(canonicalValue);
  const conditionTerms = semanticTerms(condition).filter((term) =>
    conditionValues.every((value) => !normalized(value).includes(normalized(term))),
  );
  const conditionAnchor = conditionTerms
    .filter((term) => content.includes(normalized(term)))
    .sort((left, right) => right.length - left.length)[0];
  const conditionStart =
    conditionAnchor === undefined ? 0 : content.indexOf(normalized(conditionAnchor));
  const conditionEnd =
    conditionAnchor === undefined
      ? conditionStart
      : conditionStart + normalized(conditionAnchor).length;
  const consequenceStart = content.indexOf(consequenceKey, conditionEnd);
  if (consequenceStart < 0) return false;
  const bridge = content.slice(conditionEnd, consequenceStart);
  const after = content.slice(consequenceStart + consequenceKey.length);
  const rawConsequenceStart = clause.indexOf(consequence);
  const hasQuestionPunctuationAfterOutcome =
    rawConsequenceStart >= 0 &&
    /[？?]/u.test(clause.slice(rawConsequenceStart + consequence.length));
  return (
    hasQuestionPunctuationAfterOutcome ||
    /(?:是否|是不是|要不要|能否|可否)/u.test(bridge) ||
    /^(?:吗|呢|是否|是不是|要不要|需不需要|能否|可否|还是|或者)/u.test(after) ||
    /^(?:尚未(?:明确|决定|确认|核准)|仍待(?:明确|决定|确认|核准)|尚待(?:明确|决定|确认|核准)|待(?:明确|决定|确认|核准)|还(?:没|未)(?:明确|决定|确认|核准))/u.test(
      after,
    )
  );
}

function unsupportedGroundingClaim(
  outputText: string,
  citedText: string,
  userText: string,
  commitmentText: string,
): string | null {
  const clauses = outputText
    .split(/[。！？!?；;，,]/u)
    .map((clause) => clause.trim())
    .filter(Boolean);
  for (const clause of clauses) {
    const settled = clause.match(
      /(?:已(?:经)?(?:确定|确认|敲定|安排|排好|定好)|确定为|敲定为|(?:负责人|责任人|决策人|审批人)(?:是(?!否)|为)[\p{Script=Han}]{2,5}|(?:时段|时间|日期|窗口)(?:定在|安排在|是(?!否)|为)(?:周[一二三四五六日天]|(?:下月|本月)?[零〇一二两三四五六七八九十百千万亿\d]+月[零〇一二两三四五六七八九十百千万亿\d]+日|\d{1,4}年\d{1,2}月\d{1,2}日|(?:上午|下午|早上|中午|晚上)?\d{1,2}(?:点|时)(?:\d{1,2}分)?|(?:上午|下午|早上|中午|晚上)|百分之[零〇一二两三四五六七八九十百千万亿点\d]+|\d+(?:\.\d+)?%?)|[\p{Script=Han}]{2,4}(?:已)?被(?:指定|任命|确认|安排)(?:为|担任)[^，,。；;！？?]{0,18})/u,
    )?.[0];
    if (
      settled !== undefined &&
      !claimIsQuestion(clause, settled) &&
      !claimSupported(clause, citedText)
    )
      return clause;

    const attribution = clause.match(
      /(?:由(?!谁(?:来)?|哪位|哪个)[^。！？!?；;]{1,20}(?:负责|担任|决定|审批|执行|安排|交付|完成)|(?:负责人|责任人|决策人|审批人)(?:是(?!否)|为|：|:)[^。！？!?；;]{1,20})/u,
    )?.[0];
    if (
      attribution !== undefined &&
      !claimIsQuestion(clause, attribution) &&
      !claimSupported(clause, citedText)
    )
      return clause;

    const namedAttribution = clause.match(
      /(?:[\p{Script=Han}]{2,4}(?:负责(?!人)|担任)|[\p{Script=Han}]{2,4}是(?:项目|演练|上线|交付)?(?:负责人|责任人|决策人|审批人))/u,
    )?.[0];
    if (namedAttribution !== undefined && !claimIsQuestion(clause, namedAttribution)) {
      const roleNoun =
        /(?:负责人|责任人|决策人|审批人)(?:负责|担任|决定|审批|执行|安排|交付|完成)?$/u.test(
          namedAttribution,
        );
      if (!roleNoun && !claimSupported(clause, citedText)) return clause;
    }
  }
  for (const clause of commitmentText.split(/[。！？!?；;，,]/u).map((part) => part.trim())) {
    const commitment = clause.match(
      /(?:(?:你刚才说会)|(?:我|你|用户|本人|说话人)(?:已经|已)?(?:答应|承诺|同意|会|将|负责|安排|确认|决定|提供|提交|完成))/u,
    )?.[0];
    if (
      commitment !== undefined &&
      !claimIsQuestion(clause, commitment) &&
      !/^(?:请你|请|你能|你这边|需要你|由你)/u.test(clause) &&
      !userCommitmentSupported(clause, userText)
    ) {
      return clause;
    }
  }
  return null;
}

function unsupportedSpeakerAttribution(
  outputText: string,
  citedEvidence: readonly ContextEvidence[],
): string | null {
  const match = outputText.match(
    /(?:[\p{Script=Han}]{2,4}|[A-Za-z][A-Za-z0-9_-]{1,31})(?:刚才|此前|之前|曾经)?(?:说|表示|提到|说明|指出|认为|承诺)/u,
  );
  const report = match?.[0];
  if (report === undefined) return null;
  const anonymousMeetingQuote = citedEvidence.some(
    (item) =>
      item.sourceKind === 'meetingQuote' &&
      item.attribution.kind === 'meetingParticipant' &&
      item.attribution.participantId === null,
  );
  if (!anonymousMeetingQuote) return null;
  const speaker = report
    .replace(/(?:刚才|此前|之前|曾经)(?=说|表示|提到|说明|指出|认为|承诺)/u, '')
    .replace(/(?:说|表示|提到|说明|指出|认为|承诺)$/u, '');
  if (/^(?:我|你|他|她|有人|同事|对方|某人|他人|会议|刚才|此前|之前)$/u.test(speaker)) {
    return null;
  }
  const reportKey = normalized(report);
  const explicitlyTagged = citedEvidence.some((item) =>
    normalized(item.textExcerpt).includes(reportKey),
  );
  return explicitlyTagged ? null : report;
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
  const userText = citedEvidence
    .filter((item) => item.sourceKind === 'userUtterance')
    .map((item) => cleanTranscriptText(item.textExcerpt))
    .join(' ');
  const outputText =
    value.kind === 'newFocus'
      ? value.focus + ' ' + value.naturalSupplement + ' ' + value.speakableExpression
      : value.naturalSupplement + ' ' + value.speakableExpression;
  const commitmentText =
    value.kind === 'newFocus'
      ? value.focus + ' ' + value.naturalSupplement
      : value.naturalSupplement;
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
    const condition = extractConditionPairs(citedText)[0];
    const deadline = extractDeadlineAction(citedText);
    const deadlineObject = deadline === null ? '' : normalized(deadline.object);
    const requestObject = object === null ? '' : normalized(object);
    const deadlineRelevant =
      deadline !== null &&
      (requestObject.length === 0 ||
        requestObject.includes(deadlineObject) ||
        deadlineObject.includes(requestObject));
    const conflict = conflictDetails(citedEvidence);
    const relevantValueText = [
      object ?? '',
      condition?.condition ?? '',
      condition?.consequence ?? '',
      directRequestDeadline(citedText) ?? '',
      deadlineRelevant ? (deadline?.deadline ?? '') : '',
      ...(conflict?.values.map(({ value: item }) => item) ?? []),
    ].join(' ');
    const requiredValues = valuesMentioned(relevantValueText);
    const outputValues = new Set(valuesMentioned(outputText).map(canonicalValue));
    if (requiredValues.some((mentioned) => !outputValues.has(canonicalValue(mentioned)))) {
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
        ![value.focus, value.naturalSupplement, value.speakableExpression].some((field) =>
          field
            .split(/(?<=[。！？!?])/u)
            .some((clause) =>
              keepsConditionalOutcomeOpen(clause, condition.condition, condition.consequence),
            ),
        )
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
  const citedValues = new Set(valuesMentioned(citedText).map(canonicalValue));
  const unsupportedNumbers = valuesMentioned(outputText).filter(
    (mentioned) => !citedValues.has(canonicalValue(mentioned)),
  );
  if (unsupportedNumbers.length > 0)
    return issue('draft introduces a number or date absent from its cited evidence', value);
  const unsupportedGrounding = unsupportedGroundingClaim(
    outputText,
    citedText,
    userText,
    commitmentText,
  );
  if (unsupportedGrounding !== null) {
    return issue(
      'draft makes an attribution, commitment, or settled fact unsupported by cited speaker evidence',
      value,
    );
  }
  const unsupportedSpeaker = unsupportedSpeakerAttribution(outputText, citedEvidence);
  if (unsupportedSpeaker !== null) {
    return issue('draft assigns anonymous meeting speech to an unsupported named speaker', value);
  }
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
