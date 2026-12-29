import { inflateSync } from 'node:zlib';
import { IdentifierSchema, ModelRequestSchema } from '@urgency/contracts';
import type {
  ChatCompletionInput,
  ChatCompletionResponse,
  ChatCompletionTransport,
  GenerationContext,
  HelpContext,
  HelpDraft,
  HelpResult,
  MeetingModelAdapter,
  ModelDraft,
  ModelRequestConfig,
  ModelRequestDiagnostic,
  ModelRequestDiagnosticCode,
  ProviderLease,
  ProviderService,
  Screenshot,
  ScreenshotPreview,
  ScreenshotPreviewInput,
  TextHelpInput,
  UsageOutboxRecord,
} from './types.js';
import { ModelRequestError } from './types.js';

type Operation = {
  readonly kind: 'standard' | 'generation';
  readonly requestId: string;
  readonly operationId: string;
  readonly sessionId: string;
  readonly sessionGeneration: number;
  readonly fingerprint: string;
  cancelled: boolean;
  requestSent: boolean;
  leaseController: AbortController | undefined;
  leaseFlightKey: string | undefined;
  promise: Promise<unknown> | undefined;
};

type GenerationHistory = {
  readonly contextFingerprint: string;
  readonly attemptedFeedback: Set<string>;
  attempts: number;
  hasPriorSourceBoundDraft: boolean;
  failed: boolean;
};

type LeaseFlight = {
  readonly key: string;
  readonly controller: AbortController;
  readonly waiters: Set<Operation>;
  promise: Promise<ProviderLease>;
  timer: unknown;
  active: boolean;
};

type PreviewState = {
  readonly previewId: string;
  readonly question: string;
  readonly context: HelpContext;
  readonly screenshot: Screenshot;
  requestId: string | undefined;
  promise: Promise<HelpResult> | undefined;
};

type HttpCompletion = {
  readonly content?: string;
  readonly usage?: { readonly promptTokens: number; readonly completionTokens: number };
};

const DEFAULT_TEXT_MODEL = 'qwen-plus';
const DEFAULT_VISION_MODEL = 'qwen3-vl-plus';
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_GENERATION_ATTEMPTS = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value).sort();
  return keys.length === expected.length && keys.every((key, index) => key === expected[index]);
}

function nonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function safeTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function encodeBase64(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let encoded = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index] ?? 0;
    const second = bytes[index + 1];
    const third = bytes[index + 2];
    encoded += alphabet[first >> 2];
    encoded += alphabet[((first & 3) << 4) | ((second ?? 0) >> 4)];
    encoded += second === undefined ? '=' : alphabet[((second & 15) << 2) | ((third ?? 0) >> 6)];
    encoded += third === undefined ? '=' : alphabet[third & 63];
  }
  return encoded;
}

function timestamp(now: () => number): string {
  return new Date(now()).toISOString();
}

function defaultIdFactory(): string {
  const candidate = globalThis.crypto?.randomUUID?.();
  if (candidate) return candidate;
  return 'model-' + String(Date.now()) + '-' + String(Math.random()).slice(2);
}

function defaultTransport(): ChatCompletionTransport {
  return {
    async post(input: ChatCompletionInput): Promise<ChatCompletionResponse> {
      return fetch(input.endpoint, {
        method: 'POST',
        headers: {
          authorization: input.authorization,
          'content-type': 'application/json',
        },
        body: JSON.stringify(input.body),
        signal: input.signal,
      });
    },
  };
}

function endpointIsSafe(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

function parseCompletion(value: unknown): HttpCompletion | undefined {
  if (!isRecord(value)) return undefined;
  const firstChoice = Array.isArray(value.choices) ? value.choices[0] : undefined;
  const message =
    isRecord(firstChoice) && isRecord(firstChoice.message) ? firstChoice.message : undefined;
  const rawContent = message?.content;
  const content =
    typeof rawContent === 'string' && rawContent.trim().length > 0 ? rawContent : undefined;
  let usage: HttpCompletion['usage'];
  if (isRecord(value.usage)) {
    const inputTokens = value.usage.prompt_tokens;
    const outputTokens = value.usage.completion_tokens;
    if (safeTokenCount(inputTokens) && safeTokenCount(outputTokens)) {
      usage = { promptTokens: inputTokens, completionTokens: outputTokens };
    }
  }
  return { ...(content ? { content } : {}), ...(usage ? { usage } : {}) };
}

function parseModelDraft(
  text: string,
  requestKind: 'newFocus' | 'continuation',
  allowedSourceIds: readonly string[],
): ModelDraft | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || typeof value.kind !== 'string') return undefined;
  if (value.kind === 'newFocus') {
    if (
      requestKind !== 'newFocus' ||
      !exactKeys(value, [
        'focus',
        'kind',
        'naturalSupplement',
        'sourceIds',
        'speakableExpression',
      ]) ||
      !nonBlank(value.focus) ||
      !nonBlank(value.naturalSupplement) ||
      !nonBlank(value.speakableExpression) ||
      !validSourceIds(value.sourceIds, allowedSourceIds)
    ) {
      return undefined;
    }
    return {
      kind: 'newFocus',
      focus: value.focus,
      naturalSupplement: value.naturalSupplement,
      speakableExpression: value.speakableExpression,
      sourceIds: value.sourceIds,
    };
  }
  if (value.kind === 'continuation') {
    if (
      requestKind !== 'continuation' ||
      !exactKeys(value, ['kind', 'naturalSupplement', 'sourceIds', 'speakableExpression']) ||
      !nonBlank(value.naturalSupplement) ||
      !nonBlank(value.speakableExpression) ||
      !validSourceIds(value.sourceIds, allowedSourceIds)
    ) {
      return undefined;
    }
    return {
      kind: 'continuation',
      naturalSupplement: value.naturalSupplement,
      speakableExpression: value.speakableExpression,
      sourceIds: value.sourceIds,
    };
  }
  if (
    value.kind === 'noSupplement' &&
    requestKind === 'continuation' &&
    exactKeys(value, ['kind', 'reason']) &&
    (value.reason === 'responseComplete' || value.reason === 'nothingHelpful')
  ) {
    return { kind: 'noSupplement', reason: value.reason };
  }
  return undefined;
}

