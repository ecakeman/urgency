import { createHash } from 'node:crypto';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import {
  CONTRACT_FORMAT_VERSION,
  LocalEventSchema,
  ModelRequestSchema,
  ResponseCardSchema,
  SourceSchema,
  type LocalEvent,
  type ModelRequest,
  type RendererState,
  type ResponseCard,
  type Source,
} from '@urgency/contracts';
import { z } from 'zod';
import { createReplayProcessor, type MeetingReplayProcessor } from '@urgency/meeting-replay';
import { buildMeetingSummary, type MeetingSummary } from './summary.js';
import type {
  ContextEvidence,
  FinalEvent,
  GenerationContext,
  MeetingCardContext,
  MeetingModelAdapter,
  MeetingSession,
  MeetingSessionApplyResult,
  MeetingSessionOptions,
  ModelDraft,
  NodeSessionSnapshot,
  OpportunityAnalysis,
  OpportunityInput,
  StableFinalRecord,
} from './types.js';

const MAX_DRAFT_ATTEMPTS = 2;
const SUPPORTED_CONTEXT_EVENTS = 24;
const SUPPORTED_CONTEXT_CHARACTERS = 12_000;
const SOURCE_PREFIX = 'source-';
const REQUEST_PREFIX = 'request-';
const REQUEST_EVENT_PREFIX = 'request-event-';
const CARD_PREFIX = 'card-';
const CONTINUATION_PREFIX = 'continuation-';

const SourceIdsSchema = z
  .array(z.string().min(1))
  .min(1)
  .refine((sourceIds) => new Set(sourceIds).size === sourceIds.length);
const NewFocusDraftSchema = z
  .object({
    kind: z.literal('newFocus'),
    focus: z.string().trim().min(1).max(1200),
    naturalSupplement: z.string().trim().min(1).max(2000),
    speakableExpression: z.string().trim().min(1).max(2000),
    sourceIds: SourceIdsSchema,
  })
  .strict();
const ContinuationDraftSchema = z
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
const ModelDraftSchema = z.discriminatedUnion('kind', [
  NewFocusDraftSchema,
  ContinuationDraftSchema,
  NoSupplementDraftSchema,
]);
const AnalysisSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }).strict(),
  z
    .object({
      kind: z.literal('request'),
      classification: z.enum([
        'explicit-question',
        'direct-request',
        'risk-condition',
        'fact-conflict',
        'user-turn-ended',
      ]),
      sourceIds: SourceIdsSchema,
    })
    .strict(),
]);

type DraftGraphState = {
  context: GenerationContext;
  feedback: string[];
  attempts: number;
  draft: ModelDraft | null;
  issues: string[];
};
const DraftGraphState = Annotation.Root({
  context: Annotation<GenerationContext>(),
  feedback: Annotation<string[]>({ reducer: (_previous, next) => next, default: () => [] }),
  attempts: Annotation<number>({ reducer: (_previous, next) => next, default: () => 0 }),
  draft: Annotation<ModelDraft | null>({ reducer: (_previous, next) => next, default: () => null }),
  issues: Annotation<string[]>({ reducer: (_previous, next) => next, default: () => [] }),
});

type GenerationFailure = {
  readonly kind: 'failed';
  readonly message: string;
};
type GenerationSuccess =
  | { readonly kind: 'newFocus'; readonly card: ResponseCard }
  | { readonly kind: 'continuation'; readonly continuation: ResponseCard['continuations'][number] }
  | { readonly kind: 'noSupplement'; readonly reason: 'responseComplete' | 'nothingHelpful' };

type DraftOutcome = GenerationSuccess | GenerationFailure;

function hashId(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 20);
}

