import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONTRACT_FORMAT_VERSION,
  type LocalEvent,
  type ResponseCard,
  type Source,
} from '@urgency/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MeetingSummarySchema,
  SessionStore,
  SessionStoreError,
  type MeetingSummary,
  type SessionRecord,
} from '@urgency/session-store';

const testDirectory = fileURLToPath(new URL('.', import.meta.url));
const startedAt = '2026-01-05T09:00:00.000Z';
const laterAt = '2026-01-05T09:00:12.000Z';
const latestAt = '2026-01-05T09:00:20.000Z';

type FinalEvent = Extract<LocalEvent, { type: 'asr.utterance.final' }>;

let temporaryDirectory = '';
let openStores: SessionStore[] = [];

function remember(store: SessionStore): SessionStore {
  openStores.push(store);
  return store;
}

function openStore(name = 'session.sqlite'): SessionStore {
  const store = remember(new SessionStore(join(temporaryDirectory, name)));
  store.migrate();
  return store;
}

function sessionRecord(sessionId = 'synthetic-session-a', sessionGeneration = 1): SessionRecord {
  return { sessionId, sessionGeneration, startedAt, updatedAt: startedAt, status: 'observing' };
}

function systemFinal(overrides: Partial<FinalEvent> = {}): FinalEvent {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sessionId: 'synthetic-session-a',
    sessionGeneration: 1,
    eventId: 'synthetic-system-final-a',
    occurredAt: startedAt,
    type: 'asr.utterance.final',
    inputRoute: 'systemAudio',
    taskId: 'synthetic-system-task-1',
    taskRotationGeneration: 1,
    utteranceId: 'synthetic-system-utterance-a',
    revision: 1,
    text: 'Synthetic meeting quote about a release date.',
    startMs: 1000,
    endMs: 1800,
    ...overrides,
  };
}

function microphoneFinal(overrides: Partial<FinalEvent> = {}): FinalEvent {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sessionId: 'synthetic-session-a',
    sessionGeneration: 1,
    eventId: 'synthetic-microphone-final-a',
    occurredAt: laterAt,
    type: 'asr.utterance.final',
    inputRoute: 'microphone',
    taskId: 'synthetic-microphone-task-1',
    taskRotationGeneration: 1,
    utteranceId: 'synthetic-microphone-utterance-a',
    revision: 1,
    text: 'Synthetic user statement about the next step.',
    startMs: 2200,
    endMs: 3400,
    ...overrides,
  };
}

function partialEvent(): LocalEvent {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sessionId: 'synthetic-session-a',
    sessionGeneration: 1,
    eventId: 'synthetic-partial-not-for-database',
    occurredAt: startedAt,
    type: 'asr.utterance.partial',
    inputRoute: 'systemAudio',
    taskId: 'synthetic-system-task-1',
    taskRotationGeneration: 1,
    utteranceId: 'synthetic-partial-utterance',
    revision: 1,
    text: 'This partial must remain in memory only.',
  };
}

function sourceForFinal(event: FinalEvent): Source {
  const common = {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sourceId: `synthetic-source-${event.eventId}`,
    sessionId: event.sessionId,
    sessionGeneration: event.sessionGeneration,
    text: event.text,
    availability: 'available' as const,
    fidelity: 'verbatim' as const,
    authorizationStatus: 'authorized' as const,
  };
  if (event.inputRoute === 'systemAudio') {
    return {
      ...common,
      sourceKind: 'meetingQuote',
      locator: {
        kind: 'meetingTranscript',
        inputRoute: event.inputRoute,
        taskId: event.taskId,
        taskRotationGeneration: event.taskRotationGeneration,
        utteranceId: event.utteranceId,
        startMs: event.startMs,
        endMs: event.endMs,
      },
      attribution: { kind: 'meetingParticipant', participantId: null },
    };
  }
  return {
    ...common,
    sourceKind: 'userUtterance',
    locator: {
      kind: 'userUtterance',
      inputRoute: event.inputRoute,
      taskId: event.taskId,
      taskRotationGeneration: event.taskRotationGeneration,
      utteranceId: event.utteranceId,
      startMs: event.startMs,
      endMs: event.endMs,
    },
    attribution: { kind: 'user', actorId: 'synthetic-user' },
  };
}

