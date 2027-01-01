import {
  IdentifierSchema,
  LocalEventSchema,
  TimestampSchema,
  type LocalEvent,
} from '@urgency/contracts';
import { z } from 'zod';

export const EVALUATION_FORMAT_VERSION = 1 as const;
export const FIXTURE_VERSION = 'offline-a4-v1' as const;

export const ScenarioCategorySchema = z.enum([
  'silence',
  'explicit-opportunity',
  'continuation',
  'fact-conflict',
  'duplicate-late',
]);
export type ScenarioCategory = z.infer<typeof ScenarioCategorySchema>;

export const TargetOutcomeSchema = z.enum([
  'silent',
  'single-focus',
  'same-card-continuation',
  'conflict-clarification',
  'duplicate-late-safe',
]);
export type TargetOutcome = z.infer<typeof TargetOutcomeSchema>;

export const QualityVetoSchema = z.enum([
  'fabricated-fact',
  'inference-as-quote',
  'misstated-user-commitment',
  'focus-changed-during-user-speech',
  'duplicate-current-card',
]);
export type QualityVeto = z.infer<typeof QualityVetoSchema>;

const FixtureInputSchema = z
  .object({
    fixtureVersion: z.literal(FIXTURE_VERSION),
    scenarioId: IdentifierSchema,
    category: ScenarioCategorySchema,
    events: z.array(LocalEventSchema).min(1),
  })
  .strict();

const FixtureExpectationSchema = z
  .object({
    scenarioId: IdentifierSchema,
    outcome: TargetOutcomeSchema,
    currentCardCount: z.number().int().nonnegative(),
    promptCount: z.number().int().nonnegative(),
    zeroPromptsThroughout: z.boolean(),
    explicitFocusRequired: z.boolean(),
    sameCardContinuation: z.boolean(),
    conflictClarified: z.boolean(),
    qualityReviewRequired: z.boolean(),
    reviewTarget: z.string().min(1).nullable(),
  })
  .strict();

const ScenarioObservationSchema = z
  .object({
    scenarioId: IdentifierSchema,
    outcome: TargetOutcomeSchema,
    currentCardCount: z.number().int().nonnegative(),
    promptCount: z.number().int().nonnegative(),
    zeroPromptsThroughout: z.boolean(),
    // Only explicit-opportunity rows fill this field; all other categories use null.
    explicitFocusHit: z.boolean().nullable(),
    focusChangedDuringUserSpeech: z.boolean(),
    duplicateCurrentCard: z.boolean(),
    sameCardContinuation: z.boolean(),
    conflictClarified: z.boolean(),
  })
  .strict();

const ReviewerIdSchema = IdentifierSchema.refine(
  (value) => value === value.trim(),
  'reviewerId must not have leading or trailing whitespace',
);
const ReviewerSlotSchema = z.enum(['A', 'B']);

const ReviewerAssessmentSchema = z
  .object({
    scenarioId: IdentifierSchema,
    reviewerSlot: ReviewerSlotSchema,
    reviewerId: ReviewerIdSchema,
    criteria: z
      .object({
        specific: z.boolean(),
        evidenceBased: z.boolean(),
        naturalToSay: z.boolean(),
      })
      .strict(),
    vetoes: z.array(QualityVetoSchema),
  })
  .strict();

export const EvaluationEvidenceSchema = z
  .object({
    evaluationFormatVersion: z.literal(EVALUATION_FORMAT_VERSION),
    fixtureVersion: z.literal(FIXTURE_VERSION),
    source: z.literal('external-runner'),
    runId: IdentifierSchema,
    runnerId: IdentifierSchema,
    observedAt: TimestampSchema,
    observations: z.array(ScenarioObservationSchema),
    reviews: z.array(ReviewerAssessmentSchema),
  })
  .strict();

