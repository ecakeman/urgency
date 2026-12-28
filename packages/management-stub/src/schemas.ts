import { z } from 'zod';

const IdentifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);
const TokenCountSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const ServiceSchema = z.enum(['model', 'asr31', 'asr30', 'vision']);
export const UsageMetricsSchema = z
  .object({
    inputTokens: TokenCountSchema.optional(),
    outputTokens: TokenCountSchema.optional(),
    audioSeconds: z.number().finite().min(0).max(86_400).optional(),
  })
  .strict()
  .refine(
    (usage) =>
      Object.values(usage).length > 0 &&
      Object.values(usage).every((value) => value !== undefined) &&
      !(
        usage.audioSeconds !== undefined &&
        (usage.inputTokens !== undefined || usage.outputTokens !== undefined)
      ),
    {
      message: 'At least one final usage metric is required',
    },
  );

export const LeaseRequestSchema = z
  .object({
    leaseRequestId: IdentifierSchema,
    sessionId: IdentifierSchema,
    service: ServiceSchema,
    clientVersion: z.string().min(1).max(80),
  })
  .strict();

export const UsageEventSchema = z
  .object({
    operationId: IdentifierSchema,
    leaseId: IdentifierSchema,
    service: ServiceSchema.optional(),
    createdAt: z.string().datetime({ offset: true }),
    usage: UsageMetricsSchema,
  })
  .strict();

export const StableErrorCodeSchema = z.enum([
  'AUTH_REQUIRED',
  'AUTH_CODE_INVALID',
  'AUTH_RATE_LIMITED',
  'ACCOUNT_SUSPENDED',
  'LOW_BALANCE',
  'CONFIG_UNAVAILABLE',
  'LEASE_RATE_LIMITED',
  'PROVIDER_LEASE_FAILED',
  'LEASE_RESULT_UNKNOWN',
  'LEASE_NOT_FOUND',
  'IDEMPOTENCY_CONFLICT',
  'USAGE_INVALID',
  'SERVICE_TEMPORARILY_UNAVAILABLE',
]);

export const ApiErrorSchema = z
  .object({
    error: z
      .object({
        code: StableErrorCodeSchema,
      })
      .strict(),
  })
  .strict();

export type Service = z.infer<typeof ServiceSchema>;
export type UsageMetrics = z.infer<typeof UsageMetricsSchema>;
export type LeaseRequest = z.infer<typeof LeaseRequestSchema>;
export type UsageEvent = z.infer<typeof UsageEventSchema>;
export type StableErrorCode = z.infer<typeof StableErrorCodeSchema>;
