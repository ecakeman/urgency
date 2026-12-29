import type {
  ContextEvidence,
  MeetingCardContext,
  OpportunityAnalysis,
  OpportunityInput,
} from '../types.js';

const GENERIC_TOPIC_TOKENS = new Set([
  '请你',
  '确认',
  '明确',
  '需要',
  '已经',
  '完成',
  '当前',
  '目前',
  '安排',
  '日期',
  '条件',
  '事项',
  '是否',
  '还是',
  '只是',
  '没有',
  '尚未',
  '可以',
  '前提',
  '会议',
  '说法',
  '时间',
  '场景',
  '合成',
  '确定',
  '确认',
  '决定',
  '定为',
  '调整',
  '改为',
  '更新',
  '已经',
]);

const VALUE_PATTERN =
  /(?:百分之[零〇一二两三四五六七八九十百千万亿点\d]+|\d+(?:\.\d+)?%|\d{1,4}年\d{1,2}月\d{1,2}日|\d{1,2}月\d{1,2}日|[零〇一二两三四五六七八九十百千万亿]+月[零〇一二两三四五六七八九十百千万亿]+日|下周[一二三四五六日天]|本周[一二三四五六日天]|周[一二三四五六日天]|\d+(?:\.\d+)?(?:万|千)?元|[零〇一二两三四五六七八九十百千万亿]+(?:万|千)?元|\d+(?:\.\d+)?(?:万|千)?(?:元)?)/gu;
const ROLE_PATTERN = /(?:负责人|决策人|决策者|审批人|责任人|主管|经理)/gu;

export type ConditionPair = {
  readonly condition: string;
  readonly consequence: string;
  readonly question: boolean;
};
export type ConflictDetails = {
  readonly topic: string;
  readonly values: readonly {
    readonly value: string;
    readonly role: string | null;
    readonly context: string;
  }[];
};

export function normalized(text: string): string {
  return text.toLocaleLowerCase().replace(/[\p{P}\p{S}\s]/gu, '');
}

/** Remove fixture framing from transcribed content before analysing or composing it. */
export function cleanTranscriptText(text: string): string {
  return text.replace(/^\s*合成(?:场景|用户发言)\s*[：:]\s*/u, '').trim();
}

export function isReportedQuestion(text: string): boolean {
  return /(?:同事|有人|对方|她本人|他本人).{0,24}(?:问我|问了我|问我能否|问能否)|(?:我已经|我已|我刚刚).{0,24}(?:告诉|回答|回复)/u.test(
    text,
  );
}

export function extractRequestObject(text: string): string | null {
  const content = cleanTranscriptText(text);
  const clauses = content
    .split(/[，,。；;！？?]/u)
    .map((clause) => clause.trim())
    .filter((clause) => clause.length > 0 && !isReportedQuestion(clause));
  let candidate: string | undefined;
  for (const clause of clauses) {
    const candidates = [
      clause.match(/请(?:你)?(.+?)(?:可以吗|好吗|对吗|吗|[？?。！!])?$/u)?.[1],
      clause.match(/你能(?:不能)?(.+?)(?:吗|[？?。！!])?$/u)?.[1],
      clause.match(/你这边(?:能)?(.+?)(?:吗|[？?。！!])?$/u)?.[1],
      clause.match(/(?:能否|能不能|可不可以)(.+?)(?:吗|[？?。！!])?$/u)?.[1],
      clause.match(/(?:请确认|请决定|需要你|由你确认)(.+?)(?:吗|[？?。！!])?$/u)?.[1],
    ];
    candidate = candidates.find((value) => value !== undefined)?.trim();
    if (candidate !== undefined) break;
  }
  if (candidate === undefined) return null;
  const object = candidate
    .replace(/^(?:(?:你|您)(?:这边)?|麻烦你?|请|先|再|把|将)+/u, '')
    .replace(/^(?:告诉我|给我|提供给我|发给我)/u, '')
    .replace(/^在.{1,16}?(?:之前|前|之内|内)(?:完成|确认|决定|明确|落实|核准|提交)?/u, '')
    .replace(/^(?:再确认一下|确认一下|确认下|确认清楚|确认|决定|明确|说明|回复|处理|看一下)/u, '')
    .replace(/(?:可以吗|好吗|对吗|请问|呢|吗|[？?。！!，,])+$/u, '')
    .replace(/(?:发过来|发来|发给我|提供给我|告诉我|给我|交给我|提供)$/u, '')
    .trim();
  return object.length < 4 || /^(?:确认|决定|说明|回复|处理|看一下)$/u.test(object) ? null : object;
}