function validSourceIds(
  value: unknown,
  allowed: readonly string[],
  allowEmpty = false,
): value is string[] {
  return (
    Array.isArray(value) &&
    (allowEmpty || value.length > 0) &&
    value.every((sourceId) => typeof sourceId === 'string' && allowed.includes(sourceId)) &&
    new Set(value).size === value.length
  );
}

function parseHelpDraft(text: string, allowedSourceIds: readonly string[]): HelpDraft | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (
    !isRecord(value) ||
    !exactKeys(value, ['focus', 'naturalSupplement', 'sourceIds', 'speakableExpression']) ||
    !nonBlank(value.focus) ||
    !nonBlank(value.naturalSupplement) ||
    !nonBlank(value.speakableExpression) ||
    !validSourceIds(value.sourceIds, allowedSourceIds, true)
  ) {
    return undefined;
  }
  return {
    focus: value.focus,
    naturalSupplement: value.naturalSupplement,
    speakableExpression: value.speakableExpression,
    sourceIds: value.sourceIds,
  };
}

function requestFingerprint(value: unknown): string {
  try {
    const serialized = JSON.stringify(value);
    let hash = 0xcbf29ce484222325n;
    const mask = 0xffffffffffffffffn;
    for (let index = 0; index < serialized.length; index += 1) {
      hash ^= BigInt(serialized.charCodeAt(index));
      hash = (hash * 0x100000001b3n) & mask;
    }
    return hash.toString(16).padStart(16, '0');
  } catch {
    throw new ModelRequestError('provider_protocol');
  }
}

function jsonObjectPrompt(instructions: string, input: unknown): string {
  return instructions + '\n\nInput JSON:\n' + JSON.stringify(input);
}

export class ModelRequestClient implements MeetingModelAdapter {
  private readonly config: ModelRequestConfig;
  private readonly transport: ChatCompletionTransport;
  private readonly now: () => number;
  private readonly setTimeout: (callback: () => void, delayMs: number) => unknown;
  private readonly clearTimeout: (handle: unknown) => void;
  private readonly idFactory: () => string;
  private readonly endpointForVision: string;
  private readonly textModel: string;
  private readonly visionModel: string;
  private readonly operations = new Map<string, Operation>();
  private readonly completedRequests = new Map<string, string>();
  private readonly generationHistory = new Map<string, GenerationHistory>();
  private readonly leaseCache = new Map<string, ProviderLease>();
  private readonly leaseExpiryTimers = new Map<string, unknown>();
  private readonly leaseFlights = new Map<string, LeaseFlight>();
  private readonly previews = new Map<string, PreviewState>();
  private disposed = false;

  constructor(config: ModelRequestConfig) {
    if (!config.region.trim() || !config.clientVersion.trim()) {
      throw new Error('region and clientVersion are required');
    }
    if (!endpointIsSafe(config.modelEndpoint))
      throw new Error('modelEndpoint must be a safe HTTPS URL');
    const visionEndpoint = config.visionEndpoint ?? config.modelEndpoint;
    if (!endpointIsSafe(visionEndpoint)) throw new Error('visionEndpoint must be a safe HTTPS URL');
    if (
      !Number.isSafeInteger(config.maxImageBytes) ||
      config.maxImageBytes < 1 ||
      !Number.isSafeInteger(config.maxImageWidth) ||
      config.maxImageWidth < 1 ||
      !Number.isSafeInteger(config.maxImageHeight) ||
      config.maxImageHeight < 1
    ) {
      throw new Error('image limits must be positive safe integers');
    }
    if (
      config.timeoutMs !== undefined &&
      (!Number.isFinite(config.timeoutMs) || config.timeoutMs <= 0)
    ) {
      throw new Error('timeoutMs must be positive');
    }
    this.config = config;
    this.transport = config.transport ?? defaultTransport();
    this.now = config.now ?? (() => Date.now());
    this.setTimeout = config.setTimeout ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.clearTimeout =
      config.clearTimeout ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.idFactory = config.idFactory ?? defaultIdFactory;
    this.endpointForVision = visionEndpoint;
    this.textModel = config.textModel ?? DEFAULT_TEXT_MODEL;
    this.visionModel = config.visionModel ?? DEFAULT_VISION_MODEL;
    if (!this.textModel.trim() || !this.visionModel.trim())
      throw new Error('model name is required');
  }

