import { describe, expect, it } from 'vitest';
import {
  CONTRACT_FORMAT_VERSION,
  RendererStateSchema,
  type LocalEvent,
  type ModelRequest,
  type ResponseCard,
} from '@urgency/contracts';
import {
  createReplayProcessor,
  type ReplayDecisionContext,
  type ReplayOpportunity,
} from '@urgency/meeting-replay';
import {
  microphoneFinal,
  microphoneDisconnected,
  microphonePartial,
  microphoneSegmentEnded,
  microphoneSpeechStarted,
  routeStatusChanged,
  sessionEnded,
  sessionPaused,
  sessionStarted,
  sourceForFinal,
  sourceIdForFinal,
  systemAudioFinal,
} from './fixtures.js';

const completedAt = '2026-01-05T09:00:10.000Z';

function currentCard(projection: NonNullable<ReturnType<typeof RendererStateSchema.parse>>) {
  if (projection.view.kind === 'response' || projection.view.kind === 'continuation') {
    return projection.view.card;
  }
  if (projection.view.kind === 'error') return projection.view.lastCard;
  return null;
}

function cardFor(
  request: ModelRequest,
  finalEvent: Extract<LocalEvent, { type: 'asr.utterance.final' }>,
): ResponseCard {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sessionId: request.sessionId,
    sessionGeneration: request.sessionGeneration,
    cardId: request.cardId,
    focusGeneration: request.focusGeneration,
    status: 'current',
    focus: 'Confirm the integration test window before setting the release date.',
    naturalSupplement: 'The source says the date depends on integration testing.',
    speakableExpression: 'Can we confirm the integration test window before setting the date?',
    sources: [sourceForFinal(finalEvent)],
    continuations: [],
    createdAt: request.createdAt,
    updatedAt: request.createdAt,
    expiresAt: null,
  };
}

function resultEvent(
  request: ModelRequest,
  outcome: Record<string, unknown>,
  eventId = `result-${request.requestId}`,
): LocalEvent {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sessionId: request.sessionId,
    sessionGeneration: request.sessionGeneration,
    eventId,
    occurredAt: completedAt,
    type: 'generation.result',
    result: {
      formatVersion: CONTRACT_FORMAT_VERSION,
      request,
      outcome,
      completedAt,
    },
  } as LocalEvent;
}

function requestForContext(context: ReplayDecisionContext, serial: number): ModelRequest {
  const finalEvent = context.finals.at(-1);
  if (finalEvent === undefined) throw new Error('Decision fixture needs a stable final');
  const current = currentCard(context.projection);
  const requestKind = context.trigger === 'meeting-final' ? 'newFocus' : 'continuation';
  const focusGeneration =
    requestKind === 'newFocus' ? (current?.focusGeneration ?? 0) + 1 : current?.focusGeneration;
  const cardId = requestKind === 'newFocus' ? `synthetic-card-${focusGeneration}` : current?.cardId;
  if (focusGeneration === undefined || cardId === undefined) {
    throw new Error('Continuation fixture needs a current card');
  }
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sessionId: finalEvent.sessionId,
    sessionGeneration: finalEvent.sessionGeneration,
    cardId,
    focusGeneration,
    requestId: `synthetic-request-${serial}`,
    requestKind,
    sourceIds: context.sources.map((source) => source.sourceId),
    createdAt: context.trigger === 'user-turn-ended' ? completedAt : finalEvent.occurredAt,
  };
}

function makeProcessor(
  choose: (context: ReplayDecisionContext, serial: number) => ReplayOpportunity = () => ({
    kind: 'none',
  }),
) {
  const contexts: ReplayDecisionContext[] = [];
  let serial = 0;
  const processor = createReplayProcessor({
    bindFinalSource: sourceForFinal,
    decideOpportunity: (context) => {
      contexts.push(context);
      serial += 1;
      return choose(context, serial);
    },
  });
  const apply = (input: unknown) => {
    const step = processor.apply(input);
    if (step.projection !== null) {
      expect(RendererStateSchema.safeParse(step.projection).success).toBe(true);
    }
    return step;
  };
  return { processor, contexts, apply };
}

function requestOpportunity(context: ReplayDecisionContext, serial: number): ReplayOpportunity {
  return {
    kind: 'request',
    request: requestForContext(context, serial),
    requestEventId: `synthetic-request-event-${serial}`,
  };
}

function publishInitialCard() {
  const harness = makeProcessor((context, serial) =>
    context.trigger === 'meeting-final' ? requestOpportunity(context, serial) : { kind: 'none' },
  );
  harness.apply(sessionStarted());
  const finalEvent = systemAudioFinal();
  const requested = harness.apply(finalEvent);
  if (requested.request === undefined) throw new Error('Meeting final did not register a request');
  const published = harness.apply(
    resultEvent(requested.request, {
      kind: 'newFocus',
      card: cardFor(requested.request, finalEvent),
    }),
  );
  return { ...harness, finalEvent, request: requested.request, published };
}

