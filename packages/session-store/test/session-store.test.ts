import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONTRACT_FORMAT_VERSION,
  RendererStateSchema,
  ResponseCardSchema,
  toRendererCard,
  type LocalEvent,
  type ResponseCard,
  type Source,
} from '@urgency/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  bindMeetingSessionPersistence,
  MeetingSummarySchema,
  NodeSessionSnapshotSchema,
  SessionStore,
  SessionStoreError,
  type MeetingSummary,
  type NodeSessionSnapshot,
  type SessionRecord,
} from '@urgency/session-store';
import { MIGRATION_ONE, MIGRATION_TWO } from '../src/migrations.js';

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

function summaryFor(
  sessionId: string,
  sourceIds: string[],
  sessionGeneration = 1,
  createdAt = latestAt,
): MeetingSummary {
  const claim = { text: 'Synthetic topic with source labels.', sourceIds };
  return MeetingSummarySchema.parse({
    formatVersion: CONTRACT_FORMAT_VERSION,
    summaryId: `synthetic-summary-${sessionId}`,
    sessionId,
    sessionGeneration,
    createdAt,
    topics: [claim],
    discussionPoints: [{ text: 'A dependency remains open.', sourceIds }],
    decisions: [{ text: 'The date is still proposed.', sourceIds, disposition: 'proposed' }],
    actionItems: [{ text: 'Confirm the dependency.', sourceIds, owner: null }],
    unresolvedQuestions: [{ text: 'Who owns the dependency?', sourceIds }],
  });
}

function nodeSnapshot(input: {
  finals: Array<{ event: FinalEvent; source: Source }>;
  currentCard?: ResponseCard | null;
  history?: ResponseCard[];
  summary?: MeetingSummary | null;
  status?: 'observing' | 'user-speaking' | 'paused' | 'ended';
  updatedAt?: string;
}): NodeSessionSnapshot {
  const currentCard = input.currentCard ?? null;
  const history = input.history ?? [];
  const identity = currentCard ?? history[0] ?? input.finals[0]?.event ?? input.summary ?? null;
  if (identity === null) {
    return NodeSessionSnapshotSchema.parse({
      rendererState: null,
      currentCard: null,
      history: [],
      stableFinals: [],
      summary: null,
    });
  }
  const sessionId = identity.sessionId;
  const sessionGeneration = identity.sessionGeneration;
  const state = RendererStateSchema.parse({
    formatVersion: CONTRACT_FORMAT_VERSION,
    sessionId,
    sessionGeneration,
    status: input.status ?? 'observing',
    inputRoutes: [],
    view:
      currentCard === null
        ? { kind: 'noCard' }
        : {
            kind: currentCard.continuations.length === 0 ? 'response' : 'continuation',
            card: toRendererCard(currentCard),
          },
    history: history.map(toRendererCard),
    updatedAt: input.updatedAt ?? currentCard?.updatedAt ?? latestAt,
  });
  return NodeSessionSnapshotSchema.parse({
    rendererState: state,
    currentCard,
    history,
    stableFinals: input.finals,
    summary: input.summary ?? null,
  });
}

function stateOnlySnapshot(input: {
  sessionId: string;
  sessionGeneration: number;
  status: 'observing' | 'user-speaking' | 'paused' | 'ended';
  updatedAt: string;
  finals?: Array<{ event: FinalEvent; source: Source }>;
}): NodeSessionSnapshot {
  return NodeSessionSnapshotSchema.parse({
    rendererState: RendererStateSchema.parse({
      formatVersion: CONTRACT_FORMAT_VERSION,
      sessionId: input.sessionId,
      sessionGeneration: input.sessionGeneration,
      status: input.status,
      inputRoutes: [],
      view: { kind: 'noCard' },
      history: [],
      updatedAt: input.updatedAt,
    }),
    currentCard: null,
    history: [],
    stableFinals: input.finals ?? [],
    summary: null,
  });
}