  /** A logical generation can have a bounded source-bound quality revision sequence. */
  generate(context: GenerationContext, feedback: readonly string[]): Promise<ModelDraft> {
    this.assertNotDisposed();
    let snapshot: GenerationContext;
    try {
      snapshot = structuredClone(context);
    } catch {
      return Promise.reject(new ModelRequestError('provider_protocol'));
    }
    if (!isRecord(snapshot) || !isRecord(snapshot.request) || !Array.isArray(snapshot.evidence)) {
      return Promise.reject(new ModelRequestError('provider_protocol'));
    }
    const parsedRequest = ModelRequestSchema.safeParse(snapshot.request);
    if (!parsedRequest.success) return Promise.reject(new ModelRequestError('provider_protocol'));
    const allowedSourceIds = new Set(snapshot.request.sourceIds);
    const evidenceSourceIds = new Set(
      snapshot.evidence.map((item) => (isRecord(item) ? item.sourceId : undefined)),
    );
    if (
      evidenceSourceIds.size !== allowedSourceIds.size ||
      [...evidenceSourceIds].some((sourceId) => typeof sourceId !== 'string') ||
      [...allowedSourceIds].some((sourceId) => !evidenceSourceIds.has(sourceId))
    ) {
      return Promise.reject(new ModelRequestError('provider_protocol'));
    }
    if (!Array.isArray(feedback) || !feedback.every(nonBlank)) {
      return Promise.reject(new ModelRequestError('provider_protocol'));
    }
    const normalizedFeedback = feedback.map((item) => item.trim());
    const requestId = snapshot.request.requestId;
    const contextFingerprint = requestFingerprint(snapshot);
    const feedbackFingerprint = requestFingerprint(normalizedFeedback);
    const attemptFingerprint = requestFingerprint({
      contextFingerprint,
      feedback: normalizedFeedback,
    });
    const active = this.operations.get(requestId);
    if (active) {
      if (active.kind !== 'generation' || active.fingerprint !== attemptFingerprint) {
        return Promise.reject(new ModelRequestError('idempotency_conflict'));
      }
      return active.promise as Promise<ModelDraft>;
    }
    if (this.completedRequests.has(requestId)) {
      return Promise.reject(new ModelRequestError('idempotency_conflict'));
    }
    let history = this.generationHistory.get(requestId);
    if (history) {
      if (history.contextFingerprint !== contextFingerprint) {
        return Promise.reject(new ModelRequestError('idempotency_conflict'));
      }
      if (history.attemptedFeedback.has(feedbackFingerprint)) {
        return Promise.reject(new ModelRequestError('request_already_completed'));
      }
      if (history.failed || !history.hasPriorSourceBoundDraft || normalizedFeedback.length === 0) {
        return Promise.reject(new ModelRequestError('idempotency_conflict'));
      }
      if (history.attempts >= MAX_GENERATION_ATTEMPTS) {
        return Promise.reject(new ModelRequestError('request_already_completed'));
      }
    } else {
      if (normalizedFeedback.length > 0) {
        return Promise.reject(new ModelRequestError('idempotency_conflict'));
      }
      history = {
        contextFingerprint,
        attemptedFeedback: new Set(),
        attempts: 0,
        hasPriorSourceBoundDraft: false,
        failed: false,
      };
      this.generationHistory.set(requestId, history);
      this.trimGenerationHistory();
    }
    history.attemptedFeedback.add(feedbackFingerprint);
    history.attempts += 1;
    const operation: Operation = {
      kind: 'generation',
      requestId,
      operationId: this.idFactory(),
      sessionId: snapshot.request.sessionId,
      sessionGeneration: snapshot.request.sessionGeneration,
      fingerprint: attemptFingerprint,
      cancelled: false,
      requestSent: false,
      leaseController: undefined,
      leaseFlightKey: undefined,
      promise: undefined,
    };
    this.operations.set(requestId, operation);
    const currentHistory = history;
    const promise = Promise.resolve()
      .then(async () => {
        const completion = await this.complete(operation, 'model', this.textModel, {
          messages: [
            {
              role: 'system',
              content:
                'Create one meeting-response draft. Return only a JSON object. Cite only provided sourceIds. Never present inference as verbatim meeting fact. For newFocus return {"kind":"newFocus","focus":"...","naturalSupplement":"...","speakableExpression":"...","sourceIds":[...]}. For continuation return either {"kind":"continuation","naturalSupplement":"...","speakableExpression":"...","sourceIds":[...]} or {"kind":"noSupplement","reason":"responseComplete"|"nothingHelpful"}.',
            },
            {
              role: 'user',
              content: jsonObjectPrompt(
                'Keep evidence items, the user utterance, and prior card context distinct. Follow the request kind.',
                {
                  request: snapshot.request,
                  trigger: snapshot.trigger,
                  analysis: snapshot.analysis,
                  evidence: snapshot.evidence,
                  currentCard: snapshot.currentCard,
                  feedback: normalizedFeedback,
                },
              ),
            },
          ],
          response_format: { type: 'json_object' },
        });
        const draft = parseModelDraft(
          completion.content ?? '',
          snapshot.request.requestKind,
          snapshot.request.sourceIds,
        );
        if (!draft) this.fail('provider_protocol', 'model', operation);
        this.assertPublishable(operation);
        return draft;
      })
      .then(
        (draft) => {
          currentHistory.hasPriorSourceBoundDraft =
            draft.kind !== 'noSupplement' && draft.sourceIds.length > 0;
          return draft;
        },
        (error: unknown) => {
          currentHistory.failed = true;
          throw error;
        },
      )
      .finally(() => {
        if (this.operations.get(requestId) === operation) this.operations.delete(requestId);
      });
    operation.promise = promise;
    return promise;
  }

  submitTextHelp(input: TextHelpInput): Promise<HelpResult> {
    this.assertNotDisposed();
    const question = input.question.trim();
    if (
      !IdentifierSchema.safeParse(input.requestId).success ||
      !validHelpContext(input.context) ||
      !question
    ) {
      return Promise.reject(new ModelRequestError('provider_protocol'));
    }
    const context = cloneHelpContext(input.context);
    return this.startOnce(
      input.requestId,
      context.sessionId,
      context.sessionGeneration,
      requestFingerprint({ input: { ...input, question, context } }),
      (operation) => this.runHelp(operation, question, context, 'model'),
    );
  }

