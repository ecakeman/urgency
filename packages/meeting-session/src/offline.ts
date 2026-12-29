import { LocalEventSchema, type LocalEvent, type RendererState } from '@urgency/contracts';
import { z } from 'zod';
import { createMeetingSession } from './session.js';

export const OFFLINE_INPUT_FIXTURE_VERSION = 'offline-a4-v1' as const;

const FixtureSchema = z
  .object({
    fixtureVersion: z.string().min(1),
    scenarioId: z.string().min(1),
    events: z.array(z.unknown()).min(1),
  })
  .passthrough();

export type OfflineInputFixture = {
  readonly fixtureVersion: typeof OFFLINE_INPUT_FIXTURE_VERSION;
  readonly scenarioId: string;
  readonly events: readonly LocalEvent[];
};

export function parseOfflineInputFixtures(value: unknown): OfflineInputFixture[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('fixture input must be a non-empty array');
  }
  const ids = new Set<string>();
  return value.map((candidate) => {
    const parsed = FixtureSchema.safeParse(candidate);
    if (!parsed.success) throw new Error('fixture input has an invalid shape');
    if (parsed.data.fixtureVersion !== OFFLINE_INPUT_FIXTURE_VERSION) {
      throw new Error('unsupported fixture version');
    }
    if (ids.has(parsed.data.scenarioId)) throw new Error('fixture scenario IDs must be unique');
    ids.add(parsed.data.scenarioId);
    const events = parsed.data.events.map((event) => {
      const parsedEvent = LocalEventSchema.safeParse(event);
      if (!parsedEvent.success) throw new Error('fixture contains an invalid contract event');
      return parsedEvent.data;
    });
    return {
      fixtureVersion: OFFLINE_INPUT_FIXTURE_VERSION,
      scenarioId: parsed.data.scenarioId,
      events,
    };
  });
}

function stateSummary(state: Readonly<RendererState> | null) {
  if (state === null) return null;
  const card =
    state.view.kind === 'response' || state.view.kind === 'continuation'
      ? state.view.card
      : state.view.kind === 'error'
        ? state.view.lastCard
        : null;
  return {
    sessionGeneration: state.sessionGeneration,
    sessionStatus: state.status,
    viewKind: state.view.kind,
    currentCardId: card?.cardId ?? null,
    focusGeneration: card?.focusGeneration ?? null,
    continuationCount: card?.continuations.length ?? 0,
    historyCardIds: state.history.map(({ cardId }) => cardId),
  };
}

export async function renderOfflineInputReport(
  fixtures: readonly OfflineInputFixture[],
): Promise<string> {
  const lines: string[] = [];
  for (const fixture of fixtures) {
    const session = createMeetingSession();
    const modelResults: unknown[] = [];
    let requestCount = 0;
    let publishedCardCount = 0;
    let continuationCount = 0;
    session.subscribeResult((result) => {
      for (const trace of result.trace) {
        if (trace.eventType === 'generation.requested' && trace.status === 'applied') {
          requestCount += 1;
        }
        if (trace.eventType === 'generation.result') {
          modelResults.push({
            status: result.status,
            reason: trace.reason ?? null,
            cardChange: result.cardChange,
          });
        }
      }
      if (result.cardChange.kind === 'published') publishedCardCount += 1;
      if (result.cardChange.kind === 'continued') continuationCount += 1;
    });

    const eventRows: unknown[] = [];
    for (const event of fixture.events) {
      const before = stateSummary(session.getRendererState());
      const result = await session.apply(event);
      // Drain the injected deterministic model after each input so the next
      // fixture event observes the same single-writer state as a replay step.
      await session.waitForIdle();
      eventRows.push({
        eventId: event.eventId,
        eventType: event.type,
        status: result.status,
        reason: result.trace.find((entry) => entry.reason !== undefined)?.reason ?? null,
        cardChange: result.cardChange,
        before,
        after: stateSummary(session.getRendererState()),
        trace: result.trace,
      });
    }
    await session.waitForIdle();
    const snapshot = session.getNodeSnapshot();
    const card = snapshot.currentCard;
    lines.push(
      JSON.stringify({
        kind: 'scenario-observed',
        fixtureVersion: fixture.fixtureVersion,
        scenarioId: fixture.scenarioId,
        evaluationStatus: 'not-run',
        inputEventCount: fixture.events.length,
        requestCount,
        mainPromptCount: publishedCardCount,
        publishedCardCount,
        continuationCount,
        events: eventRows,
        modelResults,
        currentCard: card
          ? {
              cardId: card.cardId,
              focusGeneration: card.focusGeneration,
              focus: card.focus,
              naturalSupplement: card.naturalSupplement,
              speakableExpression: card.speakableExpression,
              sources: card.sources.map(({ sourceId, sourceKind }) => ({ sourceId, sourceKind })),
              continuations: card.continuations,
            }
          : null,
        history: snapshot.history.map(({ cardId, focus, status }) => ({ cardId, focus, status })),
        summary: snapshot.summary
          ? {
              sourceCount: snapshot.stableFinals.length,
              topicCount: snapshot.summary.topics.length,
              discussionPointCount: snapshot.summary.discussionPoints.length,
              decisionCount: snapshot.summary.decisions.length,
              actionItemCount: snapshot.summary.actionItems.length,
              unresolvedQuestionCount: snapshot.summary.unresolvedQuestions.length,
            }
          : null,
      }),
    );
  }
  return lines.join('\n');
}
