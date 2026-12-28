import { DatabaseSync } from 'node:sqlite';
import {
  ContinuationSchema,
  FormatVersionSchema,
  GenerationSchema,
  IdentifierSchema,
  LocalEventSchema,
  NonBlankTextSchema,
  NonEmptyUniqueIdentifiersSchema,
  ResponseCardSchema,
  SessionIdentitySchema,
  SourceSchema,
  TimestampSchema,
  type LocalEvent,
  type ResponseCard,
  type Source,
} from '@urgency/contracts';
import { z } from 'zod';

const StoreSchemaVersion = 1;

export const SessionStatusSchema = z.enum(['observing', 'paused', 'ended']);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const SessionRecordSchema = z
  .object({
    sessionId: IdentifierSchema,
    sessionGeneration: GenerationSchema,
    startedAt: TimestampSchema,
    updatedAt: TimestampSchema,
    status: SessionStatusSchema,
  })
  .strict()
  .superRefine((session, context) => {
    if (Date.parse(session.updatedAt) < Date.parse(session.startedAt)) {
      context.addIssue({
        code: 'custom',
        path: ['updatedAt'],
        message: 'updatedAt must not precede startedAt',
      });
    }
  });
export type SessionRecord = z.infer<typeof SessionRecordSchema>;

export const SessionRecoveryStateSchema = z
  .object({
    sessionId: IdentifierSchema,
    sessionGeneration: GenerationSchema,
    savedAt: TimestampSchema,
    status: SessionStatusSchema,
    currentCardId: IdentifierSchema.nullable(),
    focusGeneration: GenerationSchema.nullable(),
  })
  .strict()
  .superRefine((state, context) => {
    if ((state.currentCardId === null) !== (state.focusGeneration === null)) {
      context.addIssue({
        code: 'custom',
        path: ['currentCardId'],
        message: 'Card ID and focus generation must either both be present or both be null',
      });
    }
  });
export type SessionRecoveryState = z.infer<typeof SessionRecoveryStateSchema>;

const SummaryClaimSchema = z
  .object({
    text: NonBlankTextSchema,
    sourceIds: NonEmptyUniqueIdentifiersSchema,
  })
  .strict();

const SummaryDecisionSchema = z
  .object({
    text: NonBlankTextSchema,
    sourceIds: NonEmptyUniqueIdentifiersSchema,
    disposition: z.enum(['confirmed', 'proposed', 'unresolved']),
  })
  .strict();

const SummaryActionSchema = z
  .object({
    text: NonBlankTextSchema,
    sourceIds: NonEmptyUniqueIdentifiersSchema,
    owner: NonBlankTextSchema.nullable(),
  })
  .strict();

export const MeetingSummarySchema = z
  .object({
    formatVersion: FormatVersionSchema,
    summaryId: IdentifierSchema,
    sessionId: IdentifierSchema,
    sessionGeneration: GenerationSchema,
    createdAt: TimestampSchema,
    topics: z.array(SummaryClaimSchema),
    discussionPoints: z.array(SummaryClaimSchema),
    decisions: z.array(SummaryDecisionSchema),
    actionItems: z.array(SummaryActionSchema),
    unresolvedQuestions: z.array(SummaryClaimSchema),
  })
  .strict();
export type MeetingSummary = z.infer<typeof MeetingSummarySchema>;

const UsageMetricsSchema = z
  .object({
    inputTokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    outputTokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    audioSeconds: z.number().finite().nonnegative().optional(),
  })
  .strict()
  .refine((usage) => Object.keys(usage).length > 0, {
    message: 'At least one final usage metric is required',
  });

const UsageOutboxInputSchema = z
  .object({
    operationId: IdentifierSchema,
    leaseId: IdentifierSchema,
    usage: UsageMetricsSchema,
    createdAt: TimestampSchema,
  })
  .strict();

export const UsageOutboxEntrySchema = UsageOutboxInputSchema.extend({
  sendStatus: z.literal('pending'),
}).strict();
export type UsageOutboxEntry = z.infer<typeof UsageOutboxEntrySchema>;

export type SessionStoreErrorCode =
  | 'invalid_input'
  | 'not_found'
  | 'conflict'
  | 'unsupported_schema_version'
  | 'not_migrated'
  | 'closed';

export class SessionStoreError extends Error {
  constructor(
    readonly code: SessionStoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SessionStoreError';
  }
}

type SessionIdentity = { sessionId: string; sessionGeneration: number };
type SqlRow = Record<string, unknown>;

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

