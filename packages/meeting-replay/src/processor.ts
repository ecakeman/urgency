import { LocalEventSchema, type ModelRequest } from '@urgency/contracts';
import { asRecord, eventIdentityKey, stableStringify } from './helpers.js';
import { RequestTransitions } from './request-transitions.js';
import { ReplayRuntime } from './runtime.js';
import { SessionTransitions } from './session-transitions.js';
import { SpeechTransitions } from './speech-transitions.js';
import {
  NO_CARD_CHANGE,
  type MeetingReplayProcessor,
  type ReplayProcessorOptions,
  type ReplayStep,
  type ReplayTraceEntry,
} from './types.js';

export class ReplayProcessor implements MeetingReplayProcessor {
  private readonly runtime: ReplayRuntime;
  private readonly requests: RequestTransitions;
  private readonly speech: SpeechTransitions;
  private readonly session: SessionTransitions;

  constructor(options: ReplayProcessorOptions) {
    this.runtime = new ReplayRuntime(options);
    this.requests = new RequestTransitions(this.runtime);
    this.speech = new SpeechTransitions(this.runtime, this.requests);
    this.session = new SessionTransitions(this.runtime, this.speech, this.requests);
  }

  getProjection() {
    return this.runtime.getProjection();
  }

  cancelPendingRequests(requests: readonly ModelRequest[]): void {
    this.runtime.cancelPendingRequests(requests);
  }

  apply(input: unknown): ReplayStep {
    const trace: ReplayTraceEntry[] = [];
    const metadata = asRecord(input);
    const parsed = LocalEventSchema.safeParse(input);
    if (!parsed.success) {
      if (
        this.runtime.state !== null &&
        this.runtime.state.status !== 'ended' &&
        this.runtime.state.status !== 'paused'
      ) {
        this.runtime.setPublicError('serviceUnavailable', 'none', this.runtime.state.updatedAt);
      }
      trace.push(
        this.runtime.traceEntry(
          'invalid-event',
          'invalid',
          typeof metadata?.sessionGeneration === 'number' &&
            Number.isSafeInteger(metadata.sessionGeneration) &&
            metadata.sessionGeneration >= 0
            ? metadata.sessionGeneration
            : undefined,
          'rejected',
          'invalidContract',
        ),
      );
      return this.runtime.makeStep('rejected', trace, NO_CARD_CHANGE);
    }

    const event = parsed.data;
    if (event.type === 'session.started') {
      const latestGeneration = this.runtime.latestSessionGenerationById.get(event.sessionId);
      if (latestGeneration !== undefined && event.sessionGeneration <= latestGeneration) {
        trace.push(
          this.runtime.traceEntry(
            event.eventId,
            event.type,
            event.sessionGeneration,
            'ignored',
            event.sessionGeneration === latestGeneration
              ? 'sessionAlreadyStarted'
              : 'staleSessionGeneration',
          ),
        );
        return this.runtime.makeStep('ignored', trace, NO_CARD_CHANGE);
      }
    } else if (this.runtime.state === null) {
      trace.push(
        this.runtime.traceEntry(
          event.eventId,
          event.type,
          event.sessionGeneration,
          'ignored',
          'noActiveSession',
        ),
      );
      return this.runtime.makeStep('ignored', trace, NO_CARD_CHANGE);
    } else if (event.sessionId !== this.runtime.state.sessionId) {
      trace.push(
        this.runtime.traceEntry(
          event.eventId,
          event.type,
          event.sessionGeneration,
          'ignored',
          'staleSession',
        ),
      );
      return this.runtime.makeStep('ignored', trace, NO_CARD_CHANGE);
    } else if (event.sessionGeneration !== this.runtime.state.sessionGeneration) {
      trace.push(
        this.runtime.traceEntry(
          event.eventId,
          event.type,
          event.sessionGeneration,
          'ignored',
          'staleSessionGeneration',
        ),
      );
      return this.runtime.makeStep('ignored', trace, NO_CARD_CHANGE);
    }

    const signature = stableStringify(event);
    const identityKey = eventIdentityKey(event);
    const previous = this.runtime.seenEventIds.get(identityKey);
    if (previous !== undefined) {
      const samePayload = previous === signature;
      if (
        !samePayload &&
        this.runtime.state !== null &&
        this.runtime.state.status !== 'ended' &&
        this.runtime.state.status !== 'paused'
      ) {
        this.runtime.setPublicError('serviceUnavailable', 'none', event.occurredAt);
      }
      trace.push(
        this.runtime.traceEntry(
          event.eventId,
          event.type,
          event.sessionGeneration,
          samePayload ? 'ignored' : 'rejected',
          samePayload ? 'duplicateEvent' : 'duplicateEventConflict',
        ),
      );
      return this.runtime.makeStep(samePayload ? 'ignored' : 'rejected', trace, NO_CARD_CHANGE);
    }
    this.runtime.seenEventIds.set(identityKey, signature);

    if (event.type === 'session.started') {
      const result = this.session.startSession(event);
      trace.push(
        this.runtime.traceEntry(
          event.eventId,
          event.type,
          event.sessionGeneration,
          result.status,
          result.reason,
        ),
      );
      return this.runtime.makeStep(
        result.status,
        trace,
        result.cardChange ?? NO_CARD_CHANGE,
        result.request,
      );
    }

    const traceSequence = this.runtime.nextTraceSequence++;
    const result = this.session.handleEvent(event, trace);
    if (result.status === 'applied' && this.runtime.state !== null) {
      this.runtime.state.updatedAt = this.runtime.maxTimestamp(
        this.runtime.state.updatedAt,
        event.occurredAt,
      );
    }
    trace.unshift(
      this.runtime.traceEntry(
        event.eventId,
        event.type,
        event.sessionGeneration,
        result.status,
        result.reason,
        result.requestId,
        result.cardChange,
        traceSequence,
      ),
    );
    return this.runtime.makeStep(
      result.status,
      trace,
      result.cardChange ?? NO_CARD_CHANGE,
      result.request,
    );
  }
}

export function createReplayProcessor(options: ReplayProcessorOptions): MeetingReplayProcessor {
  return new ReplayProcessor(options);
}
