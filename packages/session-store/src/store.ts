import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  ContinuationSchema,
  IdentifierSchema,
  LocalEventSchema,
  ResponseCardSchema,
  SessionIdentitySchema,
  SourceSchema,
  type LocalEvent,
  type ResponseCard,
  type Source,
} from '@urgency/contracts';
import { z } from 'zod';
import { SessionStoreError } from './errors.js';
import {
  MIGRATION_ONE,
  MIGRATION_THREE,
  MIGRATION_TWO,
  STORE_SCHEMA_VERSION,
} from './migrations.js';
import {
  MeetingSummarySchema,
  SessionRecordSchema,
  SessionRecoveryStateSchema,
  NodeSessionSnapshotSchema,
  UsageOutboxInputSchema,
  UsageOutboxEntrySchema,
  type MeetingSummary,
  type SessionRecord,
  type SessionRecoveryState,
  type NodeSessionSnapshot,
  type UsageOutboxEntry,
} from './schemas.js';

type SessionIdentity = { sessionId: string; sessionGeneration: number };
type SqlRow = Record<string, unknown>;

export interface NodeSnapshotWriteOptions extends SessionIdentity {
  startedAt: string;
  revision: number;
  /** Set only by a live Node binding that observed an applied session.resumed event. */
  resumedFromPause?: boolean;
}

export interface SessionCheckpointCleaner {
  /** Delete all LangGraph checkpoints/writes synchronously for the session thread ID. */
  deleteThread(threadId: string): void;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function parseInput<T>(schema: z.ZodType<T>, input: unknown, label: string): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new SessionStoreError('invalid_input', `Invalid ${label}`);
  }
  return result.data;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function parseJson<T>(schema: z.ZodType<T>, json: string, label: string): T {
  let decoded: unknown;
  try {
    decoded = JSON.parse(json);
  } catch {
    throw new SessionStoreError('conflict', `Stored ${label} is not valid JSON`);
  }
  return parseInput(schema, decoded, `stored ${label}`);
}

function sessionKey(input: unknown): SessionIdentity {
  return parseInput(SessionIdentitySchema, input, 'session identity');
}

function isFinalEvent(
  event: LocalEvent,
): event is Extract<LocalEvent, { type: 'asr.utterance.final' }> {
  return event.type === 'asr.utterance.final';
}

function sourceMatchesFinal(
  source: Source,
  event: Extract<LocalEvent, { type: 'asr.utterance.final' }>,
): boolean {
  if (
    source.sessionId !== event.sessionId ||
    source.sessionGeneration !== event.sessionGeneration ||
    source.text !== event.text
  ) {
    return false;
  }
  const locator = source.locator;
  const commonMatch =
    'inputRoute' in locator &&
    locator.inputRoute === event.inputRoute &&
    'taskId' in locator &&
    locator.taskId === event.taskId &&
    'taskRotationGeneration' in locator &&
    locator.taskRotationGeneration === event.taskRotationGeneration &&
    'utteranceId' in locator &&
    locator.utteranceId === event.utteranceId &&
    'startMs' in locator &&
    locator.startMs === event.startMs &&
    'endMs' in locator &&
    locator.endMs === event.endMs;

  if (event.inputRoute === 'microphone') {
    return source.sourceKind === 'userUtterance' && locator.kind === 'userUtterance' && commonMatch;
  }
  return (
    source.sourceKind === 'meetingQuote' &&
    locator.kind === 'meetingTranscript' &&
    source.attribution.kind === 'meetingParticipant' &&
    source.attribution.participantId === null &&
    commonMatch
  );
}

export class SessionStore {
  private readonly database: DatabaseSync;
  private transactionDepth = 0;
  private closed = false;
  private migrated = false;

  constructor(
    databasePath: string,
    private readonly checkpointCleaner?: SessionCheckpointCleaner,
  ) {
    this.database = new DatabaseSync(databasePath);
    this.database.exec('PRAGMA foreign_keys = ON');
    this.database.exec('PRAGMA temp_store = MEMORY');
  }

  migrate(): void {
    this.assertOpen();
    const versionRow = this.database.prepare('PRAGMA user_version').get() as
      | { user_version: number }
      | undefined;
    if (versionRow === undefined) {
      throw new SessionStoreError('conflict', 'Could not read SQLite schema version');
    }
    let version = versionRow.user_version;
    if (version > STORE_SCHEMA_VERSION) {
      throw new SessionStoreError(
        'unsupported_schema_version',
        `Database schema ${String(version)} is newer than this store`,
      );
    }
    if (version !== 0 && version !== 1 && version !== 2 && version !== STORE_SCHEMA_VERSION) {
      throw new SessionStoreError(
        'unsupported_schema_version',
        `Database schema ${String(version)} is not supported`,
      );
    }

    if (version === 0) {
      this.transaction(() => {
        this.database.exec(MIGRATION_ONE);
        this.database.exec('PRAGMA user_version = 1');
      });
      version = 1;
    }
    if (version === 1) {
      this.transaction(() => {
        this.database.exec(MIGRATION_TWO);
        this.database.exec('PRAGMA user_version = 2');
      });
      version = 2;
    }
    if (version === 2) {
      this.transaction(() => {
        this.database.exec(MIGRATION_THREE);
        this.database.exec(`PRAGMA user_version = ${String(STORE_SCHEMA_VERSION)}`);
      });
    }
    this.migrated = true;
    this.recoverPendingDeletions();
  }

