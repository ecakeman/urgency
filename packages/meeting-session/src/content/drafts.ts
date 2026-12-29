import type { GenerationContext, MeetingModelAdapter, ModelDraft } from '../types.js';
import {
  conflictDetails,
  cleanTranscriptText,
  extractConditionPairs,
  extractDeadlineAction,
  extractOpenItem,
  extractRequestObject,
  missingContinuationTerms,
  normalized,
  openRequestDetails,
  rolesMentioned,
  userAnswerSummary,
  valuesMentioned,
} from './analysis.js';

function clean(text: string): string {
  return text.replace(/[？?。！!，,；;\s]+$/u, '').trim();
}

function unresolvedClauses(text: string): string[] {
  return cleanTranscriptText(text)
    .split(/[。！？!?；;]/u)
    .map(clean)
    .filter((clause) => /(?:尚未|未核准|未确认|待确认|还没有|还未|尚无)/u.test(clause));
}

function conditionSurface(condition: string): { text: string; unresolved: boolean } {
  const openStatus = condition.match(/^(.*?)(?:是否(?:已)?(?:确定|明确|核准|完成))$/u);
  if (openStatus !== null) return { text: clean(openStatus[1]!), unresolved: true };
  const alignment = condition.match(/^(.*?)(?:是否)?(?:需要)?对齐$/u);
  return alignment === null
    ? { text: clean(condition), unresolved: false }
    : { text: clean(alignment[1]!), unresolved: true };
}

function conditionSpeech(condition: string, consequence: string, hasDecisionRole: boolean): string {
  const surface = conditionSurface(condition);
  const main = surface.unresolved
    ? surface.text + '具体如何安排？这会影响' + consequence + '。'
    : '当' + surface.text + '时，是否' + consequence + '？';
  return main + (hasDecisionRole ? '这项决定由谁负责？' : '');
}

function requestQuestion(request: string): string {
  const original = clean(request);
  if (/^(?:是否|要不要|能否|可否|是不是)/u.test(original)) {
    return /[？?]$/u.test(original) ? original : original + '？';
  }
  const value = clean(request)
    .replace(/^(?:是否|能否|可否|请你|你能|你这边能|请确认|确认一下|确认|决定)/u, '')
    .replace(/^(?:把|将|先|再)/u, '')
    .replace(/^在.{1,12}?(?:前|内)(?:确认|决定|明确)/u, '')
    .replace(/^(?:确认|决定|明确)(?:一下)?/u, '')
    .trim();
  const timeAndPlace = value.match(/^(.+?)(?:的)?时间和地点(?:发过来|发来|提供|告诉我)?$/u);
  if (timeAndPlace !== null)
    return timeAndPlace[1]!.replace(/的$/u, '') + '具体是什么时间、什么地点？';
  const role = value.match(/^(.*?)(?:的)?(负责人|责任人|决策人|决策者|审批人)(?:和|及|与)?(.*)$/u);
  if (role !== null) {
    const subject = role[1]!.replace(/的$/u, '').trim();
    const tail = role[3]!.replace(/^(?:和|及|与)/u, '').trim();
    const questions = [subject.length > 0 ? '谁负责' + subject + '？' : '这项工作由谁负责？'];
    if (tail.length > 0) questions.push(questionForMissing(tail));
    return questions.join('');
  }
  if (/(?:预算上限|费用上限|金额上限)/u.test(value)) {
    return value + '是多少？';
  }
  if (/(?:报价|费用|租金|金额|预算)/u.test(value) && /(?:范围|预算)/u.test(value)) {
    return '当前报价是多少？预算范围是多少？';
  }
  if (/(?:负责人|决策人|决策者|责任人|审批人)/u.test(value)) {
    const subject = value.replace(/(?:负责人|决策人|决策者|责任人|审批人).*$/u, '');
    if (/(?:时段|时间|日期|窗口)/u.test(value)) {
      return (subject.length > 0 ? subject : '这项工作') + '由谁负责？可用时段是什么时候？';
    }
    return subject.length > 0 ? subject + '由谁负责或作决定？' : '这项工作由谁负责？';
  }
  if (/(?:时间|时段|日期|窗口)/u.test(value)) return value + '定在什么时候？';
  if (/(?:地点|地址|会场)/u.test(value)) return value + '具体在哪里？';
  return '请提供' + value + '。';
}

