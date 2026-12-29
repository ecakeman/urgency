import type { LocalEvent, ModelRequest, RendererState, Source } from '@urgency/contracts';

type FinalEvent = Extract<LocalEvent, { type: 'asr.utterance.final' }>;

export type ReplayStepStatus = 'applied' | 'ignored' | 'rejected';
export type ReplayTrigger = 'meeting-final' | 'user-turn-ended';

export type ReplayCardChange =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'published' | 'continued' | 'retained';
      readonly cardId: string;
      readonly focusGeneration: number;
    };

export type ReplayTraceEntry = {
  readonly sequence: number;
  readonly eventId: string;
  readonly eventType: string;
  readonly sessionGeneration?: number;
  readonly status: ReplayStepStatus;
  readonly reason?: string;
  readonly requestId?: string;
  readonly cardId?: string;
  readonly focusGeneration?: number;
};

export type ReplayStep = {
  readonly status: ReplayStepStatus;
  readonly projection: Readonly<RendererState> | null;
  readonly trace: readonly ReplayTraceEntry[];
  readonly cardChange: ReplayCardChange;
  /** A registered request is metadata only; its result is a later event. */
  readonly request?: ModelRequest;
};

export type ReplayDecisionContext = {
  readonly trigger: ReplayTrigger;
  readonly finals: readonly FinalEvent[];
  readonly sources: readonly Source[];
  readonly projection: Readonly<RendererState>;
};

export type ReplayOpportunity =
  | { readonly kind: 'none' }
  | { readonly kind: 'request'; readonly request: ModelRequest; readonly requestEventId: string };

export type ReplayProcessorOptions = {
  readonly bindFinalSource: (event: FinalEvent) => Source;
  readonly decideOpportunity: (context: ReplayDecisionContext) => ReplayOpportunity;
};

export interface MeetingReplayProcessor {
  apply(input: unknown): ReplayStep;
  getProjection(): Readonly<RendererState> | null;
  /** Retire only the exact pending requests named by the Node session. */
  cancelPendingRequests(requests: readonly ModelRequest[]): void;
}

export type ApplyResult = {
  status: ReplayStepStatus;
  reason?: string;
  cardChange?: ReplayCardChange;
  requestId?: string;
  request?: ModelRequest;
};

export type TurnState = {
  readonly finals: FinalEvent[];
  readonly sources: Source[];
  readonly startedUtterances: Set<string>;
  readonly segmentEndedUtterances: Set<string>;
};

export type UtteranceProgress = {
  revision: number;
  inputRoute: 'microphone' | 'systemAudio';
  taskId: string;
  taskRotationGeneration: number;
  utteranceId: string;
  final?: FinalEvent;
};

export const NO_CARD_CHANGE: ReplayCardChange = Object.freeze({ kind: 'none' });