function freeze<T>(value: T): Readonly<T> {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function deepCopy<T>(value: T): T {
  return structuredClone(value);
}

function cardFromView(
  state: Readonly<RendererState> | null,
): import('@urgency/contracts').RendererCard | null {
  if (state === null) return null;
  if (state.view.kind === 'response' || state.view.kind === 'continuation') return state.view.card;
  if (state.view.kind === 'error') return state.view.lastCard;
  return null;
}

function toCardContext(card: ResponseCard | null): MeetingCardContext | null {
  if (card === null) return null;
  return freeze({
    cardId: card.cardId,
    focusGeneration: card.focusGeneration,
    focus: card.focus,
    naturalSupplement: card.naturalSupplement,
    speakableExpression: card.speakableExpression,
    continuations: card.continuations.map(({ naturalSupplement, speakableExpression }) => ({
      naturalSupplement,
      speakableExpression,
    })),
    sourceIds: card.sources.map(({ sourceId }) => sourceId),
  });
}

function excerpt(text: string, maxCharacters: number): string {
  const characters = Array.from(text.trim().replace(/\s+/gu, ' '));
  return characters.length <= maxCharacters
    ? characters.join('')
    : `${characters.slice(0, Math.max(0, maxCharacters - 1)).join('')}…`;
}

function evidenceWindow(
  records: readonly StableFinalRecord[],
  maxEvents: number,
  maxCharacters: number,
): ContextEvidence[] {
  const selected = records.slice(-maxEvents);
  const result: ContextEvidence[] = [];
  let remaining = maxCharacters;
  for (let index = selected.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const source = selected[index]!.source;
    const textExcerpt = excerpt(source.text, remaining);
    if (textExcerpt.length === 0) continue;
    result.unshift({
      sourceId: source.sourceId,
      sourceKind: source.sourceKind,
      textExcerpt,
      locator: deepCopy(source.locator),
    });
    remaining -= Array.from(textExcerpt).length;
  }
  return result;
}

function sourceFromFinal(event: FinalEvent, actorId: string): Source {
  const sourceId = `${SOURCE_PREFIX}${hashId(
    `${event.sessionId}:${event.sessionGeneration}:${event.eventId}`,
  )}`;
  const common = {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sourceId,
    sessionId: event.sessionId,
    sessionGeneration: event.sessionGeneration,
    text: event.text,
    availability: 'available' as const,
    fidelity: 'verbatim' as const,
    authorizationStatus: 'authorized' as const,
  };
  if (event.inputRoute === 'microphone') {
    return SourceSchema.parse({
      ...common,
      sourceKind: 'userUtterance',
      locator: {
        kind: 'userUtterance',
        inputRoute: 'microphone',
        taskId: event.taskId,
        taskRotationGeneration: event.taskRotationGeneration,
        utteranceId: event.utteranceId,
        startMs: event.startMs,
        endMs: event.endMs,
      },
      attribution: { kind: 'user', actorId },
    });
  }
  return SourceSchema.parse({
    ...common,
    sourceKind: 'meetingQuote',
    locator: {
      kind: 'meetingTranscript',
      inputRoute: 'systemAudio',
      taskId: event.taskId,
      taskRotationGeneration: event.taskRotationGeneration,
      utteranceId: event.utteranceId,
      startMs: event.startMs,
      endMs: event.endMs,
    },
    attribution: { kind: 'meetingParticipant', participantId: null },
  });
}

function normalized(text: string): string {
  return text.toLocaleLowerCase().replace(/[\p{P}\p{S}\s]/gu, '');
}

function containsDirectAsk(text: string): boolean {
  return /(?:请你|你这边|能否|可以吗|请确认|请决定|需要你|由你确认|你能否|你能不能)/u.test(text);
}

function hasRiskCondition(text: string): boolean {
  return /(?:若|如果|一旦).{0,40}(?:就|则|需要|必须|暂停|改|风险)/u.test(text);
}

function hasDecisionBlocker(text: string): boolean {
  return /(?:取决于|前提(?:是)?|需要确认|(?:尚未|还没有|未能).{0,30}(?:确认|明确|核准|对齐)|(?:需要|是否).{0,30}(?:确认|明确|决定|完成|对齐|暂停|改方案))/u.test(
    text,
  );
}

function hasConflictCorrection(text: string): boolean {
  return /(?:仍是|改为|实际上|只是|并非|不再是|还没有|尚未|相反|而是)/u.test(text);
}

function valuesMentioned(text: string): string[] {
  return (
    text.match(
      /(?:\d{1,4}月\d{1,2}日|\d+(?:\.\d+)?%|\d+(?:\.\d+)?|[一二三四五六七八九十]{1,3}月[一二三四五六七八九十]{1,3}日|下周[一二三四五六日天]|周[一二三四五六日天])/gu,
    ) ?? []
  );
}

function findConflictEvidence(evidence: readonly ContextEvidence[]): ContextEvidence[] {
  const meetings = evidence.filter((item) => item.sourceKind === 'meetingQuote');
  const latest = meetings.at(-1);
  if (latest === undefined || !hasConflictCorrection(latest.textExcerpt)) return [];
  const latestValues = new Set(valuesMentioned(latest.textExcerpt));
  for (let index = meetings.length - 2; index >= 0; index -= 1) {
    const prior = meetings[index]!;
    const priorValues = valuesMentioned(prior.textExcerpt);
    if (priorValues.some((value) => !latestValues.has(value))) return [prior, latest];
    const sharedTopic = prior.textExcerpt
      .replace(
        /(?:\d{1,4}月\d{1,2}日|\d+(?:\.\d+)?%|\d+(?:\.\d+)?|[一二三四五六七八九十]{1,3}月[一二三四五六七八九十]{1,3}日|周[一二三四五六日天])/gu,
        ' ',
      )
      .split(/[，。；：\s]/u)
      .filter((token) => token.length >= 2)
      .some((token) => latest.textExcerpt.includes(token));
    if (sharedTopic) return [prior, latest];
  }
  return [];
}

const requiredTermGroups = [
  { label: '负责人', patterns: [/负责人/u, /谁来/u, /决策人/u] },
  {
    label: '时间或时段',
    patterns: [
      /时段/u,
      /时间/u,
      /截止/u,
      /日期/u,
      /窗口/u,
      /周[一二三四五六日天]/u,
      /下周/u,
      /月/u,
    ],
  },
  {
    label: '条件或门槛',
    patterns: [/条件/u, /前提/u, /门槛/u, /阈值/u, /回退/u, /风险/u, /是否/u, /适用/u],
  },
  { label: '预算', patterns: [/预算/u, /金额/u, /费用/u] },
  { label: '验收', patterns: [/验收/u, /测试/u, /通过/u] },
];

function missingContinuationTerms(card: MeetingCardContext, userText: string): string[] {
  const cardText = `${card.focus} ${card.naturalSupplement} ${card.speakableExpression}`;
  return requiredTermGroups
    .filter(({ patterns }) => patterns.some((pattern) => pattern.test(cardText)))
    .filter(({ patterns }) => !patterns.some((pattern) => pattern.test(userText)))
    .map(({ label }) => label);
}

function defaultOpportunityAnalyzer(input: OpportunityInput): OpportunityAnalysis {
  if (input.trigger === 'user-turn-ended') {
    if (input.currentCard === null) return { kind: 'none' };
    const userText = input.evidence
      .filter((item) => item.sourceKind === 'userUtterance')
      .map((item) => item.textExcerpt)
      .join(' ');
    if (missingContinuationTerms(input.currentCard, userText).length === 0) {
      return { kind: 'none' };
    }
    return {
      kind: 'request',
      classification: 'user-turn-ended',
      sourceIds: input.evidence.map(({ sourceId }) => sourceId),
    };
  }
  const conflictSources = findConflictEvidence(input.evidence);
  if (conflictSources.length > 1) {
    return {
      kind: 'request',
      classification: 'fact-conflict',
      sourceIds: conflictSources.map(({ sourceId }) => sourceId),
    };
  }
  const current = input.evidence.at(-1);
  if (current === undefined || current.sourceKind !== 'meetingQuote') return { kind: 'none' };
  if (containsDirectAsk(current.textExcerpt)) {
    return { kind: 'request', classification: 'direct-request', sourceIds: [current.sourceId] };
  }
  if (hasRiskCondition(current.textExcerpt)) {
    return { kind: 'request', classification: 'risk-condition', sourceIds: [current.sourceId] };
  }
  if (hasDecisionBlocker(current.textExcerpt)) {
    return { kind: 'request', classification: 'risk-condition', sourceIds: [current.sourceId] };
  }
  return { kind: 'none' };
}

function requestContext(
  trigger: GenerationContext['trigger'],
  request: ModelRequest,
  analysis: OpportunityAnalysis & { kind: 'request' },
  records: readonly StableFinalRecord[],
  card: ResponseCard | null,
  maxEvents: number,
  maxCharacters: number,
): GenerationContext {
  const requestIds = new Set(request.sourceIds);
  const contextRecords = records.filter((record) => requestIds.has(record.source.sourceId));
  const window = evidenceWindow(contextRecords, maxEvents, maxCharacters);
  const evidence = window.filter((item) => requestIds.has(item.sourceId));
  return freeze({
    trigger,
    analysis,
    request,
    evidence,
    currentCard: toCardContext(card),
  });
}

function issueList(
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
    return { parsed: value, issues: ['draft cites a source outside the frozen request snapshot'] };
  }
  const evidenceText = context.evidence
    .filter((item) => value.sourceIds.includes(item.sourceId))
    .map((item) => normalized(item.textExcerpt))
    .join(' ');
  const focus = value.kind === 'newFocus' ? normalized(value.focus) : '';
  if (value.kind === 'newFocus' && focus.length > 0) {
    const anchorLength = Math.min(4, focus.length);
    const anchored = Array.from({
      length: Math.max(0, evidenceText.length - anchorLength + 1),
    }).some((_, index) => focus.includes(evidenceText.slice(index, index + anchorLength)));
    if (!anchored)
      return {
        parsed: value,
        issues: ['focus does not retain a concrete phrase from its cited evidence'],
      };
  }
  if (value.kind === 'continuation') {
    const citesUserTurn = value.sourceIds.some((sourceId) =>
      context.evidence.some(
        (item) => item.sourceId === sourceId && item.sourceKind === 'userUtterance',
      ),
    );
    if (!citesUserTurn)
      return { parsed: value, issues: ['continuation must cite the stable user turn'] };
  }
  return { parsed: value, issues: [] };
}

