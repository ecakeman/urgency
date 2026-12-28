import Fastify, { type FastifyInstance } from 'fastify';
import {
  LeaseRequestSchema,
  UsageEventSchema,
  type LeaseRequest,
  type Service,
  type StableErrorCode,
  type UsageMetrics,
} from './schemas.js';
import {
  createDefaultSeed,
  type LeaseState,
  type ManagementSeed,
  type RateSnapshot,
  type StoredAccountingResult,
} from './state.js';

export type ProviderLeaseOutcome =
  | { kind: 'success'; expiresAt: string; serviceRoute: string }
  | { kind: 'failed' }
  | { kind: 'unknown' };

export type ProviderLeaseIssuer = (
  request: LeaseRequest,
) => Promise<ProviderLeaseOutcome> | ProviderLeaseOutcome;

export type CreateManagementStubOptions = {
  now?: () => Date;
  seed?: ManagementSeed;
  issueProviderLease?: ProviderLeaseIssuer;
};

export type ManagementStub = {
  app: FastifyInstance;
  activateRateSnapshot(snapshot: RateSnapshot): void;
};

type ApiResult = {
  statusCode: number;
  body: unknown;
};

type LeaseRequestRecord = {
  fingerprint: string;
  result: Promise<ApiResult>;
};

type UsageRecord = {
  fingerprint: string;
  service: Service;
  result: StoredAccountingResult;
};

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

function errorBody(code: StableErrorCode): { error: { code: StableErrorCode } } {
  return { error: { code } };
}

function errorStatusCode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('statusCode' in error)) return undefined;
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  return typeof statusCode === 'number' ? statusCode : undefined;
}

function isFinalUsageCompatible(service: Service, usage: UsageMetrics): boolean {
  const hasTokenUsage = usage.inputTokens !== undefined || usage.outputTokens !== undefined;
  const hasAudioUsage = usage.audioSeconds !== undefined;
  return service === 'asr30' ? hasAudioUsage && !hasTokenUsage : hasTokenUsage && !hasAudioUsage;
}

function isValidRateSnapshot(snapshot: RateSnapshot): boolean {
  return (
    snapshot.id.length > 0 &&
    Number.isFinite(snapshot.tokenInputCreditsPerToken) &&
    snapshot.tokenInputCreditsPerToken >= 0 &&
    Number.isFinite(snapshot.tokenOutputCreditsPerToken) &&
    snapshot.tokenOutputCreditsPerToken >= 0 &&
    Number.isFinite(snapshot.audioCreditsPerSecond) &&
    snapshot.audioCreditsPerSecond >= 0
  );
}

function makePublicCatalog(state: ManagementSeed) {
  return {
    catalogVersion: state.catalogVersion,
    effectiveAt: state.catalogEffectiveAt,
    products: state.products.map((product) => ({
      productConfigId: product.productConfigId,
      displayName: product.displayName,
      priceMinor: product.priceMinor,
      currency: product.currency,
      grantedCredits: product.grantedCredits,
      upgradeMultiplier: product.upgradeMultiplier,
      validDays: product.validDays,
      saleStatus: product.saleStatus,
    })),
  };
}

function currentBalance(state: ManagementSeed, now: Date, creditDebt: number): number {
  return (
    state.batches
      .filter((batch) => Date.parse(batch.expiresAt) > now.getTime())
      .reduce((total, batch) => total + batch.remainingCredits, 0) - creditDebt
  );
}

function makePublicMe(state: ManagementSeed, now: Date, creditDebt: number) {
  return {
    userId: state.userId,
    balance: currentBalance(state, now, creditDebt),
    batches: state.batches.map((batch) => {
      const expired = Date.parse(batch.expiresAt) <= now.getTime();
      const remainingCredits = expired ? 0 : batch.remainingCredits;
      return {
        batchId: batch.batchId,
        productConfigId: batch.productConfigId,
        displayName: batch.displayName,
        grantedCredits: batch.grantedCredits,
        consumedCredits: batch.consumedCredits,
        remainingCredits,
        purchasedAt: batch.purchasedAt,
        expiresAt: batch.expiresAt,
        status: expired ? 'expired' : remainingCredits === 0 ? 'depleted' : 'active',
      };
    }),
    orders: state.orders.map((order) => ({
      orderId: order.orderId,
      productConfigId: order.productConfigId,
      displayName: order.displayName,
      status: order.status,
      createdAt: order.createdAt,
      settledAt: order.settledAt,
    })),
  };
}

