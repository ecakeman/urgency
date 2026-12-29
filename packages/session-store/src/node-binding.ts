import type { SessionStore } from './store.js';

/** Structural port implemented by @urgency/meeting-session at Node runtime. */
export interface NodeSnapshotSource<TSnapshot> {
  getNodeSnapshot(): TSnapshot;
  subscribeNode(listener: (snapshot: TSnapshot) => void): () => void;
  subscribeResult?(
    listener: (result: { trace: readonly { eventType: string; status: string }[] }) => void,
  ): () => void;
  waitForIdle(): Promise<void>;
}

export interface MeetingSessionPersistenceOptions {
  sessionId: string;
  sessionGeneration: number;
  /** occurredAt from the applied session.started event; snapshots omit it. */
  startedAt: string;
}

export interface MeetingSessionPersistenceBinding {
  /** Persist the source's current snapshot synchronously and surface a stored write error. */
  flush(): void;
  /** Wait for Node model/event work, then synchronously persist its final snapshot. */
  waitForIdle(): Promise<void>;
  /** Stop observing; does not stop the meeting session or close the store. */
  unsubscribe(): void;
  getLastError(): Error | null;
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

/** Partial-only renderer timestamps/status are volatile and must not rewrite full snapshots. */
function durableSnapshotFingerprint(snapshot: unknown): string {
  if (typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot)) {
    return canonicalJson(snapshot);
  }
  const root = snapshot as Record<string, unknown>;
  const state = root.rendererState;
  if (typeof state !== 'object' || state === null || Array.isArray(state)) {
    return canonicalJson(snapshot);
  }
  const durableState: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(state)) {
    if (key === 'updatedAt') continue;
    durableState[key] = key === 'status' && value === 'user-speaking' ? 'observing' : value;
  }
  return canonicalJson({ ...root, rendererState: durableState });
}

/**
 * Bind the Node-only meeting-session snapshot port to the local store. The source
 * subscription is synchronous and ordered; SQLite writes therefore commit in the
 * same order as Node snapshots, while waitForIdle() captures async model results.
 */
export function bindMeetingSessionPersistence<TSnapshot>(
  store: SessionStore,
  meetingSession: NodeSnapshotSource<TSnapshot>,
  options: MeetingSessionPersistenceOptions,
): MeetingSessionPersistenceBinding {
  store.ensureSession({
    sessionId: options.sessionId,
    sessionGeneration: options.sessionGeneration,
    startedAt: options.startedAt,
    updatedAt: options.startedAt,
    status: 'observing',
  });

  let active = true;
  let lastError: Error | null = null;
  const storedSnapshot = store.getStoredNodeSnapshot(options.sessionId, options.sessionGeneration);
  let lastPersistedFingerprint =
    storedSnapshot === null ? null : durableSnapshotFingerprint(storedSnapshot);
  let resumeCatchupPending = false;
  const persist = (snapshot: TSnapshot, resumedFromPause: boolean): boolean => {
    if (!active) return false;
    const fingerprint = durableSnapshotFingerprint(snapshot);
    if (fingerprint === lastPersistedFingerprint) {
      lastError = null;
      return true;
    }
    try {
      const revision =
        store.getNodeSnapshotRevision(options.sessionId, options.sessionGeneration) + 1;
      store.saveNodeSnapshot(snapshot, { ...options, revision, resumedFromPause });
      lastPersistedFingerprint = fingerprint;
      lastError = null;
      return true;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      return false;
    }
  };

  const stopResult = meetingSession.subscribeResult?.((result) => {
    if (
      result.trace.some(
        (entry) => entry.eventType === 'session.resumed' && entry.status === 'applied',
      )
    ) {
      resumeCatchupPending = true;
    }
  });
  const stopSource = meetingSession.subscribeNode((snapshot) => {
    const isResumeCatchup = resumeCatchupPending;
    if (persist(snapshot, isResumeCatchup) && isResumeCatchup) resumeCatchupPending = false;
  });
  return {
    flush(): void {
      const isResumeCatchup = resumeCatchupPending;
      const saved = persist(meetingSession.getNodeSnapshot(), isResumeCatchup);
      if (saved && isResumeCatchup) resumeCatchupPending = false;
      if (lastError !== null) throw lastError;
    },
    async waitForIdle(): Promise<void> {
      await meetingSession.waitForIdle();
      this.flush();
    },
    unsubscribe(): void {
      if (!active) return;
      active = false;
      stopSource();
      stopResult?.();
    },
    getLastError(): Error | null {
      return lastError;
    },
  };
}