function responseCard(
  event: FinalEvent,
  source: Source,
  overrides: Partial<ResponseCard> = {},
): ResponseCard {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sessionId: event.sessionId,
    sessionGeneration: event.sessionGeneration,
    cardId: 'synthetic-card-a',
    focusGeneration: 1,
    status: 'current',
    focus: 'Confirm the next milestone before setting the date.',
    naturalSupplement: 'The discussion has not confirmed the dependency yet.',
    speakableExpression: 'Can we confirm the dependency before setting the date?',
    sources: [source],
    continuations: [],
    createdAt: event.occurredAt,
    updatedAt: event.occurredAt,
    expiresAt: null,
    ...overrides,
  };
}

function summaryFor(sessionId: string, sourceIds: string[]): MeetingSummary {
  const claim = { text: 'Synthetic topic with source labels.', sourceIds };
  return MeetingSummarySchema.parse({
    formatVersion: CONTRACT_FORMAT_VERSION,
    summaryId: `synthetic-summary-${sessionId}`,
    sessionId,
    sessionGeneration: 1,
    createdAt: latestAt,
    topics: [claim],
    discussionPoints: [{ text: 'A dependency remains open.', sourceIds }],
    decisions: [{ text: 'The date is still proposed.', sourceIds, disposition: 'proposed' }],
    actionItems: [{ text: 'Confirm the dependency.', sourceIds, owner: null }],
    unresolvedQuestions: [{ text: 'Who owns the dependency?', sourceIds }],
  });
}

function userCorrection(original: Source, sourceId = 'synthetic-correction-a'): Source {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sourceId,
    sessionId: original.sessionId,
    sessionGeneration: original.sessionGeneration,
    text: 'Synthetic user correction preserved as a separate source.',
    availability: 'available',
    sourceKind: 'userCorrection',
    locator: {
      kind: 'userEntry',
      entryId: 'synthetic-entry-correction-a',
      occurredAt: latestAt,
    },
    attribution: { kind: 'user', actorId: 'synthetic-user' },
    fidelity: 'verbatim',
    authorizationStatus: 'authorized',
    correctsSourceId: original.sourceId,
  };
}

function addSession(store: SessionStore, record = sessionRecord()): void {
  store.createSession(record);
}