function calculateDebit(usage: UsageMetrics, service: Service, snapshot: RateSnapshot): number {
  if (usage.audioSeconds !== undefined && service === 'asr30') {
    return Math.ceil(usage.audioSeconds * snapshot.audioCreditsPerSecond);
  }
  if (usage.audioSeconds === undefined && service !== 'asr30') {
    return Math.ceil(
      (usage.inputTokens ?? 0) * snapshot.tokenInputCreditsPerToken +
        (usage.outputTokens ?? 0) * snapshot.tokenOutputCreditsPerToken,
    );
  }
  return Number.NaN;
}

function applyDebit(
  state: ManagementSeed,
  now: Date,
  creditDebt: { value: number },
  amount: number,
): number {
  let remaining = amount;
  const batches = state.batches
    .filter((batch) => Date.parse(batch.expiresAt) > now.getTime() && batch.remainingCredits > 0)
    .sort(
      (left, right) =>
        Date.parse(left.expiresAt) - Date.parse(right.expiresAt) ||
        Date.parse(left.purchasedAt) - Date.parse(right.purchasedAt) ||
        left.batchId.localeCompare(right.batchId),
    );
  for (const batch of batches) {
    if (remaining === 0) break;
    const debit = Math.min(batch.remainingCredits, remaining);
    batch.remainingCredits -= debit;
    batch.consumedCredits += debit;
    remaining -= debit;
  }
  creditDebt.value += remaining;
  return currentBalance(state, now, creditDebt.value);
}

