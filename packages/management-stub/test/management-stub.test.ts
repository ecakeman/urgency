import { afterEach, describe, expect, it } from 'vitest';
import { createManagementStub, type ManagementStub, type Service } from '../src/index.js';
import { createDefaultSeed } from '../src/state.js';

const now = new Date('2026-01-31T12:00:00.000Z');
const createdAt = '2026-01-31T12:00:01.000Z';
const laterCreatedAt = '2026-01-31T12:00:02.000Z';

const openStubs: ManagementStub[] = [];

afterEach(async () => {
  await Promise.all(openStubs.splice(0).map(({ app }) => app.close()));
});

function openStub(
  options: Partial<Parameters<typeof createManagementStub>[0]> = {},
): ManagementStub {
  const stub = createManagementStub({ now: () => new Date(now), ...options });
  openStubs.push(stub);
  return stub;
}

function leaseRequest(
  leaseRequestId: string,
  service: 'model' | 'asr31' | 'asr30' | 'vision' = 'model',
) {
  return {
    leaseRequestId,
    sessionId: 'synthetic-session-1',
    service,
    clientVersion: 'stub-test-1',
  };
}

async function createLease(
  stub: ManagementStub,
  leaseRequestId: string,
  service: 'model' | 'asr31' | 'asr30' | 'vision' = 'model',
) {
  const response = await stub.app.inject({
    method: 'POST',
    url: '/v1/provider-leases',
    payload: leaseRequest(leaseRequestId, service),
  });
  expect(response.statusCode).toBe(200);
  return response.json() as {
    leaseId: string;
    providerKey: string;
    expiresAt: string;
    service: string;
    serviceRoute: string;
    rateSnapshotId: string;
  };
}

function usageEvent(
  operationId: string,
  leaseId: string,
  usage: Record<string, unknown>,
  service: Service | null = 'model',
  timestamp = createdAt,
) {
  return {
    operationId,
    leaseId,
    ...(service === null ? {} : { service }),
    createdAt: timestamp,
    usage,
  };
}

