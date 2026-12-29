import type { InputRoute, RendererCard, RendererState, Source } from '@urgency/contracts';

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = asRecord(value);
  if (record !== null) {
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

export function deepFreeze<T>(value: T): Readonly<T> {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export function eventKey(event: {
  inputRoute: string;
  taskId: string;
  taskRotationGeneration: number;
  utteranceId: string;
}): string {
  return JSON.stringify([
    event.inputRoute,
    event.taskId,
    event.taskRotationGeneration,
    event.utteranceId,
  ]);
}

export function taskKey(
  inputRoute: InputRoute,
  taskId: string,
  taskRotationGeneration: number,
): string {
  return JSON.stringify([inputRoute, taskId, taskRotationGeneration]);
}

export function sessionKey(event: { sessionId: string; sessionGeneration: number }): string {
  return JSON.stringify([event.sessionId, event.sessionGeneration]);
}

export function eventIdentityKey(event: {
  sessionId: string;
  sessionGeneration: number;
  eventId: string;
}): string {
  return JSON.stringify([event.sessionId, event.sessionGeneration, event.eventId]);
}

export function isRouteHealthy(
  state: RendererState,
  inputRoute: 'microphone' | 'systemAudio',
): boolean {
  const route = state.inputRoutes.find((candidate) => candidate.inputRoute === inputRoute);
  return (
    route !== undefined &&
    route.permissionStatus === 'granted' &&
    route.deviceStatus === 'available' &&
    route.connectionStatus === 'connected' &&
    (route.captureStatus === 'capturing' || route.captureStatus === 'silent') &&
    route.asrStatus === 'streaming'
  );
}

export function sourceInputRoute(source: Source): InputRoute | null {
  return source.sourceKind === 'meetingQuote' || source.sourceKind === 'userUtterance'
    ? source.locator.inputRoute
    : null;
}

export function sourceTaskKey(source: Source): string | null {
  return source.sourceKind === 'meetingQuote' || source.sourceKind === 'userUtterance'
    ? taskKey(
        source.locator.inputRoute,
        source.locator.taskId,
        source.locator.taskRotationGeneration,
      )
    : null;
}

export function hasInputFailure(state: RendererState): boolean {
  return state.inputRoutes.some(
    (route) =>
      route.permissionStatus === 'denied' ||
      route.deviceStatus === 'missing' ||
      route.connectionStatus === 'disconnected' ||
      route.captureStatus === 'overrun' ||
      route.captureStatus === 'fault' ||
      route.asrStatus === 'interrupted' ||
      route.asrStatus === 'failed',
  );
}

export function getCurrentCard(state: RendererState): RendererCard | null {
  if (state.view.kind === 'response' || state.view.kind === 'continuation') return state.view.card;
  if (state.view.kind === 'error') return state.view.lastCard;
  return null;
}

export function toCardView(card: RendererCard): RendererState['view'] {
  return card.continuations.length === 0
    ? { kind: 'response', card }
    : { kind: 'continuation', card };
}
