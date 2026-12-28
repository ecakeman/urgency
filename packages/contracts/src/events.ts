import { z } from 'zod';
import { ModelRequestResultSchema, ModelRequestSchema } from './requests.js';
import {
  EventEnvelopeFields,
  GenerationSchema,
  IdentifierSchema,
  InputRouteSchema,
  InputRouteStateSchema,
  LocalErrorSchema,
  NonBlankTextSchema,
  PositiveRevisionSchema,
  sameSession,
  type InputRoute,
} from './shared.js';

const InputRouteStatusChangedEventSchema = z
  .object({
    ...EventEnvelopeFields,
    type: z.literal('input.route.statusChanged'),
    route: InputRouteStateSchema,
  })
  .strict()
  .superRefine((event, context) => {
    if (!sameSession(event, event.route)) {
      context.addIssue({
        code: 'custom',
        path: ['route'],
        message: 'Route status must match its event session',
      });
    }
  });

function validateRoutes(
  event: {
    sessionId: string;
    sessionGeneration: number;
    inputRoutes: z.infer<typeof InputRouteStateSchema>[];
  },
  context: z.RefinementCtx,
): void {
  const seen = new Set<InputRoute>();
  event.inputRoutes.forEach((route, index) => {
    if (!sameSession(event, route)) {
      context.addIssue({
        code: 'custom',
        path: ['inputRoutes', index],
        message: 'Route state must match its session event',
      });
    }
    if (seen.has(route.inputRoute)) {
      context.addIssue({
        code: 'custom',
        path: ['inputRoutes', index, 'inputRoute'],
        message: 'Input routes must be unique',
      });
    }
    seen.add(route.inputRoute);
  });
}

function sessionRouteEvent<const Type extends 'session.started' | 'session.resumed'>(type: Type) {
  return z
    .object({
      ...EventEnvelopeFields,
      type: z.literal(type),
      inputRoutes: z.array(InputRouteStateSchema).max(2),
    })
    .strict()
    .superRefine(validateRoutes);
}
const SessionStartedEventSchema = sessionRouteEvent('session.started');
const SessionResumedEventSchema = sessionRouteEvent('session.resumed');

const SessionPausedEventSchema = z
  .object({
    ...EventEnvelopeFields,
    type: z.literal('session.paused'),
    reason: z.enum(['user', 'inputFailure', 'serviceFailure']),
  })
  .strict();
const SessionEmergencyStoppedEventSchema = z
  .object({ ...EventEnvelopeFields, type: z.literal('session.emergencyStopped') })
  .strict();
const SessionEndedEventSchema = z
  .object({
    ...EventEnvelopeFields,
    type: z.literal('session.ended'),
    reason: z.enum(['user', 'emergencyStop']),
  })
  .strict();

const MicrophoneSpeechStartedEventSchema = z
  .object({
    ...EventEnvelopeFields,
    type: z.literal('microphone.speechStarted'),
    inputRoute: z.literal('microphone'),
    taskId: IdentifierSchema,
    taskRotationGeneration: GenerationSchema,
    utteranceId: IdentifierSchema,
  })
  .strict();

const AsrTranscriptEventFields = {
  ...EventEnvelopeFields,
  inputRoute: InputRouteSchema,
  taskId: IdentifierSchema,
  taskRotationGeneration: GenerationSchema,
  utteranceId: IdentifierSchema,
  revision: PositiveRevisionSchema,
  text: NonBlankTextSchema,
};
const AsrPartialEventSchema = z
  .object({
    ...AsrTranscriptEventFields,
    type: z.literal('asr.utterance.partial'),
  })
  .strict();
const AsrFinalEventSchema = z
  .object({
    ...AsrTranscriptEventFields,
    type: z.literal('asr.utterance.final'),
    startMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    endMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict()
  .superRefine((event, context) => {
    if (event.endMs < event.startMs) {
      context.addIssue({
        code: 'custom',
        path: ['endMs'],
        message: 'endMs must not precede startMs',
      });
    }
  });
const AsrSegmentEndedEventSchema = z
  .object({
    ...EventEnvelopeFields,
    type: z.literal('asr.segment.ended'),
    inputRoute: InputRouteSchema,
    taskId: IdentifierSchema,
    taskRotationGeneration: GenerationSchema,
    utteranceId: IdentifierSchema,
  })
  .strict();

const GenerationRequestedEventSchema = z
  .object({
    ...EventEnvelopeFields,
    type: z.literal('generation.requested'),
    request: ModelRequestSchema,
  })
  .strict()
  .superRefine((event, context) => {
    if (!sameSession(event, event.request)) {
      context.addIssue({
        code: 'custom',
        path: ['request'],
        message: 'A request must match its event session',
      });
    }
  });
const GenerationResultEventSchema = z
  .object({
    ...EventEnvelopeFields,
    type: z.literal('generation.result'),
    result: ModelRequestResultSchema,
  })
  .strict()
  .superRefine((event, context) => {
    if (!sameSession(event, event.result.request)) {
      context.addIssue({
        code: 'custom',
        path: ['result', 'request'],
        message: 'A result must match its event session',
      });
    }
  });
const ErrorReportedEventSchema = z
  .object({ ...EventEnvelopeFields, type: z.literal('error.reported'), error: LocalErrorSchema })
  .strict()
  .superRefine((event, context) => {
    if (!sameSession(event, event.error)) {
      context.addIssue({
        code: 'custom',
        path: ['error'],
        message: 'An error must match its event session',
      });
    }
  });

/** Strict input messages for the single-writer Node session process. */
export const LocalEventSchema = z.discriminatedUnion('type', [
  SessionStartedEventSchema,
  SessionResumedEventSchema,
  SessionPausedEventSchema,
  SessionEmergencyStoppedEventSchema,
  SessionEndedEventSchema,
  InputRouteStatusChangedEventSchema,
  MicrophoneSpeechStartedEventSchema,
  AsrPartialEventSchema,
  AsrFinalEventSchema,
  AsrSegmentEndedEventSchema,
  GenerationRequestedEventSchema,
  GenerationResultEventSchema,
  ErrorReportedEventSchema,
]);
export type LocalEvent = z.infer<typeof LocalEventSchema>;
