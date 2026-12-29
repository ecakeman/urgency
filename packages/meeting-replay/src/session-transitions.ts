import { CONTRACT_FORMAT_VERSION, toRendererError, type LocalEvent } from '@urgency/contracts';
import { getCurrentCard, hasInputFailure, isRouteHealthy } from './helpers.js';
import { SpeechTransitions } from './speech-transitions.js';
import { RequestTransitions } from './request-transitions.js';
import { ReplayRuntime } from './runtime.js';
import { NO_CARD_CHANGE, type ApplyResult, type ReplayTraceEntry } from './types.js';

export class SessionTransitions {
  constructor(
    private readonly runtime: ReplayRuntime,
    private readonly speech: SpeechTransitions,
    private readonly requests: RequestTransitions,
  ) {}

  startSession(event: Extract<LocalEvent, { type: 'session.started' }>): ApplyResult {
    const latestGeneration = this.runtime.latestSessionGenerationById.get(event.sessionId);
    if (latestGeneration !== undefined && event.sessionGeneration <= latestGeneration) {
      return {
        status: 'ignored',
        reason:
          event.sessionGeneration === latestGeneration
            ? 'sessionAlreadyStarted'
            : 'staleSessionGeneration',
      };
    }
    this.runtime.latestSessionGenerationById.set(event.sessionId, event.sessionGeneration);
    this.runtime.pendingRequests.clear();
    this.runtime.seenRequests.clear();
    this.runtime.allocatedCardIds.clear();
    this.runtime.sources.clear();
    this.runtime.unavailableSources.clear();
    this.runtime.utterances.clear();
    this.runtime.retiredUtterances.clear();
    this.runtime.retiredTasks.clear();
    this.runtime.unhealthyRoutes.clear();
    this.runtime.turn = null;
    this.runtime.latestFocusGeneration = null;
    this.runtime.state = {
      formatVersion: CONTRACT_FORMAT_VERSION,
      sessionId: event.sessionId,
      sessionGeneration: event.sessionGeneration,
      status: 'observing',
      inputRoutes: event.inputRoutes.map((route) => ({
        inputRoute: route.inputRoute,
        permissionStatus: route.permissionStatus,
        deviceStatus: route.deviceStatus,
        connectionStatus: route.connectionStatus,
        captureStatus: route.captureStatus,
        asrStatus: route.asrStatus,
        updatedAt: route.updatedAt,
      })),
      view: { kind: 'noCard' },
      history: [],
      updatedAt: event.occurredAt,
    };
    if (hasInputFailure(this.runtime.state)) {
      this.runtime.setPublicError('inputUnavailable', 'checkInput', event.occurredAt);
    }
    return { status: 'applied' };
  }

