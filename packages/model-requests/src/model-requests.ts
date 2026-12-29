import { IdentifierSchema, ModelRequestSchema } from '@urgency/contracts';
import type {
  ChatCompletionInput,
  ChatCompletionResponse,
  ChatCompletionTransport,
  GenerationContext,
  HelpContext,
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
  readonly requestId: string;
  readonly operationId: string;
  readonly sessionId: string;
  readonly sessionGeneration: number;
  readonly fingerprint: string;
  cancelled: boolean;
  requestSent: boolean;
  leaseController: AbortController | undefined;
  promise: Promise<unknown> | undefined;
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
  readonly content: string;
  readonly usage?: { readonly promptTokens: number; readonly completionTokens: number };
};

const DEFAULT_TEXT_MODEL = 'qwen-plus';
const DEFAULT_VISION_MODEL = 'qwen3-vl-plus';
const DEFAULT_TIMEOUT_MS = 30_000;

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
  if (!isRecord(value) || !Array.isArray(value.choices)) return undefined;
  const firstChoice = value.choices[0];
  if (!isRecord(firstChoice) || !isRecord(firstChoice.message)) return undefined;
  const content = firstChoice.message.content;
  if (typeof content !== 'string' || content.trim().length === 0) return undefined;
  let usage: HttpCompletion['usage'];
  if (isRecord(value.usage)) {
    const inputTokens = value.usage.prompt_tokens;
    const outputTokens = value.usage.completion_tokens;
    if (safeTokenCount(inputTokens) && safeTokenCount(outputTokens)) {
      usage = { promptTokens: inputTokens, completionTokens: outputTokens };
    }
  }
  return { content, ...(usage ? { usage } : {}) };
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

function validSourceIds(value: unknown, allowed: readonly string[]): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((sourceId) => typeof sourceId === 'string' && allowed.includes(sourceId)) &&
    new Set(value).size === value.length
  );
}