function syntheticNewFocus(
  context: GenerationContext,
  sourceIds: readonly string[],
): Extract<ModelDraft, { kind: 'newFocus' }> {
  const sourceSet = new Set(sourceIds);
  const evidence = context.evidence.filter((item) => sourceSet.has(item.sourceId));
  const latest = evidence.at(-1);
  if (latest === undefined) throw new Error('missing meeting evidence');
  const conflict = findConflictEvidence(evidence);
  const cleaned = latest.textExcerpt.replace(/^合成场景[：:]\s*/u, '').trim();
  const focus = cleaned.length <= 1200 ? cleaned : `${cleaned.slice(0, 1197)}…`;
  if (conflict.length > 1) {
    const earlier = conflict[0]!.textExcerpt.replace(/^合成场景[：:]\s*/u, '').trim();
    return {
      kind: 'newFocus',
      focus,
      naturalSupplement: '前后说法对同一安排不一致，先确认哪一项是当前事实，再确定下一步。',
      speakableExpression: `我听到两种说法：“${earlier}”和“${cleaned}”。请确认当前安排及两个日期各自的含义。`,
      sourceIds: conflict.map(({ sourceId }) => sourceId),
    };
  }
  const afterConfirm = cleaned
    .split(/(?:请确认|确认|能确认|需要确认)/u)
    .at(-1)
    ?.replace(/[？?。！!]+$/u, '')
    .trim();
  const requestedPart =
    afterConfirm !== undefined && afterConfirm.length >= 2 ? afterConfirm : cleaned;
  return {
    kind: 'newFocus',
    focus,
    naturalSupplement: `这项请求需要明确“${requestedPart}”，再给出具体答复。`,
    speakableExpression: `我想确认一下：你希望我先把“${requestedPart}”确认清楚，再回复下一步安排，对吗？`,
    sourceIds: [latest.sourceId],
  };
}

