export const STORE_SCHEMA_VERSION = 3;

export const MIGRATION_ONE = `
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

export const MIGRATION_TWO = `
CREATE TABLE node_snapshots (
  session_id TEXT NOT NULL,
  session_generation INTEGER NOT NULL CHECK (session_generation >= 0),
  revision INTEGER NOT NULL CHECK (revision > 0),
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (session_id, session_generation),
  FOREIGN KEY (session_id, session_generation)
    REFERENCES sessions(session_id, session_generation) ON DELETE CASCADE
);

CREATE TABLE session_deletions (
  session_id TEXT NOT NULL,
  session_generation INTEGER NOT NULL CHECK (session_generation >= 0),
  requested_at TEXT NOT NULL,
  PRIMARY KEY (session_id, session_generation)
);
`;

/** A one-way identity fence prevents a late Node session from recreating deleted data. */
export const MIGRATION_THREE = `
CREATE TABLE deleted_session_fences (
  identity_hash TEXT PRIMARY KEY NOT NULL CHECK (length(identity_hash) = 64)
);
`;