  /** Stores an in-memory preview only. This method never acquires a lease or sends a request. */
  createScreenshotPreview(input: ScreenshotPreviewInput): ScreenshotPreview {
    this.assertNotDisposed();
    const question = input.question.trim();
    if (!question || !validHelpContext(input.context))
      throw new ModelRequestError('provider_protocol');
    if (this.previews.size > 0) {
      this.diagnose({ code: 'image_limit_exceeded', service: 'vision' });
      throw new ModelRequestError('image_limit_exceeded');
    }
    if (
      input.screenshot.bytes.byteLength === 0 ||
      input.screenshot.bytes.byteLength > this.config.maxImageBytes
    ) {
      this.diagnose({ code: 'image_limit_exceeded', service: 'vision' });
      throw new ModelRequestError('image_limit_exceeded');
    }
    const previewId = this.idFactory();
    if (this.previews.has(previewId)) throw new ModelRequestError('idempotency_conflict');
    const screenshot: Screenshot = {
      ...input.screenshot,
      bytes: new Uint8Array(input.screenshot.bytes),
    };
    let context: HelpContext;
    try {
      this.validateScreenshot(screenshot);
      context = cloneHelpContext(input.context);
    } catch (error) {
      screenshot.bytes.fill(0);
      throw error;
    }
    this.previews.set(previewId, {
      previewId,
      question,
      context,
      screenshot,
      requestId: undefined,
      promise: undefined,
    });
    return {
      previewId,
      mediaType: screenshot.mediaType,
      width: screenshot.width,
      height: screenshot.height,
      byteLength: screenshot.bytes.byteLength,
    };
  }

  /** Calling this method is the explicit screenshot submission boundary. */
  submitScreenshot(previewId: string): Promise<HelpResult> {
    this.assertNotDisposed();
    const preview = this.previews.get(previewId);
    if (!preview) return Promise.reject(new ModelRequestError('request_cancelled'));
    if (preview.promise) return preview.promise;
    const requestId = this.idFactory();
    preview.requestId = requestId;
    const fingerprint = requestFingerprint({
      previewId,
      question: preview.question,
      context: preview.context,
      mediaType: preview.screenshot.mediaType,
      width: preview.screenshot.width,
      height: preview.screenshot.height,
      byteLength: preview.screenshot.bytes.byteLength,
    });
    const request = this.startOnce(
      requestId,
      preview.context.sessionId,
      preview.context.sessionGeneration,
      fingerprint,
      (operation) =>
        this.runHelp(operation, preview.question, preview.context, 'vision', preview.screenshot),
    );
    preview.promise = request.finally(() => this.releasePreview(preview));
    return preview.promise;
  }

  cancelScreenshotPreview(previewId: string): boolean {
    const preview = this.previews.get(previewId);
    if (!preview) return false;
    if (preview.requestId) this.cancelRequest(preview.requestId);
    this.releasePreview(preview);
    return true;
  }

  /** Suppresses future result publication. A sent provider request is allowed to settle usage once. */
  cancelRequest(requestId: string): boolean {
    const operation = this.operations.get(requestId);
    if (!operation) return false;
    operation.cancelled = true;
    if (!operation.requestSent) {
      operation.leaseController?.abort();
      this.detachLeaseWaiter(operation);
    }
    return true;
  }

