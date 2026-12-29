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
import * as summaryBuilder from './summary.js';
import type { MeetingSummary } from './summary.js';
import { analyzeOpportunity, isSemanticDuplicate, isTopicTransfer } from './content/analysis.js';
import { createSyntheticModelAdapter } from './content/drafts.js';
import { validateDraft } from './content/quality.js';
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

class GenerationCancelled extends Error {}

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
      attribution: deepCopy(source.attribution),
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

function buildDraftGraph(model: MeetingModelAdapter, maxAttempts: number) {
  const graph = new StateGraph(DraftGraphState)
    .addNode('generateDraft', async (state) => ({
      draft: await model.generate(state.context, state.feedback),
      attempts: state.attempts + 1,
    }))
    .addNode('quality', (state) => {
      const checked = validateDraft(state.draft, state.context);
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
  private readonly activeRequestIds = new Set<string>();
  private nextFocusGeneration = -1;
  private summaryCache: MeetingSummary | null = null;
  private summaryCacheKey: string | null = null;
  private summaryCacheDirty = false;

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
    this.opportunityAnalyzer = options.analyzeOpportunity ?? analyzeOpportunity;
    this.graph = buildDraftGraph(
      {
        generate: (context, feedback) => {
          if (!this.activeRequestIds.has(context.request.requestId)) {
            throw new GenerationCancelled();
          }
          return this.model.generate(context, feedback);
        },
      },
      this.maxDraftAttempts,
    );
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
    try {
      listener(this.getRendererState());
    } catch {
      // Observer failures cannot affect the single-writer session.
    }
    return () => this.rendererListeners.delete(listener);
  }

  subscribeNode(listener: (snapshot: Readonly<NodeSessionSnapshot>) => void): () => void {
    this.nodeListeners.add(listener);
    try {
      listener(this.createNodeSnapshot());
    } catch {
      // Snapshot failures cannot affect the single-writer session.
    }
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

  private cancelActiveRequestsForEvent(event: LocalEvent, preserveRequestId?: string): void {
    if (event.type === 'generation.result') {
      this.activeRequestIds.delete(event.result.request.requestId);
      return;
    }
    if (
      (event.type === 'asr.utterance.partial' || event.type === 'asr.utterance.final') &&
      event.inputRoute === 'microphone'
    ) {
      for (const requestId of this.activeRequestIds) {
        if (requestId !== preserveRequestId) this.activeRequestIds.delete(requestId);
      }
      for (const requestId of this.generationContexts.keys()) {
        if (requestId !== preserveRequestId) this.generationContexts.delete(requestId);
      }
      return;
    }
    if (
      event.type === 'session.started' ||
      event.type === 'session.paused' ||
      event.type === 'session.emergencyStopped' ||
      event.type === 'session.ended' ||
      event.type === 'microphone.speechStarted' ||
      event.type === 'error.reported'
    ) {
      this.activeRequestIds.clear();
      this.generationContexts.clear();
      return;
    }
    if (event.type === 'input.route.statusChanged') {
      const route = event.route;
      const healthy =
        route.permissionStatus === 'granted' &&
        route.deviceStatus === 'available' &&
        route.connectionStatus === 'connected' &&
        (route.captureStatus === 'capturing' || route.captureStatus === 'silent') &&
        route.asrStatus === 'streaming';
      if (!healthy) {
        this.activeRequestIds.clear();
        this.generationContexts.clear();
      }
    }
  }

  private bindFinalSource(event: FinalEvent): Source {
    const source = sourceFromFinal(event, this.actorId);
    this.sources.set(source.sourceId, freeze(source));
    const existing = this.records.find((record) => record.source.sourceId === source.sourceId);
    if (existing === undefined) {
      this.records.push(freeze({ event: deepCopy(event), source }));
      this.summaryCacheDirty = true;
    }
    return source;
  }

  private decideOpportunity(input: {
    trigger: 'meeting-final' | 'user-turn-ended';
    finals: readonly FinalEvent[];
    sources: readonly Source[];
    projection: Readonly<RendererState>;
  }): { kind: 'none' } | { kind: 'request'; request: ModelRequest; requestEventId: string } {
    const currentCard = this.currentCard;
    if (input.trigger === 'meeting-final' && currentCard !== null) {
      const transfer = input.sources
        .filter((source) => source.sourceKind === 'meetingQuote')
        .some((source) => isTopicTransfer(source.text));
      if (transfer) this.retirePendingGenerations();
    }
    if (input.trigger === 'user-turn-ended' && currentCard !== null) {
      const incomingUserText = input.sources
        .filter((source) => source.sourceKind === 'userUtterance')
        .map((source) => source.text)
        .join(' ');
      if (incomingUserText.length > 0) {
        const pendingDuplicate = [...this.generationContexts.values()].some((context) => {
          if (
            context.trigger !== 'user-turn-ended' ||
            context.request.cardId !== currentCard.cardId
          ) {
            return false;
          }
          const previousUserText = context.evidence
            .filter((item) => item.sourceKind === 'userUtterance')
            .map((item) => item.textExcerpt)
            .join(' ');
          return (
            previousUserText.length > 0 && isSemanticDuplicate(previousUserText, incomingUserText)
          );
        });
        const previousContinuation = currentCard.continuations.at(-1);
        const previousUserText =
          previousContinuation?.sourceIds
            .map((sourceId) => this.sources.get(sourceId))
            .filter((source) => source?.sourceKind === 'userUtterance')
            .map((source) => source!.text)
            .join(' ') ?? '';
        if (
          pendingDuplicate ||
          (previousUserText.length > 0 && isSemanticDuplicate(previousUserText, incomingUserText))
        ) {
          return { kind: 'none' };
        }
      }
    }
    const evidenceWindowRecords = evidenceWindow(
      this.records,
      this.maxContextEvents,
      this.maxContextCharacters,
    );
    const currentTurnSourceIds = new Set(input.sources.map(({ sourceId }) => sourceId));
    const evidence =
      input.trigger === 'user-turn-ended'
        ? evidenceWindowRecords.filter(
            (item) =>
              item.sourceKind !== 'userUtterance' || currentTurnSourceIds.has(item.sourceId),
          )
        : evidenceWindowRecords;
    const cardContext = toCardContext(currentCard);
    const priorUserText =
      input.trigger === 'user-turn-ended' && currentCard !== null
        ? currentCard.sources
            .filter((source) => source.sourceKind === 'userUtterance')
            .map((source) => source.text)
            .join(' ')
        : '';
    let analysis: OpportunityAnalysis;
    try {
      analysis = AnalysisSchema.parse(
        this.opportunityAnalyzer({
          trigger: input.trigger,
          evidence,
          currentCard: cardContext,
          priorUserText,
        }),
      );
    } catch {
      return { kind: 'none' };
    }
    if (analysis.kind === 'none') return { kind: 'none' };

    const finalSourceIds = input.sources.map(({ sourceId }) => sourceId);
    const sourceIds =
      input.trigger === 'user-turn-ended' && currentCard !== null
        ? [
            ...new Set([
              ...currentCard.sources
                .filter((source) => source.sourceKind === 'meetingQuote')
                .map((source) => source.sourceId),
              ...finalSourceIds,
            ]),
          ]
        : [...new Set(analysis.sourceIds)];
    if (sourceIds.length === 0 || sourceIds.some((sourceId) => !this.sources.has(sourceId))) {
      return { kind: 'none' };
    }
    const latestFinal = input.finals.reduce<FinalEvent | undefined>(
      (latest, candidate) =>
        latest === undefined || Date.parse(candidate.occurredAt) >= Date.parse(latest.occurredAt)
          ? candidate
          : latest,
      undefined,
    );
    if (latestFinal === undefined) return { kind: 'none' };
    const focusGeneration =
      input.trigger === 'user-turn-ended' && currentCard !== null
        ? currentCard.focusGeneration
        : (() => {
            this.nextFocusGeneration =
              Math.max(
                this.nextFocusGeneration,
                currentCard?.focusGeneration ?? -1,
                ...input.projection.history.map((card) => card.focusGeneration),
              ) + 1;
            return this.nextFocusGeneration;
          })();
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
    const context = requestContext(
      input.trigger,
      request.data,
      contextAnalysis,
      this.records,
      currentCard,
      this.maxContextEvents,
      this.maxContextCharacters,
    );
    this.generationContexts.set(
      request.data.requestId,
      input.trigger === 'user-turn-ended'
        ? freeze({
            ...context,
            evidence: context.evidence.filter(
              (item) =>
                item.sourceKind !== 'userUtterance' || currentTurnSourceIds.has(item.sourceId),
            ),
          })
        : context,
    );
    return {
      kind: 'request',
      request: request.data,
      requestEventId: `${REQUEST_EVENT_PREFIX}${hashId(request.data.requestId)}`,
    };
  }

  private retirePendingGenerations(): void {
    const requests = [...this.generationContexts.values()].map((context) => context.request);
    if (requests.length === 0) return;
    this.processor.cancelPendingRequests(requests);
    for (const request of requests) {
      this.activeRequestIds.delete(request.requestId);
      this.generationContexts.delete(request.requestId);
    }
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
    if (step.status === 'applied') {
      this.cancelActiveRequestsForEvent(event, step.request?.requestId);
    }
    if (event.type === 'session.started' && step.status === 'applied') {
      this.records.splice(0, this.records.length);
      this.sources.clear();
      this.generationContexts.clear();
      this.currentCard = null;
      this.history.splice(0, this.history.length);
      this.currentCards.clear();
      this.nextFocusGeneration = -1;
      this.summaryCache = null;
      this.summaryCacheKey = null;
      this.summaryCacheDirty = false;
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
      for (const requestId of this.generationContexts.keys()) {
        if (requestId !== step.request.requestId) this.generationContexts.delete(requestId);
      }
      this.activeRequestIds.clear();
      this.activeRequestIds.add(step.request.requestId);
      const context = this.generationContexts.get(step.request.requestId);
      if (context !== undefined) this.startGeneration(context);
    }
    return result;
  }

  private startGeneration(context: GenerationContext): void {
    this.activeRequestIds.add(context.request.requestId);
    const task = this.generateOutcome(context)
      .then((outcome) => {
        if (outcome === null) return undefined;
        return this.enqueue(() => {
          const resultEvent = this.resultEvent(context.request, outcome);
          return this.applyInOrder(resultEvent, true);
        });
      })
      .then(
        () => undefined,
        () => undefined,
      );
    this.pendingTasks.add(task);
    void task.finally(() => {
      this.pendingTasks.delete(task);
      this.activeRequestIds.delete(context.request.requestId);
    });
  }

  private async generateOutcome(context: GenerationContext): Promise<DraftOutcome | null> {
    try {
      if (!this.activeRequestIds.has(context.request.requestId)) return null;
      const result = await this.graph.invoke({
        context,
        feedback: [],
        attempts: 0,
        draft: null,
        issues: [],
      });
      if (!this.activeRequestIds.has(context.request.requestId)) return null;
      const checked = validateDraft(result.draft, context);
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
      if (!this.activeRequestIds.has(context.request.requestId)) return null;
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
      this.nextFocusGeneration = Math.max(this.nextFocusGeneration, card.focusGeneration);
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
    const latest = this.records.at(-1);
    const summaryKey =
      identity !== null && latest !== undefined
        ? `${identity.sessionId}:${identity.sessionGeneration}:${latest.source.sourceId}`
        : null;
    if (summaryKey === null) {
      this.summaryCache = null;
      this.summaryCacheKey = null;
      this.summaryCacheDirty = false;
    } else if (this.summaryCacheDirty || this.summaryCacheKey !== summaryKey) {
      try {
        this.summaryCache = summaryBuilder.buildMeetingSummarySafely({
          sessionId: identity!.sessionId,
          sessionGeneration: identity!.sessionGeneration,
          createdAt: latest!.event.occurredAt,
          records: this.records,
        });
      } catch {
        // Snapshot failures cannot block stop/end or expose a partial projection.
        this.summaryCache = null;
      }
      this.summaryCacheKey = summaryKey;
      this.summaryCacheDirty = false;
    }
    const summary = this.summaryCache;
    return freeze({
      rendererState,
      currentCard: currentCard === null ? null : deepCopy(currentCard),
      history: this.history.map((card) => deepCopy(card)),
      stableFinals: this.records.map((record) => deepCopy(record)),
      summary: summary === null ? null : deepCopy(summary),
    });
  }

  private notify(result: Readonly<MeetingSessionApplyResult>): void {
    if (
      this.resultListeners.size === 0 &&
      this.rendererListeners.size === 0 &&
      this.nodeListeners.size === 0
    )
      return;
    for (const listener of this.resultListeners) {
      try {
        listener(result);
      } catch {
        // Observers cannot block the single-writer session.
      }
    }
    if (this.rendererListeners.size > 0) {
      let rendererState: Readonly<RendererState> | null = null;
      try {
        rendererState = this.getRendererState();
      } catch {
        rendererState = null;
      }
      for (const listener of this.rendererListeners) {
        try {
          listener(rendererState);
        } catch {
          // Observers cannot block the single-writer session.
        }
      }
    }
    if (this.nodeListeners.size > 0) {
      try {
        const snapshot = this.createNodeSnapshot();
        for (const listener of this.nodeListeners) {
          try {
            listener(snapshot);
          } catch {
            // Observers cannot block the single-writer session.
          }
        }
      } catch {
        // Summary or copy failures cannot block stop/end or other projections.
      }
    }
  }
}

export function createMeetingSession(options: MeetingSessionOptions = {}): MeetingSession {
  return new MeetingSessionImpl(options);
}