export function openRequestDetails(
  request: string,
  text: string,
): { readonly pending: readonly string[]; readonly settledFacts: readonly string[] } {
  const parts = request
    .split(/(?:和|及|与)/u)
    .map((part) => part.replace(/^[，,、\s]+|[，,、\s]+$/gu, '').trim())
    .filter(Boolean);
  const clauses = cleanTranscriptText(text)
    .split(/[，,。；;！？?]/u)
    .map((clause) => clause.trim())
    .filter((clause) => clause.length > 0);
  const settled = clauses.filter(
    (clause) =>
      !/(?:[?？]|是否|哪天|几号|什么时间|什么时候|什么地点|哪个|哪位)/u.test(clause) &&
      /(?:已(?:经)?(?:确定|确认|敲定|决定|提供|完成|安排|排好|定好)|确定为|敲定为|已经定为|定为|(?:负责人|责任人|决策人|审批人|时段|时间|日期|窗口)(?:是|为|定在|安排在))/u.test(
        clause,
      ),
  );
  const related = (part: string, clause: string) => {
    const role = part.match(/负责人|责任人|决策人|决策者|审批人/u)?.[0];
    if (role !== undefined) return clause.includes(role);
    const time = part.match(/时段|时间|日期|窗口/u)?.[0];
    if (time !== undefined) return clause.includes(time);
    return normalized(clause).includes(normalized(part));
  };
  const answered = new Set(parts.filter((part) => settled.some((clause) => related(part, clause))));
  return {
    pending: parts.filter((part) => !answered.has(part)),
    settledFacts: settled.filter((clause) => parts.some((part) => related(part, clause))),
  };
}

export function containsDirectAsk(text: string): boolean {
  const content = cleanTranscriptText(text);
  const request = extractRequestObject(content);
  return (
    /(?:请你|你这边|能否|能不能|可不可以|请确认|请决定|需要你|由你确认|你能)/u.test(content) &&
    request !== null &&
    openRequestDetails(request, content).pending.length > 0
  );
}

export function hasConcreteQuestion(text: string): boolean {
  const content = cleanTranscriptText(text);
  if (isReportedQuestion(content) || !/(?:[?？]|是否|能否|可否|要不要|是不是)/u.test(content))
    return false;
  const candidate = content
    .replace(/^(?:那|那么|请问|想问一下|我想问一下)/u, '')
    .replace(/(?:吗|呢|[?？。！!])+/gu, '')
    .replace(/(?:是否|能否|可否|要不要|是不是)/gu, ' ')
    .trim();
  return topicTokens(candidate).size > 0;
}

export function extractOpenItem(text: string): string | null {
  const content = cleanTranscriptText(text);
  const patterns = [
    /(.{2,50}?)(?:仍需|还需|需要)(?:进一步)?(?:确认|明确|核准|敲定|决定)(.{0,30})/u,
    /(.{2,50}?)(?:尚未|还没有|未能|未获|待)(?:得到|完成|进行)?(?:确认|明确|核准|敲定|决定)(.{0,30})/u,
  ];
  for (const pattern of patterns) {
    const match = content.match(pattern);
    if (match === null) continue;
    const item = `${match[1] ?? ''}${match[2] ?? ''}`
      .replace(/^(?:目前|当前|会议中|原计划|相关的?)/u, '')
      .replace(
        /(?:尚未|还没有|未能|未获|待|仍需|还需|需要|进一步|得到|完成|进行|确认|明确|核准|敲定|决定)/gu,
        '',
      )
      .trim();
    if (Array.from(item).length >= 2 && topicTokens(item).size > 0) return item;
  }
  const suffix = content.match(
    /(?:仍需|还需|需要)(?:进一步)?(?:确认|明确|核准|敲定|决定)(.{2,50})/u,
  )?.[1];
  if (suffix !== undefined) {
    const item = suffix.replace(/^(?:这项|该项|相关的?)/u, '').trim();
    if (Array.from(item).length >= 2 && topicTokens(item).size > 0) return item;
  }
  return null;
}

export function hasRiskCondition(text: string): boolean {
  const content = cleanTranscriptText(text);
  return (
    /(?:若|如果|一旦).{0,60}(?:就|则|需要|必须|暂停|改|风险|更换)/u.test(content) ||
    extractConditionPairs(content).length > 0
  );
}

