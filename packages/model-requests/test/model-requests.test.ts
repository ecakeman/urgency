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
  type UsageOutboxRecord,
} from '../src/index.js';

const nowMs = 1_000_000;

function png1x1(): Uint8Array {
  return new Uint8Array([
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 4, 0,
    0, 0, 181, 28, 12, 2, 0, 0, 0, 11, 73, 68, 65, 84, 120, 218, 99, 252, 255, 31, 0, 3, 3, 2, 0,
    239, 162, 167, 91, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
  ]);
}

function jpeg1x1(): Uint8Array {
  const zeroCounts = new Array<number>(15).fill(0);
  const dqt = [0xff, 0xdb, 0x00, 0x43, 0x00, ...new Array<number>(64).fill(1)];
  const dcTable = [0x00, 1, ...zeroCounts, 0x00];
  const acTable = [0x10, 1, ...zeroCounts, 0x00];
  const dht = [0xff, 0xc4, 0x00, 0x14, ...dcTable, 0xff, 0xc4, 0x00, 0x14, ...acTable];
  return Uint8Array.from([
    0xff,
    0xd8,
    ...dqt,
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    0x00,
    0x01,
    0x00,
    0x01,
    0x01,
    0x01,
    0x11,
    0x00,
    ...dht,
    0xff,
    0xda,
    0x00,
    0x08,
    0x01,
    0x01,
    0x00,
    0x00,
    0x3f,
    0x00,
    0x3f,
    0xff,
    0xd9,
  ]);
}

function jsonResponse(value: unknown, status = 200): ChatCompletionResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => value };
}

function providerCompletion(content: string, usage?: unknown): unknown {
  return {
    choices: [{ message: { content } }],
    ...(usage === undefined ? {} : { usage }),
  };
}

function helpDraftJson(
  focus = 'The integration window remains unconfirmed.',
  sourceIds: readonly string[] = ['quote-1'],
): string {
  return JSON.stringify({
    focus,
    naturalSupplement: 'The meeting has not named an owner or date.',
    speakableExpression: 'Can we confirm the owner and date?',
    sourceIds,
  });
}

