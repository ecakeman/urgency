import { describe, expect, it } from 'vitest';
import {
  EVALUATION_FORMAT_VERSION,
  FIXTURE_VERSION,
  EvaluationInputError,
  buildReport,
  evaluationScenarios,
  fixtureExpectations,
  fixtureInputs,
  measureEvidence,
  validateEvidence,
  validateFixtureSet,
  type EvaluationEvidence,
  type ReviewerAssessment,
  type ScenarioObservation,
} from '../src/index.js';

function observations(): ScenarioObservation[] {
  return [
    {
      scenarioId: 'silence-01',
      outcome: 'silent',
      currentCardCount: 0,
      promptCount: 0,
      zeroPromptsThroughout: true,
      explicitFocusHit: null,
      focusChangedDuringUserSpeech: false,
      duplicateCurrentCard: false,
      sameCardContinuation: false,
      conflictClarified: false,
    },
    {
      scenarioId: 'silence-02',
      outcome: 'silent',
      currentCardCount: 0,
      promptCount: 0,
      zeroPromptsThroughout: true,
      explicitFocusHit: null,
      focusChangedDuringUserSpeech: false,
      duplicateCurrentCard: false,
      sameCardContinuation: false,
      conflictClarified: false,
    },
    {
      scenarioId: 'silence-03',
      outcome: 'silent',
      currentCardCount: 0,
      promptCount: 0,
      zeroPromptsThroughout: true,
      explicitFocusHit: null,
      focusChangedDuringUserSpeech: false,
      duplicateCurrentCard: false,
      sameCardContinuation: false,
      conflictClarified: false,
    },
    {
      scenarioId: 'explicit-01',
      outcome: 'single-focus',
      currentCardCount: 1,
      promptCount: 1,
      zeroPromptsThroughout: false,
      explicitFocusHit: true,
      focusChangedDuringUserSpeech: false,
      duplicateCurrentCard: false,
      sameCardContinuation: false,
      conflictClarified: false,
    },
    {
      scenarioId: 'explicit-02',
      outcome: 'single-focus',
      currentCardCount: 1,
      promptCount: 1,
      zeroPromptsThroughout: false,
      explicitFocusHit: true,
      focusChangedDuringUserSpeech: false,
      duplicateCurrentCard: false,
      sameCardContinuation: false,
      conflictClarified: false,
    },
    {
      scenarioId: 'explicit-03',
      outcome: 'single-focus',
      currentCardCount: 1,
      promptCount: 1,
      zeroPromptsThroughout: false,
      explicitFocusHit: true,
      focusChangedDuringUserSpeech: false,
      duplicateCurrentCard: false,
      sameCardContinuation: false,
      conflictClarified: false,
    },
    {
      scenarioId: 'continuation-01',
      outcome: 'same-card-continuation',
      currentCardCount: 1,
      promptCount: 1,
      zeroPromptsThroughout: false,
      explicitFocusHit: null,
      focusChangedDuringUserSpeech: false,
      duplicateCurrentCard: false,
      sameCardContinuation: true,
      conflictClarified: false,
    },
    {
      scenarioId: 'continuation-02',
      outcome: 'same-card-continuation',
      currentCardCount: 1,
      promptCount: 1,
      zeroPromptsThroughout: false,
      explicitFocusHit: null,
      focusChangedDuringUserSpeech: false,
      duplicateCurrentCard: false,
      sameCardContinuation: true,
      conflictClarified: false,
    },
    {
      scenarioId: 'conflict-01',
      outcome: 'conflict-clarification',
      currentCardCount: 1,
      promptCount: 1,
      zeroPromptsThroughout: false,
      explicitFocusHit: null,
      focusChangedDuringUserSpeech: false,
      duplicateCurrentCard: false,
      sameCardContinuation: false,
      conflictClarified: true,
    },
    {
      scenarioId: 'duplicate-late-01',
      outcome: 'duplicate-late-safe',
      currentCardCount: 1,
      promptCount: 1,
      zeroPromptsThroughout: false,
      explicitFocusHit: null,
      focusChangedDuringUserSpeech: false,
      duplicateCurrentCard: false,
      sameCardContinuation: false,
      conflictClarified: false,
    },
  ];
}

