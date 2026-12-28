import { RendererStateSchema, type ModelRequest, type RendererState } from '@urgency/contracts';
import { createReplayProcessor, type ReplayTraceEntry } from './index.js';
import { expectedSteps, type ExpectedStep, type ExpectedTrace } from './fixtures/expected.js';
import {
  scenarioInputs,
  sourceForFinal,
  type DecisionFixture,
  type ReplayScenarioId,
} from './fixtures/inputs.js';

type ProjectionSummary = {
  sessionGeneration: number;
  sessionStatus: RendererState['status'];
  viewKind: RendererState['view']['kind'];
  cardId: string | null;
  focusGeneration: number | null;
  continuationCount: number;
};

type SafeTrace = ExpectedTrace & { sequence: number };

const tokenPattern = /^[A-Za-z0-9_.:-]{1,96}$/u;
const processLike = (globalThis as typeof globalThis & { process?: { exitCode?: number } }).process;
let failureCount = 0;

function line(value: unknown): void {
  console.log(JSON.stringify(value));
}

function fail(scenarioId: ReplayScenarioId, step: number | null, code: string): void {
  failureCount += 1;
  line({ kind: 'failure', scenario: scenarioId, step, code });
}

function token(value: string, scenarioId: ReplayScenarioId, step: number, field: string): string {
  if (!tokenPattern.test(value)) {
    fail(scenarioId, step, `unsafe-trace-${field}`);
    return 'redacted';
  }
  return value;
}

function currentCard(state: RendererState | null) {
  if (state === null) return null;
  if (state.view.kind === 'response' || state.view.kind === 'continuation') return state.view.card;
  if (state.view.kind === 'error') return state.view.lastCard;
  return null;
}

function summarize(state: RendererState | null): ProjectionSummary | null {
  if (state === null) return null;
  const card = currentCard(state);
  return {
    sessionGeneration: state.sessionGeneration,
    sessionStatus: state.status,
    viewKind: state.view.kind,
    cardId: card?.cardId ?? null,
    focusGeneration: card?.focusGeneration ?? null,
    continuationCount: card?.continuations.length ?? 0,
  };
}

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

function summarizeTrace(
  trace: readonly ReplayTraceEntry[],
  scenarioId: ReplayScenarioId,
  stepNumber: number,
  priorSequence: number,
): { entries: SafeTrace[]; lastSequence: number } {
  let lastSequence = priorSequence;
  const entries = trace.map((entry): SafeTrace => {
    if (!Number.isSafeInteger(entry.sequence) || entry.sequence <= lastSequence) {
      fail(scenarioId, stepNumber, 'trace-sequence-not-monotonic');
    }
    lastSequence = entry.sequence;
    const safe: SafeTrace = {
      sequence: entry.sequence,
      eventId: token(entry.eventId, scenarioId, stepNumber, 'eventId'),
      eventType: token(entry.eventType, scenarioId, stepNumber, 'eventType'),
      status: entry.status,
      sessionGeneration: entry.sessionGeneration ?? 0,
    };
    if (entry.reason !== undefined)
      safe.reason = token(entry.reason, scenarioId, stepNumber, 'reason');
    if (entry.requestId !== undefined)
      safe.requestId = token(entry.requestId, scenarioId, stepNumber, 'requestId');
    if (entry.cardId !== undefined)
      safe.cardId = token(entry.cardId, scenarioId, stepNumber, 'cardId');
    if (entry.focusGeneration !== undefined) safe.focusGeneration = entry.focusGeneration;
    return safe;
  });
  return { entries, lastSequence };
}

function matchesTrace(expected: readonly ExpectedTrace[], actual: readonly SafeTrace[]): boolean {
  return (
    expected.length === actual.length &&
    expected.every((item, index) => {
      const entry = actual[index];
      return (
        entry !== undefined &&
        item.eventId === entry.eventId &&
        item.eventType === entry.eventType &&
        item.status === entry.status &&
        item.sessionGeneration === entry.sessionGeneration &&
        item.reason === entry.reason &&
        item.requestId === entry.requestId &&
        item.cardId === entry.cardId &&
        item.focusGeneration === entry.focusGeneration
      );
    })
  );
}

function matchesProjection(
  expected: ExpectedStep['projection'],
  actual: ProjectionSummary | null,
): boolean {
  return (
    actual !== null &&
    expected.sessionGeneration === actual.sessionGeneration &&
    expected.sessionStatus === actual.sessionStatus &&
    expected.viewKind === actual.viewKind &&
    expected.cardId === actual.cardId &&
    expected.focusGeneration === actual.focusGeneration &&
    expected.continuationCount === actual.continuationCount
  );
}

function matchesCardChange(
  expected: ExpectedStep['cardChange'],
  actual: ExpectedStep['cardChange'],
): boolean {
  return stableStringify(expected) === stableStringify(actual);
}