  cancelSession(sessionId: string, sessionGeneration?: number): void {
    for (const operation of this.operations.values()) {
      if (
        operation.sessionId === sessionId &&
        (sessionGeneration === undefined || operation.sessionGeneration === sessionGeneration)
      ) {
        this.cancelRequest(operation.requestId);
      }
    }
    for (const preview of this.previews.values()) {
      if (
        preview.context.sessionId === sessionId &&
        (sessionGeneration === undefined || preview.context.sessionGeneration === sessionGeneration)
      ) {
        this.cancelScreenshotPreview(preview.previewId);
      }
    }
    this.forgetSessionLeases(sessionId);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const operation of this.operations.values()) this.cancelRequest(operation.requestId);
    for (const preview of this.previews.values()) this.releasePreview(preview);
    for (const flight of this.leaseFlights.values()) {
      flight.active = false;
      this.clearTimeout(flight.timer);
      flight.controller.abort();
    }
    this.previews.clear();
    this.operations.clear();
    this.completedRequests.clear();
    this.generationHistory.clear();
    this.leaseCache.clear();
    for (const timer of this.leaseExpiryTimers.values()) this.clearTimeout(timer);
    this.leaseExpiryTimers.clear();
    this.leaseFlights.clear();
  }

  private startOnce<T>(
    requestId: string,
    sessionId: string,
    sessionGeneration: number,
    fingerprint: string,
    execute: (operation: Operation) => Promise<T>,
  ): Promise<T> {
    const prior = this.operations.get(requestId);
    if (prior) {
      if (prior.fingerprint !== fingerprint) {
        return Promise.reject(new ModelRequestError('idempotency_conflict'));
      }
      return prior.promise as Promise<T>;
    }
    const completedFingerprint = this.completedRequests.get(requestId);
    if (completedFingerprint !== undefined) {
      return Promise.reject(
        new ModelRequestError(
          completedFingerprint === fingerprint
            ? 'request_already_completed'
            : 'idempotency_conflict',
        ),
      );
    }
    if (this.generationHistory.has(requestId)) {
      return Promise.reject(new ModelRequestError('idempotency_conflict'));
    }
    const operation: Operation = {
      kind: 'standard',
      requestId,
      operationId: this.idFactory(),
      sessionId,
      sessionGeneration,
      fingerprint,
      cancelled: false,
      requestSent: false,
      leaseController: undefined,
      leaseFlightKey: undefined,
      promise: undefined,
    };
    this.operations.set(requestId, operation);
    const promise = Promise.resolve().then(() => execute(operation));
    operation.promise = promise;
    void promise.then(
      () => this.finishOperation(operation),
      () => this.finishOperation(operation),
    );
    return promise;
  }

  private finishOperation(operation: Operation): void {
    if (this.operations.get(operation.requestId) !== operation) return;
    if (operation.kind === 'generation') return;
    this.operations.delete(operation.requestId);
    this.completedRequests.set(operation.requestId, operation.fingerprint);
    if (this.completedRequests.size > 4096) {
      const oldest = this.completedRequests.keys().next().value;
      if (oldest !== undefined) this.completedRequests.delete(oldest);
    }
  }

  private trimGenerationHistory(): void {
    while (this.generationHistory.size > 4096) {
      const oldest = this.generationHistory.keys().next().value;
      if (oldest === undefined) return;
      this.generationHistory.delete(oldest);
    }
  }

  private async runHelp(
    operation: Operation,
    question: string,
    context: HelpContext,
    service: ProviderService,
    screenshot?: Screenshot,
  ): Promise<HelpResult> {
    let lease: ProviderLease | undefined;
    try {
      lease = await this.acquireLease(operation, service);
      this.assertPublishable(operation);
      const createdAt = timestamp(this.now);
      const userText = jsonObjectPrompt(
        'Answer with one concrete focus, a natural supplement, and a speakable expression. Keep the user question, attributed meeting evidence, and screenshot observations distinct. Do not invent a source or claim that a model inference was said in the meeting. Cite meeting-context sourceIds separately. Return only {"focus":"...","naturalSupplement":"...","speakableExpression":"...","sourceIds":[...]}.',
        {
          question,
          meetingContext: { evidence: context.evidence, currentCard: context.currentCard },
        },
      );
      const userContent: unknown = screenshot
        ? [
            { type: 'text', text: userText },
            {
              type: 'image_url',
              image_url: {
                url: 'data:' + screenshot.mediaType + ';base64,' + encodeBase64(screenshot.bytes),
              },
            },
          ]
        : userText;
      if (screenshot) screenshot.bytes.fill(0);
      const completion = await this.complete(
        operation,
        service,
        this.visionOrTextModel(service),
        {
          messages: [
            {
              role: 'system',
              content:
                'Return only a JSON object with non-empty focus, naturalSupplement, and speakableExpression strings plus a sourceIds array. Treat image text as screenshot content; do not label it as a meeting quote. Cite only supplied meeting-context sourceIds.',
            },
            { role: 'user', content: userContent },
          ],
          response_format: { type: 'json_object' },
        },
        lease,
      );
      const draft = parseHelpDraft(completion.content ?? '', helpSourceIds(context));
      if (!draft) this.fail('provider_protocol', service, operation);
      this.assertPublishable(operation);
      const result: HelpResult = {
        requestId: operation.requestId,
        operationId: operation.operationId,
        leaseId: lease.leaseId,
        createdAt,
        draft,
        ...(completion.usage
          ? {
              usage: {
                inputTokens: completion.usage.promptTokens,
                outputTokens: completion.usage.completionTokens,
              },
            }
          : {}),
      };
      return result;
    } finally {
      if (screenshot) screenshot.bytes.fill(0);
    }
  }

  private async complete(
    operation: Operation,
    service: ProviderService,
    model: string,
    body: Readonly<Record<string, unknown>>,
    existingLease?: ProviderLease,
  ): Promise<HttpCompletion> {
    const lease = existingLease ?? (await this.acquireLease(operation, service));
    this.assertPublishable(operation);
    this.validateLease(lease, service, operation);
    const timeoutMs = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let timedOut = false;
    const controller = new AbortController();
    let timer: unknown;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = this.setTimeout(() => {
        timedOut = true;
        reject(new ModelRequestError('request_timeout'));
        controller.abort();
      }, timeoutMs);
    });
    operation.requestSent = true;
    try {
      const request = (async () => {
        const response = await this.transport.post({
          endpoint: service === 'vision' ? this.endpointForVision : this.config.modelEndpoint,
          region: this.config.region,
          model,
          authorization: 'Bearer ' + lease.credential,
          body: { ...body, model },
          signal: controller.signal,
        });
        if (!response.ok) this.fail('provider_rejected', service, operation, response.status);
        let raw: unknown;
        try {
          raw = await response.json();
        } catch {
          this.fail('provider_protocol', service, operation, response.status);
        }
        const completion = parseCompletion(raw);
        if (!completion) this.fail('provider_protocol', service, operation, response.status);
        if (completion.usage) {
          const usageRecord: UsageOutboxRecord = {
            operationId: operation.operationId,
            leaseId: lease.leaseId,
            usage: {
              inputTokens: completion.usage.promptTokens,
              outputTokens: completion.usage.completionTokens,
            },
            createdAt: timestamp(this.now),
          };
          try {
            const report = this.config.onUsage?.(usageRecord);
            if (report && typeof (report as Promise<void>).then === 'function') {
              void Promise.resolve(report).catch(() => undefined);
            }
          } catch {
            // Accounting delivery belongs to the caller's outbox boundary.
          }
        }
        if (!completion.content)
          this.fail('provider_protocol', service, operation, response.status);
        return completion;
      })();
      return await Promise.race([request, timeout]);
    } catch (error) {
      if (error instanceof ModelRequestError) throw error;
      if (timedOut) this.fail('request_timeout', service, operation);
      this.fail('transport_failed', service, operation);
    } finally {
      this.clearTimeout(timer);
    }
  }

  private async acquireLease(
    operation: Operation,
    service: ProviderService,
  ): Promise<ProviderLease> {
    this.assertPublishable(operation);
    const key = JSON.stringify([operation.sessionId, service]);
    const cached = this.leaseCache.get(key);
    if (cached) {
      if (isUsableLease(cached, service, this.now())) {
        this.validateLease(cached, service, operation);
        return cached;
      }
      this.forgetLease(key);
    }
    const controller = new AbortController();
    operation.leaseController = controller;
    let flight = this.leaseFlights.get(key);
    if (!flight) flight = this.createLeaseFlight(key, operation.sessionId, service);
    flight.waiters.add(operation);
    operation.leaseFlightKey = key;
    const aborted = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener(
        'abort',
        () => reject(new ModelRequestError('request_cancelled')),
        { once: true },
      );
    });
    try {
      const lease = await Promise.race([flight.promise, aborted]);
      this.assertPublishable(operation);
      this.validateLease(lease, service, operation);
      return lease;
    } catch (error) {
      if (error instanceof ModelRequestError && error.code === 'request_timeout') {
        return this.fail('request_timeout', service, operation);
      }
      if (error instanceof ModelRequestError) throw error;
      if (operation.cancelled || this.disposed) throw new ModelRequestError('request_cancelled');
      return this.fail('lease_failed', service, operation);
    } finally {
      this.detachLeaseWaiter(operation);
      operation.leaseController = undefined;
    }
  }

  private createLeaseFlight(key: string, sessionId: string, service: ProviderService): LeaseFlight {
    const controller = new AbortController();
    const flight: LeaseFlight = {
      key,
      controller,
      waiters: new Set(),
      promise: Promise.resolve(undefined as unknown as ProviderLease),
      timer: undefined,
      active: true,
    };
    const timeout = new Promise<never>((_resolve, reject) => {
      flight.timer = this.setTimeout(() => {
        reject(new ModelRequestError('request_timeout'));
        controller.abort();
      }, this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    });
    const aborted = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener(
        'abort',
        () => reject(new ModelRequestError('request_cancelled')),
        { once: true },
      );
    });
    const acquisition = Promise.resolve().then(() =>
      this.config.leases.acquire(
        {
          leaseRequestId: this.idFactory(),
          sessionId,
          service,
          clientVersion: this.config.clientVersion,
        },
        controller.signal,
      ),
    );
    flight.promise = Promise.race([acquisition, timeout, aborted])
      .then((lease) => {
        if (
          flight.active &&
          this.leaseFlights.get(key) === flight &&
          isUsableLease(lease, service, this.now())
        ) {
          this.cacheLease(key, lease);
        }
        return lease;
      })
      .finally(() => {
        flight.active = false;
        this.clearTimeout(flight.timer);
        if (this.leaseFlights.get(key) === flight) this.leaseFlights.delete(key);
      });
    this.leaseFlights.set(key, flight);
    void flight.promise.catch(() => undefined);
    return flight;
  }

  private detachLeaseWaiter(operation: Operation): void {
    const key = operation.leaseFlightKey;
    if (!key) return;
    operation.leaseFlightKey = undefined;
    const flight = this.leaseFlights.get(key);
    if (!flight) return;
    flight.waiters.delete(operation);
    if (flight.waiters.size === 0 && flight.active) {
      flight.active = false;
      this.leaseFlights.delete(key);
      this.clearTimeout(flight.timer);
      flight.controller.abort();
    }
  }

  private cacheLease(key: string, lease: ProviderLease): void {
    this.forgetLease(key);
    this.leaseCache.set(key, lease);
    const expiresAt = Date.parse(lease.expiresAt);
    const timer = this.setTimeout(
      () => {
        if (this.leaseExpiryTimers.get(key) !== timer) return;
        if (this.leaseCache.get(key) === lease) this.leaseCache.delete(key);
        this.leaseExpiryTimers.delete(key);
      },
      Math.max(0, expiresAt - this.now()),
    );
    this.leaseExpiryTimers.set(key, timer);
  }

  private forgetLease(key: string): void {
    this.leaseCache.delete(key);
    const timer = this.leaseExpiryTimers.get(key);
    if (timer !== undefined) this.clearTimeout(timer);
    this.leaseExpiryTimers.delete(key);
  }

  private forgetSessionLeases(sessionId: string): void {
    for (const key of this.leaseCache.keys()) {
      try {
        const cachedSessionId = (JSON.parse(key) as unknown[])[0];
        if (cachedSessionId === sessionId) this.forgetLease(key);
      } catch {
        // Only keys created by this client are stored here.
      }
    }
  }

  private validateLease(
    lease: ProviderLease,
    service: ProviderService,
    operation: Operation,
  ): void {
    if (!isUsableLease(lease, service, this.now())) {
      this.fail('lease_invalid', service, operation);
    }
  }

  private validateScreenshot(screenshot: Screenshot): void {
    if (
      screenshot.bytes.byteLength === 0 ||
      screenshot.bytes.byteLength > this.config.maxImageBytes
    ) {
      this.diagnose({ code: 'image_limit_exceeded', service: 'vision' });
      throw new ModelRequestError('image_limit_exceeded');
    }
    const dimensions = inspectImage(
      screenshot.bytes,
      screenshot.mediaType,
      this.config.maxImageWidth,
      this.config.maxImageHeight,
    );
    if (
      !Number.isSafeInteger(screenshot.width) ||
      !Number.isSafeInteger(screenshot.height) ||
      !dimensions ||
      screenshot.width !== dimensions.width ||
      screenshot.height !== dimensions.height ||
      dimensions.width > this.config.maxImageWidth ||
      dimensions.height > this.config.maxImageHeight
    ) {
      this.diagnose({ code: 'image_limit_exceeded', service: 'vision' });
      throw new ModelRequestError('image_limit_exceeded');
    }
  }

  private visionOrTextModel(service: ProviderService): string {
    return service === 'vision' ? this.visionModel : this.textModel;
  }

  private assertPublishable(operation: Operation): void {
    if (this.disposed) throw new ModelRequestError('disposed');
    if (operation.cancelled) throw new ModelRequestError('request_cancelled');
  }

  private fail(
    code: ModelRequestDiagnosticCode,
    service: ProviderService,
    _operation: Operation,
    status?: number,
  ): never {
    const diagnostic: ModelRequestDiagnostic = {
      code,
      service,
      ...(status === undefined ? {} : { status }),
    };
    try {
      this.config.onDiagnostic?.(diagnostic);
    } catch {
      // Diagnostics are isolated from request state.
    }
    throw new ModelRequestError(code);
  }

  private diagnose(diagnostic: ModelRequestDiagnostic): void {
    try {
      this.config.onDiagnostic?.(diagnostic);
    } catch {
      // Diagnostics are isolated from request state.
    }
  }

  private releasePreview(preview: PreviewState): void {
    preview.screenshot.bytes.fill(0);
    this.previews.delete(preview.previewId);
  }

  private assertNotDisposed(): void {
    if (this.disposed) throw new ModelRequestError('disposed');
  }
}