  handleEvent(
    event: Exclude<LocalEvent, { type: 'session.started' }>,
    trace: ReplayTraceEntry[],
  ): ApplyResult {
    const state = this.runtime.state;
    if (state === null) return { status: 'ignored', reason: 'noActiveSession' };
    switch (event.type) {
      case 'session.resumed':
        if (this.runtime.state?.status !== 'paused')
          return { status: 'ignored', reason: 'sessionNotPaused' };
        this.runtime.state.status = 'observing';
        this.runtime.state.inputRoutes = event.inputRoutes.map((route) => ({
          inputRoute: route.inputRoute,
          permissionStatus: route.permissionStatus,
          deviceStatus: route.deviceStatus,
          connectionStatus: route.connectionStatus,
          captureStatus: route.captureStatus,
          asrStatus: route.asrStatus,
          updatedAt: route.updatedAt,
        }));
        for (const route of this.runtime.state.inputRoutes) {
          if (isRouteHealthy(this.runtime.state, route.inputRoute)) {
            this.runtime.unhealthyRoutes.delete(route.inputRoute);
          } else {
            this.runtime.unhealthyRoutes.add(route.inputRoute);
          }
        }
        this.runtime.restoreNormalView();
        if (hasInputFailure(this.runtime.state))
          this.runtime.setPublicError('inputUnavailable', 'checkInput', event.occurredAt);
        return { status: 'applied', cardChange: this.runtime.retainedCardChange() };
      case 'session.paused':
        if (state.status === 'ended') return { status: 'ignored', reason: 'terminalSession' };
        state.status = 'paused';
        this.runtime.pendingRequests.clear();
        this.runtime.retireAllUtterances();
        this.runtime.setPublicError('sessionPaused', 'resume', event.occurredAt);
        return { status: 'applied', cardChange: this.runtime.retainedCardChange() };
      case 'session.emergencyStopped':
      case 'session.ended':
        if (state.status === 'ended') return { status: 'ignored', reason: 'terminalSession' };
        state.status = 'ended';
        this.runtime.pendingRequests.clear();
        this.runtime.retireAllUtterances();
        this.runtime.setPublicError('sessionEnded', 'close', event.occurredAt);
        return { status: 'applied', cardChange: this.runtime.retainedCardChange() };
      case 'input.route.statusChanged':
        if (state.status === 'ended') return { status: 'ignored', reason: 'terminalSession' };
        {
          const currentRoute = state.inputRoutes.find(
            (route) => route.inputRoute === event.route.inputRoute,
          );
          if (
            currentRoute !== undefined &&
            Date.parse(event.route.updatedAt) < Date.parse(currentRoute.updatedAt)
          ) {
            return { status: 'ignored', reason: 'staleRouteStatus' };
          }
        }
        state.inputRoutes = [
          ...state.inputRoutes.filter((route) => route.inputRoute !== event.route.inputRoute),
          {
            inputRoute: event.route.inputRoute,
            permissionStatus: event.route.permissionStatus,
            deviceStatus: event.route.deviceStatus,
            connectionStatus: event.route.connectionStatus,
            captureStatus: event.route.captureStatus,
            asrStatus: event.route.asrStatus,
            updatedAt: event.route.updatedAt,
          },
        ];
        if (!isRouteHealthy(state, event.route.inputRoute)) {
          this.runtime.unhealthyRoutes.add(event.route.inputRoute);
          this.runtime.cancelPendingForRoute(event.route.inputRoute);
          this.runtime.retireRouteUtterances(event.route.inputRoute);
        } else {
          this.runtime.unhealthyRoutes.delete(event.route.inputRoute);
        }
        if (hasInputFailure(state)) {
          if (state.status !== 'paused')
            this.runtime.setPublicError('inputUnavailable', 'checkInput', event.occurredAt);
          return { status: 'applied', cardChange: this.runtime.retainedCardChange() };
        }
        if (state.status !== 'paused') this.runtime.restoreNormalView();
        return { status: 'applied', cardChange: NO_CARD_CHANGE };
      case 'microphone.speechStarted':
        return this.speech.beginTurn(event);
      case 'asr.utterance.partial':
        return this.speech.applyPartial(event);
      case 'asr.utterance.final':
        return this.speech.applyFinal(event, trace);
      case 'asr.segment.ended':
        return this.speech.endSegment(event, trace);
      case 'generation.requested':
        return this.requests.registerRequest(event.request);
      case 'generation.result':
        return this.requests.applyResult(event.result);
      case 'error.reported':
        return this.applyError(event.error);
      default:
        return { status: 'rejected', reason: 'unsupportedEvent' };
    }
  }

  private applyError(error: Extract<LocalEvent, { type: 'error.reported' }>['error']): ApplyResult {
    if (this.runtime.state?.status === 'ended')
      return { status: 'ignored', reason: 'terminalSession' };
    const publicError = toRendererError(error);
    if (this.runtime.state?.status === 'paused' && publicError.code !== 'sessionEnded') {
      return { status: 'ignored', reason: 'sessionPaused' };
    }
    this.runtime.invalidateFromError(error);
    const card = getCurrentCard(this.runtime.state!);
    if (publicError.code === 'sessionPaused') {
      this.runtime.state!.status = 'paused';
      this.runtime.pendingRequests.clear();
      this.runtime.retireAllUtterances();
    } else if (publicError.code === 'sessionEnded') {
      this.runtime.state!.status = 'ended';
      this.runtime.pendingRequests.clear();
      this.runtime.retireAllUtterances();
    }
    this.runtime.state!.view = { kind: 'error', error: publicError, lastCard: card };
    return { status: 'applied', cardChange: this.runtime.retainedCardChange() };
  }
}