function syntheticContinuation(
  context: GenerationContext,
  sourceIds: readonly string[],
): ModelDraft {
  const card = context.currentCard;
  if (card === null) return { kind: 'noSupplement', reason: 'nothingHelpful' };
  const userText = context.evidence
    .filter((item) => item.sourceKind === 'userUtterance')
    .map((item) => item.textExcerpt)
    .join(' ');
  const missing = missingContinuationTerms(card, userText);
  if (missing.length === 0) return { kind: 'noSupplement', reason: 'responseComplete' };
  return {
    kind: 'continuation',
    naturalSupplement: `你已经说明了本轮回应；还需要补充${missing.join('、')}相关信息，避免把未确认的部分当成结论。`,
    speakableExpression: `我再补充确认一下：${missing.join('、')}具体是什么？明确后我们再确定下一步。`,
    sourceIds: [...sourceIds],
  };
}

/** A deterministic synthetic adapter for offline development; it is not a quality claim. */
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

function buildDraftGraph(model: MeetingModelAdapter, maxAttempts: number) {
  const graph = new StateGraph(DraftGraphState)
    .addNode('generateDraft', async (state) => ({
      draft: await model.generate(state.context, state.feedback),
      attempts: state.attempts + 1,
    }))
    .addNode('quality', (state) => {
      const checked = issueList(state.draft, state.context);
      return { issues: checked.issues, feedback: checked.issues };
    })
    .addEdge(START, 'generateDraft')
    .addEdge('generateDraft', 'quality')
    .addConditionalEdges('quality', (state) =>
      state.issues.length > 0 && state.attempts < maxAttempts ? 'generateDraft' : END,
    );
  return graph.compile();
}

