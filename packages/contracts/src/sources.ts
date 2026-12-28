import { z } from 'zod';
import {
  FormatVersionSchema,
  GenerationSchema,
  IdentifierSchema,
  NonBlankTextSchema,
  NonEmptyUniqueIdentifiersSchema,
  TimestampSchema,
} from './shared.js';

/** Times are offsets from a session monotonic clock and do not reset when the ASR task rotates. */
/** System-mix excerpts are not assigned a speaker identity unless one was verified. */
const MeetingLocatorSchema = z
  .object({
    kind: z.literal('meetingTranscript'),
    inputRoute: z.literal('systemAudio'),
    taskId: IdentifierSchema,
    taskRotationGeneration: GenerationSchema,
    utteranceId: IdentifierSchema,
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().nonnegative(),
  })
  .strict()
  .refine((locator) => locator.endMs >= locator.startMs, {
    path: ['endMs'],
    message: 'endMs must not precede startMs',
  });

/** Only microphone transcript material can be attributed to the user's utterance path. */
const UserUtteranceLocatorSchema = z
  .object({
    kind: z.literal('userUtterance'),
    inputRoute: z.literal('microphone'),
    taskId: IdentifierSchema,
    taskRotationGeneration: GenerationSchema,
    utteranceId: IdentifierSchema,
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().nonnegative(),
  })
  .strict()
  .refine((locator) => locator.endMs >= locator.startMs, {
    path: ['endMs'],
    message: 'endMs must not precede startMs',
  });

const UserEntryLocatorSchema = z
  .object({
    kind: z.literal('userEntry'),
    entryId: IdentifierSchema,
    occurredAt: TimestampSchema,
  })
  .strict();

const DocumentLocatorSchema = z
  .object({
    kind: z.literal('document'),
    documentId: IdentifierSchema,
    documentVersionId: IdentifierSchema,
    page: z.number().int().positive().optional(),
    sectionPath: NonBlankTextSchema.optional(),
    anchor: NonBlankTextSchema.optional(),
    capturedAt: TimestampSchema,
  })
  .strict()
  .refine(
    (locator) =>
      locator.page !== undefined ||
      locator.sectionPath !== undefined ||
      locator.anchor !== undefined,
    { message: 'A document source needs a page, sectionPath, or anchor' },
  );

const DerivedLocatorSchema = z
  .object({
    kind: z.literal('derived'),
    basedOnSourceIds: NonEmptyUniqueIdentifiersSchema,
  })
  .strict();

const MeetingAttributionSchema = z
  .object({
    kind: z.literal('meetingParticipant'),
    participantId: IdentifierSchema.nullable(),
  })
  .strict();
const UserAttributionSchema = z
  .object({ kind: z.literal('user'), actorId: IdentifierSchema })
  .strict();
/** Attribution records the uploader and optional document author, not an access role. */
const MaterialAttributionSchema = z
  .object({
    kind: z.literal('material'),
    uploadedByUserId: IdentifierSchema,
    author: NonBlankTextSchema.nullable(),
  })
  .strict();
const SystemAttributionSchema = z.object({ kind: z.literal('system') }).strict();

const SourceIdentityFields = {
  formatVersion: FormatVersionSchema,
  sourceId: IdentifierSchema,
  sessionId: IdentifierSchema,
  sessionGeneration: GenerationSchema,
  text: NonBlankTextSchema,
  availability: z.literal('available'),
};

const MeetingQuoteSourceSchema = z
  .object({
    ...SourceIdentityFields,
    sourceKind: z.literal('meetingQuote'),
    locator: MeetingLocatorSchema,
    attribution: MeetingAttributionSchema,
    fidelity: z.literal('verbatim'),
    authorizationStatus: z.literal('authorized'),
  })
  .strict();

const UserUtteranceSourceSchema = z
  .object({
    ...SourceIdentityFields,
    sourceKind: z.literal('userUtterance'),
    locator: UserUtteranceLocatorSchema,
    attribution: UserAttributionSchema,
    fidelity: z.literal('verbatim'),
    authorizationStatus: z.literal('authorized'),
  })
  .strict();

const UserSupplementSourceSchema = z
  .object({
    ...SourceIdentityFields,
    sourceKind: z.literal('userSupplement'),
    locator: UserEntryLocatorSchema,
    attribution: UserAttributionSchema,
    fidelity: z.literal('verbatim'),
    authorizationStatus: z.literal('authorized'),
  })
  .strict();

const UserCorrectionSourceSchema = z
  .object({
    ...SourceIdentityFields,
    sourceKind: z.literal('userCorrection'),
    locator: UserEntryLocatorSchema,
    attribution: UserAttributionSchema,
    fidelity: z.literal('verbatim'),
    authorizationStatus: z.literal('authorized'),
    correctsSourceId: IdentifierSchema,
  })
  .strict();

const AuthorizedMaterialSourceSchema = z
  .object({
    ...SourceIdentityFields,
    sourceKind: z.literal('authorizedMaterial'),
    locator: DocumentLocatorSchema,
    attribution: MaterialAttributionSchema,
    fidelity: z.literal('verbatim'),
    authorizationStatus: z.literal('authorized'),
  })
  .strict();

const AiSummarySourceSchema = z
  .object({
    ...SourceIdentityFields,
    sourceKind: z.literal('aiSummary'),
    locator: DerivedLocatorSchema,
    attribution: SystemAttributionSchema,
    fidelity: z.literal('modelDerived'),
    authorizationStatus: z.literal('derived'),
  })
  .strict();

export const SourceSchema = z
  .discriminatedUnion('sourceKind', [
    MeetingQuoteSourceSchema,
    UserUtteranceSourceSchema,
    UserSupplementSourceSchema,
    UserCorrectionSourceSchema,
    AuthorizedMaterialSourceSchema,
    AiSummarySourceSchema,
  ])
  .superRefine((source, context) => {
    if (
      source.sourceKind === 'aiSummary' &&
      source.locator.basedOnSourceIds.includes(source.sourceId)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['locator', 'basedOnSourceIds'],
        message: 'An AI summary cannot cite itself',
      });
    }
    if (source.sourceKind === 'userCorrection' && source.correctsSourceId === source.sourceId) {
      context.addIssue({
        code: 'custom',
        path: ['correctsSourceId'],
        message: 'A correction cannot target itself',
      });
    }
  });
export type Source = z.infer<typeof SourceSchema>;
export type SourceKind = Source['sourceKind'];
export type PrimarySource = Exclude<Source, { sourceKind: 'aiSummary' }>;
export const SourceKindSchema = z.enum([
  'meetingQuote',
  'userUtterance',
  'userSupplement',
  'userCorrection',
  'authorizedMaterial',
  'aiSummary',
]);