describe('synthetic local session store', () => {
  beforeEach(() => {
    temporaryDirectory = mkdtempSync(join(testDirectory, '.tmp-session-store-'));
    openStores = [];
  });

  afterEach(() => {
    for (const store of openStores) store.close();
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  it('migrates an empty file idempotently and rejects a future schema version', () => {
    const store = remember(new SessionStore(join(temporaryDirectory, 'fresh.sqlite')));
    expect(() => store.createSession(sessionRecord())).toThrow(SessionStoreError);
    store.migrate();
    expect(() => store.migrate()).not.toThrow();
    expect(store.createSession(sessionRecord()).sessionId).toBe('synthetic-session-a');
    const foreignKeyCheck = new DatabaseSync(join(temporaryDirectory, 'fresh.sqlite'));
    foreignKeyCheck.exec('PRAGMA foreign_keys = ON');
    try {
      expect(() =>
        foreignKeyCheck
          .prepare(
            `INSERT INTO sources
               (source_id, session_id, session_generation, source_kind, payload_json)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run('synthetic-orphan-source', 'synthetic-missing-session', 1, 'meetingQuote', '{}'),
      ).toThrow();
    } finally {
      foreignKeyCheck.close();
    }

    const futurePath = join(temporaryDirectory, 'future.sqlite');
    const futureDatabase = new DatabaseSync(futurePath);
    futureDatabase.exec('PRAGMA user_version = 99');
    futureDatabase.close();
    const futureStore = remember(new SessionStore(futurePath));
    expect(() => futureStore.migrate()).toThrow(SessionStoreError);
  }, 30_000);

  it('stores only stable finals with matching sources and rejects partial, mismatched, or unknown input', () => {
    const store = openStore();
    addSession(store);
    const injectionCanary = "Synthetic quote '); DROP TABLE sessions; --";
    const event = systemFinal({ text: injectionCanary });
    const source = sourceForFinal(event);

    expect(store.saveStableFinal(event, source)).toEqual(source);
    expect(store.saveStableFinal(event, source)).toEqual(source);
    expect(store.getStableFinals(event.sessionId, event.sessionGeneration)).toEqual([event]);
    expect(store.getSession(event.sessionId, event.sessionGeneration)?.status).toBe('observing');

    expect(() => store.saveStableFinal(partialEvent(), source)).toThrow(SessionStoreError);
    expect(() =>
      store.saveStableFinal(
        event,
        sourceForFinal(
          microphoneFinal({
            sessionId: event.sessionId,
            sessionGeneration: event.sessionGeneration,
          }),
        ),
      ),
    ).toThrow(SessionStoreError);
    expect(() => store.saveStableFinal({ ...event, extraField: true }, source)).toThrow(
      SessionStoreError,
    );
    expect(() => store.saveSource({ ...source, internalDebugField: 'not a source field' })).toThrow(
      SessionStoreError,
    );

    const changedSameId = systemFinal({ text: 'Different text with the same event identity.' });
    expect(() => store.saveStableFinal(changedSameId, sourceForFinal(changedSameId))).toThrow(
      SessionStoreError,
    );
    expect(store.getStableFinals(event.sessionId, event.sessionGeneration)).toHaveLength(1);
    expect(store.getSession(event.sessionId, event.sessionGeneration)?.sessionId).toBe(
      event.sessionId,
    );
  });

  it('requires both transcript routes to bind a source to a saved stable final', () => {
    const store = openStore();
    addSession(store);
    const systemSource = sourceForFinal(systemFinal());
    const microphoneSource = sourceForFinal(microphoneFinal());

    expect(() => store.saveSource(systemSource)).toThrow(SessionStoreError);
    expect(() => store.saveSource(microphoneSource)).toThrow(SessionStoreError);

    const supplement: Source = {
      formatVersion: CONTRACT_FORMAT_VERSION,
      sourceId: 'synthetic-user-supplement-a',
      sessionId: 'synthetic-session-a',
      sessionGeneration: 1,
      text: 'A user provided a separate synthetic clarification.',
      availability: 'available',
      sourceKind: 'userSupplement',
      locator: { kind: 'userEntry', entryId: 'synthetic-entry-supplement-a', occurredAt: laterAt },
      attribution: { kind: 'user', actorId: 'synthetic-user' },
      fidelity: 'verbatim',
      authorizationStatus: 'authorized',
    };
    expect(store.saveSource(supplement)).toEqual(supplement);
    expect(store.getSources('synthetic-session-a', 1)).toEqual([supplement]);
  });

  it('appends a continuation to the current card and archives the prior focus transactionally', () => {
    const store = openStore();
    addSession(store);
    const meetingEvent = systemFinal();
    const meetingSource = sourceForFinal(meetingEvent);
    const userEvent = microphoneFinal();
    const userSource = sourceForFinal(userEvent);
    store.saveStableFinal(meetingEvent, meetingSource);
    store.saveStableFinal(userEvent, userSource);

    const firstCard = responseCard(meetingEvent, meetingSource);
    store.saveResponseCard(firstCard);
    const continued = store.appendContinuation(firstCard.cardId, {
      continuationId: 'synthetic-continuation-a',
      naturalSupplement: 'The owner of the dependency still needs confirmation.',
      speakableExpression: 'Who can confirm ownership of the dependency?',
      sourceIds: [userSource.sourceId],
      createdAt: laterAt,
    });
    expect(continued.cardId).toBe(firstCard.cardId);
    expect(continued.focusGeneration).toBe(firstCard.focusGeneration);
    expect(continued.continuations).toHaveLength(1);
    expect(continued.sources.map((source) => source.sourceId)).toContain(userSource.sourceId);

    const nextEvent = systemFinal({
      eventId: 'synthetic-system-final-b',
      utteranceId: 'synthetic-system-utterance-b',
      occurredAt: latestAt,
      text: 'A second synthetic topic has a new focus.',
    });
    const nextSource = sourceForFinal(nextEvent);
    store.saveStableFinal(nextEvent, nextSource);
    const nextCard = responseCard(nextEvent, nextSource, {
      cardId: 'synthetic-card-b',
      focusGeneration: 2,
    });
    store.saveResponseCard(nextCard);

    expect(
      store.getCurrentCard(meetingEvent.sessionId, meetingEvent.sessionGeneration)?.cardId,
    ).toBe(nextCard.cardId);
    expect(
      store
        .getCards(meetingEvent.sessionId, meetingEvent.sessionGeneration)
        .map((card) => [card.cardId, card.status]),
    ).toEqual([
      [firstCard.cardId, 'historical'],
      [nextCard.cardId, 'current'],
    ]);

    store.close();
    const reopened = openStore();
    const persistedFirstCard = reopened.getCard(firstCard.cardId);
    expect(persistedFirstCard?.status).toBe('historical');
    expect(persistedFirstCard?.continuations).toHaveLength(1);
    expect(persistedFirstCard?.sources.map((source) => source.sourceId)).toContain(
      userSource.sourceId,
    );
    expect(
      reopened.getCurrentCard(meetingEvent.sessionId, meetingEvent.sessionGeneration)?.cardId,
    ).toBe(nextCard.cardId);
  });

  it('moves recovery to a new current focus and persists that pointer after reopening', () => {
    const store = openStore();
    addSession(store);
    const firstEvent = systemFinal();
    const firstSource = sourceForFinal(firstEvent);
    store.saveStableFinal(firstEvent, firstSource);
    const firstCard = responseCard(firstEvent, firstSource);
    store.saveResponseCard(firstCard);
    const continued = store.appendContinuation(firstCard.cardId, {
      continuationId: 'synthetic-continuation-recovery-a',
      naturalSupplement: 'The owner still needs confirmation.',
      speakableExpression: 'Who can confirm ownership?',
      sourceIds: [firstSource.sourceId],
      createdAt: laterAt,
    });
    const firstRecovery = {
      sessionId: firstEvent.sessionId,
      sessionGeneration: firstEvent.sessionGeneration,
      savedAt: continued.updatedAt,
      status: 'observing' as const,
      currentCardId: continued.cardId,
      focusGeneration: continued.focusGeneration,
    };
    store.saveRecoveryState(firstRecovery);

    const secondEvent = systemFinal({
      eventId: 'synthetic-system-final-focus-two',
      utteranceId: 'synthetic-system-utterance-focus-two',
      occurredAt: latestAt,
      text: 'A later synthetic focus replaces the first one.',
    });
    const secondSource = sourceForFinal(secondEvent);
    store.saveStableFinal(secondEvent, secondSource);
    const secondCard = responseCard(secondEvent, secondSource, {
      cardId: 'synthetic-card-focus-two',
      focusGeneration: 2,
    });
    store.saveResponseCard(secondCard);

    expect(store.getCurrentCard(firstEvent.sessionId, firstEvent.sessionGeneration)?.cardId).toBe(
      secondCard.cardId,
    );
    expect(store.getRecoveryState(firstEvent.sessionId, firstEvent.sessionGeneration)).toEqual({
      ...firstRecovery,
      savedAt: secondCard.updatedAt,
      currentCardId: secondCard.cardId,
      focusGeneration: secondCard.focusGeneration,
    });

    store.close();
    const reopened = openStore();
    expect(
      reopened.getCurrentCard(firstEvent.sessionId, firstEvent.sessionGeneration)?.cardId,
    ).toBe(secondCard.cardId);
    expect(reopened.getRecoveryState(firstEvent.sessionId, firstEvent.sessionGeneration)).toEqual({
      ...firstRecovery,
      savedAt: secondCard.updatedAt,
      currentCardId: secondCard.cardId,
      focusGeneration: secondCard.focusGeneration,
    });
    expect(reopened.getCard(firstCard.cardId)?.continuations).toEqual(continued.continuations);
  });

  it('rejects an old card snapshot without reactivating it or losing its continuation', () => {
    const store = openStore();
    addSession(store);
    const firstEvent = systemFinal();
    const firstSource = sourceForFinal(firstEvent);
    store.saveStableFinal(firstEvent, firstSource);
    const firstCard = responseCard(firstEvent, firstSource);
    store.saveResponseCard(firstCard);
    const continued = store.appendContinuation(firstCard.cardId, {
      continuationId: 'synthetic-continuation-stale-snapshot-a',
      naturalSupplement: 'The owner still needs confirmation.',
      speakableExpression: 'Who can confirm ownership?',
      sourceIds: [firstSource.sourceId],
      createdAt: laterAt,
    });

    const secondEvent = systemFinal({
      eventId: 'synthetic-system-final-after-continuation',
      utteranceId: 'synthetic-system-utterance-after-continuation',
      occurredAt: latestAt,
      text: 'A later synthetic focus replaces the first one.',
    });
    const secondSource = sourceForFinal(secondEvent);
    store.saveStableFinal(secondEvent, secondSource);
    const secondCard = responseCard(secondEvent, secondSource, {
      cardId: 'synthetic-card-after-continuation',
      focusGeneration: 2,
    });
    store.saveResponseCard(secondCard);

    const before = store.getCards(firstEvent.sessionId, firstEvent.sessionGeneration);
    expect(() => store.saveResponseCard(firstCard)).toThrow(SessionStoreError);
    expect(store.getCards(firstEvent.sessionId, firstEvent.sessionGeneration)).toEqual(before);
    expect(store.getCurrentCard(firstEvent.sessionId, firstEvent.sessionGeneration)?.cardId).toBe(
      secondCard.cardId,
    );
    expect(store.getCard(firstCard.cardId)?.continuations).toEqual(continued.continuations);
  });

  it('keeps corrections independent and persists source-labeled summary and minimal recovery state', () => {
    const store = openStore();
    addSession(store);
    const event = systemFinal();
    const original = sourceForFinal(event);
    store.saveStableFinal(event, original);
    const correction = userCorrection(original);
    store.saveSource(correction);

    const savedSources = store.getSources(event.sessionId, event.sessionGeneration);
    expect(savedSources.map((source) => source.sourceId)).toEqual([
      original.sourceId,
      correction.sourceId,
    ]);
    expect(savedSources[0]).toEqual(original);
    expect(savedSources[1]).toEqual(correction);
    expect(() => store.saveSource(userCorrection(correction, 'synthetic-correction-b'))).toThrow(
      SessionStoreError,
    );
    const derivedSource: Source = {
      formatVersion: CONTRACT_FORMAT_VERSION,
      sourceId: 'synthetic-summary-source-a',
      sessionId: event.sessionId,
      sessionGeneration: event.sessionGeneration,
      text: 'Synthetic derived summary source.',
      availability: 'available',
      sourceKind: 'aiSummary',
      locator: { kind: 'derived', basedOnSourceIds: [original.sourceId] },
      attribution: { kind: 'system' },
      fidelity: 'modelDerived',
      authorizationStatus: 'derived',
    };
    store.saveSource(derivedSource);

    const card = responseCard(event, original, {
      sources: [original, correction],
      updatedAt: latestAt,
    });
    store.saveResponseCard(card);
    const summary = summaryFor(event.sessionId, [original.sourceId, correction.sourceId]);
    expect(store.saveSummary(summary)).toEqual(summary);
    expect(store.getSummaries(event.sessionId, event.sessionGeneration)).toEqual([summary]);
    expect(
      store.getSummaries(event.sessionId, event.sessionGeneration)[0]?.decisions[0]?.disposition,
    ).toBe('proposed');
    const unsupportedConfirmedDecision: MeetingSummary = {
      ...summary,
      summaryId: 'synthetic-summary-derived-only-decision',
      decisions: [
        {
          text: 'A derived claim cannot stand alone as a confirmed decision.',
          sourceIds: [derivedSource.sourceId],
          disposition: 'confirmed',
        },
      ],
    };
    expect(() => store.saveSummary(unsupportedConfirmedDecision)).toThrow(SessionStoreError);

    const recovery = {
      sessionId: event.sessionId,
      sessionGeneration: event.sessionGeneration,
      savedAt: latestAt,
      status: 'observing' as const,
      currentCardId: card.cardId,
      focusGeneration: card.focusGeneration,
    };
    expect(store.saveRecoveryState(recovery)).toEqual(recovery);
    expect(store.getRecoveryState(event.sessionId, event.sessionGeneration)).toEqual(recovery);
    expect(() => store.saveRecoveryState({ ...recovery, status: 'paused' })).toThrow(
      SessionStoreError,
    );
    expect(() =>
      store.saveRecoveryState({ ...recovery, partialText: 'Partial text is not durable state.' }),
    ).toThrow(SessionStoreError);
    expect(() => store.saveSummary({ ...summary, arbitraryField: true })).toThrow(
      SessionStoreError,
    );
  });

  it('cascades one-session and full deletion across reopened files but keeps content-free usage outbox rows', () => {
    const store = openStore();
    addSession(store, sessionRecord('synthetic-session-a', 1));
    addSession(store, sessionRecord('synthetic-session-b', 1));

    const eventA = systemFinal({ sessionId: 'synthetic-session-a' });
    const sourceA = sourceForFinal(eventA);
    store.saveStableFinal(eventA, sourceA);
    const cardA = responseCard(eventA, sourceA);
    store.saveResponseCard(cardA);
    store.saveSummary(summaryFor(eventA.sessionId, [sourceA.sourceId]));
    store.saveRecoveryState({
      sessionId: eventA.sessionId,
      sessionGeneration: eventA.sessionGeneration,
      savedAt: laterAt,
      status: 'observing',
      currentCardId: cardA.cardId,
      focusGeneration: cardA.focusGeneration,
    });

    const eventB = systemFinal({
      sessionId: 'synthetic-session-b',
      eventId: 'synthetic-system-final-session-b',
    });
    const sourceB = sourceForFinal(eventB);
    store.saveStableFinal(eventB, sourceB);
    const cardB = responseCard(eventB, sourceB, { cardId: 'synthetic-card-session-b' });
    store.saveResponseCard(cardB);

    const outboxInput = {
      operationId: 'synthetic-operation-a',
      leaseId: 'synthetic-lease-a',
      usage: { inputTokens: 120, outputTokens: 45 },
      createdAt: laterAt,
    };
    store.recordUsageOutbox(outboxInput);
    store.recordUsageOutbox(outboxInput);
    expect(JSON.stringify(store.listUsageOutbox())).not.toContain(eventA.text);
    expect(store.listUsageOutbox()).toHaveLength(1);

    expect(store.deleteSession('synthetic-session-a')).toBe(true);
    store.close();
    const reopened = openStore();
    expect(reopened.getSession('synthetic-session-a', 1)).toBeNull();
    expect(reopened.getStableFinals('synthetic-session-a', 1)).toEqual([]);
    expect(reopened.getSources('synthetic-session-a', 1)).toEqual([]);
    expect(reopened.getCards('synthetic-session-a', 1)).toEqual([]);
    expect(reopened.getSummaries('synthetic-session-a', 1)).toEqual([]);
    expect(reopened.getRecoveryState('synthetic-session-a', 1)).toBeNull();
    expect(reopened.getCurrentCard('synthetic-session-b', 1)?.cardId).toBe(cardB.cardId);
    expect(reopened.listUsageOutbox()).toHaveLength(1);

    expect(reopened.clearAllSessions()).toBe(1);
    const retainedOutbox = reopened.listUsageOutbox();
    reopened.close();
    const afterClear = openStore();
    expect(afterClear.listSessions()).toEqual([]);
    expect(afterClear.listUsageOutbox()).toEqual(retainedOutbox);
  });

  it('rejects undefined usage metrics while preserving zero, idempotency, and confirmation removal', () => {
    const store = openStore();
    const invalid = {
      operationId: 'synthetic-operation-undefined',
      leaseId: 'synthetic-lease-undefined',
      usage: { inputTokens: undefined },
      createdAt: laterAt,
    };
    expect(() => store.recordUsageOutbox(invalid)).toThrow(SessionStoreError);
    expect(() =>
      store.recordUsageOutbox({
        ...invalid,
        operationId: 'synthetic-operation-partly-undefined',
        usage: { inputTokens: undefined, outputTokens: 0 },
      }),
    ).toThrow(SessionStoreError);
    expect(store.listUsageOutbox()).toEqual([]);

    const valid = {
      operationId: 'synthetic-operation-zero-usage',
      leaseId: 'synthetic-lease-zero-usage',
      usage: { inputTokens: 0 },
      createdAt: laterAt,
    };
    const saved = { ...valid, sendStatus: 'pending' as const };
    expect(store.recordUsageOutbox(valid)).toEqual(saved);
    expect(store.recordUsageOutbox(valid)).toEqual(saved);
    expect(store.listUsageOutbox()).toEqual([saved]);
    expect(store.confirmUsageReported(valid.operationId)).toBe(true);
    expect(store.confirmUsageReported(valid.operationId)).toBe(false);
    expect(store.listUsageOutbox()).toEqual([]);
  });

  it('keeps the first outbox record when the same usage is replayed with a later timestamp', () => {
    const store = openStore();
    const first = {
      operationId: 'synthetic-operation-replay',
      leaseId: 'synthetic-lease-replay',
      usage: { inputTokens: 12, outputTokens: 3 },
      createdAt: laterAt,
    };
    const saved = { ...first, sendStatus: 'pending' as const };
    expect(store.recordUsageOutbox(first)).toEqual(saved);
    store.close();

    const reopened = openStore();
    const laterRetry = { ...first, createdAt: '2026-01-05T09:00:13.000Z' };
    expect(reopened.recordUsageOutbox(laterRetry)).toEqual(saved);
    expect(reopened.listUsageOutbox()).toEqual([saved]);

    expect(() =>
      reopened.recordUsageOutbox({
        ...laterRetry,
        usage: { inputTokens: 13, outputTokens: 3 },
      }),
    ).toThrow(SessionStoreError);
    expect(() =>
      reopened.recordUsageOutbox({ ...laterRetry, leaseId: 'synthetic-lease-other' }),
    ).toThrow(SessionStoreError);
    expect(reopened.listUsageOutbox()).toEqual([saved]);
  });

  it('rejects mixed token and audio-duration metrics without persisting an outbox row', () => {
    const store = openStore();
    const mixed = {
      operationId: 'synthetic-operation-mixed-usage',
      leaseId: 'synthetic-lease-mixed-usage',
      usage: { inputTokens: 1, audioSeconds: 1 },
      createdAt: laterAt,
    };
    expect(() => store.recordUsageOutbox(mixed)).toThrow(SessionStoreError);
    store.close();

    const reopened = openStore();
    expect(reopened.listUsageOutbox()).toEqual([]);
    const zeroDuration = {
      operationId: 'synthetic-operation-zero-duration',
      leaseId: 'synthetic-lease-zero-duration',
      usage: { audioSeconds: 0 },
      createdAt: laterAt,
    };
    expect(reopened.recordUsageOutbox(zeroDuration)).toEqual({
      ...zeroDuration,
      sendStatus: 'pending',
    });
    reopened.close();
    const verified = openStore();
    expect(verified.listUsageOutbox()).toEqual([{ ...zeroDuration, sendStatus: 'pending' }]);
  });
});