export function createManagementStub(options: CreateManagementStubOptions = {}): ManagementStub {
  const now = options.now ?? (() => new Date());
  const state = structuredClone(options.seed ?? createDefaultSeed(now()));
  const issueProviderLease =
    options.issueProviderLease ??
    ((request: LeaseRequest): ProviderLeaseOutcome => ({
      kind: 'success',
      expiresAt: new Date(now().getTime() + 30 * 60 * 1_000).toISOString(),
      serviceRoute: `node-stub://${request.service}`,
    }));
  const rateSnapshots = new Map(state.rateSnapshots.map((snapshot) => [snapshot.id, snapshot]));
  const leaseRequests = new Map<string, LeaseRequestRecord>();
  const leases = new Map<string, LeaseState>();
  const usageEvents = new Map<string, UsageRecord>();
  const creditDebt = { value: 0 };
  let activeRateSnapshotId = state.activeRateSnapshotId;
  let nextLeaseNumber = 1;

  const app = Fastify({ logger: false });

  app.get('/v1/catalog', async (_request, reply) => {
    return reply.code(200).send(makePublicCatalog(state));
  });

  app.get('/v1/me', async (_request, reply) => {
    return reply.code(200).send(makePublicMe(state, now(), creditDebt.value));
  });

  app.post('/v1/provider-leases', async (request, reply) => {
    const parsed = LeaseRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(errorBody('PROVIDER_LEASE_FAILED'));
    const leaseRequest = parsed.data;
    const fingerprint = stableStringify(leaseRequest);
    const existing = leaseRequests.get(leaseRequest.leaseRequestId);
    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        return reply.code(409).send(errorBody('IDEMPOTENCY_CONFLICT'));
      }
      const result = await existing.result;
      return reply.code(result.statusCode).send(result.body);
    }

    if (currentBalance(state, now(), creditDebt.value) <= 0) {
      return reply.code(402).send(errorBody('LOW_BALANCE'));
    }
    const rateSnapshot = rateSnapshots.get(activeRateSnapshotId);
    if (rateSnapshot === undefined) return reply.code(503).send(errorBody('CONFIG_UNAVAILABLE'));

    const resultPromise = (async (): Promise<ApiResult> => {
      let outcome: ProviderLeaseOutcome;
      try {
        outcome = await issueProviderLease(leaseRequest);
      } catch {
        outcome = { kind: 'unknown' };
      }
      if (outcome.kind === 'unknown') {
        return { statusCode: 503, body: errorBody('LEASE_RESULT_UNKNOWN') };
      }
      if (outcome.kind === 'failed') {
        return { statusCode: 502, body: errorBody('PROVIDER_LEASE_FAILED') };
      }
      const expiresAt = typeof outcome.expiresAt === 'string' ? Date.parse(outcome.expiresAt) : NaN;
      const serviceRoute =
        typeof outcome.serviceRoute === 'string' ? outcome.serviceRoute.trim() : '';
      if (
        !Number.isFinite(expiresAt) ||
        expiresAt <= now().getTime() ||
        serviceRoute.length === 0
      ) {
        return { statusCode: 502, body: errorBody('PROVIDER_LEASE_FAILED') };
      }
      const leaseId = `seed-lease-${nextLeaseNumber}`;
      const providerKey = `dev-provider-key-${nextLeaseNumber}`;
      nextLeaseNumber += 1;
      const lease: LeaseState = {
        leaseId,
        leaseRequestId: leaseRequest.leaseRequestId,
        sessionId: leaseRequest.sessionId,
        service: leaseRequest.service,
        rateSnapshotId: rateSnapshot.id,
        expiresAt: outcome.expiresAt,
        providerKey,
        serviceRoute,
      };
      leases.set(leaseId, lease);
      return {
        statusCode: 200,
        body: {
          leaseId: lease.leaseId,
          providerKey: lease.providerKey,
          expiresAt: lease.expiresAt,
          service: lease.service,
          serviceRoute: lease.serviceRoute,
          rateSnapshotId: lease.rateSnapshotId,
        },
      };
    })();
    leaseRequests.set(leaseRequest.leaseRequestId, { fingerprint, result: resultPromise });
    const result = await resultPromise;
    return reply.code(result.statusCode).send(result.body);
  });

  app.post('/v1/usage-events', async (request, reply) => {
    const parsed = UsageEventSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(errorBody('USAGE_INVALID'));
    const usageEvent = parsed.data;
    const previous = usageEvents.get(usageEvent.operationId);
    if (previous !== undefined) {
      const effectiveService = usageEvent.service ?? previous.service;
      const fingerprint = stableStringify({
        leaseId: usageEvent.leaseId,
        service: effectiveService,
        usage: usageEvent.usage,
      });
      if (previous.fingerprint !== fingerprint) {
        return reply.code(409).send(errorBody('IDEMPOTENCY_CONFLICT'));
      }
      return reply.code(200).send(previous.result);
    }

    const lease = leases.get(usageEvent.leaseId);
    if (lease === undefined) return reply.code(404).send(errorBody('LEASE_NOT_FOUND'));
    if (usageEvent.service !== undefined && lease.service !== usageEvent.service) {
      return reply.code(422).send(errorBody('USAGE_INVALID'));
    }
    if (!isFinalUsageCompatible(lease.service, usageEvent.usage)) {
      return reply.code(422).send(errorBody('USAGE_INVALID'));
    }
    const fingerprint = stableStringify({
      leaseId: usageEvent.leaseId,
      service: lease.service,
      usage: usageEvent.usage,
    });
    const rateSnapshot = rateSnapshots.get(lease.rateSnapshotId);
    if (rateSnapshot === undefined) return reply.code(503).send(errorBody('CONFIG_UNAVAILABLE'));
    const debitedCredits = calculateDebit(usageEvent.usage, lease.service, rateSnapshot);
    if (!Number.isSafeInteger(debitedCredits) || debitedCredits < 0) {
      return reply.code(422).send(errorBody('USAGE_INVALID'));
    }
    const balanceAfter = applyDebit(state, now(), creditDebt, debitedCredits);
    const result: StoredAccountingResult = {
      operationId: usageEvent.operationId,
      leaseId: usageEvent.leaseId,
      accountingId: `seed-accounting-${usageEvent.operationId}`,
      debitedCredits,
      balanceAfter,
    };
    usageEvents.set(usageEvent.operationId, {
      fingerprint,
      service: lease.service,
      result,
    });
    return reply.code(200).send(result);
  });

  app.setErrorHandler((error, request, reply) => {
    const usageRoute = request.url.startsWith('/v1/usage-events');
    const code = usageRoute ? 'USAGE_INVALID' : 'SERVICE_TEMPORARILY_UNAVAILABLE';
    return reply.code(errorStatusCode(error) === 400 ? 400 : 503).send(errorBody(code));
  });
  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send(errorBody('SERVICE_TEMPORARILY_UNAVAILABLE'));
  });

  return {
    app,
    activateRateSnapshot(snapshot) {
      if (!isValidRateSnapshot(snapshot)) throw new Error('Invalid test rate snapshot');
      const existing = rateSnapshots.get(snapshot.id);
      if (existing !== undefined && stableStringify(existing) !== stableStringify(snapshot)) {
        throw new Error('Rate snapshot IDs are immutable');
      }
      if (existing === undefined) rateSnapshots.set(snapshot.id, { ...snapshot });
      activeRateSnapshotId = snapshot.id;
    },
  };
}
