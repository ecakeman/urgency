import { z } from 'zod';

export const CONTRACT_FORMAT_VERSION = 1 as const;

export const FormatVersionSchema = z.literal(CONTRACT_FORMAT_VERSION);
export const IdentifierSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0);
export const NonBlankTextSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0);
export const TimestampSchema = z.iso.datetime({ offset: true });
export const GenerationSchema = z.number().int().nonnegative();
export const PositiveRevisionSchema = z.number().int().positive();
export const NonEmptyUniqueIdentifiersSchema = z
  .array(IdentifierSchema)
  .min(1)
  .refine((values) => new Set(values).size === values.length, 'Identifiers must be unique');

export const EventEnvelopeFields = {
  formatVersion: FormatVersionSchema,
  sessionId: IdentifierSchema,
  sessionGeneration: GenerationSchema,
  eventId: IdentifierSchema,
  occurredAt: TimestampSchema,
};

export const SessionIdentitySchema = z
  .object({
    sessionId: IdentifierSchema,
    sessionGeneration: GenerationSchema,
  })
  .strict();
export type SessionIdentity = z.infer<typeof SessionIdentitySchema>;

export const InputRouteSchema = z.enum(['microphone', 'systemAudio']);
export type InputRoute = z.infer<typeof InputRouteSchema>;

export const PermissionStatusSchema = z.enum(['unknown', 'granted', 'denied']);
export const DeviceStatusSchema = z.enum(['unknown', 'available', 'missing', 'changed']);
export const ConnectionStatusSchema = z.enum(['unknown', 'connected', 'disconnected']);
export const CaptureStatusSchema = z.enum([
  'notStarted',
  'starting',
  'capturing',
  'silent',
  'stopped',
  'overrun',
  'fault',
]);
export const AsrStatusSchema = z.enum([
  'notStarted',
  'connecting',
  'streaming',
  'interrupted',
  'failed',
  'stopped',
]);

export type InputRouteAvailability = {
  permissionStatus: z.infer<typeof PermissionStatusSchema>;
  deviceStatus: z.infer<typeof DeviceStatusSchema>;
  connectionStatus: z.infer<typeof ConnectionStatusSchema>;
  captureStatus: z.infer<typeof CaptureStatusSchema>;
  asrStatus: z.infer<typeof AsrStatusSchema>;
};

export function validateInputRouteAvailability(
  route: InputRouteAvailability,
  context: z.RefinementCtx,
): void {
  // Cross-event transitions such as a disconnected pipe while an ASR task is draining belong to A2.
  const captureActive = route.captureStatus === 'capturing' || route.captureStatus === 'silent';
  if (route.permissionStatus === 'denied' && captureActive) {
    context.addIssue({
      code: 'custom',
      path: ['captureStatus'],
      message: 'A permission-denied route cannot report active capture',
    });
  }
  if (route.deviceStatus === 'missing' && captureActive) {
    context.addIssue({
      code: 'custom',
      path: ['captureStatus'],
      message: 'A route with a missing device cannot report active capture',
    });
  }
}

/** Permission, device, transport, capture and ASR health remain separate facts. */
export const InputRouteStateSchema = z
  .object({
    formatVersion: FormatVersionSchema,
    sessionId: IdentifierSchema,
    sessionGeneration: GenerationSchema,
    inputRoute: InputRouteSchema,
    permissionStatus: PermissionStatusSchema,
    deviceStatus: DeviceStatusSchema,
    connectionStatus: ConnectionStatusSchema,
    captureStatus: CaptureStatusSchema,
    asrStatus: AsrStatusSchema,
    updatedAt: TimestampSchema,
  })
  .strict()
  .superRefine(validateInputRouteAvailability);
export type InputRouteState = z.infer<typeof InputRouteStateSchema>;

export const LocalErrorCodeSchema = z.enum([
  'unsupported_version',
  'invalid_contract',
  'duplicate_event_conflict',
  'session_mismatch',
  'stale_session_generation',
  'stale_task_rotation_generation',
  'stale_focus_generation',
  'stale_request',
  'source_missing',
  'source_unauthorized',
  'source_unlocatable',
  'source_conflict',
  'input_unhealthy',
  'asr_interrupted',
  'provider_failure',
  'session_paused',
  'session_ended',
  'timeout',
  'internal',
]);
export type LocalErrorCode = z.infer<typeof LocalErrorCodeSchema>;

export const LocalErrorSchema = z
  .object({
    formatVersion: FormatVersionSchema,
    sessionId: IdentifierSchema,
    sessionGeneration: GenerationSchema,
    errorId: IdentifierSchema,
    code: LocalErrorCodeSchema,
    message: NonBlankTextSchema,
    retryable: z.boolean(),
    occurredAt: TimestampSchema,
    requestId: IdentifierSchema.optional(),
    sourceId: IdentifierSchema.optional(),
    inputRoute: InputRouteSchema.optional(),
  })
  .strict();
export type LocalError = z.infer<typeof LocalErrorSchema>;

export function sameSession(
  left: { sessionId: string; sessionGeneration: number },
  right: { sessionId: string; sessionGeneration: number },
): boolean {
  return left.sessionId === right.sessionId && left.sessionGeneration === right.sessionGeneration;
}
