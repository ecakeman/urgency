import type { ModelRequest } from '@urgency/contracts';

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

export type ContextEvidence = {
  readonly sourceId: string;
  readonly sourceKind: string;
  readonly textExcerpt: string;
  readonly locator: unknown;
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
      readonly classification: string;
      readonly sourceIds: readonly string[];
    };

export type GenerationContext = {
  readonly trigger: unknown;
  readonly analysis: OpportunityAnalysis;
  readonly request: ModelRequest;
  readonly evidence: readonly ContextEvidence[];
  readonly currentCard: MeetingCardContext | null;
};

/** Structurally matches the Node-only MeetingModelAdapter contract. */
export interface MeetingModelAdapter {
  generate(
    context: GenerationContext,
    feedback: readonly string[],
  ): Promise<ModelDraft> | ModelDraft;
}

export type ProviderService = 'model' | 'vision';

export type ProviderLease = {
  readonly leaseId: string;
  readonly credential: string;
  readonly service: ProviderService;
  readonly expiresAt: string;
};

export type LeaseAcquireInput = {
  readonly leaseRequestId: string;
  readonly sessionId: string;
  readonly service: ProviderService;
  readonly clientVersion: string;
};

export interface ProviderLeaseSource {
  acquire(input: LeaseAcquireInput, signal: AbortSignal): Promise<ProviderLease>;
}

export type ModelUsage = {
  readonly inputTokens: number;
  readonly outputTokens: number;
};

export type UsageOutboxRecord = {
  readonly operationId: string;
  readonly leaseId: string;
  readonly usage: ModelUsage;
  readonly createdAt: string;
};

export type HelpContext = {
  readonly sessionId: string;
  readonly sessionGeneration: number;
  readonly evidence: readonly ContextEvidence[];
  readonly currentCard: MeetingCardContext | null;
};

export type HelpDraft = {
  readonly focus: string;
  readonly naturalSupplement: string;
  readonly speakableExpression: string;
  readonly sourceIds: readonly string[];
};

export type HelpResult = {
  readonly requestId: string;
  readonly operationId: string;
  readonly leaseId: string;
  readonly createdAt: string;
  readonly draft: HelpDraft;
  readonly usage?: ModelUsage;
};

export type Screenshot = {
  readonly bytes: Uint8Array;
  readonly mediaType: 'image/png' | 'image/jpeg';
  readonly width: number;
  readonly height: number;
};

export type ScreenshotPreviewInput = {
  readonly question: string;
  readonly context: HelpContext;
  readonly screenshot: Screenshot;
};

export type ScreenshotPreview = {
  readonly previewId: string;
  readonly mediaType: Screenshot['mediaType'];
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
};

export type ModelRequestDiagnosticCode =
  | 'lease_invalid'
  | 'lease_failed'
  | 'request_timeout'
  | 'transport_failed'
  | 'provider_rejected'
  | 'provider_protocol'
  | 'image_limit_exceeded';

export type ModelRequestDiagnostic = {
  readonly code: ModelRequestDiagnosticCode;
  readonly service: ProviderService;
  readonly status?: number;
};

export class ModelRequestError extends Error {
  constructor(
    readonly code:
      | ModelRequestDiagnosticCode
      | 'request_cancelled'
      | 'request_already_completed'
      | 'idempotency_conflict'
      | 'disposed',
  ) {
    super(code);
    this.name = 'ModelRequestError';
  }
}

export type ModelRequestConfig = {
  readonly region: string;
  readonly modelEndpoint: string;
  readonly visionEndpoint?: string;
  readonly textModel?: string;
  readonly visionModel?: string;
  readonly clientVersion: string;
  readonly maxImageBytes: number;
  readonly maxImageWidth: number;
  readonly maxImageHeight: number;
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly setTimeout?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
  readonly idFactory?: () => string;
  readonly transport?: ChatCompletionTransport;
  readonly leases: ProviderLeaseSource;
  readonly onUsage?: (record: UsageOutboxRecord) => void | Promise<void>;
  readonly onDiagnostic?: (diagnostic: ModelRequestDiagnostic) => void;
};

export type ChatCompletionInput = {
  readonly endpoint: string;
  readonly region: string;
  readonly model: string;
  readonly authorization: string;
  readonly body: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
};

export type ChatCompletionResponse = {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
};

export interface ChatCompletionTransport {
  post(input: ChatCompletionInput): Promise<ChatCompletionResponse>;
}

export type TextHelpInput = {
  readonly requestId: string;
  readonly question: string;
  readonly context: HelpContext;
};