const MigrationOne = `
CREATE TABLE sessions (
  session_id TEXT NOT NULL,
  session_generation INTEGER NOT NULL CHECK (session_generation >= 0),
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('observing', 'paused', 'ended')),
  PRIMARY KEY (session_id, session_generation)
);

CREATE TABLE sources (
  source_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  session_generation INTEGER NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN (
    'meetingQuote', 'userUtterance', 'userSupplement', 'userCorrection',
    'authorizedMaterial', 'aiSummary'
  )),
  payload_json TEXT NOT NULL,
  PRIMARY KEY (source_id, session_id, session_generation),
  FOREIGN KEY (session_id, session_generation)
    REFERENCES sessions(session_id, session_generation) ON DELETE CASCADE
);

CREATE TABLE source_dependencies (
  source_id TEXT NOT NULL,
  depends_on_source_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  session_generation INTEGER NOT NULL,
  PRIMARY KEY (source_id, depends_on_source_id, session_id, session_generation),
  FOREIGN KEY (source_id, session_id, session_generation)
    REFERENCES sources(source_id, session_id, session_generation) ON DELETE CASCADE,
  FOREIGN KEY (depends_on_source_id, session_id, session_generation)
    REFERENCES sources(source_id, session_id, session_generation) ON DELETE CASCADE
);

CREATE TABLE stable_finals (
  event_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  session_generation INTEGER NOT NULL,
  source_id TEXT NOT NULL,
  event_json TEXT NOT NULL,
  PRIMARY KEY (session_id, session_generation, event_id),
  FOREIGN KEY (session_id, session_generation)
    REFERENCES sessions(session_id, session_generation) ON DELETE CASCADE,
  FOREIGN KEY (source_id, session_id, session_generation)
    REFERENCES sources(source_id, session_id, session_generation) ON DELETE CASCADE
);

CREATE TABLE response_cards (
  card_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  session_generation INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('current', 'historical', 'expired')),
  created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  UNIQUE (card_id, session_id, session_generation),
  FOREIGN KEY (session_id, session_generation)
    REFERENCES sessions(session_id, session_generation) ON DELETE CASCADE
);
CREATE UNIQUE INDEX one_current_card_per_session
  ON response_cards(session_id, session_generation) WHERE status = 'current';

CREATE TABLE response_card_sources (
  card_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  session_generation INTEGER NOT NULL,
  source_order INTEGER NOT NULL CHECK (source_order >= 0),
  PRIMARY KEY (card_id, source_id),
  FOREIGN KEY (card_id, session_id, session_generation)
    REFERENCES response_cards(card_id, session_id, session_generation) ON DELETE CASCADE,
  FOREIGN KEY (source_id, session_id, session_generation)
    REFERENCES sources(source_id, session_id, session_generation) ON DELETE CASCADE
);

CREATE TABLE meeting_summaries (
  summary_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  session_generation INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  UNIQUE (summary_id, session_id, session_generation),
  FOREIGN KEY (session_id, session_generation)
    REFERENCES sessions(session_id, session_generation) ON DELETE CASCADE
);

CREATE TABLE summary_source_refs (
  summary_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  session_generation INTEGER NOT NULL,
  PRIMARY KEY (summary_id, source_id),
  FOREIGN KEY (summary_id, session_id, session_generation)
    REFERENCES meeting_summaries(summary_id, session_id, session_generation) ON DELETE CASCADE,
  FOREIGN KEY (source_id, session_id, session_generation)
    REFERENCES sources(source_id, session_id, session_generation) ON DELETE CASCADE
);

CREATE TABLE session_recovery (
  session_id TEXT NOT NULL,
  session_generation INTEGER NOT NULL,
  current_card_id TEXT,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (session_id, session_generation),
  FOREIGN KEY (session_id, session_generation)
    REFERENCES sessions(session_id, session_generation) ON DELETE CASCADE,
  FOREIGN KEY (current_card_id, session_id, session_generation)
    REFERENCES response_cards(card_id, session_id, session_generation) ON DELETE CASCADE
);

CREATE TABLE usage_outbox (
  operation_id TEXT PRIMARY KEY,
  lease_id TEXT NOT NULL,
  usage_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  send_status TEXT NOT NULL CHECK (send_status = 'pending')
);
`;

export class SessionStore {
  private readonly database: DatabaseSync;
  private closed = false;
  private migrated = false;