function isUsableLease(
  lease: unknown,
  service: ProviderService,
  now: number,
): lease is ProviderLease {
  if (!isRecord(lease)) return false;
  const expiry = typeof lease.expiresAt === 'string' ? Date.parse(lease.expiresAt) : Number.NaN;
  return (
    lease.service === service &&
    typeof lease.leaseId === 'string' &&
    lease.leaseId.trim().length > 0 &&
    typeof lease.credential === 'string' &&
    lease.credential.trim().length > 0 &&
    Number.isFinite(expiry) &&
    expiry > now
  );
}

function inspectImage(
  bytes: Uint8Array,
  mediaType: Screenshot['mediaType'],
  maxWidth: number,
  maxHeight: number,
): { readonly width: number; readonly height: number } | undefined {
  return mediaType === 'image/png' ? inspectPng(bytes, maxWidth, maxHeight) : inspectJpeg(bytes);
}

function inspectPng(
  bytes: Uint8Array,
  maxWidth: number,
  maxHeight: number,
): { readonly width: number; readonly height: number } | undefined {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 8 || !signature.every((byte, index) => bytes[index] === byte))
    return undefined;
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = -1;
  let sawHeader = false;
  let sawData = false;
  let idatEnded = false;
  const idatParts: Uint8Array[] = [];
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) return undefined;
    const chunkLength = readUint32BE(bytes, offset);
    const chunkTypeOffset = offset + 4;
    const dataOffset = offset + 8;
    const crcOffset = dataOffset + chunkLength;
    if (!Number.isSafeInteger(chunkLength) || crcOffset + 4 > bytes.length) return undefined;
    const type = String.fromCharCode(
      bytes[chunkTypeOffset] ?? 0,
      bytes[chunkTypeOffset + 1] ?? 0,
      bytes[chunkTypeOffset + 2] ?? 0,
      bytes[chunkTypeOffset + 3] ?? 0,
    );
    if (readUint32BE(bytes, crcOffset) !== pngCrc32(bytes, chunkTypeOffset, crcOffset))
      return undefined;
    if (!sawHeader) {
      if (type !== 'IHDR' || chunkLength !== 13) return undefined;
      width = readUint32BE(bytes, dataOffset);
      height = readUint32BE(bytes, dataOffset + 4);
      bitDepth = bytes[dataOffset + 8] ?? 0;
      colorType = bytes[dataOffset + 9] ?? -1;
      interlace = bytes[dataOffset + 12] ?? -1;
      if (
        width < 1 ||
        height < 1 ||
        width > maxWidth ||
        height > maxHeight ||
        (bytes[dataOffset + 10] ?? 1) !== 0 ||
        (bytes[dataOffset + 11] ?? 1) !== 0 ||
        !validPngBitDepth(colorType, bitDepth) ||
        (interlace !== 0 && interlace !== 1)
      )
        return undefined;
      sawHeader = true;
    } else if (type === 'IHDR') {
      return undefined;
    }
    if (type === 'IDAT') {
      if (!sawHeader || idatEnded) return undefined;
      sawData = true;
      idatParts.push(bytes.slice(dataOffset, crcOffset));
    } else if (sawData && type !== 'IEND') {
      idatEnded = true;
    }
    offset = crcOffset + 4;
    if (type === 'IEND') {
      if (chunkLength !== 0 || !sawData || offset !== bytes.length) return undefined;
      return pngImageDataIsComplete(idatParts, width, height, bitDepth, colorType, interlace)
        ? { width, height }
        : undefined;
    }
  }
  return undefined;
}