  createSession(input: unknown): SessionRecord {
    this.assertReady();
    const session = parseInput(SessionRecordSchema, input, 'session');
    this.transaction(() => {
      if (this.isDeletionPendingUnsafe(session) || this.isIdentityFencedUnsafe(session)) {
        throw new SessionStoreError('conflict', 'A deleted or deleting session cannot be reopened');
      }
      this.database
        .prepare(
          `INSERT INTO sessions
             (session_id, session_generation, started_at, updated_at, status)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          session.sessionId,
          session.sessionGeneration,
          session.startedAt,
          session.updatedAt,
          session.status,
        );
    });
    return session;
  }

  ensureSession(input: unknown): SessionRecord {
    this.assertReady();
    const requested = parseInput(SessionRecordSchema, input, 'session');
    const existing = this.getSession(requested.sessionId, requested.sessionGeneration);
    if (existing === null) {
      if (this.isDeletionPendingUnsafe(requested) || this.isIdentityFencedUnsafe(requested)) {
        throw new SessionStoreError('conflict', 'A deleted or deleting session cannot be reopened');
      }
      return this.createSession(requested);
    }
    if (existing.startedAt !== requested.startedAt) {
      throw new SessionStoreError('conflict', 'A session identity cannot change its start time');
    }
    if (existing.status === 'ended') {
      throw new SessionStoreError('conflict', 'An ended session cannot be reopened');
    }
    return existing;
  }

  updateSession(input: unknown): SessionRecord {
    this.assertReady();
    const update = parseInput(SessionRecordSchema, input, 'session update');
    this.transaction(() => {
      const existing = this.getSession(update.sessionId, update.sessionGeneration);
      if (existing === null) {
        throw new SessionStoreError('not_found', 'Session does not exist');
      }
      if (existing.startedAt !== update.startedAt) {
        throw new SessionStoreError('conflict', 'A session start time cannot change');
      }
      if (Date.parse(update.updatedAt) < Date.parse(existing.updatedAt)) {
        throw new SessionStoreError(
          'conflict',
          'A stale session snapshot cannot replace newer state',
        );
      }
      if (existing.status === 'ended' && update.status !== 'ended') {
        throw new SessionStoreError('conflict', 'An ended session cannot be reopened');
      }
      const result = this.database
        .prepare(
          `UPDATE sessions SET started_at = ?, updated_at = ?, status = ?
           WHERE session_id = ? AND session_generation = ?`,
        )
        .run(
          update.startedAt,
          update.updatedAt,
          update.status,
          update.sessionId,
          update.sessionGeneration,
        );
      if (Number(result.changes) === 0) {
        throw new SessionStoreError('not_found', 'Session does not exist');
      }
    });
    return update;
  }

  getSession(sessionId: string, sessionGeneration: number): SessionRecord | null {
    this.assertReady();
    const identity = sessionKey({ sessionId, sessionGeneration });
    const row = this.database
      .prepare(
        `SELECT session_id, session_generation, started_at, updated_at, status
         FROM sessions WHERE session_id = ? AND session_generation = ?
           AND NOT EXISTS (SELECT 1 FROM session_deletions d
                           WHERE d.session_id = sessions.session_id
                             AND d.session_generation = sessions.session_generation)`,
      )
      .get(identity.sessionId, identity.sessionGeneration) as SqlRow | undefined;
    if (row === undefined) return null;
    return SessionRecordSchema.parse({
      sessionId: row.session_id,
      sessionGeneration: row.session_generation,
      startedAt: row.started_at,
      updatedAt: row.updated_at,
      status: row.status,
    });
  }

  listSessions(): SessionRecord[] {
    this.assertReady();
    const rows = this.database
      .prepare(
        `SELECT session_id, session_generation, started_at, updated_at, status
         FROM sessions
         WHERE NOT EXISTS (SELECT 1 FROM session_deletions d
                           WHERE d.session_id = sessions.session_id
                             AND d.session_generation = sessions.session_generation)
         ORDER BY started_at, session_id, session_generation`,
      )
      .all() as SqlRow[];
    return rows.map((row) =>
      SessionRecordSchema.parse({
        sessionId: row.session_id,
        sessionGeneration: row.session_generation,
        startedAt: row.started_at,
        updatedAt: row.updated_at,
        status: row.status,
      }),
    );
  }

  getNodeSnapshotRevision(sessionIdInput: unknown, sessionGenerationInput: unknown): number {
    this.assertReady();
    const identity = sessionKey({
      sessionId: sessionIdInput,
      sessionGeneration: sessionGenerationInput,
    });
    if (this.isDeletionPendingUnsafe(identity)) return 0;
    const row = this.database
      .prepare(
        `SELECT revision FROM node_snapshots
         WHERE session_id = ? AND session_generation = ?`,
      )
      .get(identity.sessionId, identity.sessionGeneration) as SqlRow | undefined;
    return row === undefined ? 0 : Number(row.revision);
  }

  getStoredNodeSnapshot(
    sessionIdInput: unknown,
    sessionGenerationInput: unknown,
  ): NodeSessionSnapshot | null {
    this.assertReady();
    const identity = sessionKey({
      sessionId: sessionIdInput,
      sessionGeneration: sessionGenerationInput,
    });
    if (this.isDeletionPendingUnsafe(identity)) return null;
    const row = this.database
      .prepare(
        `SELECT payload_json FROM node_snapshots
         WHERE session_id = ? AND session_generation = ?`,
      )
      .get(identity.sessionId, identity.sessionGeneration) as SqlRow | undefined;
    return row === undefined
      ? null
      : parseJson(NodeSessionSnapshotSchema, String(row.payload_json), 'node snapshot');
  }

  saveNodeSnapshot(snapshotInput: unknown, optionsInput: NodeSnapshotWriteOptions): number {
    this.assertReady();
    const snapshot = parseInput(NodeSessionSnapshotSchema, snapshotInput, 'node snapshot');
    const options = parseInput(
      z
        .object({
          sessionId: IdentifierSchema,
          sessionGeneration: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
          startedAt: z.string().datetime({ offset: true }),
          revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
          resumedFromPause: z.boolean().optional(),
        })
        .strict(),
      optionsInput,
      'snapshot write options',
    );
    const state = snapshot.rendererState;
    if (state === null) {
      return this.getNodeSnapshotRevision(options.sessionId, options.sessionGeneration);
    }
    if (
      state.sessionId !== options.sessionId ||
      state.sessionGeneration !== options.sessionGeneration
    ) {
      throw new SessionStoreError(
        'invalid_input',
        'Node snapshot does not match its session identity',
      );
    }

    return this.transaction(() => {
      const identity = {
        sessionId: options.sessionId,
        sessionGeneration: options.sessionGeneration,
      };
      const session = this.requireSession(identity);
      const stored = this.database
        .prepare(
          `SELECT revision, payload_json FROM node_snapshots
           WHERE session_id = ? AND session_generation = ?`,
        )
        .get(identity.sessionId, identity.sessionGeneration) as SqlRow | undefined;
      let previous: NodeSessionSnapshot | null = null;
      if (stored !== undefined) {
        const existingRevision = Number(stored.revision);
        const existingJson = String(stored.payload_json);
        if (existingJson === canonicalJson(snapshot)) return existingRevision;
        if (session.status === 'ended') {
          throw new SessionStoreError('conflict', 'An ended session snapshot cannot change');
        }
        if (options.revision !== existingRevision + 1) {
          throw new SessionStoreError(
            'conflict',
            'A stale or out-of-order node snapshot was rejected',
          );
        }
        previous = parseJson(NodeSessionSnapshotSchema, existingJson, 'node snapshot');
        this.assertSnapshotAppendOnly(previous, snapshot);
      } else if (options.revision !== 1) {
        throw new SessionStoreError('conflict', 'The first node snapshot revision must be one');
      }

      const nextStatus = this.sessionStatusFromRenderer(state.status);
      const resuming = session.status === 'paused' && options.resumedFromPause === true;
      if (resuming && nextStatus === 'ended' && previous !== null) {
        this.assertResumeTerminationHasNoNewContent(previous, snapshot);
      }
      if (session.status === 'paused' && nextStatus === 'observing' && !resuming) {
        throw new SessionStoreError(
          'conflict',
          'A paused session requires an applied resume event before new state can be saved',
        );
      }
      const snapshotUpdatedAt = previous?.rendererState?.updatedAt ?? session.updatedAt;
      const previousUpdatedAt =
        Date.parse(snapshotUpdatedAt) > Date.parse(session.updatedAt)
          ? snapshotUpdatedAt
          : session.updatedAt;
      const persistedUpdatedAt =
        Date.parse(state.updatedAt) < Date.parse(previousUpdatedAt)
          ? previousUpdatedAt
          : state.updatedAt;
      let durableSummary = snapshot.summary;
      if (previous?.summary !== null && previous?.summary !== undefined) {
        if (snapshot.summary === null) {
          durableSummary = previous.summary;
        } else if (
          Date.parse(snapshot.summary.createdAt) < Date.parse(previous.summary.createdAt)
        ) {
          if (this.summaryReferencesNewFinals(previous, snapshot)) {
            durableSummary = { ...snapshot.summary, createdAt: previous.summary.createdAt };
          } else {
            durableSummary = previous.summary;
          }
        }
      }
      let durableSnapshot = NodeSessionSnapshotSchema.parse({
        ...snapshot,
        rendererState: { ...state, updatedAt: persistedUpdatedAt },
        summary: durableSummary,
      });
      if (resuming && (nextStatus === 'observing' || nextStatus === 'ended')) {
        this.updateSession({ ...session, status: 'observing', updatedAt: persistedUpdatedAt });
      }
      for (const record of durableSnapshot.stableFinals) {
        if (record.event.type !== 'asr.utterance.final') {
          throw new SessionStoreError('invalid_input', 'Node snapshot contains a non-final event');
        }
        this.saveStableFinal(record.event, record.source);
      }
      const snapshotCards = [
        ...(durableSnapshot.currentCard === null ? [] : [durableSnapshot.currentCard]),
        ...durableSnapshot.history,
      ];
      const transcriptSourceIds = new Set(
        durableSnapshot.stableFinals.map((record) => record.source.sourceId),
      );
      for (const card of snapshotCards) {
        for (const source of card.sources) {
          if (!transcriptSourceIds.has(source.sourceId)) this.saveSource(source);
        }
      }
      if (durableSnapshot.currentCard !== null) this.saveResponseCard(durableSnapshot.currentCard);
      for (const card of durableSnapshot.history) this.saveResponseCard(card);
      if (
        durableSnapshot.summary !== null &&
        (previous?.summary === null ||
          previous?.summary === undefined ||
          canonicalJson(durableSnapshot.summary) !== canonicalJson(previous.summary))
      ) {
        const candidateSummary = durableSnapshot.summary;
        try {
          this.transaction(() => this.replaceSnapshotSummary(candidateSummary));
        } catch {
          const previousSummary =
            previous?.summary ??
            this.getSummaries(identity.sessionId, identity.sessionGeneration).at(-1) ??
            null;
          durableSnapshot = NodeSessionSnapshotSchema.parse({
            ...durableSnapshot,
            summary: previousSummary,
          });
        }
      }
      this.updateSession({
        ...session,
        status: nextStatus,
        updatedAt: persistedUpdatedAt,
      });
      this.saveRecoveryState({
        sessionId: identity.sessionId,
        sessionGeneration: identity.sessionGeneration,
        savedAt: persistedUpdatedAt,
        status: nextStatus,
        currentCardId: durableSnapshot.currentCard?.cardId ?? null,
        focusGeneration: durableSnapshot.currentCard?.focusGeneration ?? null,
      });
      this.database
        .prepare(
          `INSERT INTO node_snapshots
             (session_id, session_generation, revision, updated_at, payload_json)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(session_id, session_generation) DO UPDATE SET
             revision = excluded.revision, updated_at = excluded.updated_at,
             payload_json = excluded.payload_json`,
        )
        .run(
          identity.sessionId,
          identity.sessionGeneration,
          options.revision,
          persistedUpdatedAt,
          canonicalJson(durableSnapshot),
        );
      return options.revision;
    });
  }

  saveStableFinal(eventInput: unknown, sourceInput: unknown): Source {
    this.assertReady();
    const event = parseInput(LocalEventSchema, eventInput, 'local event');
    if (!isFinalEvent(event)) {
      throw new SessionStoreError('invalid_input', 'Only a stable ASR final can be stored');
    }
    const source = parseInput(SourceSchema, sourceInput, 'source');
    if (!sourceMatchesFinal(source, event)) {
      throw new SessionStoreError('invalid_input', 'Source does not match the stable final');
    }

    const identity = {
      sessionId: event.sessionId,
      sessionGeneration: event.sessionGeneration,
    };
    this.transaction(() => {
      this.requireSession(identity);
      const eventJson = canonicalJson(event);
      const existingFinal = this.database
        .prepare(
          `SELECT event_json, source_id FROM stable_finals
           WHERE session_id = ? AND session_generation = ? AND event_id = ?`,
        )
        .get(event.sessionId, event.sessionGeneration, event.eventId) as SqlRow | undefined;
      if (existingFinal !== undefined) {
        if (existingFinal.event_json !== eventJson || existingFinal.source_id !== source.sourceId) {
          throw new SessionStoreError('conflict', 'Event ID already has different stable content');
        }
        const existingSource = this.getSourceUnsafe({ ...identity, sourceId: source.sourceId });
        if (existingSource === null || canonicalJson(existingSource) !== canonicalJson(source)) {
          throw new SessionStoreError('conflict', 'Event source already has different content');
        }
      } else {
        this.requireWritableSession(identity);
        this.insertSource(source);
        this.database
          .prepare(
            `INSERT INTO stable_finals
               (event_id, session_id, session_generation, source_id, event_json)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(event.eventId, event.sessionId, event.sessionGeneration, source.sourceId, eventJson);
      }
    });
    return source;
  }