export function hasDecisionBlocker(text: string): boolean {
  const content = cleanTranscriptText(text);
  return (
    /(?:取决于|前提(?:是|在于)?).{2,}/u.test(content) || extractDeadlineAction(content) !== null
  );
}

export function valuesMentioned(text: string): string[] {
  return cleanTranscriptText(text).match(VALUE_PATTERN) ?? [];
}
export function rolesMentioned(text: string): string[] {
  return [...new Set(cleanTranscriptText(text).match(ROLE_PATTERN) ?? [])];
}

export type DeadlineAction = {
  readonly object: string;
  readonly action: string;
  readonly deadline: string;
  readonly boundary: 'before' | 'within';
};

/** Find a dated, concrete pending action; a date alone is not an opportunity. */
export function extractDeadlineAction(text: string): DeadlineAction | null {
  const content = cleanTranscriptText(text);
  const match = content.match(
    /(?:在)?((?:下周|本周|周)[一二三四五六日天]|(?:下月|本月)?[零〇一二两三四五六七八九十百千万亿\d]+月[零〇一二两三四五六七八九十百千万亿\d]+日|\d{1,4}年\d{1,2}月\d{1,2}日)(之前|前|之内|内)/u,
  );
  if (match === null || match.index === undefined) return null;
  const rawPrefix = content.slice(0, match.index);
  if (!/(?:需要|必须|须|应当|应|待|尚未|还没有|未能|计划|准备|打算)/u.test(rawPrefix)) {
    return null;
  }
  if (/(?:已经|已确认|已决定|已完成|完成了|确认了|敲定了)/u.test(rawPrefix)) return null;
  const prefix = rawPrefix
    .replace(/(?:需要|必须|须|应当|应|要|在|于)\s*$/u, '')
    .replace(/(?:尚未|还没有|未能|待|计划|准备|打算)\s*$/u, '')
    .trim();
  const actionMatch = prefix.match(
    /^(.{2,36}?)(确认|决定|核准|敲定|明确|评审|审批|提交|完成|落实|交付|安排)$/u,
  );
  if (actionMatch === null) return null;
  const actionObject = actionMatch[1]!
    .replace(/(?:的|需要|还需|仍需|待|尚未|还没有|未能)+$/u, '')
    .trim();
  const topicObject = actionObject
    .replace(/(?:的)?(?:负责人|责任人|决策人|决策者|审批人)$/u, '')
    .trim();
  const topical = topicTokens(topicObject);
  if (Array.from(topicObject).length < 2 || topical.size === 0) return null;
  const dateValue = match[1]!;
  return {
    object: actionObject,
    action: actionMatch[2]!,
    deadline: dateValue,
    boundary: match[2]!.includes('内') ? 'within' : 'before',
  };
}

export function extractConditionPairs(text: string): ConditionPair[] {
  const results: ConditionPair[] = [];
  const content = cleanTranscriptText(text);
  for (const clause of content.split(/[。！？!?；;]/u)) {
    const dependent = clause.match(
      /^(.{2,80}?)(?:[，,]\s*)?(?:取决于|前提是|前提在于)(.{2,100})$/u,
    );
    if (dependent !== null) {
      results.push({
        condition: dependent[2]!.trim(),
        consequence: dependent[1]!.trim(),
        question: false,
      });
      continue;
    }
    const questionClause = clause.split(/[，,]/u)[0]!.trim();
    const conditionalQuestion = questionClause.match(
      /^(.{2,80}?)(?:时|的情况下)(?:是否|要不要|能否|可否)(.{2,80})$/u,
    );
    if (conditionalQuestion !== null) {
      results.push({
        condition: conditionalQuestion[1]!.trim(),
        consequence: conditionalQuestion[2]!.replace(/[？?。！!]$/u, '').trim(),
        question: true,
      });
      continue;
    }
    const explicit = clause.match(
      /(?:^|[，、；：\s])(?:若|如果|一旦|当(?!前))(.{2,70}?)(?:，|,)?(?:则|就|需要|必须|应该|要)(.{2,90})$/u,
    );
    if (explicit !== null) {
      results.push({
        condition: explicit[1]!.trim(),
        consequence: explicit[2]!.trim(),
        question: false,
      });
      continue;
    }
    const threshold = clause.match(
      /(.{1,50}?(?:达到|超过|高于|低于|未达到|不足).{1,30})(?:，|,)?(?:就|则|需要|必须|要)(.{2,80})$/u,
    );
    if (threshold !== null)
      results.push({
        condition: threshold[1]!.trim(),
        consequence: threshold[2]!.trim(),
        question: false,
      });
  }
  return results;
}