describe('meeting replay processor', () => {
  it('ignores older input-route statuses without changing the view or unrelated pending work', () => {
    const harness = makeProcessor(requestOpportunity);
    harness.apply(sessionStarted());
    const requested = harness.apply(systemAudioFinal());
    const request = requested.request;
    expect(request).toBeDefined();

    const micFailedAt = '2026-01-05T09:00:04.000Z';
    const failure = harness.apply(
      routeStatusChanged(
        'microphone',
        { captureStatus: 'overrun', asrStatus: 'interrupted' },
        {
          eventId: 'mic-overrun-at-t4',
          occurredAt: micFailedAt,
          routeUpdatedAt: micFailedAt,
        },
      ),
    );
    expect(failure.status).toBe('applied');
    expect(failure.projection?.view.kind).toBe('error');
    const stale = harness.apply(
      routeStatusChanged(
        'microphone',
        {},
        {
          eventId: 'mic-capturing-at-t2-arrived-late',
          occurredAt: '2026-01-05T09:00:05.000Z',
          routeUpdatedAt: '2026-01-05T09:00:02.000Z',
        },
      ),
    );
    expect(stale.status).toBe('ignored');
    expect(stale.trace[0]?.reason).toBe('staleRouteStatus');
    expect(stale.projection).toEqual(failure.projection);
    expect(harness.contexts).toHaveLength(1);

    const otherRoute = harness.apply(
      routeStatusChanged(
        'systemAudio',
        {},
        {
          eventId: 'system-audio-t3-independent',
          occurredAt: '2026-01-05T09:00:03.000Z',
          routeUpdatedAt: '2026-01-05T09:00:03.000Z',
        },
      ),
    );
    expect(otherRoute.status).toBe('applied');
    expect(
      otherRoute.projection?.inputRoutes.find((route) => route.inputRoute === 'microphone')
        ?.updatedAt,
    ).toBe(micFailedAt);
    expect(
      otherRoute.projection?.inputRoutes.find((route) => route.inputRoute === 'systemAudio')
        ?.updatedAt,
    ).toBe('2026-01-05T09:00:03.000Z');
    expect(otherRoute.projection?.view.kind).toBe('error');

    const published = harness.apply(
      resultEvent(request!, { kind: 'newFocus', card: cardFor(request!, systemAudioFinal()) }),
    );
    expect(published.cardChange.kind).toBe('published');
  });

  it('uses event order for equal route timestamps and ignores a reverse stale failure', () => {
    const healthyThenStaleFailure = makeProcessor();
    healthyThenStaleFailure.apply(sessionStarted());
    const healthyAtSix = healthyThenStaleFailure.apply(
      routeStatusChanged(
        'microphone',
        {},
        {
          eventId: 'mic-healthy-at-t6',
          occurredAt: '2026-01-05T09:00:06.000Z',
          routeUpdatedAt: '2026-01-05T09:00:06.000Z',
        },
      ),
    );
    const staleFailure = healthyThenStaleFailure.apply(
      routeStatusChanged(
        'microphone',
        { captureStatus: 'overrun', asrStatus: 'interrupted' },
        {
          eventId: 'mic-stale-failure-at-t4',
          occurredAt: '2026-01-05T09:00:07.000Z',
          routeUpdatedAt: '2026-01-05T09:00:04.000Z',
        },
      ),
    );
    expect(healthyAtSix.status).toBe('applied');
    expect(staleFailure.status).toBe('ignored');
    expect(staleFailure.projection?.view.kind).toBe('noCard');
    expect(
      staleFailure.projection?.inputRoutes.find((route) => route.inputRoute === 'microphone')
        ?.updatedAt,
    ).toBe('2026-01-05T09:00:06.000Z');

    const failedThenRecoveredAtSameTime = makeProcessor();
    failedThenRecoveredAtSameTime.apply(sessionStarted());
    const sameTimeFailure = failedThenRecoveredAtSameTime.apply(
      routeStatusChanged(
        'microphone',
        { captureStatus: 'overrun', asrStatus: 'interrupted' },
        {
          eventId: 'mic-failure-at-t8-first',
          occurredAt: '2026-01-05T09:00:08.000Z',
          routeUpdatedAt: '2026-01-05T09:00:08.000Z',
        },
      ),
    );
    const sameTimeRecovery = failedThenRecoveredAtSameTime.apply(
      routeStatusChanged(
        'microphone',
        {},
        {
          eventId: 'mic-recovery-at-t8-second',
          occurredAt: '2026-01-05T09:00:08.000Z',
          routeUpdatedAt: '2026-01-05T09:00:08.000Z',
        },
      ),
    );
    expect(sameTimeFailure.status).toBe('applied');
    expect(sameTimeRecovery.status).toBe('applied');
    expect(sameTimeRecovery.projection?.view.kind).toBe('noCard');

    const recoveredThenFailureAtSameTime = makeProcessor();
    recoveredThenFailureAtSameTime.apply(sessionStarted());
    recoveredThenFailureAtSameTime.apply(
      routeStatusChanged(
        'microphone',
        {},
        {
          eventId: 'mic-recovery-at-t9-first',
          occurredAt: '2026-01-05T09:00:09.000Z',
          routeUpdatedAt: '2026-01-05T09:00:09.000Z',
        },
      ),
    );
    const sameTimeFailureAfterRecovery = recoveredThenFailureAtSameTime.apply(
      routeStatusChanged(
        'microphone',
        { captureStatus: 'overrun', asrStatus: 'interrupted' },
        {
          eventId: 'mic-failure-at-t9-second',
          occurredAt: '2026-01-05T09:00:09.000Z',
          routeUpdatedAt: '2026-01-05T09:00:09.000Z',
        },
      ),
    );
    expect(sameTimeFailureAfterRecovery.status).toBe('applied');
    expect(sameTimeFailureAfterRecovery.projection?.view.kind).toBe('error');
  });

  it('cancels only the exact queued request identity', () => {
    const cancelled = makeProcessor(requestOpportunity);
    cancelled.apply(sessionStarted());
    const cancelledRequest = cancelled.apply(systemAudioFinal()).request;
    expect(cancelledRequest).toBeDefined();
    cancelled.processor.cancelPendingRequests([cancelledRequest!]);
    const cancelledResult = cancelled.apply(
      resultEvent(cancelledRequest!, {
        kind: 'newFocus',
        card: cardFor(cancelledRequest!, systemAudioFinal()),
      }),
    );
    expect(cancelledResult.status).toBe('ignored');
    expect(cancelledResult.trace[0]?.reason).toBe('staleRequestResult');

    const retained = makeProcessor(requestOpportunity);
    retained.apply(sessionStarted());
    const retainedRequest = retained.apply(systemAudioFinal()).request;
    expect(retainedRequest).toBeDefined();
    retained.processor.cancelPendingRequests([
      { ...retainedRequest!, sessionGeneration: retainedRequest!.sessionGeneration + 1 },
    ]);
    const retainedResult = retained.apply(
      resultEvent(retainedRequest!, {
        kind: 'newFocus',
        card: cardFor(retainedRequest!, systemAudioFinal()),
      }),
    );
    expect(retainedResult.status).toBe('applied');
    expect(retainedResult.cardChange.kind).toBe('published');
  });

  it('does not unfreeze the current card when an older route recovery arrives during speech', () => {
    const published = publishInitialCard();
    const cardId = published.request!.cardId;
    const speaking = published.apply(microphoneSpeechStarted());
    expect(speaking.projection?.status).toBe('user-speaking');
    expect(currentCard(speaking.projection!)?.cardId).toBe(cardId);

    const failureTime = '2026-01-05T09:00:04.000Z';
    const failure = published.apply(
      routeStatusChanged(
        'microphone',
        { captureStatus: 'overrun', asrStatus: 'interrupted' },
        { eventId: 'mic-speech-overrun-t4', occurredAt: failureTime, routeUpdatedAt: failureTime },
      ),
    );
    const staleRecovery = published.apply(
      routeStatusChanged(
        'microphone',
        {},
        {
          eventId: 'mic-speech-stale-recovery-t2',
          occurredAt: '2026-01-05T09:00:05.000Z',
          routeUpdatedAt: '2026-01-05T09:00:02.000Z',
        },
      ),
    );
    expect(failure.projection?.status).toBe('user-speaking');
    expect(staleRecovery.status).toBe('ignored');
    expect(staleRecovery.projection).toEqual(failure.projection);
    expect(currentCard(staleRecovery.projection!)?.cardId).toBe(cardId);
  });

  it('drives a healthy meeting final through an internal request and later result', () => {
    const harness = makeProcessor(requestOpportunity);
    const started = harness.apply(sessionStarted());
    expect(started.projection?.view).toEqual({ kind: 'noCard' });

    const finalEvent = systemAudioFinal();
    const step = harness.apply(finalEvent);
    expect(harness.contexts).toHaveLength(1);
    expect(harness.contexts[0]?.trigger).toBe('meeting-final');
    expect(step.request?.requestKind).toBe('newFocus');
    expect(step.projection?.view).toEqual({ kind: 'noCard' });

    const finalTrace = step.trace.find((entry) => entry.eventId === finalEvent.eventId);
    const requestTrace = step.trace.find((entry) => entry.eventType === 'generation.requested');
    expect(finalTrace).toBeDefined();
    expect(requestTrace).toBeDefined();
    expect(finalTrace!.sequence).toBeLessThan(requestTrace!.sequence);
    expect(JSON.stringify(step.trace)).not.toContain(finalEvent.text);

    const published = harness.apply(
      resultEvent(step.request!, { kind: 'newFocus', card: cardFor(step.request!, finalEvent) }),
    );
    expect(published.cardChange).toEqual({
      kind: 'published',
      cardId: step.request!.cardId,
      focusGeneration: step.request!.focusGeneration,
    });
    expect(published.projection?.view.kind).toBe('response');
    expect(currentCard(published.projection!)?.cardId).toBe(step.request!.cardId);
  });

  it('treats same-event replay as idempotent and rejects a rewritten transcript under that ID', () => {
    const harness = makeProcessor(requestOpportunity);
    harness.apply(sessionStarted());
    const original = systemAudioFinal();
    const first = harness.apply(original);
    expect(first.request).toBeDefined();
    expect(first.projection?.view).toEqual({ kind: 'noCard' });
    const repeated = harness.apply(original);
    expect(repeated.status).toBe('ignored');
    expect(repeated.trace[0]?.status).toBe('ignored');

    const rewrittenText = 'An altered transcript must not be published.';
    const rewritten = harness.apply(systemAudioFinal({ text: rewrittenText }));
    expect(rewritten.status).toBe('rejected');
    expect(rewritten.trace[0]?.status).toBe('rejected');
    expect(rewritten.request).toBeUndefined();
    expect(harness.contexts).toHaveLength(1);
    expect(JSON.stringify(rewritten.trace)).not.toContain(original.text);
    expect(JSON.stringify(rewritten.trace)).not.toContain(rewrittenText);
    expect(first.projection?.view.kind).toBe('noCard');

    const rewrittenSourceEvent = systemAudioFinal({ text: rewrittenText });
    const attemptedPublish = harness.apply(
      resultEvent(
        first.request!,
        { kind: 'newFocus', card: cardFor(first.request!, rewrittenSourceEvent) },
        'rewritten-source-result',
      ),
    );
    expect(attemptedPublish.cardChange.kind).not.toBe('published');
    expect(currentCard(attemptedPublish.projection!)).toBeNull();
    expect(JSON.stringify(attemptedPublish.trace)).not.toContain(original.text);
    expect(JSON.stringify(attemptedPublish.trace)).not.toContain(rewrittenText);
  });

  it('keeps the current card frozen across partial revisions and evaluates only after final plus boundary', () => {
    const harness = makeProcessor((context, serial) =>
      context.trigger === 'meeting-final' ? requestOpportunity(context, serial) : { kind: 'none' },
    );
    harness.apply(sessionStarted());
    const meetingFinal = systemAudioFinal();
    const initialRequest = harness.apply(meetingFinal).request!;
    harness.apply(
      resultEvent(initialRequest, {
        kind: 'newFocus',
        card: cardFor(initialRequest, meetingFinal),
      }),
    );

    const utteranceId = 'synthetic-revising-user-utterance';
    const frozenCardId = initialRequest.cardId;
    const started = harness.apply(
      microphoneSpeechStarted({ eventId: 'revision-speech-started', utteranceId }),
    );
    expect(started.projection?.status).toBe('user-speaking');
    expect(currentCard(started.projection!)?.cardId).toBe(frozenCardId);

    const partialOne = harness.apply(
      microphonePartial({ eventId: 'revision-partial-1', utteranceId, revision: 1 }),
    );
    const partialTwo = harness.apply(
      microphonePartial({
        eventId: 'revision-partial-2',
        utteranceId,
        revision: 2,
        text: 'I can confirm the integration test window this afternoon',
      }),
    );
    expect(partialOne.projection?.status).toBe('user-speaking');
    expect(partialTwo.projection?.status).toBe('user-speaking');
    expect(currentCard(partialOne.projection!)?.cardId).toBe(frozenCardId);
    expect(currentCard(partialTwo.projection!)?.cardId).toBe(frozenCardId);
    expect(
      harness.contexts.filter((context) => context.trigger === 'user-turn-ended'),
    ).toHaveLength(0);

    const final = harness.apply(
      microphoneFinal({ eventId: 'revision-final', utteranceId, revision: 3 }),
    );
    expect(final.projection?.status).toBe('user-speaking');
    expect(currentCard(final.projection!)?.cardId).toBe(frozenCardId);
    expect(
      harness.contexts.filter((context) => context.trigger === 'user-turn-ended'),
    ).toHaveLength(0);

    const boundary = harness.apply(
      microphoneSegmentEnded({ eventId: 'revision-boundary', utteranceId }),
    );
    expect(boundary.request).toBeUndefined();
    expect(boundary.cardChange.kind).toBe('retained');
    expect(currentCard(boundary.projection!)?.cardId).toBe(frozenCardId);
    expect(
      harness.contexts.filter((context) => context.trigger === 'user-turn-ended'),
    ).toHaveLength(1);
  });

  it.each(['final-before-boundary', 'boundary-before-final'] as const)(
    'waits for the final utterance boundary in a multi-sentence turn (%s)',
    (order) => {
      const harness = makeProcessor(requestOpportunity);
      harness.apply(sessionStarted());
      const meetingFinal = systemAudioFinal();
      const focusRequest = harness.apply(meetingFinal).request!;
      harness.apply(
        resultEvent(focusRequest, { kind: 'newFocus', card: cardFor(focusRequest, meetingFinal) }),
      );

      const firstUtteranceId = 'multi-sentence-utterance-a';
      const secondUtteranceId = 'multi-sentence-utterance-b';
      harness.apply(
        microphoneSpeechStarted({
          eventId: 'multi-a-start',
          utteranceId: firstUtteranceId,
        }),
      );
      harness.apply(
        microphonePartial({
          eventId: 'multi-a-partial',
          utteranceId: firstUtteranceId,
          revision: 1,
          text: 'The interface test finishes today',
        }),
      );
      const firstFinal = microphoneFinal({
        eventId: 'multi-a-final',
        utteranceId: firstUtteranceId,
        revision: 2,
        text: 'The interface test finishes today.',
      });
      harness.apply(firstFinal);

      harness.apply(
        microphoneSpeechStarted({
          eventId: 'multi-b-start',
          occurredAt: '2026-01-05T09:00:08.000Z',
          utteranceId: secondUtteranceId,
        }),
      );
      harness.apply(
        microphonePartial({
          eventId: 'multi-b-partial',
          occurredAt: '2026-01-05T09:00:08.100Z',
          utteranceId: secondUtteranceId,
          revision: 1,
          text: 'and rollback observation',
        }),
      );

      const firstBoundary = harness.apply(
        microphoneSegmentEnded({
          eventId: 'multi-a-boundary',
          utteranceId: firstUtteranceId,
        }),
      );
      expect(firstBoundary.status).toBe('ignored');
      expect(firstBoundary.trace[0]?.reason).toBe('supersededUtteranceBoundary');
      expect(firstBoundary.request).toBeUndefined();
      expect(firstBoundary.projection?.status).toBe('user-speaking');
      expect(
        harness.contexts.filter((context) => context.trigger === 'user-turn-ended'),
      ).toHaveLength(0);

      const secondFinalEvent = microphoneFinal({
        eventId: 'multi-b-final-after-boundary',
        utteranceId: secondUtteranceId,
        revision: 2,
        text: 'And rollback observation.',
      });
      let completion: ReturnType<typeof harness.apply> | undefined;
      if (order === 'boundary-before-final') {
        const secondBoundary = harness.apply(
          microphoneSegmentEnded({
            eventId: 'multi-b-boundary-before-final',
            utteranceId: secondUtteranceId,
          }),
        );
        expect(secondBoundary.request).toBeUndefined();
        expect(secondBoundary.projection?.status).toBe('user-speaking');
        completion = harness.apply(secondFinalEvent);
      } else {
        const secondFinal = harness.apply(secondFinalEvent);
        expect(secondFinal.request).toBeUndefined();
        expect(secondFinal.projection?.status).toBe('user-speaking');
        completion = harness.apply(
          microphoneSegmentEnded({
            eventId: 'multi-b-boundary-after-final',
            utteranceId: secondUtteranceId,
          }),
        );
      }
      expect(completion.request?.requestKind).toBe('continuation');
      expect(completion.projection?.status).toBe('observing');
      const userTurnContexts = harness.contexts.filter(
        (context) => context.trigger === 'user-turn-ended',
      );
      expect(userTurnContexts).toHaveLength(1);
      expect(userTurnContexts[0]?.finals.map((event) => event.utteranceId)).toEqual([
        firstUtteranceId,
        secondUtteranceId,
      ]);
      expect(completion.request?.sourceIds).toContain(sourceIdForFinal(firstFinal));
      expect(completion.request?.sourceIds).toContain(sourceIdForFinal(secondFinalEvent));
    },
  );

  it('completes after the earlier sentence final arrives last, preserving speech and source order', () => {
    const harness = makeProcessor(requestOpportunity);
    harness.apply(sessionStarted());
    const meetingFinal = systemAudioFinal();
    const focusRequest = harness.apply(meetingFinal).request!;
    harness.apply(
      resultEvent(focusRequest, { kind: 'newFocus', card: cardFor(focusRequest, meetingFinal) }),
    );

    const firstUtteranceId = 'late-final-first-utterance';
    const lastUtteranceId = 'late-final-last-utterance';
    harness.apply(
      microphoneSpeechStarted({
        eventId: 'late-final-first-start',
        utteranceId: firstUtteranceId,
        occurredAt: '2026-01-05T09:00:02.000Z',
      }),
    );
    harness.apply(
      microphonePartial({
        eventId: 'late-final-first-partial',
        utteranceId: firstUtteranceId,
        revision: 1,
        occurredAt: '2026-01-05T09:00:03.000Z',
        text: 'I can confirm the test window',
      }),
    );
    harness.apply(
      microphoneSpeechStarted({
        eventId: 'late-final-last-start',
        utteranceId: lastUtteranceId,
        occurredAt: '2026-01-05T09:00:04.000Z',
      }),
    );
    harness.apply(
      microphonePartial({
        eventId: 'late-final-last-partial',
        utteranceId: lastUtteranceId,
        revision: 1,
        occurredAt: '2026-01-05T09:00:05.000Z',
        text: 'and rollback observation',
      }),
    );

    const lastFinal = microphoneFinal({
      eventId: 'late-final-last-final',
      utteranceId: lastUtteranceId,
      occurredAt: '2026-01-05T09:00:06.000Z',
      text: 'And rollback observation.',
      startMs: 4_000,
      endMs: 5_000,
    });
    harness.apply(lastFinal);
    const boundary = harness.apply(
      microphoneSegmentEnded({
        eventId: 'late-final-last-boundary',
        utteranceId: lastUtteranceId,
        occurredAt: '2026-01-05T09:00:07.000Z',
      }),
    );
    expect(boundary.request).toBeUndefined();
    expect(boundary.projection?.status).toBe('user-speaking');
    expect(
      harness.contexts.filter((context) => context.trigger === 'user-turn-ended'),
    ).toHaveLength(0);

    const firstFinal = microphoneFinal({
      eventId: 'late-final-first-final',
      utteranceId: firstUtteranceId,
      occurredAt: '2026-01-05T09:00:08.000Z',
      text: 'I can confirm the test window this afternoon.',
      startMs: 2_500,
      endMs: 3_900,
    });
    const completion = harness.apply(firstFinal);
    expect(completion.request?.requestKind).toBe('continuation');
    expect(completion.projection?.status).toBe('observing');

    const userTurnContexts = harness.contexts.filter(
      (context) => context.trigger === 'user-turn-ended',
    );
    expect(userTurnContexts).toHaveLength(1);
    expect(userTurnContexts[0]?.finals.map((event) => event.utteranceId)).toEqual([
      firstUtteranceId,
      lastUtteranceId,
    ]);
    expect(userTurnContexts[0]?.sources.map((source) => source.sourceId)).toEqual([
      sourceIdForFinal(firstFinal),
      sourceIdForFinal(lastFinal),
    ]);
    expect(userTurnContexts[0]?.sources.map((source) => source.text)).toEqual(
      userTurnContexts[0]?.finals.map((event) => event.text),
    );
    expect(completion.request?.sourceIds).toEqual(
      userTurnContexts[0]?.sources.map((source) => source.sourceId),
    );

    const duplicateLateFinal = harness.apply({
      ...firstFinal,
      eventId: 'late-final-first-final-replayed',
    });
    expect(duplicateLateFinal.status).toBe('ignored');
    expect(
      harness.contexts.filter((context) => context.trigger === 'user-turn-ended'),
    ).toHaveLength(1);
  });

  it('completes a multi-sentence turn when only the final utterance has a boundary', () => {
    const harness = makeProcessor(requestOpportunity);
    harness.apply(sessionStarted());
    const meetingFinal = systemAudioFinal();
    const focusRequest = harness.apply(meetingFinal).request!;
    harness.apply(
      resultEvent(focusRequest, { kind: 'newFocus', card: cardFor(focusRequest, meetingFinal) }),
    );

    const firstUtteranceId = 'single-boundary-utterance-a';
    const secondUtteranceId = 'single-boundary-utterance-b';
    harness.apply(
      microphoneSpeechStarted({
        eventId: 'single-boundary-a-start',
        utteranceId: firstUtteranceId,
      }),
    );
    harness.apply(
      microphonePartial({
        eventId: 'single-boundary-a-partial',
        utteranceId: firstUtteranceId,
        revision: 1,
        text: 'The test window is confirmed',
      }),
    );
    const firstFinal = microphoneFinal({
      eventId: 'single-boundary-a-final',
      utteranceId: firstUtteranceId,
      revision: 2,
      text: 'The test window is confirmed.',
      startMs: 2_500,
      endMs: 3_800,
    });
    harness.apply(firstFinal);

    harness.apply(
      microphoneSpeechStarted({
        eventId: 'single-boundary-b-start',
        occurredAt: '2026-01-05T09:00:08.000Z',
        utteranceId: secondUtteranceId,
      }),
    );
    harness.apply(
      microphonePartial({
        eventId: 'single-boundary-b-partial',
        occurredAt: '2026-01-05T09:00:08.100Z',
        utteranceId: secondUtteranceId,
        revision: 1,
        text: 'and rollback observation',
      }),
    );
    const secondFinal = microphoneFinal({
      eventId: 'single-boundary-b-final',
      occurredAt: '2026-01-05T09:00:09.000Z',
      utteranceId: secondUtteranceId,
      revision: 2,
      text: 'and rollback observation.',
      startMs: 3_900,
      endMs: 5_100,
    });
    const afterSecondFinal = harness.apply(secondFinal);
    expect(afterSecondFinal.request).toBeUndefined();
    expect(afterSecondFinal.projection?.status).toBe('user-speaking');
    expect(
      harness.contexts.filter((context) => context.trigger === 'user-turn-ended'),
    ).toHaveLength(0);

    const onlyBoundary = harness.apply(
      microphoneSegmentEnded({
        eventId: 'single-boundary-b-ended',
        occurredAt: '2026-01-05T09:00:10.000Z',
        utteranceId: secondUtteranceId,
      }),
    );
    expect(onlyBoundary.request?.requestKind).toBe('continuation');
    expect(onlyBoundary.projection?.status).toBe('observing');
    const userTurnContexts = harness.contexts.filter(
      (context) => context.trigger === 'user-turn-ended',
    );
    expect(userTurnContexts).toHaveLength(1);
    expect(userTurnContexts[0]?.finals.map((event) => event.utteranceId)).toEqual([
      firstUtteranceId,
      secondUtteranceId,
    ]);
    expect(onlyBoundary.request?.sourceIds).toContain(sourceIdForFinal(firstFinal));
    expect(onlyBoundary.request?.sourceIds).toContain(sourceIdForFinal(secondFinal));
  });

  it('ignores a late speech-start for a completed utterance without invalidating its continuation', () => {
    const harness = makeProcessor(requestOpportunity);
    harness.apply(sessionStarted());
    const meetingFinal = systemAudioFinal();
    const focusRequest = harness.apply(meetingFinal).request!;
    harness.apply(
      resultEvent(focusRequest, { kind: 'newFocus', card: cardFor(focusRequest, meetingFinal) }),
    );

    const utteranceId = 'completed-user-utterance';
    const speechStarted = microphoneSpeechStarted({
      eventId: 'completed-utterance-speech-started',
      utteranceId,
    });
    harness.apply(speechStarted);
    harness.apply(microphoneFinal({ eventId: 'completed-utterance-final', utteranceId }));
    const ended = harness.apply(
      microphoneSegmentEnded({ eventId: 'completed-utterance-boundary', utteranceId }),
    );
    const continuationRequest = ended.request!;
    expect(continuationRequest.requestKind).toBe('continuation');
    expect(ended.projection?.status).toBe('observing');

    const lateStart = harness.apply({
      ...speechStarted,
      eventId: 'late-speech-start-new-event-id',
    });
    expect(lateStart.status).toBe('ignored');
    expect(lateStart.trace[0]?.reason).toBe('retiredUtterance');
    expect(lateStart.projection?.status).toBe('observing');

    const continuation = {
      continuationId: 'late-start-protected-continuation',
      naturalSupplement: 'The test window remains to be confirmed.',
      speakableExpression: 'Can we confirm the test window?',
      sourceIds: continuationRequest.sourceIds,
      createdAt: completedAt,
    };
    const result = harness.apply(
      resultEvent(continuationRequest, { kind: 'continuation', continuation }),
    );
    expect(result.status).toBe('applied');
    expect(result.cardChange.kind).toBe('continued');
    expect(result.projection?.view.kind).toBe('continuation');
  });

  it('retires a speech-start-only identity across pause and resume', () => {
    const harness = publishInitialCard();
    const speechStarted = microphoneSpeechStarted({
      eventId: 'interrupted-open-only-start',
      utteranceId: 'interrupted-open-only-utterance',
    });
    expect(harness.apply(speechStarted).projection?.status).toBe('user-speaking');
    expect(harness.apply(sessionPaused()).projection?.status).toBe('paused');

    const resume = {
      ...sessionStarted({ eventId: 'synthetic-resume-event' }),
      eventId: 'synthetic-resume-event',
      type: 'session.resumed',
    } satisfies LocalEvent;
    expect(harness.apply(resume).projection?.status).toBe('observing');

    const lateStart = harness.apply({ ...speechStarted, eventId: 'late-open-only-new-event-id' });
    expect(lateStart.status).toBe('ignored');
    expect(lateStart.trace[0]?.reason).toBe('retiredUtterance');
    expect(lateStart.projection?.status).toBe('observing');

    const otherUtteranceOnRetiredTask = harness.apply({
      ...speechStarted,
      eventId: 'late-other-utterance-on-retired-task',
      utteranceId: 'different-utterance-on-retired-task',
    });
    expect(otherUtteranceOnRetiredTask.status).toBe('ignored');
    expect(otherUtteranceOnRetiredTask.trace[0]?.reason).toBe('retiredUtterance');
    expect(otherUtteranceOnRetiredTask.projection?.status).toBe('observing');
  });

  it('does not let a new event ID for an earlier turn boundary finish a later turn', () => {
    const harness = publishInitialCard();
    const firstMicFinal = microphoneFinal({
      eventId: 'first-mic-final',
      utteranceId: 'utterance-previous-turn',
    });
    harness.apply(
      microphoneSpeechStarted({
        eventId: 'first-mic-start',
        utteranceId: 'utterance-previous-turn',
      }),
    );
    harness.apply(firstMicFinal);
    const oldBoundary = microphoneSegmentEnded({
      eventId: 'first-turn-boundary',
      utteranceId: 'utterance-previous-turn',
    });
    harness.apply(oldBoundary);
    expect(
      harness.contexts.filter((context) => context.trigger === 'user-turn-ended'),
    ).toHaveLength(1);

    harness.apply(
      microphoneSpeechStarted({
        eventId: 'second-mic-start',
        utteranceId: 'utterance-current-turn',
      }),
    );
    harness.apply(
      microphoneFinal({
        eventId: 'second-mic-final',
        utteranceId: 'utterance-current-turn',
        text: 'The current turn has a final but no boundary yet.',
      }),
    );
    const replayedBoundary = harness.apply({
      ...oldBoundary,
      eventId: 'old-boundary-with-new-event-id',
    });
    expect(replayedBoundary.status).toBe('ignored');
    expect(replayedBoundary.trace[0]?.status).toBe('ignored');
    expect(replayedBoundary.projection?.status).toBe('user-speaking');
    expect(
      harness.contexts.filter((context) => context.trigger === 'user-turn-ended'),
    ).toHaveLength(1);
  });

  it('does not evaluate a disconnected microphone turn as finished', () => {
    const harness = publishInitialCard();
    harness.apply(microphoneSpeechStarted());
    harness.apply(microphoneFinal());
    harness.apply(microphoneDisconnected());
    const boundary = harness.apply(microphoneSegmentEnded());
    expect(boundary.status).toBe('ignored');
    expect(boundary.trace[0]?.status).toBe('ignored');
    expect(boundary.projection?.status).toBe('user-speaking');
    expect(boundary.projection?.view.kind).toBe('error');
    expect(currentCard(boundary.projection!)?.cardId).toBe(harness.request.cardId);
    expect(
      harness.contexts.filter((context) => context.trigger === 'user-turn-ended'),
    ).toHaveLength(0);
  });

  it('appends a user-source continuation to the same card with only safe source references', () => {
    const harness = makeProcessor(requestOpportunity);
    harness.apply(sessionStarted());
    const meetingFinal = systemAudioFinal();
    const focusRequest = harness.apply(meetingFinal).request!;
    harness.apply(
      resultEvent(focusRequest, { kind: 'newFocus', card: cardFor(focusRequest, meetingFinal) }),
    );

    harness.apply(microphoneSpeechStarted());
    const userFinal = microphoneFinal();
    harness.apply(userFinal);
    const turn = harness.apply(microphoneSegmentEnded());
    const continuationRequest = turn.request!;
    expect(continuationRequest.requestKind).toBe('continuation');
    expect(continuationRequest.cardId).toBe(focusRequest.cardId);
    expect(continuationRequest.focusGeneration).toBe(focusRequest.focusGeneration);
    expect(continuationRequest.sourceIds).toContain(sourceIdForFinal(userFinal));

    const continuation = {
      continuationId: 'synthetic-continuation-1',
      naturalSupplement: 'The test window remains to be confirmed.',
      speakableExpression: 'Can we confirm the test window?',
      sourceIds: continuationRequest.sourceIds,
      createdAt: completedAt,
    };
    let result: ReturnType<typeof harness.apply> | undefined;
    expect(() => {
      result = harness.apply(
        resultEvent(continuationRequest, { kind: 'continuation', continuation }),
      );
    }).not.toThrow();
    expect(result?.cardChange).toEqual({
      kind: 'continued',
      cardId: focusRequest.cardId,
      focusGeneration: focusRequest.focusGeneration,
    });
    expect(result?.projection?.view.kind).toBe('continuation');
    if (result?.projection?.view.kind === 'continuation') {
      const sourceIds = result.projection.view.card.sources.map((source) => source.sourceId);
      expect(sourceIds).toContain(sourceIdForFinal(userFinal));
      expect(JSON.stringify(result.projection.view.card.sources)).not.toContain(userFinal.text);
      expect(result.projection.view.card.sources.every((source) => !('text' in source))).toBe(true);
    }
  });

  it('does not publish success after the matching request has failed', () => {
    const harness = makeProcessor(requestOpportunity);
    harness.apply(sessionStarted());
    const finalEvent = systemAudioFinal();
    const request = harness.apply(finalEvent).request!;
    const failed = harness.apply(
      resultEvent(request, {
        kind: 'failed',
        error: {
          formatVersion: CONTRACT_FORMAT_VERSION,
          sessionId: request.sessionId,
          sessionGeneration: request.sessionGeneration,
          errorId: 'synthetic-failure',
          code: 'provider_failure',
          message: 'synthetic failure detail',
          retryable: false,
          occurredAt: completedAt,
          requestId: request.requestId,
        },
      }),
    );
    expect(failed.projection?.view.kind).toBe('error');

    const lateSuccess = harness.apply(
      resultEvent(
        request,
        { kind: 'newFocus', card: cardFor(request, finalEvent) },
        'late-success',
      ),
    );
    expect(lateSuccess.status).toBe('ignored');
    expect(lateSuccess.trace[0]?.status).toBe('ignored');
    expect(lateSuccess.projection?.view.kind).toBe('error');
    expect(currentCard(lateSuccess.projection!)).toBeNull();
    expect(JSON.stringify(lateSuccess.trace)).not.toContain(finalEvent.text);
  });

  it.each([
    ['paused', sessionPaused],
    ['ended', sessionEnded],
  ])(
    'keeps the last valid card and ignores pending success after session is %s',
    (_state, makeTerminalEvent) => {
      const harness = publishInitialCard();
      const retainedCardId = harness.request.cardId;
      const nextFinal = systemAudioFinal({
        eventId: 'next-topic-final-before-stop',
        taskId: 'synthetic-system-task-after-rotation',
        taskRotationGeneration: 3,
        utteranceId: 'synthetic-next-topic-utterance',
      });
      const pendingRequest = harness.apply(nextFinal).request!;
      expect(pendingRequest.cardId).not.toBe(retainedCardId);

      const stopped = harness.apply(makeTerminalEvent());
      expect(stopped.projection?.status).toBe(_state === 'ended' ? 'ended' : 'paused');
      expect(stopped.projection?.view.kind).toBe('error');
      expect(currentCard(stopped.projection!)?.cardId).toBe(retainedCardId);

      const lateSuccess = harness.apply(
        resultEvent(
          pendingRequest,
          {
            kind: 'newFocus',
            card: cardFor(pendingRequest, nextFinal),
          },
          `late-result-after-${_state}`,
        ),
      );
      expect(lateSuccess.status).toBe('ignored');
      expect(lateSuccess.trace[0]?.status).toBe('ignored');
      expect(currentCard(lateSuccess.projection!)?.cardId).toBe(retainedCardId);
    },
  );

  it('keeps session and focus generations stable when a rotated ASR task has no new opportunity', () => {
    const harness = makeProcessor((context, serial) =>
      context.trigger === 'meeting-final' && serial === 1
        ? requestOpportunity(context, serial)
        : { kind: 'none' },
    );
    harness.apply(sessionStarted());
    const firstFinal = systemAudioFinal();
    const initialRequest = harness.apply(firstFinal).request!;
    harness.apply(
      resultEvent(initialRequest, { kind: 'newFocus', card: cardFor(initialRequest, firstFinal) }),
    );

    const rotatedFinal = systemAudioFinal({
      eventId: 'rotated-task-final',
      taskId: 'synthetic-system-task-rotated',
      taskRotationGeneration: 3,
      utteranceId: 'synthetic-rotated-task-utterance',
    });
    const step = harness.apply(rotatedFinal);
    expect(step.request).toBeUndefined();
    expect(step.projection?.sessionId).toBe(initialRequest.sessionId);
    expect(step.projection?.sessionGeneration).toBe(initialRequest.sessionGeneration);
    expect(currentCard(step.projection!)?.cardId).toBe(initialRequest.cardId);
    expect(currentCard(step.projection!)?.focusGeneration).toBe(initialRequest.focusGeneration);
  });

  it('scopes event identity to a session so the next session can reuse an old event ID', () => {
    const harness = makeProcessor();
    const firstStart = sessionStarted({
      sessionId: 'old-session',
      sessionGeneration: 1,
      eventId: 'shared-event-id',
    });
    harness.apply(firstStart);
    harness.apply(sessionEnded({ sessionId: 'old-session', sessionGeneration: 1 }));

    const nextStart = sessionStarted({
      sessionId: 'new-session',
      sessionGeneration: 1,
      eventId: 'shared-event-id',
    });
    const step = harness.apply(nextStart);
    expect(step.status).toBe('applied');
    expect(step.projection?.sessionId).toBe('new-session');
    expect(step.projection?.view).toEqual({ kind: 'noCard' });
  });
});
