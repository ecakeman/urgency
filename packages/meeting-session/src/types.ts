import type {
  LocalEvent,
  ModelRequest,
  RendererState,
  ResponseCard,
  Source,
} from '@urgency/contracts';
import type {
  ReplayCardChange,
  ReplayStepStatus,
  ReplayTraceEntry,
  ReplayTrigger,
} from '@urgency/meeting-replay';
import type { MeetingSummary } from './summary.js';

export type FinalEvent = Extract<LocalEvent, { type: 'asr.utterance.final' }>;

export type StableFinalRecord = {
  readonly event: FinalEvent;
  readonly source: Source;
};

export type OpportunityClassification =
  | 'explicit-question'
  | 'direct-request'
  | 'risk-condition'
  | 'fact-conflict'
  | 'user-turn-ended';

export type ContextEvidence = {
  readonly sourceId: string;
  readonly sourceKind: Source['sourceKind'];
  readonly attribution: Source['attribution'];
  readonly textExcerpt: string;
  readonly locator: Source['locator'];
};

export type MeetingCardContext = {
  readonly cardId: string;
  readonly focusGeneration: number;
  readonly focus: string;
  readonly naturalSupplement: string;
  readonly speakableExpression: string;
  readonly continuations: readonly {
    readonly naturalSupplement: string;
    readonly speakableExpression: string;
  }[];
  readonly sourceIds: readonly string[];
};

export type OpportunityAnalysis =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'request';
      readonly classification: OpportunityClassification;
      readonly sourceIds: readonly string[];
    };

export type OpportunityInput = {
  readonly trigger: ReplayTrigger;
  readonly evidence: readonly ContextEvidence[];
  readonly currentCard: MeetingCardContext | null;
  /** Earlier user facts retained by the same card, kept separate from this turn's evidence. */
  readonly priorUserText?: string;
};

export type ModelDraft =
  | {
      readonly kind: 'newFocus';
      readonly focus: string;
      readonly naturalSupplement: string;
      readonly speakableExpression: string;
      readonly sourceIds: readonly string[];
    }
  | {
      readonly kind: 'continuation';
      readonly naturalSupplement: string;
      readonly speakableExpression: string;
      readonly sourceIds: readonly string[];
    }
  | { readonly kind: 'noSupplement'; readonly reason: 'responseComplete' | 'nothingHelpful' };

export type GenerationContext = {
  readonly trigger: ReplayTrigger;
  readonly analysis: OpportunityAnalysis;
  readonly request: ModelRequest;
  readonly evidence: readonly ContextEvidence[];
  readonly currentCard: MeetingCardContext | null;
};

export interface MeetingModelAdapter {
  generate(
    context: GenerationContext,
    feedback: readonly string[],
  ): Promise<ModelDraft> | ModelDraft;
}

export type OpportunityAnalyzer = (input: OpportunityInput) => OpportunityAnalysis;

export type MeetingSessionOptions = {
  readonly actorId?: string;
  readonly model?: MeetingModelAdapter;
  readonly analyzeOpportunity?: OpportunityAnalyzer;
  readonly clock?: (request: ModelRequest) => string;
  readonly maxContextEvents?: number;
  readonly maxContextCharacters?: number;
  readonly maxDraftAttempts?: number;
};

export type MeetingSessionApplyResult = {
  readonly status: ReplayStepStatus;
  /** UI-safe projection only; it omits source text, task IDs, and internal errors. */
  readonly rendererState: Readonly<RendererState> | null;
  readonly trace: readonly ReplayTraceEntry[];
  readonly cardChange: ReplayCardChange;
};

/** Node-only snapshot intended for a controlled local store adapter. */
export type NodeSessionSnapshot = {
  readonly rendererState: Readonly<RendererState> | null;
  readonly currentCard: Readonly<ResponseCard> | null;
  readonly history: readonly Readonly<ResponseCard>[];
  readonly stableFinals: readonly StableFinalRecord[];
  readonly summary: Readonly<MeetingSummary> | null;
};

export interface MeetingSession {
  apply(event: LocalEvent): Promise<MeetingSessionApplyResult>;
  getRendererState(): Readonly<RendererState> | null;
  /** Never relay this snapshot to Renderer; it includes verbatim source records. */
  getNodeSnapshot(): Readonly<NodeSessionSnapshot>;
  subscribeRenderer(listener: (state: Readonly<RendererState> | null) => void): () => void;
  subscribeNode(listener: (snapshot: Readonly<NodeSessionSnapshot>) => void): () => void;
  /** Metadata-only result notifications, including asynchronous model-result events. */
  subscribeResult(listener: (result: Readonly<MeetingSessionApplyResult>) => void): () => void;
  waitForIdle(): Promise<void>;
}