  constructor(databasePath: string) {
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
    if (versionRow.user_version > StoreSchemaVersion) {
      throw new SessionStoreError(
        'unsupported_schema_version',
        `Database schema ${String(versionRow.user_version)} is newer than this store`,
      );
    }
    if (versionRow.user_version === StoreSchemaVersion) {
      this.migrated = true;
      return;
    }
    if (versionRow.user_version !== 0) {
      throw new SessionStoreError(
        'unsupported_schema_version',
        `Database schema ${String(versionRow.user_version)} is not supported`,
      );
    }

    this.transaction(() => {
      this.database.exec(MigrationOne);
      this.database.exec(`PRAGMA user_version = ${String(StoreSchemaVersion)}`);
    });
    this.migrated = true;
  }

  createSession(input: unknown): SessionRecord {
    this.assertReady();
    const session = parseInput(SessionRecordSchema, input, 'session');
    this.transaction(() => {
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

  updateSession(input: unknown): SessionRecord {
    this.assertReady();
    const update = parseInput(SessionRecordSchema, input, 'session update');
    this.transaction(() => {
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
         FROM sessions WHERE session_id = ? AND session_generation = ?`,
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
         FROM sessions ORDER BY started_at, session_id, session_generation`,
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
    this.transaction(() => {
      this.requireSession(source);
      this.insertSource(source);
    });
    return source;
  }

  getSources(sessionId: string, sessionGeneration: number): Source[] {
    this.assertReady();
    const identity = sessionKey({ sessionId, sessionGeneration });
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
    return row === undefined
      ? null
      : parseJson(ResponseCardSchema, String(row.payload_json), 'response card');
  }

  getCurrentCard(sessionId: string, sessionGeneration: number): ResponseCard | null {
    this.assertReady();
    const identity = sessionKey({ sessionId, sessionGeneration });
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
    this.transaction(() => {
      const existing = this.database
        .prepare(
          `SELECT lease_id, usage_json, created_at FROM usage_outbox
           WHERE operation_id = ?`,
        )
        .get(entry.operationId) as SqlRow | undefined;
      const usageJson = canonicalJson(entry.usage);
      if (existing !== undefined) {
        if (
          existing.lease_id !== entry.leaseId ||
          existing.usage_json !== usageJson ||
          existing.created_at !== entry.createdAt
        ) {
          throw new SessionStoreError('conflict', 'Operation ID already has different usage');
        }
        return;
      }
      this.database
        .prepare(
          `INSERT INTO usage_outbox
             (operation_id, lease_id, usage_json, created_at, send_status)
           VALUES (?, ?, ?, ?, 'pending')`,
        )
        .run(entry.operationId, entry.leaseId, usageJson, entry.createdAt);
    });
    return entry;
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
    return this.transaction(() => {
      const result = this.database
        .prepare('DELETE FROM sessions WHERE session_id = ?')
        .run(sessionId);
      return Number(result.changes) > 0;
    });
  }

  clearAllSessions(): number {
    this.assertReady();
    return this.transaction(() => {
      const result = this.database.prepare('DELETE FROM sessions').run();
      return Number(result.changes);
    });
  }

  close(): void {
    if (this.closed) return;
    this.database.close();
    this.closed = true;
    this.migrated = false;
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

    if (card.status === 'current') {
      const currentRows = this.database
        .prepare(
          `SELECT payload_json FROM response_cards
           WHERE session_id = ? AND session_generation = ? AND status = 'current' AND card_id <> ?`,
        )
        .all(card.sessionId, card.sessionGeneration, card.cardId) as SqlRow[];
      for (const row of currentRows) {
        const previous = parseJson(ResponseCardSchema, String(row.payload_json), 'response card');
        const historical = ResponseCardSchema.parse({ ...previous, status: 'historical' });
        this.database
          .prepare(
            `UPDATE response_cards SET status = 'historical', payload_json = ? WHERE card_id = ?`,
          )
          .run(canonicalJson(historical), historical.cardId);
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

  private requireSession(identity: SessionIdentity): void {
    const row = this.database
      .prepare(
        `SELECT 1 AS present FROM sessions
         WHERE session_id = ? AND session_generation = ?`,
      )
      .get(identity.sessionId, identity.sessionGeneration);
    if (row === undefined) {
      throw new SessionStoreError('not_found', 'Session does not exist');
    }
  }

  private transaction<T>(operation: () => T): T {
    this.assertOpen();
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.database.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.database.exec('ROLLBACK');
      } catch {
        // Keep the original operation error.
      }
      throw error;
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
