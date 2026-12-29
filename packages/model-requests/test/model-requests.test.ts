import { CONTRACT_FORMAT_VERSION } from '@urgency/contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  ModelRequestClient,
  ModelRequestError,
  type ChatCompletionInput,
  type ChatCompletionResponse,
  type ChatCompletionTransport,
  type GenerationContext,
  type HelpContext,
  type LeaseAcquireInput,
  type ModelRequestConfig,
  type ProviderLease,
  type ProviderLeaseSource,
} from '../src/index.js';

const nowMs = 1_000_000;

function jsonResponse(value: unknown, status = 200): ChatCompletionResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => value };
}

function providerCompletion(content: string, usage?: unknown): unknown {
  return {
    choices: [{ message: { content } }],
    ...(usage === undefined ? {} : { usage }),
  };
}

class FakeTransport implements ChatCompletionTransport {
  readonly calls: ChatCompletionInput[] = [];
  handler: (input: ChatCompletionInput) => Promise<ChatCompletionResponse> = async () =>
    jsonResponse(providerCompletion('{"answer":"The integration window remains unconfirmed."}'));

  post(input: ChatCompletionInput): Promise<ChatCompletionResponse> {
    this.calls.push(input);
    return this.handler(input);
  }
}

class FakeLeases implements ProviderLeaseSource {
  readonly calls: Array<{ input: LeaseAcquireInput; signal: AbortSignal }> = [];
  handler: (input: LeaseAcquireInput, signal: AbortSignal) => Promise<ProviderLease> = async (
    input,
  ) => ({
    leaseId: input.service + '-lease',
    credential: input.service + '-secret',
    service: input.service,
    expiresAt: new Date(nowMs + 60_000).toISOString(),
  });

  acquire(input: LeaseAcquireInput, signal: AbortSignal): Promise<ProviderLease> {
    this.calls.push({ input, signal });
    return this.handler(input, signal);
  }
}

function generationContext(requestId = 'request-1'): GenerationContext {
  return {
    trigger: { type: 'stableMeetingFinal' },
    analysis: { kind: 'request', classification: 'explicit-question', sourceIds: ['quote-1'] },
    request: {
      formatVersion: CONTRACT_FORMAT_VERSION,
      sessionId: 'session-1',
      sessionGeneration: 3,
      cardId: 'card-1',
      focusGeneration: 2,
      requestId,
      requestKind: 'newFocus',
      sourceIds: ['quote-1'],
      createdAt: new Date(nowMs).toISOString(),
    },
    evidence: [
      {
        sourceId: 'quote-1',
        sourceKind: 'meetingQuote',
        textExcerpt: 'Can we confirm the test window?',
        locator: { kind: 'meetingTranscript', startMs: 100, endMs: 200 },
      },
    ],
    currentCard: null,
  };
}

function helpContext(): HelpContext {
  return {
    sessionId: 'session-1',
    sessionGeneration: 3,
    evidence: [
      {
        sourceId: 'quote-1',
        sourceKind: 'meetingQuote',
        textExcerpt: 'The integration test is not scheduled.',
        locator: { kind: 'meetingTranscript', startMs: 100, endMs: 200 },
      },
    ],
    currentCard: null,
  };
}

function makeClient(overrides: Partial<ModelRequestConfig> = {}): {
  client: ModelRequestClient;
  leases: FakeLeases;
  transport: FakeTransport;
  usage: unknown[];
  diagnostics: unknown[];
} {
  const leases = new FakeLeases();
  const transport = new FakeTransport();
  const usage: unknown[] = [];
  const diagnostics: unknown[] = [];
  const client = new ModelRequestClient({
    region: 'cn-beijing',
    modelEndpoint: 'https://dashscope.invalid/compatible-mode/v1/chat/completions',
    visionEndpoint: 'https://vision.invalid/compatible-mode/v1/chat/completions',
    clientVersion: '0.1.0-test',
    maxImageBytes: 1024,
    maxImageWidth: 800,
    maxImageHeight: 600,
    now: () => nowMs,
    idFactory: (() => {
      let id = 0;
      return () => 'generated-' + String(++id);
    })(),
    leases,
    transport,
    onUsage: (record) => {
      usage.push(record);
    },
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    ...overrides,
  });
  return { client, leases, transport, usage, diagnostics };
}