function validPngBitDepth(colorType: number, bitDepth: number): boolean {
  switch (colorType) {
    case 0:
      return [1, 2, 4, 8, 16].includes(bitDepth);
    case 2:
      return bitDepth === 8 || bitDepth === 16;
    case 3:
      return [1, 2, 4, 8].includes(bitDepth);
    case 4:
    case 6:
      return bitDepth === 8 || bitDepth === 16;
    default:
      return false;
  }
}

function pngImageDataIsComplete(
  idatParts: readonly Uint8Array[],
  width: number,
  height: number,
  bitDepth: number,
  colorType: number,
  interlace: number,
): boolean {
  const channelsByType: Readonly<Record<number, number>> = {
    0: 1,
    2: 3,
    3: 1,
    4: 2,
    6: 4,
  };
  const channels = channelsByType[colorType];
  if (channels === undefined || width < 1 || height < 1 || bitDepth < 1) return false;
  const passes =
    interlace === 0
      ? [{ startX: 0, startY: 0, stepX: 1, stepY: 1 }]
      : [
          { startX: 0, startY: 0, stepX: 8, stepY: 8 },
          { startX: 4, startY: 0, stepX: 8, stepY: 8 },
          { startX: 0, startY: 4, stepX: 4, stepY: 8 },
          { startX: 2, startY: 0, stepX: 4, stepY: 4 },
          { startX: 0, startY: 2, stepX: 2, stepY: 4 },
          { startX: 1, startY: 0, stepX: 2, stepY: 2 },
          { startX: 0, startY: 1, stepX: 1, stepY: 2 },
        ];
  const rowSizes: number[] = [];
  const rowCounts: number[] = [];
  let expectedLength = 0;
  for (const pass of passes) {
    const passWidth = Math.ceil(Math.max(0, width - pass.startX) / pass.stepX);
    const passHeight = Math.ceil(Math.max(0, height - pass.startY) / pass.stepY);
    if (passWidth === 0 || passHeight === 0) continue;
    const rowSize = Math.ceil((passWidth * channels * bitDepth) / 8);
    expectedLength += (rowSize + 1) * passHeight;
    rowSizes.push(rowSize);
    rowCounts.push(passHeight);
  }
  if (!Number.isSafeInteger(expectedLength) || expectedLength < 1) return false;
  const compressedLength = idatParts.reduce((total, part) => total + part.byteLength, 0);
  if (!Number.isSafeInteger(compressedLength) || compressedLength < 6) return false;
  const compressed = new Uint8Array(compressedLength);
  let compressedOffset = 0;
  for (const part of idatParts) {
    compressed.set(part, compressedOffset);
    compressedOffset += part.byteLength;
  }
  try {
    const output = inflateSync(compressed, { maxOutputLength: expectedLength });
    if (output.byteLength !== expectedLength) return false;
    let outputOffset = 0;
    for (let pass = 0; pass < rowSizes.length; pass += 1) {
      const rowSize = rowSizes[pass] ?? 0;
      const rowCount = rowCounts[pass] ?? 0;
      for (let row = 0; row < rowCount; row += 1) {
        const filter = output[outputOffset];
        if (filter === undefined || filter > 4) return false;
        outputOffset += rowSize + 1;
      }
    }
    return outputOffset === output.byteLength;
  } catch {
    return false;
  }
}

