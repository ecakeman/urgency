import {
  RendererCardSchema,
  toRendererCard,
  toRendererError,
  type LocalEvent,
  type ModelRequest,
  type Source,
} from '@urgency/contracts';
import { getCurrentCard, sourceInputRoute, sourceTaskKey, stableStringify } from './helpers.js';
import { ReplayRuntime } from './runtime.js';
import type { ApplyResult } from './types.js';

const SESSION_TERMINAL_CODES = new Set(['sessionEnded']);

export class RequestTransitions {
  constructor(private readonly runtime: ReplayRuntime) {}

  registerRequest(request: ModelRequest): ApplyResult {
    if (
      this.runtime.state === null ||
      this.runtime.state.status !== 'observing' ||
      this.runtime.turn !== null
    ) {
      return { status: 'ignored', reason: 'sessionNotObserving' };
    }
    if (
      request.sessionId !== this.runtime.state.sessionId ||
      request.sessionGeneration !== this.runtime.state.sessionGeneration
    ) {
      return { status: 'ignored', reason: 'staleRequestSession' };
    }
    if (
      request.sourceIds.some(
        (sourceId) =>
          !this.runtime.sources.has(sourceId) || this.runtime.unavailableSources.has(sourceId),
      )
    ) {
      return this.runtime.rejectCurrentEvent('requestSourceUnavailable');
    }
    const requestSignature = stableStringify(request);
    const priorRequest = this.runtime.seenRequests.get(request.requestId);
    if (priorRequest !== undefined) {
      const same = priorRequest === requestSignature;
      return {
        status: same ? 'ignored' : 'rejected',
        reason: same ? 'duplicateRequestId' : 'requestIdConflict',
      };
    }
    const current = getCurrentCard(this.runtime.state);
    if (request.requestKind === 'newFocus') {
      if (
        this.runtime.allocatedCardIds.has(request.cardId) ||
        current?.cardId === request.cardId ||
        this.runtime.state.history.some((card) => card.cardId === request.cardId)
      ) {
        return { status: 'ignored', reason: 'cardIdAlreadyUsed' };
      }
      const focusGeneration = this.runtime.latestFocusGeneration ?? current?.focusGeneration ?? -1;
      if (request.focusGeneration <= focusGeneration) {
        return { status: 'ignored', reason: 'staleFocusGeneration' };
      }
      for (const [requestId, pending] of this.runtime.pendingRequests) {
        if (pending.requestKind === 'newFocus' || pending.requestKind === 'continuation') {
          this.runtime.pendingRequests.delete(requestId);
        }
      }
      this.runtime.latestFocusGeneration = request.focusGeneration;
      this.runtime.allocatedCardIds.add(request.cardId);
    } else {
      if (
        current === null ||
        current.cardId !== request.cardId ||
        current.focusGeneration !== request.focusGeneration
      ) {
        return { status: 'ignored', reason: 'staleContinuationFocus' };
      }
      for (const [requestId, pending] of this.runtime.pendingRequests) {
        if (pending.requestKind === 'continuation' && pending.cardId === request.cardId) {
          this.runtime.pendingRequests.delete(requestId);
        }
      }
    }
    this.runtime.seenRequests.set(request.requestId, requestSignature);
    this.runtime.pendingRequests.set(request.requestId, request);
    return { status: 'applied', requestId: request.requestId, request };
  }