  saveSource(input: unknown): Source {
    this.assertReady();
    const source = parseInput(SourceSchema, input, 'source');
    if (source.sourceKind === 'meetingQuote' || source.sourceKind === 'userUtterance') {
      throw new SessionStoreError(
        'invalid_input',
        'Transcript sources must be bound to a stable final event',
      );
    }
    this.transaction(() => {
      this.requireSession(source);
      const existing = this.getSourceUnsafe({
        sessionId: source.sessionId,
        sessionGeneration: source.sessionGeneration,
        sourceId: source.sourceId,
      });
      if (existing !== null) {
        if (canonicalJson(existing) !== canonicalJson(source)) {
          throw new SessionStoreError('conflict', 'Source ID already has different content');
        }
        return;
      }
      this.requireWritableSession(source);
      this.insertSource(source);
    });
    return source;
  }

  getSources(sessionId: string, sessionGeneration: number): Source[] {
    this.assertReady();
    const identity = sessionKey({ sessionId, sessionGeneration });
    if (this.isDeletionPendingUnsafe(identity)) return [];
    const rows = this.database
      .prepare(
        `SELECT payload_json FROM sources
         WHERE session_id = ? AND session_generation = ? ORDER BY rowid`,
      )
      .all(identity.sessionId, identity.sessionGeneration) as SqlRow[];
    return rows.map((row) => parseJson(SourceSchema, String(row.payload_json), 'source'));
  }