describe('model request adapter', () => {
  it('implements the MeetingModelAdapter shape and validates a strict source-bound draft', async () => {
    const { client, transport, leases, usage } = makeClient();
    transport.handler = async () =>
      jsonResponse(
        providerCompletion(
          JSON.stringify({
            kind: 'newFocus',
            focus: 'Confirm the integration test window.',
            naturalSupplement: 'The test is not scheduled yet.',
            speakableExpression:
              'Can we set the integration test window before confirming the date?',
            sourceIds: ['quote-1'],
          }),
          { prompt_tokens: 12, completion_tokens: 23, total_tokens: 35 },
        ),
      );

    const result = await client.generate(generationContext(), []);

    expect(result).toMatchObject({ kind: 'newFocus', sourceIds: ['quote-1'] });
    expect(leases.calls.map((call) => call.input.service)).toEqual(['model']);
    expect(transport.calls[0]).toMatchObject({
      region: 'cn-beijing',
      endpoint: 'https://dashscope.invalid/compatible-mode/v1/chat/completions',
      model: 'qwen-plus',
      authorization: 'Bearer model-secret',
      body: {
        model: 'qwen-plus',
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: expect.any(String) },
          { role: 'user', content: expect.stringContaining('quote-1') },
        ],
      },
    });
    expect(usage).toEqual([
      {
        operationId: expect.any(String),
        leaseId: 'model-lease',
        usage: { inputTokens: 12, outputTokens: 23 },
        createdAt: new Date(nowMs).toISOString(),
      },
    ]);
  });

  it('does no lease or model request for preview or cancel; submit sends one vision request with its own lease', async () => {
    const { client, leases, transport, usage } = makeClient();
    const original = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const cancelled = client.createScreenshotPreview({
      question: 'What should I ask about this slide?',
      context: helpContext(),
      screenshot: { bytes: original, mediaType: 'image/png', width: 640, height: 360 },
    });
    expect(leases.calls).toHaveLength(0);
    expect(transport.calls).toHaveLength(0);
    expect(client.cancelScreenshotPreview(cancelled.previewId)).toBe(true);
    expect(transport.calls).toHaveLength(0);
    expect(original).toEqual(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]));

    transport.handler = async () =>
      jsonResponse(
        providerCompletion('{"answer":"Ask whether the forecast assumes the signed contract."}', {
          prompt_tokens: 18,
          completion_tokens: 9,
        }),
      );
    const submitted = client.createScreenshotPreview({
      question: 'What should I ask about this slide?',
      context: helpContext(),
      screenshot: { bytes: original, mediaType: 'image/png', width: 640, height: 360 },
    });
    const first = client.submitScreenshot(submitted.previewId);
    const second = client.submitScreenshot(submitted.previewId);
    expect(second).toBe(first);
    await expect(first).resolves.toMatchObject({
      answer: 'Ask whether the forecast assumes the signed contract.',
      leaseId: 'vision-lease',
      usage: { inputTokens: 18, outputTokens: 9 },
    });
    expect(leases.calls.map((call) => call.input.service)).toEqual(['vision']);
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]).toMatchObject({
      endpoint: 'https://vision.invalid/compatible-mode/v1/chat/completions',
      model: 'qwen3-vl-plus',
      authorization: 'Bearer vision-secret',
    });
    const messages = transport.calls[0]?.body.messages as Array<Record<string, unknown>>;
    const content = messages[1]?.content as Array<Record<string, unknown>>;
    expect(content[0]?.text).toContain('meetingContext');
    expect(content[1]?.image_url).toMatchObject({
      url: 'data:image/png;base64,iVBORw0KGgoBAgME',
    });
    expect(usage).toHaveLength(1);
  });

  it('suppresses a sent late result after cancellation but still records actual usage once', async () => {
    const { client, leases, transport, usage } = makeClient();
    let resolveResponse!: (response: ChatCompletionResponse) => void;
    transport.handler = () => new Promise((resolve) => (resolveResponse = resolve));
    const request = client.generate(generationContext('late-model-result'), []);
    await vi.waitFor(() => expect(transport.calls).toHaveLength(1));
    client.cancelSession('session-1', 3);
    resolveResponse(
      jsonResponse(
        providerCompletion(
          JSON.stringify({
            kind: 'newFocus',
            focus: 'The test window needs a date.',
            naturalSupplement: 'No date was stated.',
            speakableExpression: 'Can we set a date?',
            sourceIds: ['quote-1'],
          }),
          { prompt_tokens: 10, completion_tokens: 7 },
        ),
      ),
    );
    await expect(request).rejects.toMatchObject({ code: 'request_cancelled' });
    expect(leases.calls).toHaveLength(1);
    expect(usage).toHaveLength(1);
  });

  it('cancels while acquiring a lease without sending the business request', async () => {
    const { client, leases, transport, usage } = makeClient();
    let resolveLease!: (lease: ProviderLease) => void;
    leases.handler = () => new Promise((resolve) => (resolveLease = resolve));
    const request = client.submitTextHelp({
      requestId: 'cancel-before-send',
      question: 'What needs clarification?',
      context: helpContext(),
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(leases.calls).toHaveLength(1);
    expect(leases.calls[0]?.signal.aborted).toBe(false);
    expect(client.cancelRequest('cancel-before-send')).toBe(true);
    expect(leases.calls[0]?.signal.aborted).toBe(true);
    await expect(request).rejects.toMatchObject({ code: 'request_cancelled' });
    resolveLease({
      leaseId: 'model-lease',
      credential: 'model-secret',
      service: 'model',
      expiresAt: new Date(nowMs + 60_000).toISOString(),
    });
    await Promise.resolve();
    expect(transport.calls).toHaveLength(0);
    expect(usage).toHaveLength(0);
  });

  it('rejects expired or cross-service leases before provider transport', async () => {
    const expired = makeClient();
    expired.leases.handler = async (input) => ({
      leaseId: 'expired',
      credential: 'never-log-this',
      service: input.service,
      expiresAt: new Date(nowMs - 1).toISOString(),
    });
    await expect(
      expired.client.submitTextHelp({
        requestId: 'expired-lease',
        question: 'Please explain the schedule.',
        context: helpContext(),
      }),
    ).rejects.toMatchObject({ code: 'lease_invalid' });
    expect(expired.transport.calls).toHaveLength(0);

    const wrongService = makeClient();
    wrongService.leases.handler = async () => ({
      leaseId: 'wrong-service',
      credential: 'secret',
      service: 'model',
      expiresAt: new Date(nowMs + 60_000).toISOString(),
    });
    const preview = wrongService.client.createScreenshotPreview({
      question: 'What does this page leave open?',
      context: helpContext(),
      screenshot: {
        bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
        mediaType: 'image/jpeg',
        width: 10,
        height: 10,
      },
    });
    await expect(wrongService.client.submitScreenshot(preview.previewId)).rejects.toMatchObject({
      code: 'lease_invalid',
    });
    expect(wrongService.transport.calls).toHaveLength(0);
  });

  it('does not retry provider failures or leak arbitrary response text into errors', async () => {
    const { client, diagnostics, leases, transport } = makeClient();
    transport.handler = async () => jsonResponse({ secret: 'provider supplied private body' }, 401);
    const input = {
      requestId: 'one-business-call',
      question: 'Is this deadline agreed?',
      context: helpContext(),
    };
    const first = client.submitTextHelp(input);
    const duplicate = client.submitTextHelp(input);
    expect(duplicate).toBe(first);
    await expect(first).rejects.toMatchObject({ code: 'provider_rejected' });
    expect(transport.calls).toHaveLength(1);
    expect(leases.calls).toHaveLength(1);
    expect(JSON.stringify(diagnostics)).not.toContain('provider supplied private body');
    expect(diagnostics).toContainEqual({
      code: 'provider_rejected',
      service: 'model',
      status: 401,
    });
  });

  it('omits missing, unsafe, or partial usage instead of estimating it', async () => {
    const { client, usage, transport } = makeClient();
    transport.handler = async () =>
      jsonResponse(
        providerCompletion('{"answer":"The owner is not identified."}', { prompt_tokens: 5 }),
      );
    await client.submitTextHelp({
      requestId: 'no-usage',
      question: 'Who owns it?',
      context: helpContext(),
    });
    expect(usage).toHaveLength(0);

    transport.handler = async () =>
      jsonResponse(
        providerCompletion('{"answer":"The owner is not identified."}', {
          prompt_tokens: Number.MAX_SAFE_INTEGER + 1,
          completion_tokens: 1,
        }),
      );
    await client.submitTextHelp({
      requestId: 'unsafe-usage',
      question: 'Who owns it?',
      context: helpContext(),
    });
    expect(usage).toHaveLength(0);
    expect(transport.calls).toHaveLength(2);
  });

  it('does not resend a completed request id or allow it to be rebound to new content', async () => {
    const { client, transport } = makeClient();
    const input = {
      requestId: 'completed-id',
      question: 'Is the deadline confirmed?',
      context: helpContext(),
    };
    await client.submitTextHelp(input);
    await expect(client.submitTextHelp(input)).rejects.toMatchObject({
      code: 'request_already_completed',
    });
    await expect(
      client.submitTextHelp({ ...input, question: 'Different request content.' }),
    ).rejects.toMatchObject({ code: 'idempotency_conflict' });
    expect(transport.calls).toHaveLength(1);
  });

  it('times out an injected transport even if it ignores AbortSignal', async () => {
    let fireTimeout: (() => void) | undefined;
    const { client, transport, usage } = makeClient({
      timeoutMs: 5,
      setTimeout: (callback) => {
        fireTimeout = callback;
        return 1;
      },
      clearTimeout: () => undefined,
    });
    transport.handler = () => new Promise(() => undefined);
    const request = client.submitTextHelp({
      requestId: 'timed-out-request',
      question: 'What is the next step?',
      context: helpContext(),
    });
    await vi.waitFor(() => expect(transport.calls).toHaveLength(1));
    fireTimeout?.();
    await expect(request).rejects.toMatchObject({ code: 'request_timeout' });
    expect(transport.calls[0]?.signal.aborted).toBe(true);
    expect(usage).toHaveLength(0);
  });

  it('enforces configured image dimensions and bytes in Node before submission', () => {
    const { client, transport, leases, diagnostics } = makeClient({
      maxImageBytes: 3,
      maxImageWidth: 20,
      maxImageHeight: 20,
    });
    expect(() =>
      client.createScreenshotPreview({
        question: 'Explain this chart.',
        context: helpContext(),
        screenshot: {
          bytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]),
          mediaType: 'image/png',
          width: 10,
          height: 10,
        },
      }),
    ).toThrowError(ModelRequestError);
    expect(leases.calls).toHaveLength(0);
    expect(transport.calls).toHaveLength(0);
    expect(diagnostics).toContainEqual({ code: 'image_limit_exceeded', service: 'vision' });
  });

  it('rejects an image whose declared media type does not match its file signature', () => {
    const { client, transport, leases } = makeClient();
    expect(() =>
      client.createScreenshotPreview({
        question: 'What does this image show?',
        context: helpContext(),
        screenshot: {
          bytes: new Uint8Array([1, 2, 3, 4]),
          mediaType: 'image/png',
          width: 10,
          height: 10,
        },
      }),
    ).toThrowError(ModelRequestError);
    expect(leases.calls).toHaveLength(0);
    expect(transport.calls).toHaveLength(0);
  });

  it('does not publish extra or out-of-snapshot model output', async () => {
    const { client, transport, usage } = makeClient();
    transport.handler = async () =>
      jsonResponse(
        providerCompletion(
          JSON.stringify({
            kind: 'newFocus',
            focus: 'Focus',
            naturalSupplement: 'Supplement',
            speakableExpression: 'Can we check?',
            sourceIds: ['private-unknown-source'],
            candidates: [],
          }),
          { prompt_tokens: 1, completion_tokens: 1 },
        ),
      );
    await expect(client.generate(generationContext('invalid-draft'), [])).rejects.toMatchObject({
      code: 'provider_protocol',
    });
    expect(usage).toHaveLength(1);
  });
});