function inspectJpeg(
  bytes: Uint8Array,
): { readonly width: number; readonly height: number } | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let offset = 2;
  let width = 0;
  let height = 0;
  let sawScan = false;
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return undefined;
    while (bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset];
    if (marker === undefined) return undefined;
    offset += 1;
    if (marker === 0xd9) {
      return width > 0 && height > 0 && sawScan && offset === bytes.length
        ? { width, height }
        : undefined;
    }
    if (marker === 0xd8 || marker === 0x00) return undefined;
    if (marker >= 0xd0 && marker <= 0xd7) continue;
    if (offset + 2 > bytes.length) return undefined;
    const segmentLength = readUint16BE(bytes, offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) return undefined;
    const segmentEnd = offset + segmentLength;
    if (isJpegStartOfFrame(marker)) {
      if (segmentLength < 11 || width !== 0 || height !== 0) return undefined;
      const precision = bytes[offset + 2] ?? 0;
      const componentCount = bytes[offset + 7] ?? 0;
      if ((precision !== 8 && precision !== 12) || componentCount < 1) return undefined;
      if (segmentLength !== 8 + 3 * componentCount) return undefined;
      height = readUint16BE(bytes, offset + 3);
      width = readUint16BE(bytes, offset + 5);
      if (width < 1 || height < 1) return undefined;
    }
    if (marker === 0xda) {
      if (width === 0 || height === 0) return undefined;
      const scanComponents = bytes[offset + 2] ?? 0;
      if (scanComponents < 1 || segmentLength !== 6 + 2 * scanComponents) return undefined;
      sawScan = true;
      offset = segmentEnd;
      let foundMarker = false;
      let entropyBytes = 0;
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) {
          entropyBytes += 1;
          offset += 1;
          continue;
        }
        const markerStart = offset;
        offset += 1;
        while (bytes[offset] === 0xff) offset += 1;
        const scanMarker = bytes[offset];
        if (scanMarker === undefined) return undefined;
        offset += 1;
        if (scanMarker === 0x00) {
          entropyBytes += 1;
          continue;
        }
        if (scanMarker >= 0xd0 && scanMarker <= 0xd7) continue;
        offset = markerStart;
        foundMarker = true;
        break;
      }
      if (!foundMarker || entropyBytes === 0) return undefined;
    } else {
      offset = segmentEnd;
    }
  }
  return undefined;
}

function isJpegStartOfFrame(marker: number): boolean {
  return (
    marker === 0xc0 ||
    marker === 0xc1 ||
    marker === 0xc2 ||
    marker === 0xc3 ||
    marker === 0xc5 ||
    marker === 0xc6 ||
    marker === 0xc7 ||
    marker === 0xc9 ||
    marker === 0xca ||
    marker === 0xcb ||
    marker === 0xcd ||
    marker === 0xce ||
    marker === 0xcf
  );
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] ?? 0) * 0x1000000 +
    (bytes[offset + 1] ?? 0) * 0x10000 +
    (bytes[offset + 2] ?? 0) * 0x100 +
    (bytes[offset + 3] ?? 0)
  );
}

function pngCrc32(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let index = start; index < end; index += 1) {
    crc ^= bytes[index] ?? 0;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) === 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function validHelpContext(context: HelpContext): boolean {
  if (!isRecord(context)) return false;
  if (
    !IdentifierSchema.safeParse(context.sessionId).success ||
    !Number.isSafeInteger(context.sessionGeneration) ||
    context.sessionGeneration < 0 ||
    !Array.isArray(context.evidence)
  ) {
    return false;
  }
  const evidenceIds = context.evidence.map((item) =>
    isRecord(item) && nonBlank(item.sourceId) ? item.sourceId : undefined,
  );
  const currentCard = context.currentCard;
  if (
    !evidenceIds.every(nonBlank) ||
    new Set(evidenceIds).size !== evidenceIds.length ||
    (currentCard !== null &&
      (!isRecord(currentCard) ||
        !Array.isArray(currentCard.sourceIds) ||
        !currentCard.sourceIds.every(nonBlank) ||
        new Set(currentCard.sourceIds).size !== currentCard.sourceIds.length))
  ) {
    return false;
  }
  return true;
}

function helpSourceIds(context: HelpContext): string[] {
  return [
    ...new Set([
      ...context.evidence.map((item) => item.sourceId),
      ...(context.currentCard?.sourceIds ?? []),
    ]),
  ];
}

function cloneHelpContext(context: HelpContext): HelpContext {
  try {
    return structuredClone(context);
  } catch {
    throw new ModelRequestError('provider_protocol');
  }
}

export function createModelRequestClient(config: ModelRequestConfig): ModelRequestClient {
  return new ModelRequestClient(config);
}