export type FixtureInput = z.infer<typeof FixtureInputSchema>;
export type FixtureExpectation = z.infer<typeof FixtureExpectationSchema>;
export type ScenarioObservation = z.infer<typeof ScenarioObservationSchema>;
export type ReviewerAssessment = z.infer<typeof ReviewerAssessmentSchema>;
export type EvaluationEvidence = z.infer<typeof EvaluationEvidenceSchema>;
export type EvaluationScenario = {
  input: FixtureInput;
  expected: FixtureExpectation;
};

export class EvaluationInputError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'EvaluationInputError';
  }
}

function parseFixtureInputs(value: unknown): FixtureInput[] {
  const parsed = z.array(FixtureInputSchema).safeParse(value);
  if (!parsed.success) throw new EvaluationInputError('invalid-fixture-input');
  return parsed.data;
}

function parseFixtureExpectations(value: unknown): FixtureExpectation[] {
  const parsed = z.array(FixtureExpectationSchema).safeParse(value);
  if (!parsed.success) throw new EvaluationInputError('invalid-fixture-expectation');
  return parsed.data;
}

export function validateFixtureSet(
  inputsValue: unknown,
  expectationsValue: unknown,
): EvaluationScenario[] {
  const inputs = parseFixtureInputs(inputsValue);
  const expectations = parseFixtureExpectations(expectationsValue);
  if (inputs.length !== 10 || expectations.length !== 10)
    throw new EvaluationInputError('fixture-count-mismatch');

  const inputById = new Map<string, FixtureInput>();
  for (const input of inputs) {
    if (inputById.has(input.scenarioId)) throw new EvaluationInputError('duplicate-fixture-id');
    inputById.set(input.scenarioId, input);
  }

  const expectedById = new Map<string, FixtureExpectation>();
  for (const expectation of expectations) {
    if (expectedById.has(expectation.scenarioId))
      throw new EvaluationInputError('duplicate-expectation-id');
    if (!inputById.has(expectation.scenarioId))
      throw new EvaluationInputError('unknown-expectation-id');
    if (expectation.qualityReviewRequired !== (expectation.reviewTarget !== null))
      throw new EvaluationInputError('invalid-review-target');
    expectedById.set(expectation.scenarioId, expectation);
  }

  const expectedCounts: Record<ScenarioCategory, number> = {
    silence: 3,
    'explicit-opportunity': 3,
    continuation: 2,
    'fact-conflict': 1,
    'duplicate-late': 1,
  };
  const actualCounts: Record<ScenarioCategory, number> = {
    silence: 0,
    'explicit-opportunity': 0,
    continuation: 0,
    'fact-conflict': 0,
    'duplicate-late': 0,
  };
  for (const input of inputs) actualCounts[input.category] += 1;
  if (
    Object.keys(expectedCounts).some((key) => {
      const category = key as ScenarioCategory;
      return actualCounts[category] !== expectedCounts[category];
    })
  )
    throw new EvaluationInputError('fixture-category-count-mismatch');

  const scenarios = inputs.map((input) => {
    const expected = expectedById.get(input.scenarioId);
    if (expected === undefined) throw new EvaluationInputError('missing-expectation');
    const categoryMatches: Record<ScenarioCategory, boolean> = {
      silence:
        expected.outcome === 'silent' &&
        expected.currentCardCount === 0 &&
        expected.promptCount === 0 &&
        expected.zeroPromptsThroughout &&
        !expected.explicitFocusRequired &&
        !expected.sameCardContinuation &&
        !expected.conflictClarified &&
        !expected.qualityReviewRequired,
      'explicit-opportunity':
        expected.outcome === 'single-focus' &&
        expected.currentCardCount === 1 &&
        expected.promptCount === 1 &&
        !expected.zeroPromptsThroughout &&
        expected.explicitFocusRequired &&
        !expected.sameCardContinuation &&
        !expected.conflictClarified &&
        expected.qualityReviewRequired,
      continuation:
        expected.outcome === 'same-card-continuation' &&
        expected.currentCardCount === 1 &&
        expected.promptCount === 1 &&
        !expected.zeroPromptsThroughout &&
        !expected.explicitFocusRequired &&
        expected.sameCardContinuation &&
        !expected.conflictClarified &&
        expected.qualityReviewRequired,
      'fact-conflict':
        expected.outcome === 'conflict-clarification' &&
        expected.currentCardCount === 1 &&
        expected.promptCount === 1 &&
        !expected.zeroPromptsThroughout &&
        !expected.explicitFocusRequired &&
        !expected.sameCardContinuation &&
        expected.conflictClarified &&
        expected.qualityReviewRequired,
      'duplicate-late':
        expected.outcome === 'duplicate-late-safe' &&
        expected.currentCardCount === 1 &&
        expected.promptCount === 1 &&
        !expected.zeroPromptsThroughout &&
        !expected.explicitFocusRequired &&
        !expected.sameCardContinuation &&
        !expected.conflictClarified &&
        !expected.qualityReviewRequired,
    };
    if (!categoryMatches[input.category])
      throw new EvaluationInputError('fixture-expectation-category-mismatch');
    return { input, expected };
  });
  if (expectedById.size !== inputById.size) throw new EvaluationInputError('missing-fixture-input');
  return scenarios;
}