function topicTokens(text: string): Set<string> {
  const stripped = cleanTranscriptText(text)
    .replace(VALUE_PATTERN, ' ')
    .replace(/[，。；：、！？?,.!：;“”‘’\s]/gu, ' ');
  const tokens = new Set<string>();
  for (const segment of stripped.match(/[\p{Script=Han}A-Za-z]{2,}/gu) ?? []) {
    const chars = Array.from(segment);
    if (chars.length <= 12 && !GENERIC_TOPIC_TOKENS.has(segment)) tokens.add(segment);
    for (let index = 0; index + 1 < chars.length; index += 1) {
      const pair = chars.slice(index, index + 2).join('');
      if (!GENERIC_TOPIC_TOKENS.has(pair)) tokens.add(pair);
    }
  }
  return tokens;
}

const MATERIAL_UPDATE =
  /(?:已(?:经)?确认|已(?:经)?决定|已(?:经)?批准|已(?:经)?通过|确定为|敲定为|改为|调整为|新增|完成了|取消了|延期到|提前到|超出|超过|降至|提升至|负责人是)/u;

/** Treat wording-only revisions as the same current issue, while allowing new facts or values through. */
export function isSemanticDuplicate(left: string, right: string): boolean {
  const normalizedLeft = normalized(left);
  const normalizedRight = normalized(right);
  if (normalizedLeft.length === 0 || normalizedRight.length === 0) return false;
  if (normalizedLeft === normalizedRight) return true;
  const leftValues = [...new Set(valuesMentioned(left))].sort();
  const rightValues = [...new Set(valuesMentioned(right))].sort();
  if (JSON.stringify(leftValues) !== JSON.stringify(rightValues)) return false;
  if (MATERIAL_UPDATE.test(right) && !MATERIAL_UPDATE.test(left)) return false;
  const leftTokens = topicTokens(left);
  const rightTokens = topicTokens(right);
  const union = new Set([...leftTokens, ...rightTokens]);
  if (union.size === 0) return false;
  let overlap = 0;
  for (const token of leftTokens) if (rightTokens.has(token)) overlap += 1;
  return overlap / union.size >= 0.84;
}

function sharedTopic(left: string, right: string): string | null {
  const leftTokens = topicTokens(left);
  return (
    [...topicTokens(right)]
      .filter(
        (token) =>
          leftTokens.has(token) && !/(?:已|经|确|定|为|调|整|改|更|新|仍|是|将|了)/u.test(token),
      )
      .sort((a, b) => b.length - a.length || a.localeCompare(b))[0] ?? null
  );
}

function contextForValue(text: string, value: string): string {
  const content = cleanTranscriptText(text);
  const index = content.indexOf(value);
  if (index < 0) return content;
  const start =
    Math.max(
      content.lastIndexOf('。', index),
      content.lastIndexOf('；', index),
      content.lastIndexOf('，', index),
    ) + 1;
  const ends = ['。', '；', '，'].map((mark) => {
    const at = content.indexOf(mark, index + value.length);
    return at < 0 ? content.length : at;
  });
  return content.slice(start, Math.min(...ends)).trim();
}

export function conflictDetails(evidence: readonly ContextEvidence[]): ConflictDetails | null {
  const meetings = evidence.filter((item) => item.sourceKind === 'meetingQuote');
  const latest = meetings.at(-1);
  if (latest === undefined) return null;
  for (let index = meetings.length - 2; index >= 0; index -= 1) {
    const prior = meetings[index]!;
    const topic = sharedTopic(prior.textExcerpt, latest.textExcerpt);
    if (topic === null) continue;
    const priorValues = valuesMentioned(prior.textExcerpt);
    const latestValues = valuesMentioned(latest.textExcerpt);
    const correction = /(?:改为|实际上|只是|并非|不再是|相反|而是|更新为|调整为)/u.test(
      latest.textExcerpt,
    );
    if (new Set([...priorValues, ...latestValues]).size < 2 && !correction) continue;
    const ordered = [
      ...priorValues.map((value) => ({ value, text: prior.textExcerpt })),
      ...latestValues.map((value) => ({ value, text: latest.textExcerpt })),
    ];
    const unique = ordered.filter(
      (item, i) =>
        ordered.findIndex(
          (other) =>
            other.value === item.value &&
            normalized(contextForValue(other.text, other.value)) ===
              normalized(contextForValue(item.text, item.value)),
        ) === i,
    );
    if (unique.length < 2 && !correction) continue;
    return {
      topic,
      values: unique.slice(0, 4).map(({ value, text }) => {
        const context = contextForValue(text, value);
        return { value, role: rolesMentioned(context)[0] ?? null, context };
      }),
    };
  }
  return null;
}

