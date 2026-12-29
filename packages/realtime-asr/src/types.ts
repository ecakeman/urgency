import type { InputRoute, LocalEvent } from '@urgency/contracts';

export type AsrService = 'asr31' | 'asr30';

/** A short-lived provider lease kept only by the controlled Node process. */
export interface AsrLease {
  readonly leaseId: string;
  readonly credential: string;
  readonly expiresAt: string;
  readonly service: AsrService;
  readonly rateSnapshotId?: string;
}

export interface AudioFrame {
  readonly inputRoute: InputRoute;
  readonly sessionGeneration: number;
  readonly pcm: Uint8Array;
  readonly monotonicTimeNs?: bigint;
  readonly isSilence?: boolean;
}

export interface AsrTokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens?: number;
}

export interface AsrDurationUsage {
  readonly audioSeconds: number;
}

export type AsrUsage = AsrTokenUsage | AsrDurationUsage;

export interface AsrUsageReport {
  readonly sessionId: string;
  readonly sessionGeneration: number;
  readonly inputRoute: InputRoute;
  readonly taskId: string;
  readonly taskRotationGeneration: number;
  readonly operationId: string;
  readonly leaseId: string;
  readonly service: AsrService;
  readonly usage: AsrUsage;
  readonly createdAt: string;
}

export type AsrDiagnosticCode =
  | 'invalid_frame'
  | 'stale_generation'
  | 'session_paused'
  | 'task_not_ready'
  | 'task_backpressure'
  | 'task_send_failed'
  | 'socket_disconnected'
  | 'socket_error'
  | 'provider_protocol'
  | 'provider_task_failed'
  | 'lease_invalid'
  | 'lease_expiring'
  | 'route_limit'
  | 'rotation_failed'
  | 'stopped';

/** Diagnostics contain only identifiers, codes and bounded metadata; never text, PCM or credentials. */
export interface AsrDiagnostic {
  readonly code: AsrDiagnosticCode;
  readonly inputRoute: InputRoute;
  readonly taskId?: string;
  readonly taskRotationGeneration?: number;
  readonly detail?: string;
}

export interface AsrClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval?(callback: () => void, delayMs: number): unknown;
  clearInterval?(handle: unknown): void;
}

export const systemClock: AsrClock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (callback, delayMs) => setInterval(callback, delayMs),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

export interface WebSocketEvent<T = unknown> {
  readonly data?: T;
  readonly error?: unknown;
  readonly code?: number;
  readonly reason?: string;
}

/** Minimal WebSocket surface. A factory can wrap ws, undici, or a deterministic test socket. */
export interface AsrWebSocket {
  readonly readyState?: number;
  readonly bufferedAmount?: number;
  send(data: string | Uint8Array): void | PromiseLike<void>;
  close?(code?: number, reason?: string): void;
  addEventListener?(
    type: 'open' | 'message' | 'error' | 'close',
    listener: (event: WebSocketEvent) => void,
  ): void;
  on?(
    type: 'open' | 'message' | 'error' | 'close',
    listener: (event: WebSocketEvent) => void,
  ): void;
  onopen?: (event: WebSocketEvent) => void;
  onmessage?: (event: WebSocketEvent) => void;
  onerror?: (event: WebSocketEvent) => void;
  onclose?: (event: WebSocketEvent) => void;
}

export interface WebSocketFactoryOptions {
  readonly endpoint: string;
  readonly region: string;
  readonly model: string;
  readonly taskId: string;
  readonly authorization: string;
  readonly leaseId: string;
}

export type WebSocketFactory = (options: WebSocketFactoryOptions) => AsrWebSocket;

/** Adapter for the Node ws constructor; tests can provide a deterministic factory instead. */
export type AuthorizedWebSocketConstructor = (
  endpoint: string,
  options: { readonly headers: Readonly<Record<string, string>> },
) => AsrWebSocket;

export function createAuthorizedWebSocketFactory(
  constructor: AuthorizedWebSocketConstructor,
): WebSocketFactory {
  return (options) =>
    constructor(options.endpoint, {
      headers: {
        Authorization: options.authorization,
        'x-dashscope-region': options.region,
      },
    });
}

export interface LeaseProvider {
  acquire(input: {
    readonly inputRoute: InputRoute;
    readonly sessionId: string;
    readonly sessionGeneration: number;
    readonly previousLeaseId?: string;
  }): Promise<AsrLease>;
}

export interface AsrStatus {
  readonly inputRoute: InputRoute;
  readonly taskId?: string;
  readonly taskRotationGeneration?: number;
  readonly state:
    | 'connecting'
    | 'ready'
    | 'streaming'
    | 'finishing'
    | 'finished'
    | 'failed'
    | 'paused'
    | 'stopped';
}

export interface RealtimeAsrOptions {
  readonly sessionId: string;
  readonly sessionGeneration: number;
  readonly endpoint: string;
  readonly region: string;
  readonly model?: string;
  readonly webSocketFactory: WebSocketFactory;
  readonly clock?: AsrClock;
  readonly idFactory?: () => string;
  readonly onEvent?: (event: LocalEvent) => void;
  readonly onUsage?: (report: AsrUsageReport) => void | Promise<void>;
  readonly onDiagnostic?: (diagnostic: AsrDiagnostic) => void;
  readonly onStatus?: (status: AsrStatus) => void;
  readonly leaseProvider?: LeaseProvider;
  readonly renewBeforeMs?: number;
  readonly overlapMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly taskStartTimeoutMs?: number;
  readonly finishTimeoutMs?: number;
  /** Wall-clock anchor captured once for this session; task times are offsets from it. */
  readonly sessionStartedAtMs?: number;
}

export interface TaskStartOptions {
  readonly taskRotationGeneration?: number;
}

export interface AsrTaskHandle {
  readonly taskId: string;
  readonly operationId: string;
  readonly inputRoute: InputRoute;
  readonly taskRotationGeneration: number;
  readonly ready: Promise<void>;
  readonly finished: Promise<void>;
  finish(): Promise<void>;
  stop(reason?: 'pause' | 'emergencyStop' | 'disconnect'): void;
}