function cardFromDraft(
  draft: Extract<ModelDraft, { kind: 'newFocus' }>,
  request: ModelRequest,
  sources: readonly Source[],
): ResponseCard {
  return ResponseCardSchema.parse({
    formatVersion: CONTRACT_FORMAT_VERSION,
    sessionId: request.sessionId,
    sessionGeneration: request.sessionGeneration,
    cardId: request.cardId,
    focusGeneration: request.focusGeneration,
    status: 'current',
    focus: draft.focus,
    naturalSupplement: draft.naturalSupplement,
    speakableExpression: draft.speakableExpression,
    sources: request.sourceIds.map((sourceId) => {
      const source = sources.find((candidate) => candidate.sourceId === sourceId);
      if (source === undefined) throw new Error('request source snapshot is unavailable');
      return source;
    }),
    continuations: [],
    createdAt: request.createdAt,
    updatedAt: request.createdAt,
    expiresAt: null,
  });
}

function addCardToHistory(history: ResponseCard[], card: ResponseCard | null): void {
  if (card === null || history.some((entry) => entry.cardId === card.cardId)) return;
  history.push(ResponseCardSchema.parse({ ...card, status: 'historical' }));
}

class MeetingSessionImpl implements MeetingSession {
  private readonly processor: MeetingReplayProcessor;
  private readonly model: MeetingModelAdapter;
  private readonly graph;
  private readonly actorId: string;
  private readonly maxContextEvents: number;
  private readonly maxContextCharacters: number;
  private readonly maxDraftAttempts: number;
  private readonly clock: (request: ModelRequest) => string;
  private readonly opportunityAnalyzer: NonNullable<MeetingSessionOptions['analyzeOpportunity']>;
  private queueTail: Promise<unknown> = Promise.resolve();
  private readonly pendingTasks = new Set<Promise<void>>();
  private readonly records: StableFinalRecord[] = [];
  private readonly sources = new Map<string, Source>();
  private readonly generationContexts = new Map<string, GenerationContext>();
  private readonly currentCards = new Map<string, ResponseCard>();
  private currentCard: ResponseCard | null = null;
  private readonly history: ResponseCard[] = [];
  private readonly rendererListeners = new Set<(state: Readonly<RendererState> | null) => void>();
  private readonly nodeListeners = new Set<(snapshot: Readonly<NodeSessionSnapshot>) => void>();
  private readonly resultListeners = new Set<
    (result: Readonly<MeetingSessionApplyResult>) => void
  >();

  constructor(options: MeetingSessionOptions) {
    this.actorId = options.actorId ?? 'local-user';
    this.model = options.model ?? createSyntheticModelAdapter();
    this.maxContextEvents = options.maxContextEvents ?? SUPPORTED_CONTEXT_EVENTS;
    this.maxContextCharacters = options.maxContextCharacters ?? SUPPORTED_CONTEXT_CHARACTERS;
    this.maxDraftAttempts = options.maxDraftAttempts ?? MAX_DRAFT_ATTEMPTS;
    if (this.maxContextEvents < 1 || this.maxContextCharacters < 128) {
      throw new RangeError('Context limits must be positive and useful');
    }
    if (this.maxDraftAttempts < 1 || this.maxDraftAttempts > 5) {
      throw new RangeError('Draft attempts must be between 1 and 5');
    }
    this.clock = options.clock ?? ((request) => request.createdAt);
    this.opportunityAnalyzer = options.analyzeOpportunity ?? defaultOpportunityAnalyzer;
    this.graph = buildDraftGraph(this.model, this.maxDraftAttempts);
    this.processor = createReplayProcessor({
      bindFinalSource: (event) => this.bindFinalSource(event),
      decideOpportunity: (input) => this.decideOpportunity(input),
    });
  }

