import type { Service } from './schemas.js';

const dayMs = 24 * 60 * 60 * 1_000;

export type RateSnapshot = {
  id: string;
  tokenInputCreditsPerToken: number;
  tokenOutputCreditsPerToken: number;
  audioCreditsPerSecond: number;
};

export type PublicProduct = {
  productConfigId: string;
  displayName: string;
  priceMinor: number;
  currency: 'CNY';
  grantedCredits: number;
  upgradeMultiplier: number | null;
  validDays: number;
  saleStatus: 'onSale' | 'unavailable';
};

export type CreditBatchState = {
  batchId: string;
  productConfigId: string;
  displayName: string;
  grantedCredits: number;
  consumedCredits: number;
  remainingCredits: number;
  purchasedAt: string;
  expiresAt: string;
};

export type OrderState = {
  orderId: string;
  productConfigId: string;
  displayName: string;
  status: 'paid' | 'processing' | 'failed';
  createdAt: string;
  settledAt: string | null;
};

export type ManagementSeed = {
  catalogVersion: string;
  catalogEffectiveAt: string;
  products: PublicProduct[];
  userId: string;
  batches: CreditBatchState[];
  orders: OrderState[];
  rateSnapshots: RateSnapshot[];
  activeRateSnapshotId: string;
};

export type LeaseState = {
  leaseId: string;
  leaseRequestId: string;
  sessionId: string;
  service: Service;
  rateSnapshotId: string;
  expiresAt: string;
  providerKey: string;
  serviceRoute: string;
};

export type StoredAccountingResult = {
  operationId: string;
  leaseId: string;
  accountingId: string;
  debitedCredits: number;
  balanceAfter: number;
};

export function createDefaultSeed(now: Date): ManagementSeed {
  const basicPurchase = new Date(now.getTime() - 10 * dayMs);
  const upgradePurchase = new Date(now.getTime() - 2 * dayMs);
  const basicExpiry = new Date(basicPurchase.getTime() + 30 * dayMs);
  const upgradeExpiry = new Date(upgradePurchase.getTime() + 30 * dayMs);
  const basicProductId = 'seed-basic-v1';
  const upgradeProductId = 'seed-upgrade-v1';

  return {
    catalogVersion: 'seed-catalog-v1',
    catalogEffectiveAt: new Date(now.getTime() - dayMs).toISOString(),
    products: [
      {
        productConfigId: basicProductId,
        displayName: '体验档',
        priceMinor: 1_000,
        currency: 'CNY',
        grantedCredits: 100,
        upgradeMultiplier: null,
        validDays: 30,
        saleStatus: 'onSale',
      },
      {
        productConfigId: upgradeProductId,
        displayName: '升级加量包',
        priceMinor: 2_000,
        currency: 'CNY',
        grantedCredits: 200,
        upgradeMultiplier: 2,
        validDays: 30,
        saleStatus: 'onSale',
      },
    ],
    userId: 'dev-user',
    batches: [
      {
        batchId: 'seed-batch-basic-1',
        productConfigId: basicProductId,
        displayName: '体验档',
        grantedCredits: 100,
        consumedCredits: 95,
        remainingCredits: 5,
        purchasedAt: basicPurchase.toISOString(),
        expiresAt: basicExpiry.toISOString(),
      },
      {
        batchId: 'seed-batch-upgrade-1',
        productConfigId: upgradeProductId,
        displayName: '升级加量包',
        grantedCredits: 200,
        consumedCredits: 180,
        remainingCredits: 20,
        purchasedAt: upgradePurchase.toISOString(),
        expiresAt: upgradeExpiry.toISOString(),
      },
    ],
    orders: [
      {
        orderId: 'seed-order-basic-1',
        productConfigId: basicProductId,
        displayName: '体验档',
        status: 'paid',
        createdAt: basicPurchase.toISOString(),
        settledAt: basicPurchase.toISOString(),
      },
      {
        orderId: 'seed-order-upgrade-1',
        productConfigId: upgradeProductId,
        displayName: '升级加量包',
        status: 'paid',
        createdAt: upgradePurchase.toISOString(),
        settledAt: upgradePurchase.toISOString(),
      },
    ],
    rateSnapshots: [
      {
        id: 'seed-rates-v1',
        tokenInputCreditsPerToken: 1,
        tokenOutputCreditsPerToken: 1,
        audioCreditsPerSecond: 1,
      },
    ],
    activeRateSnapshotId: 'seed-rates-v1',
  };
}