function directRequestDraft(
  sourceId: string,
  sourceText: string,
): Extract<ModelDraft, { kind: 'newFocus' }> {
  const request = extractRequestObject(sourceText) ?? clean(sourceText);
  const requestDetails = openRequestDetails(request, sourceText);
  const pendingRequest = requestDetails.pending.join('和') || request;
  const conditions = extractConditionPairs(sourceText);
  const pending = unresolvedClauses(sourceText);
  const deadline = cleanTranscriptText(sourceText).match(
    /(?:在)?((?:下周|本周|周)[一二三四五六日天]|(?:下月|本月)?[零〇一二两三四五六七八九十百千万亿\d]+月[零〇一二两三四五六七八九十百千万亿\d]+日|\d{1,4}年\d{1,2}月\d{1,2}日)(之前|前|之内|内)(?=确认|决定|明确|核准|敲定|完成|提交|落实)/u,
  );
  const deadlineText = deadline === null ? '' : deadline[1]! + deadline[2]!;
  const condition = conditions[0];
  if (condition !== undefined) {
    const surface = conditionSurface(condition.condition);
    const requestObject = extractRequestObject(sourceText);
    const remainingRequest =
      requestObject === null
        ? null
        : openRequestDetails(requestObject, sourceText).pending.join('和');
    const isBudgetRequest =
      requestObject !== null && /(?:预算上限|费用上限|金额上限)/u.test(requestObject);
    const roleRequested = /(?:决策人|负责人|责任人|审批人)/u.test(sourceText);
    const focus = condition.question
      ? surface.text + '时是否' + condition.consequence + '？'
      : isBudgetRequest
        ? clean(remainingRequest || requestObject!) + '尚待确认。'
        : requestObject !== null && !/^(?:是否|要不要|能否|可否)/u.test(requestObject)
          ? clean(requestObject) +
            '尚待确认；' +
            condition.condition +
            '时' +
            condition.consequence +
            '。'
          : condition.consequence + '取决于' + condition.condition + '。';
    const extraValues = valuesMentioned(sourceText).filter(
      (value) =>
        !valuesMentioned(request).includes(value) &&
        !valuesMentioned(condition.condition + condition.consequence).includes(value),
    );
    const supplementParts = [
      ...pending,
      condition.question
        ? roleRequested
          ? condition.consequence + '的决策人尚未明确'
          : condition.consequence + '是否执行仍待决定'
        : !pending.some(
              (clause) =>
                normalized(clause).includes(normalized(condition.condition)) &&
                normalized(clause).includes(normalized(condition.consequence)),
            )
          ? surface.unresolved
            ? '尚需确认' + surface.text + '；这会影响' + condition.consequence
            : '若' + condition.condition + '，则' + condition.consequence
          : '',
      extraValues.length > 0 ? '明确时间或数值：' + extraValues.join('、') : '',
    ].filter(Boolean);
    const question = condition.question
      ? '当' +
        surface.text +
        '时，是否' +
        condition.consequence +
        '？' +
        (roleRequested ? '这项决定由谁负责？' : '')
      : isBudgetRequest
        ? requestQuestion(remainingRequest || request) +
          (/改方案/u.test(condition.consequence) ? '新报价若超过上限，改用什么方案？' : '')
        : conditionSpeech(
            condition.condition,
            condition.consequence,
            /(?:决策人|决策者|审批人)/u.test(sourceText),
          );
    return {
      kind: 'newFocus',
      focus,
      naturalSupplement: supplementParts.join('；') + '。',
      speakableExpression: question,
      sourceIds: [sourceId],
    };
  }
  const question = requestQuestion(pendingRequest);
  const constrainedQuestion = deadlineText.length > 0 ? '完成期限是' + deadlineText : '';
  return {
    kind: 'newFocus',
    focus: clean(pendingRequest) + '尚待确定。',
    naturalSupplement:
      pending.length > 0
        ? [...requestDetails.settledFacts, constrainedQuestion, ...pending]
            .filter(Boolean)
            .join('；') + '。'
        : constrainedQuestion.length > 0
          ? [...requestDetails.settledFacts, constrainedQuestion].filter(Boolean).join('；') + '。'
          : requestDetails.settledFacts.length > 0
            ? requestDetails.settledFacts.join('；') + '。'
            : '当前需要回应的是这项具体请求：' + clean(pendingRequest) + '。',
    speakableExpression: question,
    sourceIds: [sourceId],
  };
}

