import {
  EVALUATION_FORMAT_VERSION,
  FIXTURE_VERSION,
  measureEvidence,
  validateEvidence,
  validateFixtureSet,
  type EvaluationEvidence,
  type EvidenceMeasurement,
  type FixtureExpectation,
  type FixtureInput,
  type ReviewerAssessment,
  type ScenarioObservation,
} from './model.js';
import { fixtureExpectations } from './fixtures/expected.js';
import { fixtureInputs } from './fixtures/inputs.js';

type ActualField = { status: 'not-run' } | ({ status: 'observed' } & ScenarioObservation);
type ReviewField = {
  status: 'not-required' | 'not-entered' | 'incomplete' | 'recorded';
  records: ReviewerAssessment[];
};

export type EvaluationReport = {
  evaluationFormatVersion: typeof EVALUATION_FORMAT_VERSION;
  fixtureVersion: typeof FIXTURE_VERSION;
  evidence: {
    runId: string;
    runnerId: string;
    observedAt: string;
  } | null;
  scenarios: {
    scenarioId: string;
    category: FixtureInput['category'];
    input: { events: FixtureInput['events'] };
    expected: FixtureExpectation;
    actual: ActualField;
    reviews: ReviewField;
  }[];
  measurement: EvidenceMeasurement | { status: 'not-run'; outcome: null };
};

function sortedReviews(records: readonly ReviewerAssessment[]): ReviewerAssessment[] {
  return [...records].sort((left, right) => left.reviewerId.localeCompare(right.reviewerId));
}

export function buildReport(evidenceValue?: unknown): EvaluationReport {
  const scenarios = validateFixtureSet(fixtureInputs, fixtureExpectations);
  let evidence: EvaluationEvidence | undefined;
  let measurement: EvaluationReport['measurement'] = { status: 'not-run', outcome: null };
  if (evidenceValue !== undefined) {
    evidence = validateEvidence(evidenceValue);
    measurement = measureEvidence(scenarios, evidence);
  }

  const observations = new Map(evidence?.observations.map((item) => [item.scenarioId, item]) ?? []);
  const reviews = new Map<string, ReviewerAssessment[]>();
  for (const review of evidence?.reviews ?? []) {
    const list = reviews.get(review.scenarioId) ?? [];
    list.push(review);
    reviews.set(review.scenarioId, list);
  }

  return {
    evaluationFormatVersion: EVALUATION_FORMAT_VERSION,
    fixtureVersion: FIXTURE_VERSION,
    evidence:
      evidence === undefined
        ? null
        : {
            runId: evidence.runId,
            runnerId: evidence.runnerId,
            observedAt: evidence.observedAt,
          },
    scenarios: scenarios.map(({ input, expected }) => {
      const observation = observations.get(input.scenarioId);
      const reviewRecords = sortedReviews(reviews.get(input.scenarioId) ?? []);
      const reviewStatus: ReviewField['status'] = !expected.qualityReviewRequired
        ? 'not-required'
        : reviewRecords.length === 0
          ? 'not-entered'
          : reviewRecords.length === 2
            ? 'recorded'
            : 'incomplete';
      return {
        scenarioId: input.scenarioId,
        category: input.category,
        input: { events: input.events },
        expected,
        actual:
          observation === undefined
            ? { status: 'not-run' }
            : { status: 'observed', ...observation },
        reviews: { status: reviewStatus, records: reviewRecords },
      };
    }),
    measurement,
  };
}