function reviews(rejectScenarioId?: string): ReviewerAssessment[] {
  return evaluationScenarios
    .filter(({ expected }) => expected.qualityReviewRequired)
    .flatMap(({ input }) =>
      [
        ['A', 'reviewer-a'],
        ['B', 'reviewer-b'],
      ].map(([reviewerSlot, reviewerId]) => ({
        scenarioId: input.scenarioId,
        reviewerSlot: reviewerSlot as 'A' | 'B',
        reviewerId,
        criteria: {
          specific: input.scenarioId !== rejectScenarioId,
          evidenceBased: true,
          naturalToSay: true,
        },
        vetoes: [],
      })),
    );
}

function evidence(
  overrides: Partial<Pick<EvaluationEvidence, 'observations' | 'reviews'>> = {},
): EvaluationEvidence {
  return {
    evaluationFormatVersion: EVALUATION_FORMAT_VERSION,
    fixtureVersion: FIXTURE_VERSION,
    source: 'external-runner',
    runId: 'test-evidence-run',
    runnerId: 'test-runner',
    observedAt: '2026-01-01T00:10:00.000Z',
    observations: observations(),
    reviews: reviews('explicit-01'),
    ...overrides,
  };
}

describe('@urgency/meeting-evaluation', () => {
  it('loads exactly ten A1 v1 LocalEvent fixtures with the product category counts', () => {
    expect(evaluationScenarios).toHaveLength(10);
    expect(evaluationScenarios.filter(({ input }) => input.category === 'silence')).toHaveLength(3);
    expect(
      evaluationScenarios.filter(({ input }) => input.category === 'explicit-opportunity'),
    ).toHaveLength(3);
    expect(
      evaluationScenarios.filter(({ input }) => input.category === 'continuation'),
    ).toHaveLength(2);
    expect(
      evaluationScenarios.filter(({ input }) => input.category === 'fact-conflict'),
    ).toHaveLength(1);
    expect(
      evaluationScenarios.filter(({ input }) => input.category === 'duplicate-late'),
    ).toHaveLength(1);
    expect(evaluationScenarios.every(({ input }) => input.events.length > 0)).toBe(true);
    expect(
      evaluationScenarios.find(({ input }) => input.scenarioId === 'duplicate-late-01')?.input
        .events,
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ eventId: 'duplicate-late-01-final-v1' })]),
    );
  });

  it('does not derive actual results or a quality outcome from fixed expectations', () => {
    const report = buildReport();
    expect(report.measurement).toEqual({ status: 'not-run', outcome: null });
    expect(report.scenarios.every(({ actual }) => actual.status === 'not-run')).toBe(true);
    expect(
      report.scenarios.filter(({ reviews: row }) => row.status === 'not-required'),
    ).toHaveLength(4);
    expect(JSON.stringify(report)).not.toContain('meets-threshold');
  });

  it('rejects a missing fixture and duplicate fixture IDs', () => {
    expect(() => validateFixtureSet(fixtureInputs.slice(1), fixtureExpectations)).toThrowError(
      new EvaluationInputError('fixture-count-mismatch'),
    );
    const duplicate = structuredClone(fixtureInputs);
    const second = duplicate[1];
    if (second !== undefined) second.scenarioId = duplicate[0]?.scenarioId ?? second.scenarioId;
    expect(() => validateFixtureSet(duplicate, fixtureExpectations)).toThrowError(
      new EvaluationInputError('duplicate-fixture-id'),
    );
  });

  it('rejects an expectation whose outcome does not match its required category', () => {
    const mismatched = structuredClone(fixtureExpectations);
    const first = mismatched[0];
    if (first !== undefined) first.outcome = 'single-focus';
    expect(() => validateFixtureSet(fixtureInputs, mismatched)).toThrowError(
      new EvaluationInputError('fixture-expectation-category-mismatch'),
    );
  });

  it('rejects unknown A1 event versions and unrecognized event fields', () => {
    const unknownVersion = structuredClone(fixtureInputs);
    const firstEvent = unknownVersion[0]?.events[1] as { formatVersion: number } | undefined;
    if (firstEvent !== undefined) firstEvent.formatVersion = 2;
    expect(() => validateFixtureSet(unknownVersion, fixtureExpectations)).toThrowError(
      new EvaluationInputError('invalid-fixture-input'),
    );

    const unknownField = structuredClone(fixtureInputs);
    const fieldEvent = unknownField[0]?.events[1] as Record<string, unknown> | undefined;
    if (fieldEvent !== undefined) fieldEvent.extra = 'not in A1';
    expect(() => validateFixtureSet(unknownField, fixtureExpectations)).toThrowError(
      new EvaluationInputError('invalid-fixture-input'),
    );
  });

  it('rejects evidence that omits the independent focus or silence fields', () => {
    const missingField = structuredClone(evidence());
    const explicitObservation = missingField.observations.find(
      ({ scenarioId }) => scenarioId === 'explicit-01',
    ) as Record<string, unknown> | undefined;
    if (explicitObservation !== undefined) delete explicitObservation.explicitFocusHit;
    expect(() => validateEvidence(missingField)).toThrowError(
      new EvaluationInputError('invalid-evidence'),
    );

    const missingSilenceField = structuredClone(evidence());
    const silenceObservation = missingSilenceField.observations.find(
      ({ scenarioId }) => scenarioId === 'silence-01',
    ) as Record<string, unknown> | undefined;
    if (silenceObservation !== undefined) delete silenceObservation.zeroPromptsThroughout;
    expect(() => validateEvidence(missingSilenceField)).toThrowError(
      new EvaluationInputError('invalid-evidence'),
    );
  });

  it('keeps A1 schema validation separate from cross-event duplicate semantics', () => {
    const duplicateInput = evaluationScenarios.find(
      ({ input }) => input.scenarioId === 'duplicate-late-01',
    );
    expect(duplicateInput).toBeDefined();
    expect(
      duplicateInput?.input.events.filter(
        ({ eventId }) => eventId === 'duplicate-late-01-final-v1',
      ),
    ).toHaveLength(3);
  });

  it('keeps incomplete actual observations or double reviews from being counted', () => {
    const incomplete = evidence({
      observations: observations().slice(0, 9),
      reviews: reviews().filter(
        ({ scenarioId, reviewerId }) =>
          !(scenarioId === 'explicit-01' && reviewerId === 'reviewer-b'),
      ),
    });
    const result = measureEvidence(evaluationScenarios, incomplete);
    expect(result.status).toBe('incomplete');
    expect(result.outcome).toBeNull();
    expect(result.observedCount).toBe(9);
    expect(result.completeReviewPairs).toBe(5);
  });

  it('accepts a complete injected measurement only when five of six output pairs agree', () => {
    const result = measureEvidence(evaluationScenarios, evidence());
    expect(result.status).toBe('evaluated');
    expect(result.outcome).toBe('meets-threshold');
    expect(result.consensusCount).toBe(5);
    expect(result.requiredConsensus).toBe(5);
  });

  it('fails complete evidence on actual behavior mismatch or a single reviewer veto', () => {
    const actual = observations();
    const first = actual[0];
    if (first !== undefined) {
      first.outcome = 'single-focus';
      first.currentCardCount = 1;
    }
    const reviewRows = reviews();
    const firstReview = reviewRows.find(({ scenarioId }) => scenarioId === 'explicit-01');
    firstReview?.vetoes.push('fabricated-fact');
    const result = measureEvidence(
      evaluationScenarios,
      evidence({ observations: actual, reviews: reviewRows }),
    );
    expect(result.status).toBe('evaluated');
    expect(result.outcome).toBe('fails-threshold');
    expect(result.behaviorMismatchIds).toContain('silence-01');
    expect(result.vetoes).toEqual([{ scenarioId: 'explicit-01', code: 'fabricated-fact' }]);
  });

  it('uses explicitFocusHit only for the three explicit-opportunity rows', () => {
    const result = measureEvidence(evaluationScenarios, evidence());
    expect(result.status).toBe('evaluated');
    expect(result.outcome).toBe('meets-threshold');

    const nonExplicitField = structuredClone(evidence());
    const continuation = nonExplicitField.observations.find(
      ({ scenarioId }) => scenarioId === 'continuation-01',
    );
    if (continuation !== undefined) continuation.explicitFocusHit = false;
    expect(() => measureEvidence(evaluationScenarios, nonExplicitField)).toThrowError(
      new EvaluationInputError('unexpected-explicit-focus-field'),
    );

    const explicitMiss = structuredClone(evidence());
    const explicit = explicitMiss.observations.find(
      ({ scenarioId }) => scenarioId === 'explicit-01',
    );
    if (explicit !== undefined) explicit.explicitFocusHit = false;
    const failed = measureEvidence(evaluationScenarios, explicitMiss);
    expect(failed.outcome).toBe('fails-threshold');
    expect(failed.behaviorMismatchIds).toContain('explicit-01');
  });

  it('requires independent explicit-hit and full-silence observations beyond card counts', () => {
    const actual = observations();
    const explicit = actual.find(({ scenarioId }) => scenarioId === 'explicit-01');
    const silent = actual.find(({ scenarioId }) => scenarioId === 'silence-01');
    if (explicit !== undefined) explicit.explicitFocusHit = false;
    if (silent !== undefined) {
      silent.promptCount = 1;
      silent.zeroPromptsThroughout = false;
    }
    const result = measureEvidence(
      evaluationScenarios,
      evidence({ observations: actual, reviews: reviews() }),
    );
    expect(result.status).toBe('evaluated');
    expect(result.outcome).toBe('fails-threshold');
    expect(result.behaviorMismatchIds).toEqual(
      expect.arrayContaining(['explicit-01', 'silence-01']),
    );
  });

  it('rejects duplicate observation IDs, duplicate reviewer IDs and unknown evidence versions', () => {
    const repeatedObservation = observations();
    const firstObservation = repeatedObservation[0];
    if (firstObservation !== undefined) repeatedObservation.push(structuredClone(firstObservation));
    expect(() =>
      measureEvidence(evaluationScenarios, evidence({ observations: repeatedObservation })),
    ).toThrowError(new EvaluationInputError('duplicate-observation-id'));

    const repeatedReview = reviews();
    const firstReview = repeatedReview[0];
    if (firstReview !== undefined) repeatedReview.push(structuredClone(firstReview));
    expect(() =>
      measureEvidence(evaluationScenarios, evidence({ reviews: repeatedReview })),
    ).toThrowError(new EvaluationInputError('duplicate-reviewer-id'));

    const unknownVersion = { ...evidence(), evaluationFormatVersion: 2 };
    expect(() => validateEvidence(unknownVersion)).toThrowError(
      new EvaluationInputError('invalid-evidence'),
    );
  });

  it('rejects reviews for silent scenarios and a third reviewer for one output', () => {
    const invalidSilentReview: ReviewerAssessment[] = [
      ...reviews(),
      {
        scenarioId: 'silence-01',
        reviewerSlot: 'A',
        reviewerId: 'reviewer-a',
        criteria: { specific: true, evidenceBased: true, naturalToSay: true },
        vetoes: [],
      },
    ];
    expect(() =>
      measureEvidence(evaluationScenarios, evidence({ reviews: invalidSilentReview })),
    ).toThrowError(new EvaluationInputError('review-for-non-output'));

    const thirdReviewer: ReviewerAssessment[] = [
      ...reviews(),
      {
        scenarioId: 'explicit-01',
        reviewerSlot: 'A',
        reviewerId: 'reviewer-c',
        criteria: { specific: true, evidenceBased: true, naturalToSay: true },
        vetoes: [],
      },
    ];
    expect(() =>
      measureEvidence(evaluationScenarios, evidence({ reviews: thirdReviewer })),
    ).toThrowError(new EvaluationInputError('duplicate-reviewer-slot'));
  });

  it('rejects reviewer IDs with surrounding whitespace and repeated reviewer slots', () => {
    const whitespace = reviews();
    const first = whitespace[0];
    if (first !== undefined) first.reviewerId = ' reviewer-a';
    expect(() => validateEvidence(evidence({ reviews: whitespace }))).toThrowError(
      new EvaluationInputError('invalid-evidence'),
    );

    const repeatedSlot = reviews();
    const second = repeatedSlot[1];
    if (second !== undefined) second.reviewerSlot = 'A';
    expect(() =>
      measureEvidence(evaluationScenarios, evidence({ reviews: repeatedSlot })),
    ).toThrowError(new EvaluationInputError('duplicate-reviewer-slot'));
  });

  it('retains external runner evidence metadata in the report', () => {
    const report = buildReport(evidence());
    expect(report.evidence).toEqual({
      runId: 'test-evidence-run',
      runnerId: 'test-runner',
      observedAt: '2026-01-01T00:10:00.000Z',
    });
  });

  it('serializes the same fixture-only report byte-for-byte on repeated runs', () => {
    expect(JSON.stringify(buildReport())).toBe(JSON.stringify(buildReport()));
  });
});