function conditionDraft(
  sourceId: string,
  sourceText: string,
): Extract<ModelDraft, { kind: 'newFocus' }> {
  const conditions = extractConditionPairs(sourceText);
  const pair = conditions[0];
  const roles = rolesMentioned(sourceText);
  const values = valuesMentioned(sourceText);
  if (pair !== undefined) {
    const surface = conditionSurface(pair.condition);
    const decisionRole = /(?:决策人|决策者|审批人|由谁负责|谁负责)/u.test(sourceText);
    const context = [
      ...unresolvedClauses(sourceText),
      decisionRole ? '决策角色仍待明确' : '',
    ].filter(Boolean);
    return {
      kind: 'newFocus',
      focus: pair.question
        ? surface.text + '时是否' + pair.consequence + '？'
        : conditionStatement(pair, sourceText),
      naturalSupplement:
        [
          pair.question
            ? pair.consequence + '是否执行仍待决定'
            : surface.unresolved
              ? '尚需确认' + surface.text + '；这会影响' + pair.consequence
              : '若' + pair.condition + '，则' + pair.consequence,
          ...context,
          values.filter(
            (value) => !valuesMentioned(pair.condition + pair.consequence).includes(value),
          ).length > 0
            ? '明确时间或数值：' +
              values
                .filter(
                  (value) => !valuesMentioned(pair.condition + pair.consequence).includes(value),
                )
                .join('、')
            : '',
        ]
          .filter(Boolean)
          .join('；') + '。',
      speakableExpression: pair.question
        ? conditionSpeech(pair.condition, pair.consequence, decisionRole)
        : splitConditionItems(surface.text).map(questionForMissing).join(''),
      sourceIds: [sourceId],
    };
  }
  const deadline = extractDeadlineAction(sourceText);
  if (deadline !== null) {
    const object = deadline.object.replace(/^当前/u, '本次');
    const boundary = deadline.boundary === 'before' ? '前' : '内';
    return {
      kind: 'newFocus',
      focus: object + '尚待' + deadline.action + '。',
      naturalSupplement: deadline.action + '期限是' + deadline.deadline + boundary + '。',
      speakableExpression:
        '谁负责在' + deadline.deadline + boundary + deadline.action + object + '？',
      sourceIds: [sourceId],
    };
  }
  const openItem = extractOpenItem(sourceText);
  if (openItem !== null) {
    return {
      kind: 'newFocus',
      focus: openItem + '仍待明确。',
      naturalSupplement:
        [
          '会议还没有形成关于' + openItem + '的已确认结论',
          roles.length > 0 ? '决策或负责角色：' + roles.join('、') : '',
          values.length > 0 ? '明确时间或数值：' + values.join('、') : '',
        ]
          .filter(Boolean)
          .join('；') + '。',
      speakableExpression: '请确认' + openItem + '具体如何安排？',
      sourceIds: [sourceId],
    };
  }
  const cleaned = clean(cleanTranscriptText(sourceText));
  const unresolved = unresolvedClauses(sourceText);
  const rolesText = roles.length > 0 ? '；决策或负责角色：' + roles.join('、') : '';
  const valuesText = values.length > 0 ? '；明确时间或数值：' + values.join('、') : '';
  return {
    kind: 'newFocus',
    focus: cleaned,
    naturalSupplement:
      (unresolved.length > 0 ? unresolved.join('；') : '这项条件会影响当前安排') +
      rolesText +
      valuesText +
      '。',
    speakableExpression: '这项条件满足或不满足时，具体按什么安排执行？',
    sourceIds: [sourceId],
  };
}

function conditionStatement(
  pair: { condition: string; consequence: string },
  sourceText: string,
): string {
  const source = cleanTranscriptText(sourceText);
  if (/(?:前提是|前提在于)/u.test(source)) {
    return pair.consequence + '；前提是' + pair.condition + '。';
  }
  if (/(?:若|如果|一旦)/u.test(source)) {
    return '若' + pair.condition + '，则' + pair.consequence + '。';
  }
  return pair.consequence + '取决于' + pair.condition + '。';
}