class FakeTransport implements ChatCompletionTransport {
  readonly calls: ChatCompletionInput[] = [];
  handler: (input: ChatCompletionInput) => Promise<ChatCompletionResponse> = async () =>
    jsonResponse(providerCompletion(helpDraftJson()));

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
  usage: UsageOutboxRecord[];
  diagnostics: unknown[];
} {
  const leases = new FakeLeases();
  const transport = new FakeTransport();
  const usage: UsageOutboxRecord[] = [];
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
    const original = png1x1();
    const context = helpContext();
    const cancelled = client.createScreenshotPreview({
      question: 'What should I ask about this slide?',
      context,
      screenshot: { bytes: original, mediaType: 'image/png', width: 1, height: 1 },
    });
    expect(leases.calls).toHaveLength(0);
    expect(transport.calls).toHaveLength(0);
    expect(client.cancelScreenshotPreview(cancelled.previewId)).toBe(true);
    expect(transport.calls).toHaveLength(0);
    expect(original).toEqual(png1x1());

    transport.handler = async () =>
      jsonResponse(
        providerCompletion(helpDraftJson('Ask whether the forecast assumes the signed contract.'), {
          prompt_tokens: 18,
          completion_tokens: 9,
        }),
      );
    const submitted = client.createScreenshotPreview({
      question: 'What should I ask about this slide?',
      context,
      screenshot: { bytes: original, mediaType: 'image/png', width: 1, height: 1 },
    });
    original.fill(0);
    Object.assign(context.evidence[0], { textExcerpt: 'caller changed this after preview' });
    const first = client.submitScreenshot(submitted.previewId);
    const second = client.submitScreenshot(submitted.previewId);
    expect(second).toBe(first);
    await expect(first).resolves.toMatchObject({
      draft: {
        focus: 'Ask whether the forecast assumes the signed contract.',
        naturalSupplement: 'The meeting has not named an owner or date.',
        speakableExpression: 'Can we confirm the owner and date?',
        sourceIds: ['quote-1'],
      },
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
      url: expect.stringContaining('data:image/png;base64,iVBORw0KGgo'),
    });
    expect(content[0]?.text).toContain('The integration test is not scheduled.');
    expect(content[0]?.text).not.toContain('caller changed this after preview');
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
        bytes: jpeg1x1(),
        mediaType: 'image/jpeg',
        width: 1,
        height: 1,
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
        providerCompletion(helpDraftJson('The owner is not identified.'), { prompt_tokens: 5 }),
      );
    await client.submitTextHelp({
      requestId: 'no-usage',
      question: 'Who owns it?',
      context: helpContext(),
    });
    expect(usage).toHaveLength(0);

    transport.handler = async () =>
      jsonResponse(
        providerCompletion(helpDraftJson('The owner is not identified.'), {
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

  it('allows a source-bound quality revision on the same logical request with a fresh operation', async () => {
    const { client, transport, usage } = makeClient();
    let call = 0;
    transport.handler = async () => {
      call += 1;
      return jsonResponse(
        providerCompletion(
          JSON.stringify(
            call === 1
              ? {
                  kind: 'newFocus',
                  focus: 'An unrelated generic focus.',
                  naturalSupplement: 'This needs clarification.',
                  speakableExpression: 'Can we clarify the date?',
                  sourceIds: ['quote-1'],
                }
              : {
                  kind: 'newFocus',
                  focus: 'Confirm the integration test window.',
                  naturalSupplement: 'The test is not scheduled yet.',
                  speakableExpression: 'Can we set the integration test window?',
                  sourceIds: ['quote-1'],
                },
          ),
          { prompt_tokens: 4, completion_tokens: 6 },
        ),
      );
    };
    const context = generationContext('logical-request');
    const first = client.generate(context, []);
    expect(client.generate(context, [])).toBe(first);
    await expect(
      client.generate(context, ['Too early to revise concurrently.']),
    ).rejects.toMatchObject({
      code: 'idempotency_conflict',
    });
    await first;
    const feedback = ['Keep the focus anchored to the quoted test window.'];
    await expect(client.generate(context, feedback)).resolves.toMatchObject({
      focus: 'Confirm the integration test window.',
      sourceIds: ['quote-1'],
    });
    expect(transport.calls).toHaveLength(2);
    expect(usage).toHaveLength(2);
    expect(usage[0]?.operationId).not.toBe(usage[1]?.operationId);
    await expect(client.generate(context, feedback)).rejects.toMatchObject({
      code: 'request_already_completed',
    });
    await expect(
      client.generate(
        {
          ...context,
          evidence: [{ ...context.evidence[0]!, textExcerpt: 'rebound source content' }],
        },
        ['Another quality direction.'],
      ),
    ).rejects.toMatchObject({ code: 'idempotency_conflict' });
    expect(transport.calls).toHaveLength(2);
  });

  it('freezes the generation context before asynchronous execution begins', async () => {
    const { client, leases, transport } = makeClient();
    transport.handler = async () =>
      jsonResponse(
        providerCompletion(
          JSON.stringify({
            kind: 'newFocus',
            focus: 'Confirm the integration test window.',
            naturalSupplement: 'The date was not stated.',
            speakableExpression: 'Can we confirm the test window?',
            sourceIds: ['quote-1'],
          }),
        ),
      );
    const context = generationContext('snapshot-generation');
    const request = client.generate(context, []);
    Object.assign(context.request, {
      sessionId: 'session-mutated',
      sourceIds: ['different-source'],
    });
    Object.assign(context.evidence[0], { textExcerpt: 'mutated after generate returned' });
    await expect(request).resolves.toMatchObject({ kind: 'newFocus', sourceIds: ['quote-1'] });
    expect(leases.calls[0]?.input.sessionId).toBe('session-1');
  });

  it('coalesces leases by session and service while isolating cancellation', async () => {
    const { client, leases, transport } = makeClient();
    transport.handler = async () =>
      jsonResponse(
        providerCompletion(
          JSON.stringify({
            focus: 'The date remains unconfirmed.',
            naturalSupplement: 'No owner was named.',
            speakableExpression: 'Can we name the owner?',
            sourceIds: ['quote-1'],
          }),
          { prompt_tokens: 1, completion_tokens: 1 },
        ),
      );
    const first = client.submitTextHelp({
      requestId: 'concurrent-1',
      question: 'What needs clarification?',
      context: helpContext(),
    });
    const second = client.submitTextHelp({
      requestId: 'concurrent-2',
      question: 'What should I ask next?',
      context: helpContext(),
    });
    await Promise.all([first, second]);
    expect(leases.calls.filter((call) => call.input.service === 'model')).toHaveLength(1);
    expect(transport.calls).toHaveLength(2);

    await client.submitTextHelp({
      requestId: 'different-session',
      question: 'What should I confirm?',
      context: { ...helpContext(), sessionId: 'session-2' },
    });
    const preview = client.createScreenshotPreview({
      question: 'What should I ask about this slide?',
      context: helpContext(),
      screenshot: { bytes: png1x1(), mediaType: 'image/png', width: 1, height: 1 },
    });
    await client.submitScreenshot(preview.previewId);
    expect(leases.calls.map((call) => [call.input.sessionId, call.input.service])).toEqual([
      ['session-1', 'model'],
      ['session-2', 'model'],
      ['session-1', 'vision'],
    ]);
  });

  it('does not let one cancelled request abort a shared lease acquisition for another', async () => {
    const { client, leases, transport } = makeClient();
    let resolveLease!: (lease: ProviderLease) => void;
    leases.handler = () => new Promise((resolve) => (resolveLease = resolve));
    const first = client.submitTextHelp({
      requestId: 'lease-cancel-one',
      question: 'What should I verify?',
      context: helpContext(),
    });
    const second = client.submitTextHelp({
      requestId: 'lease-cancel-two',
      question: 'What remains unclear?',
      context: helpContext(),
    });
    await vi.waitFor(() => expect(leases.calls).toHaveLength(1));
    expect(leases.calls[0]?.signal.aborted).toBe(false);
    expect(client.cancelRequest('lease-cancel-one')).toBe(true);
    expect(leases.calls[0]?.signal.aborted).toBe(false);
    resolveLease({
      leaseId: 'shared-model-lease',
      credential: 'model-secret',
      service: 'model',
      expiresAt: new Date(nowMs + 60_000).toISOString(),
    });
    await expect(first).rejects.toMatchObject({ code: 'request_cancelled' });
    await expect(second).resolves.toMatchObject({ draft: { focus: expect.any(String) } });
    expect(transport.calls).toHaveLength(1);
    expect(leases.calls[0]?.signal.aborted).toBe(false);
  });

  it('reacquires a lease only after its cached expiry', async () => {
    let current = nowMs;
    const { client, leases } = makeClient({ now: () => current });
    leases.handler = async (input) => ({
      leaseId: input.service + '-lease-' + String(leases.calls.length),
      credential: 'model-secret',
      service: input.service,
      expiresAt: new Date(current + 60_000).toISOString(),
    });
    await client.submitTextHelp({
      requestId: 'lease-cache-first',
      question: 'What should I check?',
      context: helpContext(),
    });
    await client.submitTextHelp({
      requestId: 'lease-cache-still-valid',
      question: 'What is still open?',
      context: helpContext(),
    });
    expect(leases.calls).toHaveLength(1);
    current += 60_001;
    await client.submitTextHelp({
      requestId: 'lease-cache-expired',
      question: 'What should I verify next?',
      context: helpContext(),
    });
    expect(leases.calls).toHaveLength(2);
  });

  it('forgets cached credentials when their session is cancelled', async () => {
    const { client, leases } = makeClient();
    await client.submitTextHelp({
      requestId: 'session-lease-first',
      question: 'What should I ask?',
      context: helpContext(),
    });
    expect(leases.calls).toHaveLength(1);
    client.cancelSession('session-1');
    await client.submitTextHelp({
      requestId: 'session-lease-after-cancel',
      question: 'What is still unknown?',
      context: helpContext(),
    });
    expect(leases.calls).toHaveLength(2);
  });

  it('rejects a failed generation retry with the same logical request id', async () => {
    const { client, transport } = makeClient();
    transport.handler = async () => jsonResponse({ choices: [] }, 401);
    const context = generationContext('failed-generation');
    await expect(client.generate(context, [])).rejects.toMatchObject({ code: 'provider_rejected' });
    await expect(client.generate(context, ['Revise this failed request.'])).rejects.toMatchObject({
      code: 'idempotency_conflict',
    });
    expect(transport.calls).toHaveLength(1);
  });

  it('settles valid terminal usage even when HTTP 200 has no usable choice content', async () => {
    const { client, usage, transport } = makeClient();
    transport.handler = async () =>
      jsonResponse({
        choices: [{ message: { content: '' } }],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
      });
    await expect(
      client.submitTextHelp({
        requestId: 'empty-choice-content',
        question: 'Can you clarify the next step?',
        context: helpContext(),
      }),
    ).rejects.toMatchObject({ code: 'provider_protocol' });
    expect(usage).toMatchObject([
      { usage: { inputTokens: 3, outputTokens: 2 }, leaseId: 'model-lease' },
    ]);
    expect(transport.calls).toHaveLength(1);
  });

  it('rejects an unstructured help answer and any fabricated source id after settling usage', async () => {
    const { client, usage, transport } = makeClient();
    transport.handler = async () =>
      jsonResponse(
        providerCompletion(
          JSON.stringify({
            answer: 'This was not a structured answer.',
            focus: 'The owner is missing.',
            naturalSupplement: 'No owner was named in the meeting.',
            speakableExpression: 'Can we name the owner?',
            sourceIds: ['not-in-context'],
          }),
          { prompt_tokens: 7, completion_tokens: 4 },
        ),
      );
    await expect(
      client.submitTextHelp({
        requestId: 'invalid-help-draft',
        question: 'Who owns this?',
        context: helpContext(),
      }),
    ).rejects.toMatchObject({ code: 'provider_protocol' });
    expect(transport.calls).toHaveLength(1);
    expect(usage).toMatchObject([{ usage: { inputTokens: 7, outputTokens: 4 } }]);
  });

  it('allows only one screenshot preview and rejects a signature-only truncated PNG', () => {
    const { client, leases, transport } = makeClient();
    const first = client.createScreenshotPreview({
      question: 'What is unclear?',
      context: helpContext(),
      screenshot: {
        bytes: png1x1(),
        mediaType: 'image/png',
        width: 1,
        height: 1,
      },
    });
    expect(() =>
      client.createScreenshotPreview({
        question: 'A second screenshot',
        context: helpContext(),
        screenshot: { bytes: png1x1(), mediaType: 'image/png', width: 1, height: 1 },
      }),
    ).toThrowError(ModelRequestError);
    expect(client.cancelScreenshotPreview(first.previewId)).toBe(true);
    expect(() =>
      client.createScreenshotPreview({
        question: 'Truncated image',
        context: helpContext(),
        screenshot: {
          bytes: png1x1().slice(0, -8),
          mediaType: 'image/png',
          width: 1,
          height: 1,
        },
      }),
    ).toThrowError(ModelRequestError);
    expect(leases.calls).toHaveLength(0);
    expect(transport.calls).toHaveLength(0);
  });

  it('checks JPEG marker dimensions and complete end markers rather than the caller dimensions', () => {
    const { client, transport, leases } = makeClient({ maxImageWidth: 10, maxImageHeight: 10 });
    const preview = client.createScreenshotPreview({
      question: 'What should I ask about this chart?',
      context: helpContext(),
      screenshot: { bytes: jpeg1x1(), mediaType: 'image/jpeg', width: 1, height: 1 },
    });
    expect(preview).toMatchObject({ mediaType: 'image/jpeg', width: 1, height: 1 });
    expect(client.cancelScreenshotPreview(preview.previewId)).toBe(true);
    expect(() =>
      client.createScreenshotPreview({
        question: 'Spoofed dimensions',
        context: helpContext(),
        screenshot: { bytes: jpeg1x1(), mediaType: 'image/jpeg', width: 10, height: 10 },
      }),
    ).toThrowError(ModelRequestError);
    expect(() =>
      client.createScreenshotPreview({
        question: 'Truncated JPEG',
        context: helpContext(),
        screenshot: {
          bytes: jpeg1x1().slice(0, -2),
          mediaType: 'image/jpeg',
          width: 1,
          height: 1,
        },
      }),
    ).toThrowError(ModelRequestError);
    expect(() =>
      client.createScreenshotPreview({
        question: 'JPEG with no scan bytes',
        context: helpContext(),
        screenshot: {
          bytes: Uint8Array.from([...jpeg1x1().slice(0, -3), 0xff, 0xd9]),
          mediaType: 'image/jpeg',
          width: 1,
          height: 1,
        },
      }),
    ).toThrowError(ModelRequestError);
    expect(leases.calls).toHaveLength(0);
    expect(transport.calls).toHaveLength(0);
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