  apply(event: LocalEvent): Promise<MeetingSessionApplyResult> {
    return this.enqueue(() => this.applyInOrder(event, false));
  }

  getRendererState(): Readonly<RendererState> | null {
    const state = this.processor.getProjection();
    return state === null ? null : freeze(deepCopy(state));
  }

  getNodeSnapshot(): Readonly<NodeSessionSnapshot> {
    return this.createNodeSnapshot();
  }

  subscribeRenderer(listener: (state: Readonly<RendererState> | null) => void): () => void {
    this.rendererListeners.add(listener);
    listener(this.getRendererState());
    return () => this.rendererListeners.delete(listener);
  }

  subscribeNode(listener: (snapshot: Readonly<NodeSessionSnapshot>) => void): () => void {
    this.nodeListeners.add(listener);
    listener(this.createNodeSnapshot());
    return () => this.nodeListeners.delete(listener);
  }

  subscribeResult(listener: (result: Readonly<MeetingSessionApplyResult>) => void): () => void {
    this.resultListeners.add(listener);
    return () => this.resultListeners.delete(listener);
  }

  async waitForIdle(): Promise<void> {
    while (true) {
      await this.queueTail;
      const tasks = [...this.pendingTasks];
      if (tasks.length > 0) await Promise.allSettled(tasks);
      await this.queueTail;
      if (this.pendingTasks.size === 0) return;
    }
  }