export function findConflictEvidence(evidence: readonly ContextEvidence[]): ContextEvidence[] {
  const details = conflictDetails(evidence);
  if (details === null) return [];
  const meetings = evidence.filter((item) => item.sourceKind === 'meetingQuote');
  const latest = meetings.at(-1)!;
  for (let index = meetings.length - 2; index >= 0; index -= 1) {
    const prior = meetings[index]!;
    if (sharedTopic(prior.textExcerpt, latest.textExcerpt) === details.topic)
      return [prior, latest];
  }
  return [];
}

const REQUIREMENT_TERMS = [
  '异常回退条件',
  '通过标准',
  '验收标准',
  '预算上限',
  '验收窗口',
  '交付日期',
  '时间窗口',
  '可用时段',
  '回退条件',
  '决策者',
  '决策人',
  '责任人',
  '审批人',
  '负责人',
  '时段',
  '时间',
  '日期',
  '预算',
  '报价',
  '租金',
  '费用',
  '金额',
  '门槛',
  '阈值',
  '条件',
  '地点',
  '地址',
].sort((left, right) => right.length - left.length);

function requirementMatches(text: string): string[] {
  const content = cleanTranscriptText(text);
  const matches: { start: number; end: number; term: string }[] = [];
  for (let index = 0; index < content.length; index += 1) {
    const term = REQUIREMENT_TERMS.find((candidate) => content.startsWith(candidate, index));
    if (term === undefined) continue;
    matches.push({ start: index, end: index + term.length, term });
    index += term.length - 1;
  }
  const phrases = matches.map(({ start, term }) => {
    const prefix = content.slice(Math.max(0, start - 18), start);
    const context = prefix
      .split(/[，、；：。,.]|(?:和|及|与)|(?:取决于|前提是|前提在于)/u)
      .at(-1)!
      .replace(
        /^(?:若|如果|一旦|相关|当前|会议中|尚未|还没有|还需|需要|确认|明确|补充|涉及|该项|这项)/u,
        '',
      )
      .replace(/(?:是否确定|是否明确)$/u, '')
      .trim();
    return context.length >= 2 ? context + term : term;
  });
  return phrases.filter(
    (phrase, index) =>
      !phrases.some(
        (other, otherIndex) =>
          otherIndex !== index && other.length > phrase.length && other.includes(phrase),
      ),
  );
}

function normalizedRequirement(text: string): string {
  return normalized(text).replace(/的/gu, '');
}

export function missingContinuationTerms(
  card: MeetingCardContext,
  userText: string,
  priorUserText = '',
): string[] {
  // Natural supplements contain prior-turn acknowledgements (for example, “你刚才说…”).
  // Reusing those sentences as requirements makes a later turn ask the old answer again.
  // The focus and speakable questions carry the stable unresolved slots without that history.
  const cardText = [card.focus, ...card.continuations.map((item) => item.speakableExpression)].join(
    ' ',
  );
  const found = new Set<string>();
  for (const phrase of new Set(requirementMatches(cardText))) {
    const resolvedEarlier = hasResolvedRequirement(priorUserText, phrase);
    if (
      !resolvedEarlier &&
      !hasResolvedRequirement(userText, phrase) &&
      !hasCommittedToRequirement(userText, phrase)
    ) {
      found.add(phrase);
    }
  }
  return [...found];
}

/** A stable meeting statement that explicitly closes or changes the current topic. */
export function isTopicTransfer(text: string): boolean {
  const content = cleanTranscriptText(text);
  return /(?:议题|话题|培训|这项讨论).{0,16}(?:已(?:经)?结束|告一段落)|接下来(?:讨论|进入|转到)|下面(?:讨论|进入|转到)|(?:我们|现在)?转(?:到|向)(?:新的)?(?:议题|话题)|切换到(?:新的)?(?:议题|话题)/u.test(
    content,
  );
}