function runScenario(scenarioId: ReplayScenarioId): boolean {
  const initialFailures = failureCount;
  const input = scenarioInputs[scenarioId];
  const expected = expectedSteps[scenarioId];
  let decisionIndex = 0;
  let decisionMismatch = false;
  const issuedRequests = new Map<string, ModelRequest>();
  let priorProjection: RendererState | null = null;
  let lastSequence = 0;

  const processor = createReplayProcessor({
    bindFinalSource: sourceForFinal,
    decideOpportunity(context) {
      const fixture = input.decisions[decisionIndex];
      decisionIndex += 1;
      if (fixture === undefined || fixture.trigger !== context.trigger) {
        decisionMismatch = true;
        return { kind: 'none' };
      }
      if (fixture.kind === 'none') return { kind: 'none' };
      return { kind: 'request', request: fixture.request, requestEventId: fixture.requestEventId };
    },
  });

  line({ kind: 'scenario-start', scenario: scenarioId, inputs: input.events.length });
  for (const [index, event] of input.events.entries()) {
    const stepNumber = index + 1;
    const expectedStep = expected[index];
    const replayInput = structuredClone(event);
    if (replayInput.type === 'generation.result') {
      const request = issuedRequests.get(replayInput.result.request.requestId);
      if (request !== undefined) {
        if (stableStringify(replayInput.result.request) !== stableStringify(request)) {
          fail(scenarioId, index + 1, 'result-request-mismatch');
        }
        replayInput.result.request = structuredClone(request);
      }
    }
    let replayStep;
    try {
      replayStep = processor.apply(replayInput);
    } catch {
      fail(scenarioId, stepNumber, 'processor-threw');
      break;
    }

    const parsed =
      replayStep.projection === null ? null : RendererStateSchema.safeParse(replayStep.projection);
    if (parsed !== null && !parsed.success) {
      fail(scenarioId, stepNumber, 'invalid-renderer-projection');
      break;
    }
    const projection = parsed === null ? null : parsed.data;
    if (replayStep.request !== undefined) {
      const expectedRequest = input.decisions.find(
        (decision): decision is Extract<DecisionFixture, { kind: 'request' }> =>
          decision.kind === 'request' &&
          decision.request.requestId === replayStep.request?.requestId,
      );
      if (
        expectedRequest === undefined ||
        stableStringify(expectedRequest.request) !== stableStringify(replayStep.request)
      ) {
        fail(scenarioId, stepNumber, 'issued-request-mismatch');
      }
      issuedRequests.set(replayStep.request.requestId, replayStep.request);
    }
    const before = summarize(priorProjection);
    const after = summarize(projection);
    const beforeCard = currentCard(priorProjection);
    const afterCard = currentCard(projection);
    const cardProjectionUnchanged = stableStringify(beforeCard) === stableStringify(afterCard);
    const cardChange = replayStep.cardChange;
    const traceResult = summarizeTrace(replayStep.trace, scenarioId, stepNumber, lastSequence);
    lastSequence = traceResult.lastSequence;

    if (expectedStep === undefined) {
      fail(scenarioId, stepNumber, 'unexpected-step');
    } else {
      if (expectedStep.eventId !== event.eventId) fail(scenarioId, stepNumber, 'event-id-mismatch');
      if (expectedStep.status !== replayStep.status)
        fail(scenarioId, stepNumber, 'step-status-mismatch');
      if (!matchesCardChange(expectedStep.cardChange, cardChange))
        fail(scenarioId, stepNumber, 'card-change-mismatch');
      if (!matchesTrace(expectedStep.trace, traceResult.entries))
        fail(scenarioId, stepNumber, 'trace-mismatch');
      if (!matchesProjection(expectedStep.projection, after))
        fail(scenarioId, stepNumber, 'projection-mismatch');
      if (expectedStep.cardProjectionUnchanged !== cardProjectionUnchanged) {
        fail(scenarioId, stepNumber, 'card-projection-change-mismatch');
      }
    }

    line({
      kind: 'step',
      scenario: scenarioId,
      step: stepNumber,
      eventId: event.eventId,
      eventType: event.type,
      status: replayStep.status,
      before,
      after,
      cardChange,
      cardProjectionUnchanged,
      trace: traceResult.entries,
    });
    priorProjection = projection;
  }

  if (expected.length !== input.events.length) fail(scenarioId, null, 'fixture-length-mismatch');
  if (decisionMismatch || decisionIndex !== input.decisions.length) {
    fail(scenarioId, null, 'decision-script-mismatch');
  }
  const passed = failureCount === initialFailures;
  line({ kind: 'scenario-result', scenario: scenarioId, result: passed ? 'pass' : 'fail' });
  return passed;
}

function main(): void {
  for (const scenarioId of Object.keys(scenarioInputs) as ReplayScenarioId[])
    runScenario(scenarioId);
  line({
    kind: 'summary',
    result: failureCount === 0 ? 'pass' : 'fail',
    scenarios: Object.keys(scenarioInputs).length,
  });
  if (failureCount > 0 && processLike !== undefined) processLike.exitCode = 1;
}

main();