function createSnapshotSource(initial: NodeSessionSnapshot) {
  let current = initial;
  const nodeListeners = new Set<(snapshot: NodeSessionSnapshot) => void>();
  const resultListeners = new Set<
    (result: { trace: Array<{ eventType: string; status: string }> }) => void
  >();
  return {
    source: {
      getNodeSnapshot: () => current,
      subscribeNode(listener: (snapshot: NodeSessionSnapshot) => void): () => void {
        nodeListeners.add(listener);
        listener(current);
        return () => nodeListeners.delete(listener);
      },
      subscribeResult(
        listener: (result: { trace: Array<{ eventType: string; status: string }> }) => void,
      ): () => void {
        resultListeners.add(listener);
        return () => resultListeners.delete(listener);
      },
      waitForIdle: async () => undefined,
    },
    apply(snapshot: NodeSessionSnapshot, eventType: string): void {
      current = snapshot;
      const result = { trace: [{ eventType, status: 'applied' }] };
      for (const listener of resultListeners) listener(result);
      for (const listener of nodeListeners) listener(current);
    },
  };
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

  it('upgrades an existing v1 store without replacing its original tables', () => {
    const path = join(temporaryDirectory, 'existing-v1.sqlite');
    const database = new DatabaseSync(path);
    database.exec(MIGRATION_ONE);
    database.exec('PRAGMA user_version = 1');
    database.close();

    const store = remember(new SessionStore(path));
    store.migrate();
    const migratedDatabase = new DatabaseSync(path);
    const version = migratedDatabase.prepare('PRAGMA user_version').get() as {
      user_version: number;
    };
    const tables = migratedDatabase
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    migratedDatabase.close();
    expect(version.user_version).toBe(3);
    expect(tables.map((table) => table.name)).toContain('node_snapshots');
    expect(tables.map((table) => table.name)).toContain('usage_outbox');
    expect(tables.map((table) => table.name)).toContain('deleted_session_fences');
  });

  it('upgrades a v2 store by adding only the deleted-identity fence table', () => {
    const path = join(temporaryDirectory, 'existing-v2.sqlite');
    const database = new DatabaseSync(path);
    database.exec(MIGRATION_ONE);
    database.exec(MIGRATION_TWO);
    database.exec('PRAGMA user_version = 2');
    database.close();

    const store = remember(new SessionStore(path));
    store.migrate();
    const migratedDatabase = new DatabaseSync(path);
    const version = migratedDatabase.prepare('PRAGMA user_version').get() as {
      user_version: number;
    };
    const fences = migratedDatabase
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'deleted_session_fences'",
      )
      .get();
    migratedDatabase.close();
    expect(version.user_version).toBe(3);
    expect(fences).toBeDefined();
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
    const replayedContinuation = store.appendContinuation(firstCard.cardId, {
      continuationId: 'synthetic-continuation-a',
      naturalSupplement: 'The owner of the dependency still needs confirmation.',
      speakableExpression: 'Who can confirm ownership of the dependency?',
      sourceIds: [userSource.sourceId],
      createdAt: laterAt,
    });
    expect(replayedContinuation.continuations).toHaveLength(1);
    expect(() =>
      store.appendContinuation(firstCard.cardId, {
        continuationId: 'synthetic-continuation-a',
        naturalSupplement: 'Conflicting replay.',
        speakableExpression: 'This replay must not replace the first one.',
        sourceIds: [userSource.sourceId],
        createdAt: laterAt,
      }),
    ).toThrow(SessionStoreError);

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
    expect(() => afterClear.ensureSession(sessionRecord('synthetic-session-b', 1))).toThrow(
      SessionStoreError,
    );
    expect(() => afterClear.ensureSession(sessionRecord('synthetic-session-b', 2))).not.toThrow();
    expect(() => afterClear.ensureSession(sessionRecord('synthetic-session-c', 1))).not.toThrow();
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

  it('atomically stores ordered Node snapshots, versions changing summaries, and rejects stale writes', () => {
    const store = openStore();
    const sessionId = 'synthetic-snapshot-session';
    const session = sessionRecord(sessionId, 3);
    store.ensureSession(session);

    const firstEvent = systemFinal({ sessionId, sessionGeneration: 3 });
    const firstSource = sourceForFinal(firstEvent);
    const firstCard = responseCard(firstEvent, firstSource, {
      cardId: 'synthetic-snapshot-card-one',
    });
    const firstSummary = summaryFor(sessionId, [firstSource.sourceId], 3, firstEvent.occurredAt);
    const firstSnapshot = nodeSnapshot({
      finals: [{ event: firstEvent, source: firstSource }],
      currentCard: firstCard,
      summary: firstSummary,
      updatedAt: firstEvent.occurredAt,
    });
    expect(
      store.saveNodeSnapshot(firstSnapshot, {
        sessionId,
        sessionGeneration: 3,
        startedAt: session.startedAt,
        revision: 1,
      }),
    ).toBe(1);

    const secondEvent = microphoneFinal({
      sessionId,
      sessionGeneration: 3,
      eventId: 'synthetic-snapshot-final-two',
      occurredAt: laterAt,
    });
    const secondSource = sourceForFinal(secondEvent);
    const historicalCard = ResponseCardSchema.parse({
      ...firstCard,
      status: 'historical',
      updatedAt: laterAt,
    });
    const correction = userCorrection(secondSource, 'synthetic-snapshot-correction');
    const secondCard = responseCard(secondEvent, secondSource, {
      cardId: 'synthetic-snapshot-card-two',
      focusGeneration: 2,
      sources: [secondSource, correction],
    });
    const latestSummary = summaryFor(
      sessionId,
      [firstSource.sourceId, secondSource.sourceId],
      3,
      secondEvent.occurredAt,
    );
    const secondSnapshot = nodeSnapshot({
      finals: [
        { event: firstEvent, source: firstSource },
        { event: secondEvent, source: secondSource },
      ],
      currentCard: secondCard,
      history: [historicalCard],
      summary: latestSummary,
      updatedAt: secondEvent.occurredAt,
    });
    expect(
      store.saveNodeSnapshot(secondSnapshot, {
        sessionId,
        sessionGeneration: 3,
        startedAt: session.startedAt,
        revision: 2,
      }),
    ).toBe(2);
    expect(() =>
      store.saveNodeSnapshot(firstSnapshot, {
        sessionId,
        sessionGeneration: 3,
        startedAt: session.startedAt,
        revision: 1,
      }),
    ).toThrow(SessionStoreError);

    store.close();
    const reopened = openStore();
    expect(reopened.getStoredNodeSnapshot(sessionId, 3)).toEqual(secondSnapshot);
    expect(reopened.getStableFinals(sessionId, 3)).toEqual([firstEvent, secondEvent]);
    expect(reopened.getSources(sessionId, 3)).toContainEqual(correction);
    expect(reopened.getCards(sessionId, 3).map((card) => [card.cardId, card.status])).toEqual([
      [historicalCard.cardId, 'historical'],
      [secondCard.cardId, 'current'],
    ]);
    expect(reopened.getSummaries(sessionId, 3)).toEqual([
      { ...latestSummary, summaryId: expect.stringMatching(/^snapshot-[a-f0-9]{24}$/u) },
    ]);
    expect(reopened.getRecoveryState(sessionId, 3)).toMatchObject({
      currentCardId: secondCard.cardId,
      focusGeneration: 2,
      status: 'observing',
    });
  });

  it('commits out-of-order finals while retaining the newest summary and terminal state', () => {
    const store = openStore('out-of-order-finals.sqlite');
    const sessionId = 'synthetic-out-of-order-session';
    const sessionGeneration = 4;
    store.ensureSession(sessionRecord(sessionId, sessionGeneration));

    const firstEvent = systemFinal({
      sessionId,
      sessionGeneration,
      eventId: 'synthetic-out-of-order-final-one',
      occurredAt: latestAt,
    });
    const firstSource = sourceForFinal(firstEvent);
    const firstCard = responseCard(firstEvent, firstSource, {
      cardId: 'synthetic-out-of-order-card-one',
    });
    const firstSummary = summaryFor(sessionId, [firstSource.sourceId], sessionGeneration, latestAt);
    const firstSnapshot = nodeSnapshot({
      finals: [{ event: firstEvent, source: firstSource }],
      currentCard: firstCard,
      summary: firstSummary,
      updatedAt: latestAt,
    });
    store.saveNodeSnapshot(firstSnapshot, {
      sessionId,
      sessionGeneration,
      startedAt,
      revision: 1,
    });

    const secondEvent = microphoneFinal({
      sessionId,
      sessionGeneration,
      eventId: 'synthetic-out-of-order-final-two',
      occurredAt: laterAt,
    });
    const secondSource = sourceForFinal(secondEvent);
    const historicalFirst = ResponseCardSchema.parse({ ...firstCard, status: 'historical' });
    const secondCard = responseCard(secondEvent, secondSource, {
      cardId: 'synthetic-out-of-order-card-two',
      focusGeneration: 2,
      createdAt: laterAt,
      updatedAt: laterAt,
    });
    const secondSummary = summaryFor(
      sessionId,
      [firstSource.sourceId, secondSource.sourceId],
      sessionGeneration,
      laterAt,
    );
    const secondSnapshot = nodeSnapshot({
      finals: [
        { event: firstEvent, source: firstSource },
        { event: secondEvent, source: secondSource },
      ],
      currentCard: secondCard,
      history: [historicalFirst],
      summary: secondSummary,
      updatedAt: laterAt,
    });
    expect(
      store.saveNodeSnapshot(secondSnapshot, {
        sessionId,
        sessionGeneration,
        startedAt,
        revision: 2,
      }),
    ).toBe(2);
    expect(store.getStableFinals(sessionId, sessionGeneration)).toHaveLength(2);
    expect(store.getNodeSnapshotRevision(sessionId, sessionGeneration)).toBe(2);
    expect(store.getSession(sessionId, sessionGeneration)?.updatedAt).toBe(latestAt);
    expect(store.getSummaries(sessionId, sessionGeneration)[0]?.createdAt).toBe(latestAt);
    expect(
      store.getSummaries(sessionId, sessionGeneration)[0]?.discussionPoints[0]?.sourceIds,
    ).toEqual([firstSource.sourceId, secondSource.sourceId]);

    const thirdEvent = systemFinal({
      sessionId,
      sessionGeneration,
      eventId: 'synthetic-out-of-order-final-three',
      occurredAt: startedAt,
    });
    const thirdSource = sourceForFinal(thirdEvent);
    const staleSummary = summaryFor(
      sessionId,
      [firstSource.sourceId, secondSource.sourceId],
      sessionGeneration,
      startedAt,
    );
    const staleSummarySnapshot = nodeSnapshot({
      finals: [
        { event: firstEvent, source: firstSource },
        { event: secondEvent, source: secondSource },
        { event: thirdEvent, source: thirdSource },
      ],
      currentCard: secondCard,
      history: [historicalFirst],
      summary: staleSummary,
      updatedAt: startedAt,
    });
    expect(
      store.saveNodeSnapshot(staleSummarySnapshot, {
        sessionId,
        sessionGeneration,
        startedAt,
        revision: 3,
      }),
    ).toBe(3);
    expect(store.getStableFinals(sessionId, sessionGeneration)).toHaveLength(3);
    expect(
      store.getSummaries(sessionId, sessionGeneration)[0]?.discussionPoints[0]?.sourceIds,
    ).toEqual([firstSource.sourceId, secondSource.sourceId]);
    expect(
      store.getStoredNodeSnapshot(sessionId, sessionGeneration)?.summary?.discussionPoints[0]
        ?.sourceIds,
    ).toEqual([firstSource.sourceId, secondSource.sourceId]);

    const fourthEvent = microphoneFinal({
      sessionId,
      sessionGeneration,
      eventId: 'synthetic-out-of-order-final-four',
      occurredAt: '2026-01-05T09:00:01.000Z',
    });
    const fourthSource = sourceForFinal(fourthEvent);
    const currentSummaryWithNewSource = summaryFor(
      sessionId,
      [firstSource.sourceId, secondSource.sourceId, thirdSource.sourceId, fourthSource.sourceId],
      sessionGeneration,
      '2026-01-05T09:00:01.000Z',
    );
    const currentSummarySnapshot = nodeSnapshot({
      finals: [
        { event: firstEvent, source: firstSource },
        { event: secondEvent, source: secondSource },
        { event: thirdEvent, source: thirdSource },
        { event: fourthEvent, source: fourthSource },
      ],
      currentCard: secondCard,
      history: [historicalFirst],
      summary: currentSummaryWithNewSource,
      updatedAt: '2026-01-05T09:00:01.000Z',
    });
    expect(
      store.saveNodeSnapshot(currentSummarySnapshot, {
        sessionId,
        sessionGeneration,
        startedAt,
        revision: 4,
      }),
    ).toBe(4);
    expect(store.getSummaries(sessionId, sessionGeneration)[0]?.createdAt).toBe(latestAt);
    expect(
      store.getSummaries(sessionId, sessionGeneration)[0]?.discussionPoints[0]?.sourceIds,
    ).toEqual([
      firstSource.sourceId,
      secondSource.sourceId,
      thirdSource.sourceId,
      fourthSource.sourceId,
    ]);
    expect(() =>
      store.saveNodeSnapshot(firstSnapshot, {
        sessionId,
        sessionGeneration,
        startedAt,
        revision: 5,
      }),
    ).toThrow(SessionStoreError);

    const endedAt = '2026-01-05T09:00:30.000Z';
    const endedSnapshot = nodeSnapshot({
      finals: [
        { event: firstEvent, source: firstSource },
        { event: secondEvent, source: secondSource },
        { event: thirdEvent, source: thirdSource },
        { event: fourthEvent, source: fourthSource },
      ],
      currentCard: secondCard,
      history: [historicalFirst],
      summary: null,
      status: 'ended',
      updatedAt: endedAt,
    });
    expect(
      store.saveNodeSnapshot(endedSnapshot, {
        sessionId,
        sessionGeneration,
        startedAt,
        revision: 5,
      }),
    ).toBe(5);
    expect(store.getSession(sessionId, sessionGeneration)?.status).toBe('ended');
    expect(
      store.getStoredNodeSnapshot(sessionId, sessionGeneration)?.summary?.discussionPoints[0]
        ?.sourceIds,
    ).toEqual([
      firstSource.sourceId,
      secondSource.sourceId,
      thirdSource.sourceId,
      fourthSource.sourceId,
    ]);
    expect(store.getStableFinals(sessionId, sessionGeneration)).toHaveLength(4);
    expect(
      new Map(
        store.getCards(sessionId, sessionGeneration).map((card) => [card.cardId, card.status]),
      ),
    ).toEqual(
      new Map([
        [historicalFirst.cardId, 'historical'],
        [secondCard.cardId, 'current'],
      ]),
    );
  });

  it('rolls back the entire snapshot when a SQLite write fails and the binding can retry', () => {
    const path = join(temporaryDirectory, 'snapshot-failure.sqlite');
    const store = openStore('snapshot-failure.sqlite');
    const sessionId = 'synthetic-write-failure-session';
    const event = systemFinal({ sessionId });
    const source = sourceForFinal(event);
    const card = responseCard(event, source);
    const snapshot = nodeSnapshot({
      finals: [{ event, source }],
      currentCard: card,
      summary: summaryFor(sessionId, [source.sourceId], 1, event.occurredAt),
      updatedAt: event.occurredAt,
    });
    const listeners = new Set<(value: NodeSessionSnapshot) => void>();
    const meetingSession = {
      getNodeSnapshot: () => snapshot,
      subscribeNode(listener: (value: NodeSessionSnapshot) => void): () => void {
        listeners.add(listener);
        listener(snapshot);
        return () => listeners.delete(listener);
      },
      waitForIdle: async () => undefined,
    };
    const database = new DatabaseSync(path);
    database.exec(`
      CREATE TRIGGER fail_node_snapshot BEFORE INSERT ON node_snapshots
      BEGIN SELECT RAISE(ABORT, 'synthetic snapshot write failure'); END;
    `);
    database.close();

    const binding = bindMeetingSessionPersistence(store, meetingSession, {
      sessionId,
      sessionGeneration: 1,
      startedAt: event.occurredAt,
    });
    expect(binding.getLastError()).toBeInstanceOf(Error);
    expect(store.getStoredNodeSnapshot(sessionId, 1)).toBeNull();
    expect(store.getStableFinals(sessionId, 1)).toEqual([]);
    expect(store.getCards(sessionId, 1)).toEqual([]);
    expect(store.getSummaries(sessionId, 1)).toEqual([]);

    const repairedDatabase = new DatabaseSync(path);
    repairedDatabase.exec('DROP TRIGGER fail_node_snapshot');
    repairedDatabase.close();
    expect(() => binding.flush()).not.toThrow();
    expect(binding.getLastError()).toBeNull();
    expect(store.getStoredNodeSnapshot(sessionId, 1)).toEqual(snapshot);
    binding.unsubscribe();
    expect(listeners.size).toBe(0);
  });

  it('does not persist partial-only renderer churn as repeated full snapshots', () => {
    const store = openStore('partial-binding.sqlite');
    const sessionId = 'synthetic-partial-binding-session';
    let snapshot = nodeSnapshot({
      finals: [],
      currentCard: {
        formatVersion: CONTRACT_FORMAT_VERSION,
        sessionId,
        sessionGeneration: 1,
        cardId: 'synthetic-partial-binding-card',
        focusGeneration: 1,
        status: 'current',
        focus: 'Synthetic stable focus.',
        naturalSupplement: 'Synthetic context.',
        speakableExpression: 'Synthetic response.',
        sources: [
          {
            formatVersion: CONTRACT_FORMAT_VERSION,
            sourceId: 'synthetic-partial-binding-source',
            sessionId,
            sessionGeneration: 1,
            text: 'Synthetic non-transcript source.',
            availability: 'available',
            sourceKind: 'userSupplement',
            locator: { kind: 'userEntry', entryId: 'synthetic-entry', occurredAt: startedAt },
            attribution: { kind: 'user', actorId: 'synthetic-user' },
            fidelity: 'verbatim',
            authorizationStatus: 'authorized',
          },
        ],
        continuations: [],
        createdAt: startedAt,
        updatedAt: startedAt,
        expiresAt: null,
      },
      updatedAt: startedAt,
    });
    const listeners = new Set<(value: NodeSessionSnapshot) => void>();
    const meetingSession = {
      getNodeSnapshot: () => snapshot,
      subscribeNode(listener: (value: NodeSessionSnapshot) => void): () => void {
        listeners.add(listener);
        listener(snapshot);
        return () => listeners.delete(listener);
      },
      waitForIdle: async () => undefined,
    };
    const binding = bindMeetingSessionPersistence(store, meetingSession, {
      sessionId,
      sessionGeneration: 1,
      startedAt,
    });
    expect(store.getNodeSnapshotRevision(sessionId, 1)).toBe(1);

    for (let index = 1; index <= 10; index += 1) {
      snapshot = nodeSnapshot({
        finals: [],
        currentCard: store.getCurrentCard(sessionId, 1),
        status: 'user-speaking',
        updatedAt: `2026-01-05T09:00:${String(index).padStart(2, '0')}.000Z`,
      });
      for (const listener of listeners) listener(snapshot);
    }

    expect(store.getNodeSnapshotRevision(sessionId, 1)).toBe(1);
    expect(store.getStableFinals(sessionId, 1)).toEqual([]);
    expect(store.getStoredNodeSnapshot(sessionId, 1)?.rendererState?.status).toBe('observing');
    binding.unsubscribe();
  });

  it('catches up a failed resume before saving later finals and termination', () => {
    const store = openStore('resume-catchup.sqlite');
    const sessionId = 'synthetic-resume-catchup-session';
    const source = createSnapshotSource(
      stateOnlySnapshot({
        sessionId,
        sessionGeneration: 1,
        status: 'observing',
        updatedAt: startedAt,
      }),
    );
    const binding = bindMeetingSessionPersistence(store, source.source, {
      sessionId,
      sessionGeneration: 1,
      startedAt,
    });
    const database = (store as unknown as { database: DatabaseSync }).database;

    source.apply(
      stateOnlySnapshot({
        sessionId,
        sessionGeneration: 1,
        status: 'paused',
        updatedAt: laterAt,
      }),
      'session.paused',
    );
    expect(store.getSession(sessionId, 1)?.status).toBe('paused');
    const illegalPausedFinal = systemFinal({
      sessionId,
      eventId: 'synthetic-final-while-paused',
      occurredAt: latestAt,
    });
    const illegalPausedSnapshot = stateOnlySnapshot({
      sessionId,
      sessionGeneration: 1,
      status: 'observing',
      updatedAt: latestAt,
      finals: [{ event: illegalPausedFinal, source: sourceForFinal(illegalPausedFinal) }],
    });
    expect(() =>
      store.saveNodeSnapshot(illegalPausedSnapshot, {
        sessionId,
        sessionGeneration: 1,
        startedAt,
        revision: store.getNodeSnapshotRevision(sessionId, 1) + 1,
      }),
    ).toThrow(SessionStoreError);

    database.exec('PRAGMA query_only = ON');
    source.apply(
      stateOnlySnapshot({
        sessionId,
        sessionGeneration: 1,
        status: 'observing',
        updatedAt: latestAt,
      }),
      'session.resumed',
    );
    expect(binding.getLastError()).toBeInstanceOf(Error);
    expect(store.getSession(sessionId, 1)?.status).toBe('paused');
    database.exec('PRAGMA query_only = OFF');

    const final = systemFinal({
      sessionId,
      eventId: 'synthetic-resume-catchup-final',
      occurredAt: '2026-01-05T09:00:21.000Z',
    });
    const finalSource = sourceForFinal(final);
    source.apply(
      stateOnlySnapshot({
        sessionId,
        sessionGeneration: 1,
        status: 'user-speaking',
        updatedAt: '2026-01-05T09:00:21.000Z',
        finals: [{ event: final, source: finalSource }],
      }),
      'asr.utterance.final',
    );
    expect(binding.getLastError()).toBeNull();
    expect(store.getSession(sessionId, 1)?.status).toBe('observing');
    expect(store.getStableFinals(sessionId, 1)).toEqual([final]);

    source.apply(
      stateOnlySnapshot({
        sessionId,
        sessionGeneration: 1,
        status: 'ended',
        updatedAt: '2026-01-05T09:00:30.000Z',
        finals: [{ event: final, source: finalSource }],
      }),
      'session.ended',
    );
    expect(binding.getLastError()).toBeNull();
    expect(store.getSession(sessionId, 1)?.status).toBe('ended');
    const lateFinal = systemFinal({
      sessionId,
      eventId: 'synthetic-resume-catchup-late-final',
      occurredAt: '2026-01-05T09:00:31.000Z',
    });
    expect(() => store.saveStableFinal(lateFinal, sourceForFinal(lateFinal))).toThrow(
      SessionStoreError,
    );
    expect(store.getStableFinals(sessionId, 1)).toEqual([final]);
    binding.unsubscribe();
  });

  it('clears a failed pause write error when resume returns to the persisted fingerprint', () => {
    const store = openStore('resume-same-fingerprint.sqlite');
    const sessionId = 'synthetic-resume-same-fingerprint-session';
    const source = createSnapshotSource(
      stateOnlySnapshot({
        sessionId,
        sessionGeneration: 1,
        status: 'observing',
        updatedAt: startedAt,
      }),
    );
    const binding = bindMeetingSessionPersistence(store, source.source, {
      sessionId,
      sessionGeneration: 1,
      startedAt,
    });
    const database = (store as unknown as { database: DatabaseSync }).database;

    database.exec('PRAGMA query_only = ON');
    source.apply(
      stateOnlySnapshot({
        sessionId,
        sessionGeneration: 1,
        status: 'paused',
        updatedAt: laterAt,
      }),
      'session.paused',
    );
    expect(binding.getLastError()).toBeInstanceOf(Error);
    database.exec('PRAGMA query_only = OFF');

    source.apply(
      stateOnlySnapshot({
        sessionId,
        sessionGeneration: 1,
        status: 'observing',
        updatedAt: latestAt,
      }),
      'session.resumed',
    );
    expect(binding.getLastError()).toBeNull();
    expect(() => binding.flush()).not.toThrow();
    expect(store.getSession(sessionId, 1)?.status).toBe('observing');
    binding.unsubscribe();
  });

  it('rejects new finals and cards when an applied resume snapshot is already ended', () => {
    const store = openStore('resume-ended-content.sqlite');
    const sessionId = 'synthetic-resume-ended-content-session';
    const source = createSnapshotSource(
      stateOnlySnapshot({
        sessionId,
        sessionGeneration: 1,
        status: 'observing',
        updatedAt: startedAt,
      }),
    );
    const binding = bindMeetingSessionPersistence(store, source.source, {
      sessionId,
      sessionGeneration: 1,
      startedAt,
    });
    source.apply(
      stateOnlySnapshot({ sessionId, sessionGeneration: 1, status: 'paused', updatedAt: laterAt }),
      'session.paused',
    );
    const final = systemFinal({
      sessionId,
      eventId: 'synthetic-resume-ended-final',
      occurredAt: latestAt,
    });
    const finalSource = sourceForFinal(final);
    const card = responseCard(final, finalSource, { cardId: 'synthetic-resume-ended-card' });
    source.apply(
      nodeSnapshot({
        finals: [{ event: final, source: finalSource }],
        currentCard: card,
        status: 'ended',
        updatedAt: '2026-01-05T09:00:30.000Z',
      }),
      'session.resumed',
    );

    expect(binding.getLastError()).toBeInstanceOf(SessionStoreError);
    expect(store.getSession(sessionId, 1)?.status).toBe('paused');
    expect(store.getStableFinals(sessionId, 1)).toEqual([]);
    expect(store.getCards(sessionId, 1)).toEqual([]);
    expect(store.getStoredNodeSnapshot(sessionId, 1)?.rendererState?.status).toBe('paused');
    binding.unsubscribe();
  });

  it('hides tombstoned sessions, retries checkpoint deletion on reopen, and blocks late-write resurrection', () => {
    const path = join(temporaryDirectory, 'delete-recovery.sqlite');
    let checkpointAvailable = false;
    const deletedThreads: string[] = [];
    const cleaner = {
      deleteThread(threadId: string): void {
        if (!checkpointAvailable) throw new Error('synthetic checkpoint store unavailable');
        deletedThreads.push(threadId);
      },
    };
    const store = remember(new SessionStore(path, cleaner));
    store.migrate();
    const sessionId = 'synthetic-delete-recovery-session';
    const event = systemFinal({ sessionId });
    const source = sourceForFinal(event);
    const card = responseCard(event, source);
    const snapshot = nodeSnapshot({
      finals: [{ event, source }],
      currentCard: card,
      summary: summaryFor(sessionId, [source.sourceId], 1, event.occurredAt),
      updatedAt: event.occurredAt,
    });
    store.ensureSession(sessionRecord(sessionId, 1));
    store.saveNodeSnapshot(snapshot, {
      sessionId,
      sessionGeneration: 1,
      startedAt: startedAt,
      revision: 1,
    });
    const outbox = {
      operationId: 'synthetic-delete-outbox',
      leaseId: 'synthetic-delete-lease',
      usage: { inputTokens: 3, outputTokens: 2 },
      createdAt: laterAt,
    };
    store.recordUsageOutbox(outbox);

    expect(() => store.deleteSession(sessionId)).toThrow(SessionStoreError);
    expect(store.getSession(sessionId, 1)).toBeNull();
    expect(store.getStoredNodeSnapshot(sessionId, 1)).toBeNull();
    expect(store.getStableFinals(sessionId, 1)).toEqual([]);
    expect(store.getSources(sessionId, 1)).toEqual([]);
    expect(store.getCards(sessionId, 1)).toEqual([]);
    expect(store.getSummaries(sessionId, 1)).toEqual([]);
    expect(store.listSessions()).toEqual([]);
    store.close();

    checkpointAvailable = true;
    const reopened = remember(new SessionStore(path, cleaner));
    reopened.migrate();
    expect(deletedThreads).toEqual([sessionId]);
    expect(reopened.getSession(sessionId, 1)).toBeNull();
    expect(reopened.getStoredNodeSnapshot(sessionId, 1)).toBeNull();
    expect(reopened.getStableFinals(sessionId, 1)).toEqual([]);
    expect(reopened.listUsageOutbox()).toEqual([{ ...outbox, sendStatus: 'pending' }]);
    const staleMeetingSession = {
      getNodeSnapshot: () => snapshot,
      subscribeNode(listener: (value: NodeSessionSnapshot) => void): () => void {
        listener(snapshot);
        return () => undefined;
      },
      waitForIdle: async () => undefined,
    };
    expect(() =>
      bindMeetingSessionPersistence(reopened, staleMeetingSession, {
        sessionId,
        sessionGeneration: 1,
        startedAt,
      }),
    ).toThrow(SessionStoreError);
    expect(() => reopened.ensureSession(sessionRecord(sessionId, 1))).toThrow(SessionStoreError);
    expect(() => reopened.ensureSession(sessionRecord(sessionId, 2))).not.toThrow();
    expect(() =>
      reopened.saveNodeSnapshot(snapshot, {
        sessionId,
        sessionGeneration: 1,
        startedAt,
        revision: 1,
      }),
    ).toThrow(SessionStoreError);
    expect(reopened.getSession(sessionId, 1)).toBeNull();
    expect(reopened.getStoredNodeSnapshot(sessionId, 1)).toBeNull();
  });

  it('fails closed when a checkpoint cleaner returns a rejected Promise', async () => {
    const path = join(temporaryDirectory, 'async-cleaner.sqlite');
    const sessionId = 'synthetic-async-cleaner-session';
    const asyncCleaner = {
      async deleteThread(): Promise<void> {
        throw new Error('synthetic async cleanup failure');
      },
    };
    const store = remember(new SessionStore(path, asyncCleaner));
    store.migrate();
    store.ensureSession(sessionRecord(sessionId, 1));

    expect(() => store.deleteSession(sessionId)).toThrow(SessionStoreError);
    expect(store.getSession(sessionId, 1)).toBeNull();
    await Promise.resolve();
    store.close();

    const missingCleaner = remember(new SessionStore(path));
    expect(() => missingCleaner.migrate()).toThrow(SessionStoreError);
    missingCleaner.close();

    const recovered = remember(new SessionStore(path, { deleteThread: () => undefined }));
    expect(() => recovered.migrate()).not.toThrow();
    expect(recovered.getSession(sessionId, 1)).toBeNull();
    expect(() => recovered.ensureSession(sessionRecord(sessionId, 1))).toThrow(SessionStoreError);
  });

  it('keeps ended sessions terminal while allowing identical duplicate writes', () => {
    const store = openStore();
    const session = sessionRecord();
    store.createSession(session);
    const event = systemFinal();
    const source = sourceForFinal(event);
    store.saveStableFinal(event, source);
    const card = responseCard(event, source);
    store.saveResponseCard(card);
    store.updateSession({ ...session, status: 'ended', updatedAt: laterAt });

    expect(store.saveStableFinal(event, source)).toEqual(source);
    expect(store.saveResponseCard(card)).toEqual(card);
    expect(() =>
      store.updateSession({ ...session, status: 'observing', updatedAt: latestAt }),
    ).toThrow(SessionStoreError);
    const lateEvent = systemFinal({
      eventId: 'synthetic-late-after-end',
      utteranceId: 'synthetic-late-utterance',
      occurredAt: latestAt,
    });
    expect(() => store.saveStableFinal(lateEvent, sourceForFinal(lateEvent))).toThrow(
      SessionStoreError,
    );
  });

  it('keeps the direct summary ID conflict guard while snapshot writes use content versions', () => {
    const store = openStore();
    addSession(store);
    const event = systemFinal();
    const source = sourceForFinal(event);
    store.saveStableFinal(event, source);
    const original = summaryFor(event.sessionId, [source.sourceId], 1, event.occurredAt);
    store.saveSummary(original);
    const conflicting = MeetingSummarySchema.parse({
      ...original,
      discussionPoints: [{ text: 'A different final summary.', sourceIds: [source.sourceId] }],
    });
    expect(() => store.saveSummary(conflicting)).toThrow(SessionStoreError);
    expect(store.getSummaries(event.sessionId, 1)).toEqual([original]);
  });
});