function parseHelpAnswer(text: string): string | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || !exactKeys(value, ['answer']) || !nonBlank(value.answer))
    return undefined;
  return value.answer;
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

  /** A model request is sent once for each requestId; duplicate calls share its result. */
  generate(context: GenerationContext, feedback: readonly string[]): Promise<ModelDraft> {
    this.assertNotDisposed();
    const parsedRequest = ModelRequestSchema.safeParse(context.request);
    if (!parsedRequest.success) return Promise.reject(new ModelRequestError('provider_protocol'));
    const allowedSourceIds = new Set(context.request.sourceIds);
    const evidenceSourceIds = new Set(context.evidence.map((item) => item.sourceId));
    if (
      evidenceSourceIds.size !== allowedSourceIds.size ||
      [...allowedSourceIds].some((sourceId) => !evidenceSourceIds.has(sourceId))
    ) {
      return Promise.reject(new ModelRequestError('provider_protocol'));
    }
    const fingerprint = requestFingerprint({ context, feedback });
    return this.startOnce(
      context.request.requestId,
      context.request.sessionId,
      context.request.sessionGeneration,
      fingerprint,
      async (operation) => {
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
                  request: context.request,
                  trigger: context.trigger,
                  analysis: context.analysis,
                  evidence: context.evidence,
                  currentCard: context.currentCard,
                  feedback,
                },
              ),
            },
          ],
          response_format: { type: 'json_object' },
        });
        const draft = parseModelDraft(
          completion.content,
          context.request.requestKind,
          context.request.sourceIds,
        );
        if (!draft) this.fail('provider_protocol', 'model', operation);
        this.assertPublishable(operation);
        return draft;
      },
    );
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
    return this.startOnce(
      input.requestId,
      input.context.sessionId,
      input.context.sessionGeneration,
      requestFingerprint({ input: { ...input, question } }),
      (operation) => this.runHelp(operation, question, input.context, 'model'),
    );
  }

  /** Stores an in-memory preview only. This method never acquires a lease or sends a request. */
  createScreenshotPreview(input: ScreenshotPreviewInput): ScreenshotPreview {
    this.assertNotDisposed();
    const question = input.question.trim();
    if (!question || !validHelpContext(input.context))
      throw new ModelRequestError('provider_protocol');
    this.validateScreenshot(input.screenshot);
    const previewId = this.idFactory();
    if (this.previews.has(previewId)) throw new ModelRequestError('idempotency_conflict');
    const screenshot: Screenshot = { ...input.screenshot, bytes: input.screenshot.bytes.slice() };
    this.previews.set(previewId, {
      previewId,
      question,
      context: input.context,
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
    if (!operation.requestSent) operation.leaseController?.abort();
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
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const operation of this.operations.values()) this.cancelRequest(operation.requestId);
    for (const preview of this.previews.values()) this.releasePreview(preview);
    this.previews.clear();
    this.operations.clear();
    this.completedRequests.clear();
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
    const operation: Operation = {
      requestId,
      operationId: this.idFactory(),
      sessionId,
      sessionGeneration,
      fingerprint,
      cancelled: false,
      requestSent: false,
      leaseController: undefined,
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
    this.operations.delete(operation.requestId);
    this.completedRequests.set(operation.requestId, operation.fingerprint);
    if (this.completedRequests.size > 4096) {
      const oldest = this.completedRequests.keys().next().value;
      if (oldest !== undefined) this.completedRequests.delete(oldest);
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
        'Answer the user with useful meeting-aware guidance. Keep the user question, attributed meeting evidence, and screenshot observations distinct. Do not invent a source or claim that a model inference was said in the meeting. Return only {"answer":"..."}.',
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
                'Return only a JSON object with one non-empty string field named answer. Treat image text as screenshot content; do not label it as a meeting quote.',
            },
            { role: 'user', content: userContent },
          ],
          response_format: { type: 'json_object' },
        },
        lease,
      );
      const answer = parseHelpAnswer(completion.content);
      if (!answer) this.fail('provider_protocol', service, operation);
      this.assertPublishable(operation);
      const result: HelpResult = {
        requestId: operation.requestId,
        operationId: operation.operationId,
        leaseId: lease.leaseId,
        createdAt,
        answer,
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
        controller.abort();
        reject(new ModelRequestError('request_timeout'));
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
    const controller = new AbortController();
    operation.leaseController = controller;
    let timedOut = false;
    let timer: unknown;
    const aborted = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener(
        'abort',
        () =>
          reject(
            new ModelRequestError(operation.cancelled ? 'request_cancelled' : 'request_timeout'),
          ),
        { once: true },
      );
    });
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = this.setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new ModelRequestError('request_timeout'));
      }, this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    });
    try {
      const acquisition = this.config.leases.acquire(
        {
          leaseRequestId: this.idFactory(),
          sessionId: operation.sessionId,
          service,
          clientVersion: this.config.clientVersion,
        },
        controller.signal,
      );
      const lease = await Promise.race([acquisition, timeout, aborted]);
      if (timedOut) this.fail('request_timeout', service, operation);
      this.assertPublishable(operation);
      this.validateLease(lease, service, operation);
      operation.leaseController = undefined;
      return lease;
    } catch (error) {
      if (error instanceof ModelRequestError) throw error;
      if (operation.cancelled || this.disposed) throw new ModelRequestError('request_cancelled');
      if (timedOut) return this.fail('request_timeout', service, operation);
      return this.fail('lease_failed', service, operation);
    } finally {
      if (timer !== undefined) this.clearTimeout(timer);
      operation.leaseController = undefined;
    }
  }

  private validateLease(
    lease: ProviderLease,
    service: ProviderService,
    operation: Operation,
  ): void {
    const expiry = Date.parse(lease.expiresAt);
    if (
      lease.service !== service ||
      !lease.leaseId.trim() ||
      !lease.credential.trim() ||
      !Number.isFinite(expiry) ||
      expiry <= this.now()
    ) {
      this.fail('lease_invalid', service, operation);
    }
  }

  private validateScreenshot(screenshot: Screenshot): void {
    if (
      screenshot.bytes.byteLength === 0 ||
      screenshot.bytes.byteLength > this.config.maxImageBytes ||
      !Number.isSafeInteger(screenshot.width) ||
      !Number.isSafeInteger(screenshot.height) ||
      screenshot.width < 1 ||
      screenshot.height < 1 ||
      screenshot.width > this.config.maxImageWidth ||
      screenshot.height > this.config.maxImageHeight ||
      !hasExpectedImageSignature(screenshot)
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

function hasExpectedImageSignature(screenshot: Screenshot): boolean {
  if (screenshot.mediaType === 'image/png') {
    const signature = [137, 80, 78, 71, 13, 10, 26, 10];
    return signature.every((byte, index) => screenshot.bytes[index] === byte);
  }
  return (
    screenshot.bytes[0] === 0xff && screenshot.bytes[1] === 0xd8 && screenshot.bytes[2] === 0xff
  );
}

function validHelpContext(context: HelpContext): boolean {
  return (
    IdentifierSchema.safeParse(context.sessionId).success &&
    Number.isSafeInteger(context.sessionGeneration) &&
    context.sessionGeneration >= 0
  );
}

export function createModelRequestClient(config: ModelRequestConfig): ModelRequestClient {
  return new ModelRequestClient(config);
}