function hasCommittedToRequirement(userText: string, phrase: string): boolean {
  const needle = normalizedRequirement(phrase);
  return cleanTranscriptText(userText)
    .split(/[。！？!?；;，,]/u)
    .some((clause) => {
      const normalizedClause = normalizedRequirement(clause);
      return (
        normalizedClause.includes(needle) &&
        /(?:我(?:们)?会|我(?:们)?将|我承诺|我负责|计划|准备|打算)/u.test(clause) &&
        /(?:确认|决定|明确|核准|敲定|安排|完成|提供|提交|跟进)/u.test(clause)
      );
    });
}

function hasResolvedRequirement(userText: string, phrase: string): boolean {
  const needle = normalizedRequirement(phrase);
  if (needle.length === 0) return false;
  return userText.split(/[。！？!?；;，,]/u).some((clause) => {
    const normalizedClause = normalizedRequirement(clause);
    const index = normalizedClause.indexOf(needle);
    if (index < 0) return false;
    if (
      /(?:稍后|之后|以后|待补|待定|待确认|还没|尚未|未(?:能|完成|确定|确认|提供)|没有|不清楚|不了解|我(?:们)?会|我(?:们)?将|计划|准备|打算|需要再|之后再)/u.test(
        clause,
      )
    ) {
      return false;
    }
    const after = normalizedClause.slice(index + needle.length);
    return (
      /(?:是|为|在|定于|定在|安排在|确认了|已确认|确定为|已提供|提供了|发来了|已发|由.{1,8}负责)/u.test(
        after,
      ) || valuesMentioned(after).length > 0
    );
  });
}

export function userAnswerSummary(text: string): string {
  const clauses = cleanTranscriptText(text)
    .replace(/^\s*(?:我|我们|这边|目前|已经|刚刚)/u, '')
    .split(/[。！？!?；;]/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const useful = clauses.find((part) =>
    /(?:已|已经|会|将|安排|决定|确认|定在|负责|完成|同意|提供|发来)/u.test(part),
  );
  const chars = Array.from(useful ?? clauses[0] ?? text.trim());
  return chars.length <= 28 ? chars.join('') : chars.slice(0, 27).join('') + '…';
}

export function analyzeOpportunity(input: OpportunityInput): OpportunityAnalysis {
  if (input.trigger === 'user-turn-ended') {
    if (input.currentCard === null) return { kind: 'none' };
    const userText = input.evidence
      .filter((item) => item.sourceKind === 'userUtterance')
      .map((item) => item.textExcerpt)
      .join(' ');
    if (
      missingContinuationTerms(input.currentCard, userText, input.priorUserText ?? '').length === 0
    )
      return { kind: 'none' };
    return {
      kind: 'request',
      classification: 'user-turn-ended',
      sourceIds: input.evidence.map(({ sourceId }) => sourceId),
    };
  }
  const conflictSources = findConflictEvidence(input.evidence);
  if (conflictSources.length > 1)
    return {
      kind: 'request',
      classification: 'fact-conflict',
      sourceIds: conflictSources.map(({ sourceId }) => sourceId),
    };
  const current = input.evidence.at(-1);
  if (current === undefined || current.sourceKind !== 'meetingQuote') return { kind: 'none' };
  const currentText = cleanTranscriptText(current.textExcerpt);
  const previousMeetingEvidence = input.evidence
    .slice(0, -1)
    .filter((item) => item.sourceKind === 'meetingQuote');
  if (
    (input.currentCard !== null && isSemanticDuplicate(input.currentCard.focus, currentText)) ||
    previousMeetingEvidence.some((item) =>
      isSemanticDuplicate(cleanTranscriptText(item.textExcerpt), currentText),
    )
  )
    return { kind: 'none' };
  if (containsDirectAsk(currentText))
    return { kind: 'request', classification: 'direct-request', sourceIds: [current.sourceId] };
  if (hasRiskCondition(currentText) || hasDecisionBlocker(currentText))
    return { kind: 'request', classification: 'risk-condition', sourceIds: [current.sourceId] };
  if (hasConcreteQuestion(currentText))
    return { kind: 'request', classification: 'explicit-question', sourceIds: [current.sourceId] };
  return { kind: 'none' };
}