function conflictDraft(
  context: GenerationContext,
  sourceIds: readonly string[],
): Extract<ModelDraft, { kind: 'newFocus' }> | null {
  const conflict = conflictDetails(
    context.evidence.filter((item) => sourceIds.includes(item.sourceId)),
  );
  if (conflict === null || conflict.values.length < 2) return null;
  const renderedValues = conflict.values.map((item) =>
    item.role ? item.value + '（' + item.role + '）' : item.value,
  );
  const contexts = conflict.values.map((item) => cleanTranscriptText(item.context));
  const topic = /(?:月|年|周[一二三四五六日天])/u.test(renderedValues.join(''))
    ? conflict.topic + '日期'
    : conflict.topic + '安排';
  const preview = renderedValues.slice(0, 2).join('与');
  return {
    kind: 'newFocus',
    focus: topic + '不一致：' + preview + '。',
    naturalSupplement: contexts.join('；') + '。最终' + topic + '尚未确定。',
    speakableExpression:
      topic +
      '最终按' +
      renderedValues.slice(0, 2).join('还是') +
      '？' +
      (/预演|演练/u.test(contexts.join(''))
        ? '较早日期是否仅用于演练？'
        : '两种说法分别适用于什么安排？'),
    sourceIds: [...sourceIds],
  };
}

function syntheticNewFocus(
  context: GenerationContext,
  sourceIds: readonly string[],
): Extract<ModelDraft, { kind: 'newFocus' }> {
  const evidence = context.evidence.filter((item) => sourceIds.includes(item.sourceId));
  const latest = evidence.at(-1);
  if (latest === undefined) throw new Error('missing meeting evidence');
  const conflict = conflictDraft(context, sourceIds);
  if (conflict !== null) return conflict;
  if (
    context.analysis.kind === 'request' &&
    (context.analysis.classification === 'direct-request' ||
      context.analysis.classification === 'explicit-question')
  ) {
    return directRequestDraft(latest.sourceId, latest.textExcerpt);
  }
  return conditionDraft(latest.sourceId, latest.textExcerpt);
}

function questionForMissing(phrase: string): string {
  if (phrase.includes('异常回退条件') || phrase.includes('回退条件')) {
    return '什么情况下需要触发异常回退？';
  }
  if (phrase.includes('验收窗口')) return '验收窗口定在什么时候？';
  if (phrase === '可用时段') return '可用时段是什么时候？';
  const slot = phrase.match(/^(.+?)(?:的)?时段$/u);
  if (slot !== null) return slot[1] + '安排在什么时候？';
  const role = phrase.match(/^(.+?)(负责人|决策人|决策者|责任人|审批人)$/u);
  if (role !== null) return '谁负责' + role[1].replace(/的$/u, '') + '？';
  if (/(?:时段|时间|日期|窗口)/u.test(phrase)) return phrase + '具体是什么时候？';
  if (/(?:预算|报价|金额|费用|租金)/u.test(phrase)) return phrase + '具体是多少？';
  if (/(?:地点|地址|会场)/u.test(phrase)) return phrase + '具体在哪里？';
  if (/(?:条件|门槛|阈值|标准)/u.test(phrase)) return phrase + '具体按什么标准？';
  return phrase + '具体是什么？';
}

function splitConditionItems(text: string): string[] {
  const items = text
    .split(/(?:和|及|与)/u)
    .map(clean)
    .filter(Boolean);
  return items.length > 0 ? items : [clean(text)];
}

function syntheticContinuation(
  context: GenerationContext,
  sourceIds: readonly string[],
): ModelDraft {
  const card = context.currentCard;
  if (card === null) return { kind: 'noSupplement', reason: 'nothingHelpful' };
  const userText = context.evidence
    .filter((item) => item.sourceKind === 'userUtterance')
    .map((item) => cleanTranscriptText(item.textExcerpt))
    .join(' ');
  const missing = missingContinuationTerms(card, userText);
  if (missing.length === 0) return { kind: 'noSupplement', reason: 'responseComplete' };
  const answer = userAnswerSummary(userText);
  const answerLine = answer.length > 0 ? '你刚才说' + answer : '这轮回应已有具体内容';
  return {
    kind: 'continuation',
    naturalSupplement: answerLine + '；还需要补充' + missing.join('、') + '。',
    speakableExpression:
      missing
        .map(questionForMissing)
        .map((question) => question.replace(/[？?。！!；;]+$/u, ''))
        .join('？') + '？',
    sourceIds: [...sourceIds],
  };
}

/** Deterministic local adapter for event-path tests; output is not a quality claim. */
export function createSyntheticModelAdapter(): MeetingModelAdapter {
  return {
    generate(context) {
      if (context.request.requestKind === 'newFocus') {
        return syntheticNewFocus(context, context.request.sourceIds);
      }
      return syntheticContinuation(context, context.request.sourceIds);
    },
  };
}