describe('management stub', () => {
  it('exposes only public catalog and me fields with independent 30-day seed batches', async () => {
    const seed = createDefaultSeed(now);
    (seed.products[0] as unknown as Record<string, unknown>).internalTestPrice = 999999;
    (seed.orders[0] as unknown as Record<string, unknown>).internalTestRisk = 'hidden';
    const stub = openStub({ seed });
    const catalog = await stub.app.inject({ method: 'GET', url: '/v1/catalog' });
    const me = await stub.app.inject({ method: 'GET', url: '/v1/me' });

    expect(catalog.statusCode).toBe(200);
    expect(me.statusCode).toBe(200);
    const catalogBody = catalog.json() as { products: Array<Record<string, unknown>> };
    const meBody = me.json() as { batches: Array<Record<string, unknown>> };
    expect(catalogBody.products).toHaveLength(2);
    expect(catalogBody.products.every((product) => product.validDays === 30)).toBe(true);
    expect(JSON.stringify(catalogBody)).not.toContain('tokenInputCreditsPerToken');
    expect(JSON.stringify(catalogBody)).not.toContain('audioCreditsPerSecond');
    expect(JSON.stringify(catalogBody)).not.toContain('internalTestPrice');
    expect(JSON.stringify(meBody)).not.toContain('rateSnapshot');
    expect(JSON.stringify(meBody)).not.toContain('internalTestRisk');
    expect(meBody.batches).toHaveLength(2);
    expect(new Set(meBody.batches.map((batch) => batch.batchId)).size).toBe(2);
    for (const batch of meBody.batches) {
      expect(Date.parse(String(batch.expiresAt)) - Date.parse(String(batch.purchasedAt))).toBe(
        30 * 24 * 60 * 60 * 1_000,
      );
    }
    expect(meBody.batches[0]?.expiresAt).not.toBe(meBody.batches[1]?.expiresAt);
  });

  it('keeps lease requests idempotent and does not reissue an unknown provider result', async () => {
    let issueCount = 0;
    const stub = openStub({
      issueProviderLease: () => {
        issueCount += 1;
        return { kind: 'unknown' };
      },
    });
    const request = leaseRequest('unknown-request');
    const first = await stub.app.inject({
      method: 'POST',
      url: '/v1/provider-leases',
      payload: request,
    });
    const second = await stub.app.inject({
      method: 'POST',
      url: '/v1/provider-leases',
      payload: request,
    });
    expect(first.statusCode).toBe(503);
    expect(second.statusCode).toBe(503);
    expect(first.json()).toEqual({ error: { code: 'LEASE_RESULT_UNKNOWN' } });
    expect(second.json()).toEqual(first.json());
    expect(issueCount).toBe(1);
  });

  it('returns a stable provider failure for the same lease request without retrying the issuer', async () => {
    let issueCount = 0;
    const stub = openStub({
      issueProviderLease: () => {
        issueCount += 1;
        return { kind: 'failed' };
      },
    });
    const request = leaseRequest('failed-request');
    const first = await stub.app.inject({
      method: 'POST',
      url: '/v1/provider-leases',
      payload: request,
    });
    const retry = await stub.app.inject({
      method: 'POST',
      url: '/v1/provider-leases',
      payload: request,
    });
    expect(first.statusCode).toBe(502);
    expect(retry.statusCode).toBe(502);
    expect(first.json()).toEqual({ error: { code: 'PROVIDER_LEASE_FAILED' } });
    expect(retry.json()).toEqual(first.json());
    expect(issueCount).toBe(1);
  });

  it('returns the same lease for a repeated ID and rejects a changed request body', async () => {
    let issueCount = 0;
    const stub = openStub({
      issueProviderLease: (request) => {
        issueCount += 1;
        return {
          kind: 'success',
          expiresAt: new Date(now.getTime() + 60_000).toISOString(),
          serviceRoute: `stub://${request.service}`,
        };
      },
    });
    const first = await stub.app.inject({
      method: 'POST',
      url: '/v1/provider-leases',
      payload: leaseRequest('same-request'),
    });
    const second = await stub.app.inject({
      method: 'POST',
      url: '/v1/provider-leases',
      payload: leaseRequest('same-request'),
    });
    const changed = await stub.app.inject({
      method: 'POST',
      url: '/v1/provider-leases',
      payload: { ...leaseRequest('same-request'), service: 'asr31' },
    });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    expect(changed.statusCode).toBe(409);
    expect(changed.json()).toEqual({ error: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(issueCount).toBe(1);
  });

  it('pins the lease rate snapshot while later leases use the newly activated snapshot', async () => {
    const stub = openStub();
    const firstLease = await createLease(stub, 'rate-v1');
    stub.activateRateSnapshot({
      id: 'seed-rates-v2',
      tokenInputCreditsPerToken: 10,
      tokenOutputCreditsPerToken: 1,
      audioCreditsPerSecond: 2,
    });
    const secondLease = await createLease(stub, 'rate-v2');
    expect(firstLease.rateSnapshotId).toBe('seed-rates-v1');
    expect(secondLease.rateSnapshotId).toBe('seed-rates-v2');

    const firstUsage = await stub.app.inject({
      method: 'POST',
      url: '/v1/usage-events',
      payload: usageEvent('rate-op-v1', firstLease.leaseId, { inputTokens: 1 }),
    });
    const secondUsage = await stub.app.inject({
      method: 'POST',
      url: '/v1/usage-events',
      payload: usageEvent('rate-op-v2', secondLease.leaseId, { inputTokens: 1 }),
    });
    expect(firstUsage.statusCode).toBe(200);
    expect(secondUsage.statusCode).toBe(200);
    expect(firstUsage.json().debitedCredits).toBe(1);
    expect(secondUsage.json().debitedCredits).toBe(10);
  });

  it('derives an omitted usage service from the lease and accepts the explicit same-service retry', async () => {
    const stub = openStub();
    const lease = await createLease(stub, 'asr31-restart-lease', 'asr31');
    const outboxPayload = usageEvent(
      'asr31-restart-operation',
      lease.leaseId,
      { inputTokens: 4, outputTokens: 1 },
      null,
    );
    const first = await stub.app.inject({
      method: 'POST',
      url: '/v1/usage-events',
      payload: outboxPayload,
    });
    const retry = await stub.app.inject({
      method: 'POST',
      url: '/v1/usage-events',
      payload: { ...outboxPayload, service: 'asr31' },
    });
    expect(first.statusCode).toBe(200);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual(first.json());
    expect(first.json().debitedCredits).toBe(5);
  });

  it('keeps provider and usage idempotency single-shot under concurrent duplicate requests', async () => {
    let providerCalls = 0;
    const stub = openStub({
      issueProviderLease: async (request) => {
        providerCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 2));
        return {
          kind: 'success',
          expiresAt: new Date(now.getTime() + 60_000).toISOString(),
          serviceRoute: `stub://${request.service}`,
        };
      },
    });
    const request = leaseRequest('concurrent-lease');
    const [firstLeaseResponse, secondLeaseResponse] = await Promise.all([
      stub.app.inject({ method: 'POST', url: '/v1/provider-leases', payload: request }),
      stub.app.inject({ method: 'POST', url: '/v1/provider-leases', payload: request }),
    ]);
    expect(providerCalls).toBe(1);
    expect(firstLeaseResponse.statusCode).toBe(200);
    expect(secondLeaseResponse.statusCode).toBe(200);
    expect(secondLeaseResponse.json()).toEqual(firstLeaseResponse.json());

    const lease = firstLeaseResponse.json() as { leaseId: string };
    const payload = usageEvent('concurrent-operation', lease.leaseId, { inputTokens: 2 });
    const [firstUsageResponse, secondUsageResponse] = await Promise.all([
      stub.app.inject({ method: 'POST', url: '/v1/usage-events', payload }),
      stub.app.inject({ method: 'POST', url: '/v1/usage-events', payload }),
    ]);
    expect(firstUsageResponse.statusCode).toBe(200);
    expect(secondUsageResponse.statusCode).toBe(200);
    expect(secondUsageResponse.json()).toEqual(firstUsageResponse.json());
    expect(firstUsageResponse.json().balanceAfter).toBe(23);
  });

  it('uses vision as an independent token lease and rejects media or meeting正文 payloads', async () => {
    const stub = openStub();
    const modelLease = await createLease(stub, 'model-independent-lease', 'model');
    const visionLease = await createLease(stub, 'vision-independent-lease', 'vision');
    expect(visionLease.leaseId).not.toBe(modelLease.leaseId);
    expect(visionLease.service).toBe('vision');

    const visionUsage = await stub.app.inject({
      method: 'POST',
      url: '/v1/usage-events',
      payload: usageEvent(
        'vision-operation',
        visionLease.leaseId,
        { inputTokens: 6, outputTokens: 2 },
        'vision',
      ),
    });
    expect(visionUsage.statusCode).toBe(200);
    expect(visionUsage.json().debitedCredits).toBe(8);

    const mediaRequest = await stub.app.inject({
      method: 'POST',
      url: '/v1/provider-leases',
      payload: { ...leaseRequest('vision-media-request', 'vision'), image: 'base64-media' },
    });
    expect(mediaRequest.statusCode).toBe(400);
    expect(JSON.stringify(mediaRequest.json())).not.toContain('base64-media');

    const bodyRequest = await stub.app.inject({
      method: 'POST',
      url: '/v1/usage-events',
      payload: {
        ...usageEvent('vision-body-operation', visionLease.leaseId, { inputTokens: 1 }, 'vision'),
        text: 'meeting正文',
      },
    });
    expect(bodyRequest.statusCode).toBe(400);
    expect(JSON.stringify(bodyRequest.json())).not.toContain('meeting正文');
  });

  it('debits the earliest-expiring batch first and allows a negative balance', async () => {
    const stub = openStub();
    const lease = await createLease(stub, 'debit-lease');
    const usage = await stub.app.inject({
      method: 'POST',
      url: '/v1/usage-events',
      payload: usageEvent('debit-operation', lease.leaseId, { inputTokens: 100 }),
    });
    expect(usage.statusCode).toBe(200);
    expect(usage.json().debitedCredits).toBe(100);
    expect(usage.json().balanceAfter).toBe(-75);

    const me = await stub.app.inject({ method: 'GET', url: '/v1/me' });
    const body = me.json() as { batches: Array<Record<string, unknown>> };
    expect(body.batches.map((batch) => batch.remainingCredits)).toEqual([0, 0]);
  });

  it('debits the earliest batch first, then admits a lease after that batch expires', async () => {
    let currentTime = new Date(now);
    const stub = createManagementStub({ now: () => new Date(currentTime) });
    openStubs.push(stub);
    const lease = await createLease(stub, 'early-expiry-lease');
    const firstDebit = await stub.app.inject({
      method: 'POST',
      url: '/v1/usage-events',
      payload: usageEvent('early-expiry-operation', lease.leaseId, { inputTokens: 3 }),
    });
    expect(firstDebit.statusCode).toBe(200);
    const afterFirstDebit = (await stub.app.inject({ method: 'GET', url: '/v1/me' })).json() as {
      batches: Array<Record<string, unknown>>;
    };
    expect(afterFirstDebit.batches.map((batch) => batch.remainingCredits)).toEqual([2, 20]);

    currentTime = new Date(now.getTime() + 21 * 24 * 60 * 60 * 1_000);
    const afterExpiry = (await stub.app.inject({ method: 'GET', url: '/v1/me' })).json() as {
      balance: number;
      batches: Array<Record<string, unknown>>;
    };
    expect(afterExpiry.balance).toBe(20);
    expect(afterExpiry.batches.map((batch) => batch.status)).toEqual(['expired', 'active']);
    const postExpiryLease = await stub.app.inject({
      method: 'POST',
      url: '/v1/provider-leases',
      payload: leaseRequest('post-expiry-lease'),
    });
    expect(postExpiryLease.statusCode).toBe(200);
  });

  it('returns the original accounting result for same-content retries and conflicts on different content', async () => {
    const stub = openStub();
    const lease = await createLease(stub, 'idempotent-lease');
    const first = await stub.app.inject({
      method: 'POST',
      url: '/v1/usage-events',
      payload: usageEvent('idempotent-operation', lease.leaseId, { inputTokens: 3 }),
    });
    const retry = await stub.app.inject({
      method: 'POST',
      url: '/v1/usage-events',
      payload: usageEvent(
        'idempotent-operation',
        lease.leaseId,
        { inputTokens: 3 },
        'model',
        laterCreatedAt,
      ),
    });
    const conflict = await stub.app.inject({
      method: 'POST',
      url: '/v1/usage-events',
      payload: usageEvent('idempotent-operation', lease.leaseId, { inputTokens: 4 }),
    });
    const differentLease = await createLease(stub, 'idempotent-other-lease');
    const leaseConflict = await stub.app.inject({
      method: 'POST',
      url: '/v1/usage-events',
      payload: usageEvent('idempotent-operation', differentLease.leaseId, { inputTokens: 3 }),
    });
    expect(first.statusCode).toBe(200);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual(first.json());
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toEqual({ error: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(leaseConflict.statusCode).toBe(409);
    expect(leaseConflict.json()).toEqual({ error: { code: 'IDEMPOTENCY_CONFLICT' } });
  });

  it('accepts legal zero final usage and rejects mixed, non-final, body, and undefined metrics', async () => {
    const stub = openStub();
    const modelLease = await createLease(stub, 'zero-model');
    const asrLease = await createLease(stub, 'zero-asr', 'asr30');
    const zeroTokens = await stub.app.inject({
      method: 'POST',
      url: '/v1/usage-events',
      payload: usageEvent('zero-token-operation', modelLease.leaseId, { inputTokens: 0 }),
    });
    const zeroAudio = await stub.app.inject({
      method: 'POST',
      url: '/v1/usage-events',
      payload: usageEvent('zero-audio-operation', asrLease.leaseId, { audioSeconds: 0 }, 'asr30'),
    });
    expect(zeroTokens.statusCode).toBe(200);
    expect(zeroTokens.json().debitedCredits).toBe(0);
    expect(zeroAudio.statusCode).toBe(200);
    expect(zeroAudio.json().debitedCredits).toBe(0);

    const mixed = await stub.app.inject({
      method: 'POST',
      url: '/v1/usage-events',
      payload: usageEvent('mixed-operation', modelLease.leaseId, {
        inputTokens: 1,
        audioSeconds: 1,
      }),
    });
    const nonFinal = await stub.app.inject({
      method: 'POST',
      url: '/v1/usage-events',
      payload: usageEvent('partial-operation', modelLease.leaseId, {
        inputTokens: 1,
        final: false,
      }),
    });
    const body = await stub.app.inject({
      method: 'POST',
      url: '/v1/usage-events',
      payload: {
        ...usageEvent('body-operation', modelLease.leaseId, { inputTokens: 1 }),
        text: 'meeting正文',
      },
    });
    const undefinedMetric = await stub.app.inject({
      method: 'POST',
      url: '/v1/usage-events',
      payload: usageEvent('undefined-operation', modelLease.leaseId, { inputTokens: undefined }),
    });
    const partialNull = await stub.app.inject({
      method: 'POST',
      url: '/v1/usage-events',
      payload: usageEvent('partial-null-operation', modelLease.leaseId, {
        inputTokens: null,
        outputTokens: 0,
      }),
    });
    for (const response of [mixed, nonFinal, body, undefinedMetric, partialNull]) {
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: { code: 'USAGE_INVALID' } });
    }
    expect(JSON.stringify(body.json())).not.toContain('meeting正文');
  });
});