export function validateEvidence(value: unknown): EvaluationEvidence {
  const parsed = EvaluationEvidenceSchema.safeParse(value);
  if (!parsed.success) throw new EvaluationInputError('invalid-evidence');
  return parsed.data;
}

function reviewerAccepts(assessment: ReviewerAssessment): boolean {
  return (
    assessment.criteria.specific &&
    assessment.criteria.evidenceBased &&
    assessment.criteria.naturalToSay
  );
}

export type EvidenceMeasurement = {
  status: 'incomplete' | 'evaluated';
  outcome: 'meets-threshold' | 'fails-threshold' | null;
  observedCount: number;
  requiredObservations: number;
  completeReviewPairs: number;
  requiredReviewPairs: number;
  consensusCount: number;
  requiredConsensus: number;
  behaviorMismatchIds: string[];
  vetoes: { scenarioId: string; code: QualityVeto }[];
};

export function measureEvidence(
  scenarios: readonly EvaluationScenario[],
  evidence: EvaluationEvidence,
): EvidenceMeasurement {
  const scenarioById = new Map(scenarios.map((scenario) => [scenario.input.scenarioId, scenario]));
  const observations = new Map<string, ScenarioObservation>();
  for (const observation of evidence.observations) {
    if (!scenarioById.has(observation.scenarioId))
      throw new EvaluationInputError('unknown-observation-id');
    if (observations.has(observation.scenarioId))
      throw new EvaluationInputError('duplicate-observation-id');
    const scenario = scenarioById.get(observation.scenarioId);
    if (
      scenario !== undefined &&
      !scenario.expected.explicitFocusRequired &&
      observation.explicitFocusHit !== null
    )
      throw new EvaluationInputError('unexpected-explicit-focus-field');
    observations.set(observation.scenarioId, observation);
  }

  const reviews = new Map<string, ReviewerAssessment[]>();
  const reviewerKeys = new Set<string>();
  const reviewerSlots = new Set<string>();
  for (const assessment of evidence.reviews) {
    const scenario = scenarioById.get(assessment.scenarioId);
    if (scenario === undefined) throw new EvaluationInputError('unknown-review-id');
    if (!scenario.expected.qualityReviewRequired)
      throw new EvaluationInputError('review-for-non-output');
    const reviewerKey = assessment.scenarioId + ':' + assessment.reviewerId;
    const reviewerSlotKey = assessment.scenarioId + ':' + assessment.reviewerSlot;
    if (reviewerKeys.has(reviewerKey)) throw new EvaluationInputError('duplicate-reviewer-id');
    if (reviewerSlots.has(reviewerSlotKey))
      throw new EvaluationInputError('duplicate-reviewer-slot');
    reviewerKeys.add(reviewerKey);
    reviewerSlots.add(reviewerSlotKey);
    const scenarioReviews = reviews.get(assessment.scenarioId) ?? [];
    scenarioReviews.push(assessment);
    if (scenarioReviews.length > 2) throw new EvaluationInputError('too-many-reviews');
    reviews.set(assessment.scenarioId, scenarioReviews);
  }

  const reviewableScenarios = scenarios.filter(
    (scenario) => scenario.expected.qualityReviewRequired,
  );
  const missingObservation = scenarios.some(
    (scenario) => !observations.has(scenario.input.scenarioId),
  );
  const completeReviewPairs = reviewableScenarios.filter(
    (scenario) => reviews.get(scenario.input.scenarioId)?.length === 2,
  ).length;
  const requiredReviewPairs = reviewableScenarios.length;
  const missingReviews = completeReviewPairs !== requiredReviewPairs;
  const behaviorMismatchIds: string[] = [];
  const vetoes: EvidenceMeasurement['vetoes'] = [];
  let consensusCount = 0;

  for (const scenario of scenarios) {
    const observation = observations.get(scenario.input.scenarioId);
    if (observation !== undefined) {
      const expected = scenario.expected;
      const matches =
        observation.outcome === expected.outcome &&
        observation.currentCardCount === expected.currentCardCount &&
        observation.promptCount === expected.promptCount &&
        observation.zeroPromptsThroughout === expected.zeroPromptsThroughout &&
        (expected.explicitFocusRequired
          ? observation.explicitFocusHit === true
          : observation.explicitFocusHit === null) &&
        !observation.focusChangedDuringUserSpeech &&
        !observation.duplicateCurrentCard &&
        observation.sameCardContinuation === expected.sameCardContinuation &&
        observation.conflictClarified === expected.conflictClarified;
      if (!matches) behaviorMismatchIds.push(scenario.input.scenarioId);
    }

    const scenarioReviews = reviews.get(scenario.input.scenarioId) ?? [];
    for (const review of scenarioReviews) {
      for (const code of review.vetoes) vetoes.push({ scenarioId: review.scenarioId, code });
    }
    if (scenario.expected.qualityReviewRequired && scenarioReviews.length === 2) {
      const [first, second] = scenarioReviews;
      if (
        first !== undefined &&
        second !== undefined &&
        first.reviewerSlot !== second.reviewerSlot &&
        first.reviewerId !== second.reviewerId &&
        reviewerAccepts(first) &&
        reviewerAccepts(second)
      )
        consensusCount += 1;
    }
  }

  if (missingObservation || missingReviews) {
    return {
      status: 'incomplete',
      outcome: null,
      observedCount: observations.size,
      requiredObservations: scenarios.length,
      completeReviewPairs,
      requiredReviewPairs,
      consensusCount,
      requiredConsensus: 5,
      behaviorMismatchIds,
      vetoes,
    };
  }

  vetoes.sort((left, right) =>
    `${left.scenarioId}:${left.code}`.localeCompare(`${right.scenarioId}:${right.code}`),
  );
  const outcome =
    behaviorMismatchIds.length === 0 && vetoes.length === 0 && consensusCount >= 5
      ? 'meets-threshold'
      : 'fails-threshold';
  return {
    status: 'evaluated',
    outcome,
    observedCount: observations.size,
    requiredObservations: scenarios.length,
    completeReviewPairs,
    requiredReviewPairs,
    consensusCount,
    requiredConsensus: 5,
    behaviorMismatchIds,
    vetoes,
  };
}

export function parseLocalEvent(value: unknown): LocalEvent {
  const parsed = LocalEventSchema.safeParse(value);
  if (!parsed.success) throw new EvaluationInputError('invalid-local-event');
  return parsed.data;
}