  applyResult(result: Extract<LocalEvent, { type: 'generation.result' }>['result']): ApplyResult {
    const pending = this.runtime.pendingRequests.get(result.request.requestId);
    if (pending === undefined || stableStringify(pending) !== stableStringify(result.request)) {
      return { status: 'ignored', reason: 'staleRequestResult' };
    }
    if (!this.requestSourcesCurrent(pending)) {
      this.runtime.pendingRequests.delete(result.request.requestId);
      return {
        status: 'ignored',
        reason: 'requestSourceNoLongerHealthy',
        cardChange: this.runtime.retainedCardChange(),
      };
    }
    if (this.runtime.state?.status !== 'observing' || this.runtime.turn !== null) {
      this.runtime.pendingRequests.delete(result.request.requestId);
      return { status: 'ignored', reason: 'sessionNotObserving' };
    }
    this.runtime.pendingRequests.delete(result.request.requestId);
    const current = getCurrentCard(this.runtime.state);
    if (result.outcome.kind === 'failed') {
      const publicError = toRendererError(result.outcome.error);
      this.runtime.invalidateFromError(result.outcome.error);
      if (publicError.code === 'sessionPaused' || SESSION_TERMINAL_CODES.has(publicError.code)) {
        return this.runtime.rejectCurrentEvent('requestReturnedLifecycleError');
      }
      this.runtime.state.view = { kind: 'error', error: publicError, lastCard: current };
      return {
        status: 'applied',
        reason: 'requestFailed',
        cardChange: this.runtime.retainedCardChange(),
      };
    }
    if (result.outcome.kind === 'noSupplement') {
      this.runtime.restoreNormalView();
      return {
        status: 'applied',
        reason: result.outcome.reason,
        cardChange: this.runtime.retainedCardChange(),
      };
    }
    if (result.outcome.kind === 'newFocus') {
      const newFocus = result.outcome;
      if (
        pending.requestKind !== 'newFocus' ||
        newFocus.card.focusGeneration <= (current?.focusGeneration ?? -1)
      ) {
        return { status: 'ignored', reason: 'staleFocusResult' };
      }
      if (
        this.runtime.state.history.some((card) => card.cardId === newFocus.card.cardId) ||
        current?.cardId === newFocus.card.cardId
      ) {
        return this.runtime.rejectCurrentEvent('cardIdAlreadyUsed');
      }
      if (!this.responseSourcesMatch(newFocus.card.sources, pending)) {
        return this.runtime.rejectCurrentEvent('resultSourceBindingMismatch');
      }
      if (current !== null) {
        this.runtime.state.history = [
          ...this.runtime.state.history,
          RendererCardSchema.parse({ ...current, status: 'historical' }),
        ];
      }
      const card = toRendererCard(newFocus.card);
      this.runtime.state.view = { kind: 'response', card };
      this.runtime.latestFocusGeneration = card.focusGeneration;
      for (const [requestId, other] of this.runtime.pendingRequests) {
        if (other.requestKind === 'newFocus' && other.focusGeneration <= card.focusGeneration) {
          this.runtime.pendingRequests.delete(requestId);
        }
      }
      return {
        status: 'applied',
        cardChange: {
          kind: 'published',
          cardId: card.cardId,
          focusGeneration: card.focusGeneration,
        },
      };
    }
    if (
      pending.requestKind !== 'continuation' ||
      current === null ||
      current.cardId !== pending.cardId ||
      current.focusGeneration !== pending.focusGeneration
    ) {
      return { status: 'ignored', reason: 'staleContinuationResult' };
    }
    const continuation = result.outcome.continuation;
    if (
      continuation.sourceIds.some(
        (sourceId) => !pending.sourceIds.includes(sourceId) || !this.runtime.sources.has(sourceId),
      )
    ) {
      return this.runtime.rejectCurrentEvent('continuationSourceBindingMismatch');
    }
    if (
      current.continuations.some(
        (currentContinuation) => currentContinuation.continuationId === continuation.continuationId,
      )
    ) {
      return this.runtime.rejectCurrentEvent('continuationIdAlreadyUsed');
    }
    if (Date.parse(result.completedAt) < Date.parse(current.updatedAt)) {
      return {
        status: 'ignored',
        reason: 'continuationPredatesCurrentCard',
        cardChange: this.runtime.retainedCardChange(),
      };
    }
    const expiry = current.expiresAt === null ? null : Date.parse(current.expiresAt);
    const completedAt = Date.parse(result.completedAt);
    if (expiry !== null && expiry < completedAt) {
      this.runtime.restoreNormalView();
      return {
        status: 'ignored',
        reason: 'currentCardExpired',
        cardChange: this.runtime.retainedCardChange(),
      };
    }
    const existingSourceIds = new Set(current.sources.map((source) => source.sourceId));
    const addedSources = continuation.sourceIds.flatMap((sourceId) => {
      if (existingSourceIds.has(sourceId)) return [];
      const source = this.runtime.sources.get(sourceId);
      return source === undefined
        ? []
        : [{ sourceId: source.sourceId, sourceKind: source.sourceKind }];
    });
    const updated = RendererCardSchema.parse({
      ...current,
      sources: [...current.sources, ...addedSources],
      continuations: [...current.continuations, continuation],
      updatedAt: result.completedAt,
    });
    this.runtime.state.view = { kind: 'continuation', card: updated };
    return {
      status: 'applied',
      cardChange: {
        kind: 'continued',
        cardId: updated.cardId,
        focusGeneration: updated.focusGeneration,
      },
    };
  }

  private requestSourcesCurrent(request: ModelRequest): boolean {
    if (this.runtime.state === null) return false;
    return request.sourceIds.every((sourceId) => {
      const source = this.runtime.sources.get(sourceId);
      if (source === undefined || this.runtime.unavailableSources.has(sourceId)) return false;
      const task = sourceTaskKey(source);
      if (task !== null && this.runtime.retiredTasks.has(task)) return false;
      const route = sourceInputRoute(source);
      return route === null || this.runtime.isCurrentRouteHealthy(this.runtime.state!, route);
    });
  }

  private responseSourcesMatch(sources: readonly Source[], request: ModelRequest): boolean {
    const requestSourceIds = new Set(request.sourceIds);
    return sources.every((source) => {
      if (source.sourceKind === 'aiSummary') {
        return source.locator.basedOnSourceIds.every((sourceId) => requestSourceIds.has(sourceId));
      }
      const bound = this.runtime.sources.get(source.sourceId);
      return (
        requestSourceIds.has(source.sourceId) &&
        bound !== undefined &&
        stableStringify(bound) === stableStringify(source)
      );
    });
  }
}