  private enqueue<T>(work: () => Promise<T> | T): Promise<T> {
    const result = this.queueTail.then(work, work);
    this.queueTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private bindFinalSource(event: FinalEvent): Source {
    const source = sourceFromFinal(event, this.actorId);
    this.sources.set(source.sourceId, freeze(source));
    const existing = this.records.find((record) => record.source.sourceId === source.sourceId);
    if (existing === undefined) this.records.push(freeze({ event: deepCopy(event), source }));
    return source;
  }

  private decideOpportunity(input: {
    trigger: 'meeting-final' | 'user-turn-ended';
    finals: readonly FinalEvent[];
    sources: readonly Source[];
    projection: Readonly<RendererState>;
  }): { kind: 'none' } | { kind: 'request'; request: ModelRequest; requestEventId: string } {
    const currentCard = this.currentCard;
    const evidence = evidenceWindow(this.records, this.maxContextEvents, this.maxContextCharacters);
    const cardContext = toCardContext(currentCard);
    let analysis: OpportunityAnalysis;
    try {
      analysis = AnalysisSchema.parse(
        this.opportunityAnalyzer({
          trigger: input.trigger,
          evidence,
          currentCard: cardContext,
        }),
      );
    } catch {
      return { kind: 'none' };
    }
    if (analysis.kind === 'none') return { kind: 'none' };

    const finalSourceIds = input.sources.map(({ sourceId }) => sourceId);
    const sourceIds =
      input.trigger === 'user-turn-ended' && currentCard !== null
        ? [...new Set([...currentCard.sources.map((source) => source.sourceId), ...finalSourceIds])]
        : [...new Set(analysis.sourceIds)];
    if (sourceIds.length === 0 || sourceIds.some((sourceId) => !this.sources.has(sourceId))) {
      return { kind: 'none' };
    }
    const latestFinal = input.finals.at(-1);
    if (latestFinal === undefined) return { kind: 'none' };
    const focusGeneration =
      input.trigger === 'user-turn-ended' && currentCard !== null
        ? currentCard.focusGeneration
        : Math.max(
            currentCard?.focusGeneration ?? -1,
            ...input.projection.history.map((card) => card.focusGeneration),
          ) + 1;
    const kind = input.trigger === 'user-turn-ended' ? 'continuation' : 'newFocus';
    const cardId =
      kind === 'continuation' && currentCard !== null
        ? currentCard.cardId
        : `${CARD_PREFIX}${hashId(`${latestFinal.sessionId}:${latestFinal.sessionGeneration}:${focusGeneration}:${latestFinal.eventId}`)}`;
    const baseRequest = {
      formatVersion: CONTRACT_FORMAT_VERSION,
      sessionId: latestFinal.sessionId,
      sessionGeneration: latestFinal.sessionGeneration,
      cardId,
      focusGeneration,
      requestId: `${REQUEST_PREFIX}${hashId(`${latestFinal.sessionId}:${latestFinal.sessionGeneration}:${kind}:${latestFinal.eventId}`)}`,
      requestKind: kind,
      sourceIds,
      createdAt: latestFinal.occurredAt,
    } satisfies ModelRequest;
    const clockValue = this.clock(baseRequest);
    const createdAt =
      currentCard !== null && Date.parse(currentCard.updatedAt) > Date.parse(clockValue)
        ? currentCard.updatedAt
        : clockValue;
    const request = ModelRequestSchema.safeParse({ ...baseRequest, createdAt });
    if (!request.success) return { kind: 'none' };
    const contextAnalysis: OpportunityAnalysis & { kind: 'request' } = {
      kind: 'request',
      classification: analysis.classification,
      sourceIds: [...request.data.sourceIds],
    };
    this.generationContexts.set(
      request.data.requestId,
      requestContext(
        input.trigger,
        request.data,
        contextAnalysis,
        this.records,
        currentCard,
        this.maxContextEvents,
        this.maxContextCharacters,
      ),
    );
    return {
      kind: 'request',
      request: request.data,
      requestEventId: `${REQUEST_EVENT_PREFIX}${hashId(request.data.requestId)}`,
    };
  }

  private async applyInOrder(
    input: LocalEvent,
    isInternal: boolean,
  ): Promise<MeetingSessionApplyResult> {
    const parsed = LocalEventSchema.safeParse(input);
    const step = this.processor.apply(input);
    if (!parsed.success) {
      const result = freeze({
        status: step.status,
        rendererState: step.projection,
        trace: step.trace,
        cardChange: step.cardChange,
      });
      this.notify(result);
      return result;
    }
    const event = parsed.data;
    if (event.type === 'session.started' && step.status === 'applied') {
      this.records.splice(0, this.records.length);
      this.sources.clear();
      this.generationContexts.clear();
      this.currentCard = null;
      this.history.splice(0, this.history.length);
      this.currentCards.clear();
    }
    if (event.type === 'generation.result') {
      this.applyResultCard(event, step.status);
      this.generationContexts.delete(event.result.request.requestId);
    }
    const result = freeze({
      status: step.status,
      rendererState: step.projection,
      trace: step.trace,
      cardChange: step.cardChange,
    });
    this.notify(result);
    if (!isInternal && step.request !== undefined) {
      const context = this.generationContexts.get(step.request.requestId);
      if (context !== undefined) this.startGeneration(context);
    }
    return result;
  }

  private startGeneration(context: GenerationContext): void {
    const task = this.generateOutcome(context)
      .then((outcome) =>
        this.enqueue(() => {
          const resultEvent = this.resultEvent(context.request, outcome);
          return this.applyInOrder(resultEvent, true);
        }),
      )
      .then(
        () => undefined,
        () => undefined,
      );
    this.pendingTasks.add(task);
    void task.finally(() => this.pendingTasks.delete(task));
  }

  private async generateOutcome(context: GenerationContext): Promise<DraftOutcome> {
    try {
      const result = await this.graph.invoke({
        context,
        feedback: [],
        attempts: 0,
        draft: null,
        issues: [],
      });
      const checked = issueList(result.draft, context);
      if (checked.parsed === null || checked.issues.length > 0) {
        return {
          kind: 'failed',
          message: 'response validation did not pass after controlled rewrite',
        };
      }
      const draft = checked.parsed;
      if (draft.kind === 'noSupplement') return draft;
      if (draft.kind === 'newFocus') {
        const sources = context.request.sourceIds.map((sourceId) => {
          const source = this.sources.get(sourceId);
          if (source === undefined) throw new Error('request source snapshot is unavailable');
          return source;
        });
        return { kind: 'newFocus', card: cardFromDraft(draft, context.request, sources) };
      }
      return {
        kind: 'continuation',
        continuation: {
          continuationId: `${CONTINUATION_PREFIX}${hashId(context.request.requestId)}`,
          naturalSupplement: draft.naturalSupplement,
          speakableExpression: draft.speakableExpression,
          sourceIds: [...draft.sourceIds],
          createdAt: context.request.createdAt,
        },
      };
    } catch {
      return { kind: 'failed', message: 'model generation failed' };
    }
  }

  private resultEvent(request: ModelRequest, outcome: DraftOutcome): LocalEvent {
    const completedAt = request.createdAt;
    const result =
      outcome.kind === 'failed'
        ? {
            kind: 'failed' as const,
            error: {
              formatVersion: CONTRACT_FORMAT_VERSION,
              sessionId: request.sessionId,
              sessionGeneration: request.sessionGeneration,
              requestId: request.requestId,
              errorId: `model-error-${hashId(request.requestId)}`,
              code: 'provider_failure' as const,
              message: outcome.message,
              retryable: true,
              occurredAt: completedAt,
            },
          }
        : outcome;
    return LocalEventSchema.parse({
      formatVersion: CONTRACT_FORMAT_VERSION,
      sessionId: request.sessionId,
      sessionGeneration: request.sessionGeneration,
      eventId: `generation-result-${hashId(request.requestId)}`,
      occurredAt: completedAt,
      type: 'generation.result',
      result: {
        formatVersion: CONTRACT_FORMAT_VERSION,
        request,
        outcome: result,
        completedAt,
      },
    });
  }

  private applyResultCard(
    event: Extract<LocalEvent, { type: 'generation.result' }>,
    status: string,
  ): void {
    if (status !== 'applied') return;
    const outcome = event.result.outcome;
    if (outcome.kind === 'newFocus') {
      addCardToHistory(this.history, this.currentCard);
      const card = freeze(deepCopy(ResponseCardSchema.parse(outcome.card)));
      this.currentCards.set(card.cardId, card as ResponseCard);
      this.currentCard = card as ResponseCard;
      return;
    }
    if (outcome.kind === 'continuation' && this.currentCard !== null) {
      const nextSources = [...this.currentCard.sources];
      for (const sourceId of outcome.continuation.sourceIds) {
        if (nextSources.some((source) => source.sourceId === sourceId)) continue;
        const source = this.sources.get(sourceId);
        if (source !== undefined) nextSources.push(source);
      }
      this.currentCard = freeze(
        deepCopy(
          ResponseCardSchema.parse({
            ...this.currentCard,
            sources: nextSources,
            continuations: [...this.currentCard.continuations, outcome.continuation],
            updatedAt: outcome.continuation.createdAt,
          }),
        ),
      ) as ResponseCard;
      this.currentCards.set(this.currentCard.cardId, this.currentCard);
    }
  }

  private createNodeSnapshot(): Readonly<NodeSessionSnapshot> {
    const rendererState = this.getRendererState();
    const cardView = cardFromView(rendererState);
    const currentCard =
      cardView === null
        ? this.currentCard
        : (this.currentCards.get(cardView.cardId) ?? this.currentCard);
    const identity = rendererState;
    const summary: MeetingSummary | null =
      identity !== null && this.records.length > 0
        ? buildMeetingSummary({
            sessionId: identity.sessionId,
            sessionGeneration: identity.sessionGeneration,
            createdAt: this.records.at(-1)!.event.occurredAt,
            records: this.records,
          })
        : null;
    return freeze({
      rendererState,
      currentCard: currentCard === null ? null : deepCopy(currentCard),
      history: this.history.map((card) => deepCopy(card)),
      stableFinals: this.records.map((record) => deepCopy(record)),
      summary: summary === null ? null : deepCopy(summary),
    });
  }

  private notify(result: Readonly<MeetingSessionApplyResult>): void {
    for (const listener of this.resultListeners) {
      try {
        listener(result);
      } catch {
        // Observers cannot block the single-writer session.
      }
    }
    const rendererState = this.getRendererState();
    for (const listener of this.rendererListeners) {
      try {
        listener(rendererState);
      } catch {
        // Observers cannot block the single-writer session.
      }
    }
    const snapshot = this.createNodeSnapshot();
    for (const listener of this.nodeListeners) {
      try {
        listener(snapshot);
      } catch {
        // Observers cannot block the single-writer session.
      }
    }
  }
}

export function createMeetingSession(options: MeetingSessionOptions = {}): MeetingSession {
  return new MeetingSessionImpl(options);
}