  getStableFinals(
    sessionId: string,
    sessionGeneration: number,
  ): Array<Extract<LocalEvent, { type: 'asr.utterance.final' }>> {
    this.assertReady();
    const identity = sessionKey({ sessionId, sessionGeneration });
    if (this.isDeletionPendingUnsafe(identity)) return [];
    const rows = this.database
      .prepare(
        `SELECT event_json FROM stable_finals
         WHERE session_id = ? AND session_generation = ? ORDER BY rowid`,
      )
      .all(identity.sessionId, identity.sessionGeneration) as SqlRow[];
    return rows.map((row) => {
      const event = parseJson(LocalEventSchema, String(row.event_json), 'stable final');
      if (!isFinalEvent(event)) {
        throw new SessionStoreError('conflict', 'Stored transcript is not a stable final');
      }
      return event;
    });
  }

  saveResponseCard(input: unknown): ResponseCard {
    this.assertReady();
    const card = parseInput(ResponseCardSchema, input, 'response card');
    this.transaction(() => this.writeCard(card));
    return card;
  }

  appendContinuation(cardIdInput: unknown, continuationInput: unknown): ResponseCard {
    this.assertReady();
    const cardId = parseInput(IdentifierSchema, cardIdInput, 'card ID');
    const continuation = parseInput(ContinuationSchema, continuationInput, 'continuation');
    return this.transaction(() => {
      const row = this.database
        .prepare(`SELECT payload_json FROM response_cards WHERE card_id = ? AND status = 'current'`)
        .get(cardId) as SqlRow | undefined;
      if (row === undefined) {
        throw new SessionStoreError('not_found', 'Current response card does not exist');
      }
      const current = parseJson(ResponseCardSchema, String(row.payload_json), 'response card');
      if (this.isDeletionPendingUnsafe(current)) {
        throw new SessionStoreError('not_found', 'Current response card does not exist');
      }
      const existingContinuation = current.continuations.find(
        (item) => item.continuationId === continuation.continuationId,
      );
      if (existingContinuation !== undefined) {
        if (canonicalJson(existingContinuation) !== canonicalJson(continuation)) {
          throw new SessionStoreError('conflict', 'Continuation ID already has different content');
        }
        return current;
      }
      this.requireWritableSession(current);
      if (Date.parse(continuation.createdAt) < Date.parse(current.updatedAt)) {
        throw new SessionStoreError('conflict', 'A stale continuation cannot update a card');
      }
      const knownSources = new Map(current.sources.map((source) => [source.sourceId, source]));
      for (const sourceId of continuation.sourceIds) {
        const stored = this.getSourceUnsafe({
          sessionId: current.sessionId,
          sessionGeneration: current.sessionGeneration,
          sourceId,
        });
        if (stored === null) {
          throw new SessionStoreError('not_found', 'Continuation source does not exist');
        }
        knownSources.set(sourceId, stored);
      }
      const updated = ResponseCardSchema.parse({
        ...current,
        sources: [...knownSources.values()],
        continuations: [...current.continuations, continuation],
        updatedAt: continuation.createdAt,
      });
      this.writeCard(updated);
      return updated;
    });
  }

  getCard(cardIdInput: unknown): ResponseCard | null {
    this.assertReady();
    const cardId = parseInput(IdentifierSchema, cardIdInput, 'card ID');
    const row = this.database
      .prepare('SELECT payload_json FROM response_cards WHERE card_id = ?')
      .get(cardId) as SqlRow | undefined;
    if (row === undefined) return null;
    const card = parseJson(ResponseCardSchema, String(row.payload_json), 'response card');
    return this.isDeletionPendingUnsafe(card) ? null : card;
  }

  getCurrentCard(sessionId: string, sessionGeneration: number): ResponseCard | null {
    this.assertReady();
    const identity = sessionKey({ sessionId, sessionGeneration });
    if (this.isDeletionPendingUnsafe(identity)) return null;
    const row = this.database
      .prepare(
        `SELECT payload_json FROM response_cards
         WHERE session_id = ? AND session_generation = ? AND status = 'current'`,
      )
      .get(identity.sessionId, identity.sessionGeneration) as SqlRow | undefined;
    return row === undefined
      ? null
      : parseJson(ResponseCardSchema, String(row.payload_json), 'response card');
  }

  getCards(sessionId: string, sessionGeneration: number): ResponseCard[] {
    this.assertReady();
    const identity = sessionKey({ sessionId, sessionGeneration });
    if (this.isDeletionPendingUnsafe(identity)) return [];
    const rows = this.database
      .prepare(
        `SELECT payload_json FROM response_cards
         WHERE session_id = ? AND session_generation = ? ORDER BY created_at, card_id`,
      )
      .all(identity.sessionId, identity.sessionGeneration) as SqlRow[];
    return rows.map((row) =>
      parseJson(ResponseCardSchema, String(row.payload_json), 'response card'),
    );
  }

  saveSummary(input: unknown): MeetingSummary {
    this.assertReady();
    const summary = parseInput(MeetingSummarySchema, input, 'meeting summary');
    this.transaction(() => {
      this.requireSession(summary);
      const sourceIds = this.summarySourceIds(summary);
      const savedSources = new Map<string, Source>();
      for (const sourceId of sourceIds) {
        const source = this.getSourceUnsafe({ ...summary, sourceId });
        if (source === null) {
          throw new SessionStoreError('not_found', 'Summary source does not exist');
        }
        savedSources.set(sourceId, source);
      }
      for (const decision of summary.decisions) {
        if (
          decision.disposition === 'confirmed' &&
          decision.sourceIds.every(
            (sourceId) => savedSources.get(sourceId)?.sourceKind === 'aiSummary',
          )
        ) {
          throw new SessionStoreError(
            'invalid_input',
            'A confirmed decision must cite a non-summary source',
          );
        }
      }
      const payloadJson = canonicalJson(summary);
      const existing = this.database
        .prepare('SELECT payload_json FROM meeting_summaries WHERE summary_id = ?')
        .get(summary.summaryId) as SqlRow | undefined;
      if (existing !== undefined) {
        if (existing.payload_json !== payloadJson) {
          throw new SessionStoreError('conflict', 'Summary ID already has different content');
        }
        return;
      }
      this.requireWritableSession(summary);
      this.database
        .prepare(
          `INSERT INTO meeting_summaries
             (summary_id, session_id, session_generation, created_at, payload_json)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          summary.summaryId,
          summary.sessionId,
          summary.sessionGeneration,
          summary.createdAt,
          payloadJson,
        );
      const insertReference = this.database.prepare(
        `INSERT INTO summary_source_refs
           (summary_id, source_id, session_id, session_generation)
         VALUES (?, ?, ?, ?)`,
      );
      for (const sourceId of sourceIds) {
        insertReference.run(
          summary.summaryId,
          sourceId,
          summary.sessionId,
          summary.sessionGeneration,
        );
      }
    });
    return summary;
  }

  getSummaries(sessionId: string, sessionGeneration: number): MeetingSummary[] {
    this.assertReady();
    const identity = sessionKey({ sessionId, sessionGeneration });
    if (this.isDeletionPendingUnsafe(identity)) return [];
    const rows = this.database
      .prepare(
        `SELECT payload_json FROM meeting_summaries
         WHERE session_id = ? AND session_generation = ? ORDER BY created_at, summary_id`,
      )
      .all(identity.sessionId, identity.sessionGeneration) as SqlRow[];
    return rows.map((row) => parseJson(MeetingSummarySchema, String(row.payload_json), 'summary'));
  }

  saveRecoveryState(input: unknown): SessionRecoveryState {
    this.assertReady();
    const recovery = parseInput(SessionRecoveryStateSchema, input, 'recovery state');
    this.transaction(() => {
      this.requireSession(recovery);
      const session = this.getSession(recovery.sessionId, recovery.sessionGeneration);
      if (session?.status !== recovery.status) {
        throw new SessionStoreError('invalid_input', 'Recovery state must match session status');
      }
      if (recovery.currentCardId !== null) {
        const card = this.getCardUnsafe(recovery.currentCardId);
        if (
          card === null ||
          card.status !== 'current' ||
          card.sessionId !== recovery.sessionId ||
          card.sessionGeneration !== recovery.sessionGeneration ||
          card.focusGeneration !== recovery.focusGeneration
        ) {
          throw new SessionStoreError(
            'invalid_input',
            'Recovery state must reference its current card',
          );
        }
      }
      this.database
        .prepare(
          `INSERT INTO session_recovery
             (session_id, session_generation, current_card_id, payload_json)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(session_id, session_generation)
           DO UPDATE SET current_card_id = excluded.current_card_id,
                         payload_json = excluded.payload_json`,
        )
        .run(
          recovery.sessionId,
          recovery.sessionGeneration,
          recovery.currentCardId,
          canonicalJson(recovery),
        );
    });
    return recovery;
  }

  getRecoveryState(sessionId: string, sessionGeneration: number): SessionRecoveryState | null {
    this.assertReady();
    const identity = sessionKey({ sessionId, sessionGeneration });
    if (this.isDeletionPendingUnsafe(identity)) return null;
    const row = this.database
      .prepare(
        `SELECT payload_json FROM session_recovery
         WHERE session_id = ? AND session_generation = ?`,
      )
      .get(identity.sessionId, identity.sessionGeneration) as SqlRow | undefined;
    return row === undefined
      ? null
      : parseJson(SessionRecoveryStateSchema, String(row.payload_json), 'recovery state');
  }

  recordUsageOutbox(input: unknown): UsageOutboxEntry {
    this.assertReady();
    const usage = parseInput(UsageOutboxInputSchema, input, 'usage outbox entry');
    const entry = UsageOutboxEntrySchema.parse({ ...usage, sendStatus: 'pending' });
    return this.transaction(() => {
      const existing = this.database
        .prepare(
          `SELECT lease_id, usage_json, created_at FROM usage_outbox
           WHERE operation_id = ?`,
        )
        .get(entry.operationId) as SqlRow | undefined;
      const usageJson = canonicalJson(entry.usage);
      if (existing !== undefined) {
        if (existing.lease_id !== entry.leaseId || existing.usage_json !== usageJson) {
          throw new SessionStoreError('conflict', 'Operation ID already has different usage');
        }
        return { ...entry, createdAt: String(existing.created_at) };
      }
      this.database
        .prepare(
          `INSERT INTO usage_outbox
             (operation_id, lease_id, usage_json, created_at, send_status)
           VALUES (?, ?, ?, ?, 'pending')`,
        )
        .run(entry.operationId, entry.leaseId, usageJson, entry.createdAt);
      return entry;
    });
  }

  listUsageOutbox(): UsageOutboxEntry[] {
    this.assertReady();
    const rows = this.database
      .prepare(
        `SELECT operation_id, lease_id, usage_json, created_at, send_status
         FROM usage_outbox ORDER BY created_at, operation_id`,
      )
      .all() as SqlRow[];
    return rows.map((row) =>
      UsageOutboxEntrySchema.parse({
        operationId: row.operation_id,
        leaseId: row.lease_id,
        usage: JSON.parse(String(row.usage_json)) as unknown,
        createdAt: row.created_at,
        sendStatus: row.send_status,
      }),
    );
  }

  confirmUsageReported(operationIdInput: unknown): boolean {
    this.assertReady();
    const operationId = parseInput(IdentifierSchema, operationIdInput, 'operation ID');
    const result = this.database
      .prepare('DELETE FROM usage_outbox WHERE operation_id = ?')
      .run(operationId);
    return Number(result.changes) > 0;
  }

  deleteSession(sessionIdInput: unknown): boolean {
    this.assertReady();
    const sessionId = parseInput(IdentifierSchema, sessionIdInput, 'session ID');
    if (this.checkpointCleaner === undefined) {
      return this.transaction(() => {
        const rows = this.database
          .prepare('SELECT session_generation FROM sessions WHERE session_id = ?')
          .all(sessionId) as SqlRow[];
        for (const row of rows) {
          this.insertDeletionFence({
            sessionId,
            sessionGeneration: Number(row.session_generation),
          });
        }
        const result = this.database
          .prepare('DELETE FROM sessions WHERE session_id = ?')
          .run(sessionId);
        return Number(result.changes) > 0;
      });
    }
    const rows = this.database
      .prepare('SELECT session_generation FROM sessions WHERE session_id = ?')
      .all(sessionId) as SqlRow[];
    const alreadyPending = this.database
      .prepare('SELECT 1 AS present FROM session_deletions WHERE session_id = ? LIMIT 1')
      .get(sessionId);
    if (rows.length === 0 && alreadyPending === undefined) return false;
    this.transaction(() => {
      this.database
        .prepare(
          `INSERT OR IGNORE INTO session_deletions(session_id, session_generation, requested_at)
           SELECT session_id, session_generation, updated_at FROM sessions WHERE session_id = ?`,
        )
        .run(sessionId);
    });
    this.recoverPendingDeletions();
    return true;
  }

  clearAllSessions(): number {
    this.assertReady();
    if (this.checkpointCleaner === undefined) {
      return this.transaction(() => {
        const rows = this.database
          .prepare('SELECT session_id, session_generation FROM sessions')
          .all() as SqlRow[];
        for (const row of rows) {
          this.insertDeletionFence({
            sessionId: String(row.session_id),
            sessionGeneration: Number(row.session_generation),
          });
        }
        const result = this.database.prepare('DELETE FROM sessions').run();
        return Number(result.changes);
      });
    }
    this.transaction(() => {
      this.database
        .prepare(
          `INSERT OR IGNORE INTO session_deletions(session_id, session_generation, requested_at)
           SELECT session_id, session_generation, updated_at FROM sessions`,
        )
        .run();
    });
    return this.recoverPendingDeletions();
  }

  recoverPendingDeletions(): number {
    this.assertReady();
    const rows = this.database
      .prepare(
        `SELECT session_id, session_generation FROM session_deletions
         ORDER BY requested_at, session_id, session_generation`,
      )
      .all() as SqlRow[];
    if (rows.length > 0 && this.checkpointCleaner === undefined) {
      throw new SessionStoreError(
        'conflict',
        'Pending session deletion requires its checkpoint cleanup adapter',
      );
    }
    let completed = 0;
    for (const row of rows) {
      const identity = {
        sessionId: String(row.session_id),
        sessionGeneration: Number(row.session_generation),
      };
      try {
        const cleanupResult: unknown = this.checkpointCleaner?.deleteThread(identity.sessionId);
        if (isPromiseLike(cleanupResult)) {
          void Promise.resolve(cleanupResult).catch(() => undefined);
          throw new SessionStoreError(
            'conflict',
            'Checkpoint cleaner must finish synchronously; deletion remains pending',
          );
        }
        this.transaction(() => {
          this.insertDeletionFence(identity);
          this.database
            .prepare('DELETE FROM sessions WHERE session_id = ? AND session_generation = ?')
            .run(identity.sessionId, identity.sessionGeneration);
          this.database
            .prepare(
              'DELETE FROM session_deletions WHERE session_id = ? AND session_generation = ?',
            )
            .run(identity.sessionId, identity.sessionGeneration);
        });
        completed += 1;
      } catch {
        throw new SessionStoreError(
          'conflict',
          'Session deletion is pending checkpoint cleanup and will be retried on startup',
        );
      }
    }
    return completed;
  }

  close(): void {
    if (this.closed) return;
    this.database.close();
    this.closed = true;
    this.migrated = false;
  }

  private sessionStatusFromRenderer(
    status: 'observing' | 'user-speaking' | 'paused' | 'ended',
  ): 'observing' | 'paused' | 'ended' {
    return status === 'paused' || status === 'ended' ? status : 'observing';
  }

  private assertSnapshotAppendOnly(previous: NodeSessionSnapshot, next: NodeSessionSnapshot): void {
    const oldState = previous.rendererState;
    const newState = next.rendererState;
    if (oldState === null || newState === null) {
      throw new SessionStoreError('conflict', 'A saved node session cannot be reset');
    }
    const hasStableFinalAppend = next.stableFinals.length > previous.stableFinals.length;
    const hasForwardProgress =
      hasStableFinalAppend ||
      oldState.status !== newState.status ||
      this.hasCardSnapshotProgress(previous, next);
    if (
      oldState.sessionId !== newState.sessionId ||
      oldState.sessionGeneration !== newState.sessionGeneration ||
      (Date.parse(newState.updatedAt) < Date.parse(oldState.updatedAt) && !hasForwardProgress)
    ) {
      throw new SessionStoreError('conflict', 'A stale node snapshot cannot replace newer state');
    }
    if (next.stableFinals.length < previous.stableFinals.length) {
      throw new SessionStoreError('conflict', 'A node snapshot cannot remove stable finals');
    }
    for (let index = 0; index < previous.stableFinals.length; index += 1) {
      if (canonicalJson(previous.stableFinals[index]) !== canonicalJson(next.stableFinals[index])) {
        throw new SessionStoreError('conflict', 'A node snapshot cannot rewrite stable finals');
      }
    }
    const nextCards = new Map(
      [...(next.currentCard === null ? [] : [next.currentCard]), ...next.history].map((card) => [
        card.cardId,
        card,
      ]),
    );
    for (const previousCard of [
      ...(previous.currentCard === null ? [] : [previous.currentCard]),
      ...previous.history,
    ]) {
      if (!nextCards.has(previousCard.cardId)) {
        throw new SessionStoreError('conflict', 'A node snapshot cannot remove a saved card');
      }
    }
  }

  private assertResumeTerminationHasNoNewContent(
    previous: NodeSessionSnapshot,
    next: NodeSessionSnapshot,
  ): void {
    const previousCards = [
      ...(previous.currentCard === null ? [] : [previous.currentCard]),
      ...previous.history,
    ];
    const nextCards = [...(next.currentCard === null ? [] : [next.currentCard]), ...next.history];
    if (
      next.stableFinals.length !== previous.stableFinals.length ||
      nextCards.length !== previousCards.length ||
      nextCards.some(
        (card, index) => canonicalJson(card) !== canonicalJson(previousCards[index]),
      ) ||
      canonicalJson(next.summary) !== canonicalJson(previous.summary)
    ) {
      throw new SessionStoreError(
        'conflict',
        'A resume that ends immediately cannot add session content',
      );
    }
  }

  private hasCardSnapshotProgress(
    previous: NodeSessionSnapshot,
    next: NodeSessionSnapshot,
  ): boolean {
    const previousCards = [
      ...(previous.currentCard === null ? [] : [previous.currentCard]),
      ...previous.history,
    ];
    const nextCards = [...(next.currentCard === null ? [] : [next.currentCard]), ...next.history];
    if (nextCards.length > previousCards.length) return true;
    const nextById = new Map(nextCards.map((card) => [card.cardId, card]));
    return previousCards.some((oldCard) => {
      const newCard = nextById.get(oldCard.cardId);
      if (newCard === undefined) return false;
      return (
        newCard.status !== oldCard.status ||
        newCard.continuations.length > oldCard.continuations.length ||
        newCard.sources.length > oldCard.sources.length
      );
    });
  }

  private summaryReferencesNewFinals(
    previous: NodeSessionSnapshot,
    next: NodeSessionSnapshot,
  ): boolean {
    if (next.summary === null || next.stableFinals.length <= previous.stableFinals.length)
      return false;
    const previousEvents = new Set(previous.stableFinals.map(({ event }) => event.eventId));
    const summarySources = new Set(this.summarySourceIds(next.summary));
    return next.stableFinals
      .filter(({ event }) => !previousEvents.has(event.eventId))
      .every(({ source }) => summarySources.has(source.sourceId));
  }

  private replaceSnapshotSummary(summary: MeetingSummary): void {
    const digest = createHash('sha256').update(canonicalJson(summary)).digest('hex').slice(0, 24);
    const versioned = MeetingSummarySchema.parse({
      ...summary,
      summaryId: `snapshot-${digest}`,
    });
    const existing = this.getSummaries(summary.sessionId, summary.sessionGeneration);
    if (existing.length === 1 && canonicalJson(existing[0]) === canonicalJson(versioned)) return;
    this.database
      .prepare('DELETE FROM meeting_summaries WHERE session_id = ? AND session_generation = ?')
      .run(summary.sessionId, summary.sessionGeneration);
    this.saveSummary(versioned);
  }

  private writeCard(card: ResponseCard): void {
    this.requireSession(card);
    for (const source of card.sources) {
      const stored = this.getSourceUnsafe({
        sessionId: card.sessionId,
        sessionGeneration: card.sessionGeneration,
        sourceId: source.sourceId,
      });
      if (stored === null) {
        throw new SessionStoreError('not_found', 'Card source does not exist');
      }
      if (canonicalJson(stored) !== canonicalJson(source)) {
        throw new SessionStoreError('conflict', 'Card source differs from stored source');
      }
    }

    const existing = this.getCardUnsafe(card.cardId);
    if (
      existing !== null &&
      (existing.sessionId !== card.sessionId ||
        existing.sessionGeneration !== card.sessionGeneration)
    ) {
      throw new SessionStoreError('conflict', 'Card ID belongs to another session');
    }
    if (existing !== null && canonicalJson(existing) === canonicalJson(card)) return;
    if (existing !== null) {
      if (
        existing.focusGeneration !== card.focusGeneration ||
        existing.createdAt !== card.createdAt
      ) {
        throw new SessionStoreError('conflict', 'A saved card cannot change its focus identity');
      }
      if (Date.parse(card.updatedAt) < Date.parse(existing.updatedAt)) {
        throw new SessionStoreError(
          'conflict',
          'A stale card snapshot cannot replace newer content',
        );
      }
      if (existing.status !== 'current' && card.status === 'current') {
        throw new SessionStoreError('conflict', 'A historical card cannot become current again');
      }
      const nextContinuations = new Map(
        card.continuations.map((continuation) => [continuation.continuationId, continuation]),
      );
      if (
        existing.continuations.some(
          (continuation) =>
            canonicalJson(nextContinuations.get(continuation.continuationId)) !==
            canonicalJson(continuation),
        )
      ) {
        throw new SessionStoreError(
          'conflict',
          'A saved card cannot lose or rewrite a continuation',
        );
      }
    }
    this.requireWritableSession(card);

    if (card.status === 'current') {
      const currentRows = this.database
        .prepare(
          `SELECT payload_json FROM response_cards
           WHERE session_id = ? AND session_generation = ? AND status = 'current' AND card_id <> ?`,
        )
        .all(card.sessionId, card.sessionGeneration, card.cardId) as SqlRow[];
      for (const row of currentRows) {
        const previous = parseJson(ResponseCardSchema, String(row.payload_json), 'response card');
        if (previous.focusGeneration >= card.focusGeneration) {
          throw new SessionStoreError(
            'conflict',
            'A current card must advance the focus generation',
          );
        }
        const historical = ResponseCardSchema.parse({ ...previous, status: 'historical' });
        this.database
          .prepare(
            `UPDATE response_cards SET status = 'historical', payload_json = ? WHERE card_id = ?`,
          )
          .run(canonicalJson(historical), historical.cardId);
      }
      if (existing === null) {
        const savedRows = this.database
          .prepare(
            `SELECT payload_json FROM response_cards
             WHERE session_id = ? AND session_generation = ?`,
          )
          .all(card.sessionId, card.sessionGeneration) as SqlRow[];
        const highestSavedGeneration = savedRows.reduce((highest, row) => {
          const saved = parseJson(ResponseCardSchema, String(row.payload_json), 'response card');
          return Math.max(highest, saved.focusGeneration);
        }, -1);
        if (card.focusGeneration <= highestSavedGeneration) {
          throw new SessionStoreError(
            'conflict',
            'A new current card must advance the focus generation',
          );
        }
      }
    }

    this.database
      .prepare(
        `INSERT INTO response_cards
           (card_id, session_id, session_generation, status, created_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(card_id) DO UPDATE SET
           status = excluded.status, created_at = excluded.created_at, payload_json = excluded.payload_json`,
      )
      .run(
        card.cardId,
        card.sessionId,
        card.sessionGeneration,
        card.status,
        card.createdAt,
        canonicalJson(card),
      );
    this.database.prepare('DELETE FROM response_card_sources WHERE card_id = ?').run(card.cardId);
    const insertReference = this.database.prepare(
      `INSERT INTO response_card_sources
         (card_id, source_id, session_id, session_generation, source_order)
       VALUES (?, ?, ?, ?, ?)`,
    );
    card.sources.forEach((source, index) => {
      insertReference.run(
        card.cardId,
        source.sourceId,
        card.sessionId,
        card.sessionGeneration,
        index,
      );
    });

    const recovery = this.getRecoveryState(card.sessionId, card.sessionGeneration);
    if (recovery !== null) {
      const nextRecovery =
        card.status === 'current'
          ? {
              ...recovery,
              savedAt:
                Date.parse(card.updatedAt) >= Date.parse(recovery.savedAt)
                  ? card.updatedAt
                  : recovery.savedAt,
              currentCardId: card.cardId,
              focusGeneration: card.focusGeneration,
            }
          : recovery.currentCardId === card.cardId
            ? { ...recovery, currentCardId: null, focusGeneration: null }
            : recovery;
      if (canonicalJson(nextRecovery) !== canonicalJson(recovery)) {
        this.database
          .prepare(
            `UPDATE session_recovery SET current_card_id = ?, payload_json = ?
             WHERE session_id = ? AND session_generation = ?`,
          )
          .run(
            nextRecovery.currentCardId,
            canonicalJson(nextRecovery),
            card.sessionId,
            card.sessionGeneration,
          );
      }
    }
  }

  private insertSource(source: Source): void {
    const existing = this.getSourceUnsafe({
      sessionId: source.sessionId,
      sessionGeneration: source.sessionGeneration,
      sourceId: source.sourceId,
    });
    if (existing !== null) {
      if (canonicalJson(existing) !== canonicalJson(source)) {
        throw new SessionStoreError('conflict', 'Source ID already has different content');
      }
      return;
    }

    const dependencies = this.sourceDependencies(source);
    for (const dependencyId of dependencies) {
      const dependency = this.getSourceUnsafe({
        sessionId: source.sessionId,
        sessionGeneration: source.sessionGeneration,
        sourceId: dependencyId,
      });
      if (dependency === null) {
        throw new SessionStoreError('not_found', 'Source dependency does not exist');
      }
      if (
        (source.sourceKind === 'userCorrection' &&
          (dependency.sourceKind === 'aiSummary' || dependency.sourceKind === 'userCorrection')) ||
        (source.sourceKind === 'aiSummary' && dependency.sourceKind === 'aiSummary')
      ) {
        throw new SessionStoreError(
          'invalid_input',
          'Derived sources must cite an original source',
        );
      }
    }

    this.database
      .prepare(
        `INSERT INTO sources
           (source_id, session_id, session_generation, source_kind, payload_json)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        source.sourceId,
        source.sessionId,
        source.sessionGeneration,
        source.sourceKind,
        canonicalJson(source),
      );
    const insertDependency = this.database.prepare(
      `INSERT INTO source_dependencies
         (source_id, depends_on_source_id, session_id, session_generation)
       VALUES (?, ?, ?, ?)`,
    );
    for (const dependencyId of dependencies) {
      insertDependency.run(
        source.sourceId,
        dependencyId,
        source.sessionId,
        source.sessionGeneration,
      );
    }
  }

  private sourceDependencies(source: Source): string[] {
    if (source.sourceKind === 'userCorrection') return [source.correctsSourceId];
    if (source.sourceKind === 'aiSummary') return [...source.locator.basedOnSourceIds];
    return [];
  }

  private summarySourceIds(summary: MeetingSummary): string[] {
    const items = [
      ...summary.topics,
      ...summary.discussionPoints,
      ...summary.decisions,
      ...summary.actionItems,
      ...summary.unresolvedQuestions,
    ];
    return [...new Set(items.flatMap((item) => item.sourceIds))];
  }

  private getCardUnsafe(cardId: string): ResponseCard | null {
    const row = this.database
      .prepare('SELECT payload_json FROM response_cards WHERE card_id = ?')
      .get(cardId) as SqlRow | undefined;
    return row === undefined
      ? null
      : parseJson(ResponseCardSchema, String(row.payload_json), 'response card');
  }

  private getSourceUnsafe(identity: SessionIdentity & { sourceId: string }): Source | null {
    const row = this.database
      .prepare(
        `SELECT payload_json FROM sources
         WHERE source_id = ? AND session_id = ? AND session_generation = ?`,
      )
      .get(identity.sourceId, identity.sessionId, identity.sessionGeneration) as SqlRow | undefined;
    return row === undefined ? null : parseJson(SourceSchema, String(row.payload_json), 'source');
  }

  private requireSession(identity: SessionIdentity): SessionRecord {
    const session = this.getSession(identity.sessionId, identity.sessionGeneration);
    if (session === null) {
      throw new SessionStoreError('not_found', 'Session does not exist');
    }
    return session;
  }

  private requireWritableSession(identity: SessionIdentity): void {
    const session = this.getSession(identity.sessionId, identity.sessionGeneration);
    if (session === null) {
      throw new SessionStoreError('not_found', 'Session does not exist');
    }
    if (session.status !== 'observing') {
      throw new SessionStoreError('conflict', 'Paused or ended sessions reject new content');
    }
  }

  private isDeletionPendingUnsafe(identity: SessionIdentity): boolean {
    const row = this.database
      .prepare(
        `SELECT 1 AS pending FROM session_deletions
         WHERE session_id = ? AND session_generation = ?`,
      )
      .get(identity.sessionId, identity.sessionGeneration);
    return row !== undefined;
  }

  private isIdentityFencedUnsafe(identity: SessionIdentity): boolean {
    const row = this.database
      .prepare('SELECT 1 AS fenced FROM deleted_session_fences WHERE identity_hash = ?')
      .get(this.deletedIdentityHash(identity));
    return row !== undefined;
  }

  private insertDeletionFence(identity: SessionIdentity): void {
    this.database
      .prepare('INSERT OR IGNORE INTO deleted_session_fences(identity_hash) VALUES (?)')
      .run(this.deletedIdentityHash(identity));
  }

  private deletedIdentityHash(identity: SessionIdentity): string {
    return createHash('sha256')
      .update('urgency.deleted-session-identity.v1\0')
      .update(identity.sessionId)
      .update('\0')
      .update(String(identity.sessionGeneration))
      .digest('hex');
  }

  private transaction<T>(operation: () => T): T {
    this.assertOpen();
    const depth = this.transactionDepth;
    const nested = depth > 0;
    const savepoint = `session_store_${String(depth)}`;
    if (nested) this.database.exec(`SAVEPOINT ${savepoint}`);
    else this.database.exec('BEGIN IMMEDIATE');
    this.transactionDepth = depth + 1;
    try {
      const result = operation();
      if (nested) this.database.exec(`RELEASE SAVEPOINT ${savepoint}`);
      else this.database.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        if (nested) {
          this.database.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          this.database.exec(`RELEASE SAVEPOINT ${savepoint}`);
        } else {
          this.database.exec('ROLLBACK');
        }
      } catch {
        // Keep the original operation error.
      }
      throw error;
    } finally {
      this.transactionDepth = depth;
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new SessionStoreError('closed', 'Session store is closed');
    }
  }

  private assertReady(): void {
    this.assertOpen();
    if (!this.migrated) {
      throw new SessionStoreError('not_migrated', 'Run migrate() before using the session store');
    }
  }
}
