import { CONTRACT_FORMAT_VERSION, type InputRoute, type LocalEvent } from '@urgency/contracts';
import {
  type AsrDiagnostic,
  type AsrLease,
  type AsrStatus,
  type AsrTaskHandle,
  type AsrTokenUsage,
  type AsrDurationUsage,
  type AsrUsageReport,
  type AsrWebSocket,
  type AudioFrame,
  type RealtimeAsrOptions,
  type TaskStartOptions,
  type WebSocketEvent,
} from './types.js';

const OPEN = 1;
const FRAME_BYTES = 3_200;

interface ProviderSentence {
  readonly sentence_id?: unknown;
  readonly begin_time?: unknown;
  readonly end_time?: unknown;
  readonly text?: unknown;
  readonly sentence_end?: unknown;
  readonly heartbeat?: unknown;
}

interface ProviderMessage {
  readonly header?: {
    readonly task_id?: unknown;
    readonly event?: unknown;
    readonly error_code?: unknown;
    readonly error_message?: unknown;
  };
  readonly payload?: {
    readonly output?: {
      readonly sentence?: ProviderSentence;
      readonly text?: unknown;
    };
    readonly usage?: {
      readonly duration?: unknown;
      readonly input_tokens?: unknown;
      readonly output_tokens?: unknown;
      readonly total_tokens?: unknown;
    };
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function eventData(event: unknown): unknown {
  if (isRecord(event) && 'data' in event) {
    return event.data;
  }
  return event;
}

function decodeMessage(value: unknown): string | undefined {
  const data = eventData(value);
  if (typeof data === 'string') return data;
  if (data instanceof Uint8Array) return new TextDecoder().decode(data);
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
  if (isRecord(data) && typeof data.toString === 'function') {
    const text = data.toString();
    return text === '[object Object]' ? undefined : text;
  }
  return undefined;
}

function attach(
  socket: AsrWebSocket,
  type: 'open' | 'message' | 'error' | 'close',
  listener: (event: WebSocketEvent) => void,
): void {
  if (socket.addEventListener) {
    socket.addEventListener(type, listener);
    return;
  }
  if (socket.on) {
    socket.on(type, listener);
    return;
  }
  if (type === 'open') socket.onopen = listener;
  else if (type === 'message') socket.onmessage = listener;
  else if (type === 'error') socket.onerror = listener;
  else socket.onclose = listener;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function timestamp(now: number): string {
  return new Date(now).toISOString();
}

function isThenable(value: unknown): value is PromiseLike<void> {
  return isRecord(value) && typeof value.then === 'function';
}

function parseProviderMessage(data: unknown): ProviderMessage | undefined {
  const text = decodeMessage(data);
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? (parsed as ProviderMessage) : undefined;
  } catch {
    return undefined;
  }
}

export interface TaskContext {
  readonly options: RealtimeAsrOptions;
  readonly route: InputRoute;
  readonly lease: AsrLease;
  readonly taskRotationGeneration: number;
  readonly taskId: string;
  readonly operationId: string;
  readonly taskStartedAtMs: number;
  readonly sessionStartedAtMs: number;
}

export class QwenStreamingTask implements AsrTaskHandle {
  readonly taskId: string;
  readonly operationId: string;
  readonly inputRoute: InputRoute;
  readonly taskRotationGeneration: number;
  readonly ready: Promise<void>;
  readonly finished: Promise<void>;

  private readonly options: RealtimeAsrOptions;
  private readonly lease: AsrLease;
  private readonly clock: NonNullable<RealtimeAsrOptions['clock']>;
  private readonly idFactory: () => string;
  private readonly taskStartedAtMs: number;
  private readonly sessionStartedAtMs: number;
  private startupTimeoutHandle: unknown;
  private finishTimeoutHandle: unknown;
  private timelineOffsetMs: number | undefined;
  private lastLiveFrameAtMs: number;
  private readonly readyResolve: () => void;
  private readonly readyReject: (reason?: unknown) => void;
  private readonly finishedResolve: () => void;
  private readonly finishedReject: (reason?: unknown) => void;
  private socket: AsrWebSocket | undefined;
  private opened = false;
  private started = false;
  private finishing = false;
  private completed = false;
  private stopped = false;
  private settlingOnly = false;
  private pendingSends = 0;
  private usageReported = false;
  private nextRevision = new Map<number, number>();
  private heartbeatHandle: unknown;

  constructor(context: TaskContext) {
    this.options = context.options;
    this.inputRoute = context.route;
    this.lease = context.lease;
    this.taskId = context.taskId;
    this.operationId = context.operationId;
    this.taskRotationGeneration = context.taskRotationGeneration;
    this.taskStartedAtMs = context.taskStartedAtMs;
    this.sessionStartedAtMs = context.sessionStartedAtMs;
    this.clock = context.options.clock ?? {
      now: () => Date.now(),
      setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
    this.idFactory = context.options.idFactory ?? (() => crypto.randomUUID());
    this.lastLiveFrameAtMs = this.clock.now();

    let resolveReady!: () => void;
    let rejectReady!: (reason?: unknown) => void;
    let resolveFinished!: () => void;
    let rejectFinished!: (reason?: unknown) => void;
    this.ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    this.finished = new Promise<void>((resolve, reject) => {
      resolveFinished = resolve;
      rejectFinished = reject;
    });
    this.readyResolve = resolveReady;
    this.readyReject = rejectReady;
    this.finishedResolve = resolveFinished;
    this.finishedReject = rejectFinished;
  }

  start(): void {
    if (this.stopped || this.socket) return;
    this.reportStatus('connecting');
    try {
      this.socket = this.options.webSocketFactory({
        endpoint: this.options.endpoint,
        region: this.options.region,
        model: this.modelForLease(),
        taskId: this.taskId,
        authorization: 'Bearer ' + this.lease.credential,
        leaseId: this.lease.leaseId,
      });
      attach(this.socket, 'open', () => this.handleOpen());
      attach(this.socket, 'message', (event) => this.handleMessage(event));
      attach(this.socket, 'error', () => this.handleError());
      attach(this.socket, 'close', (event) => this.handleClose(event));
      const timeout = this.options.taskStartTimeoutMs ?? 10_000;
      this.startupTimeoutHandle = this.clock.setTimeout(() => {
        if (!this.started && !this.stopped && !this.completed) {
          this.fail('provider_protocol', 'task_start_timeout');
        }
      }, timeout);
      if (this.socket.readyState === OPEN) this.handleOpen();
    } catch {
      this.fail('socket_error', 'websocket_factory_failed');
    }
  }

  sendFrame(frame: AudioFrame, sessionOriginNs?: bigint): boolean {
    if (this.stopped || this.completed || this.finishing) return false;
    if (!this.started) {
      this.diagnose('task_not_ready', 'task_started_not_received');
      return false;
    }
    if (frame.pcm.byteLength !== FRAME_BYTES) {
      this.diagnose('invalid_frame', 'pcm_frame_must_be_3200_bytes');
      return false;
    }
    if (!frame.isSilence) {
      this.lastLiveFrameAtMs = this.clock.now();
      if (
        frame.monotonicTimeNs !== undefined &&
        sessionOriginNs !== undefined &&
        this.timelineOffsetMs === undefined
      ) {
        const deltaNs = frame.monotonicTimeNs - sessionOriginNs;
        const deltaMs = Number(deltaNs) / 1_000_000;
        if (Number.isSafeInteger(Math.trunc(deltaMs)) && deltaMs >= 0) {
          this.timelineOffsetMs = deltaMs;
        }
      }
    }
    const queuedBytes = Math.max(this.socket?.bufferedAmount ?? 0, this.pendingSends * FRAME_BYTES);
    if (queuedBytes + FRAME_BYTES > FRAME_BYTES * 2) {
      this.fail('asr_backpressure', 'two_frame_send_bound_exceeded');
      return false;
    }
    const payload = new Uint8Array(frame.pcm);
    try {
      this.pendingSends += 1;
      const result = this.socket?.send(payload);
      if (isThenable(result)) {
        void Promise.resolve(result).then(
          () => {
            this.pendingSends = Math.max(0, this.pendingSends - 1);
          },
          () => {
            this.pendingSends = Math.max(0, this.pendingSends - 1);
            this.fail('task_send_failed', 'websocket_send_failed');
          },
        );
      } else {
        this.pendingSends = Math.max(0, this.pendingSends - 1);
      }
      return true;
    } catch {
      this.pendingSends = Math.max(0, this.pendingSends - 1);
      this.fail('task_send_failed', 'websocket_send_failed');
      return false;
    }
  }

  async finish(): Promise<void> {
    if (this.stopped || this.completed) return;
    if (!this.started) {
      this.stop('disconnect');
      return;
    }
    if (this.finishing) {
      await this.finished;
      return;
    }
    this.finishing = true;
    this.reportStatus('finishing');
    try {
      this.sendJson({
        header: { action: 'finish-task', task_id: this.taskId, streaming: 'duplex' },
        payload: { input: {} },
      });
      const timeout = this.options.finishTimeoutMs ?? 15_000;
      this.finishTimeoutHandle = this.clock.setTimeout(() => {
        if (this.finishing && !this.completed)
          this.fail('provider_protocol', 'task_finish_timeout');
      }, timeout);
    } catch {
      this.fail('task_send_failed', 'finish_task_send_failed');
    }
    await this.finished;
  }

  isReady(): boolean {
    return this.started && !this.completed && !this.stopped;
  }

  isTerminal(): boolean {
    return this.completed || (this.stopped && !this.settlingOnly);
  }

  isSettlingOnly(): boolean {
    return this.settlingOnly && !this.completed;
  }

  stop(reason: 'pause' | 'emergencyStop' | 'disconnect' = 'disconnect'): void {
    if (this.stopped || this.completed) return;
    this.stopped = true;
    this.clearHeartbeat();
    if (reason !== 'disconnect' && this.started) {
      this.settlingOnly = true;
      this.reportStatus(reason === 'pause' ? 'paused' : 'stopped');
      if (!this.finishing) this.beginSettlementDrain();
      return;
    }
    this.settlingOnly = false;
    this.clearTimeouts();
    if (!this.started) this.readyReject(new Error('ASR task stopped before task-started'));
    this.finishedResolve();
    this.reportStatus(reason === 'pause' ? 'paused' : 'stopped');
    try {
      this.socket?.close?.(1000, reason);
    } catch {
      // The socket is already being torn down; no sensitive data is emitted.
    }
    this.socket = undefined;
  }

  private handleOpen(): void {
    if (this.stopped || this.opened) return;
    this.opened = true;
    try {
      this.sendJson({
        header: { action: 'run-task', task_id: this.taskId, streaming: 'duplex' },
        payload: {
          task_group: 'audio',
          task: 'asr',
          function: 'recognition',
          model: this.modelForLease(),
          parameters: {
            format: 'pcm',
            sample_rate: 16_000,
            ...(this.options.heartbeatIntervalMs && this.options.heartbeatIntervalMs > 0
              ? { heartbeat: true }
              : {}),
          },
          input: {},
        },
      });
    } catch {
      this.fail('task_send_failed', 'run_task_send_failed');
    }
  }

  private handleMessage(event: unknown): void {
    if (this.completed || (this.stopped && !this.settlingOnly)) return;
    const message = parseProviderMessage(event);
    if (!message || !message.header || message.header.task_id !== this.taskId) {
      this.diagnose('provider_protocol', 'message_task_identity_mismatch');
      return;
    }
    const eventName = message.header.event;
    if (this.settlingOnly && eventName !== 'task-finished' && eventName !== 'task-failed') {
      return;
    }
    if (eventName === 'task-started') {
      this.started = true;
      if (this.startupTimeoutHandle !== undefined) {
        this.clock.clearTimeout(this.startupTimeoutHandle);
        this.startupTimeoutHandle = undefined;
      }
      this.reportStatus('ready');
      this.readyResolve();
      this.startHeartbeat();
      return;
    }
    if (eventName === 'result-generated') {
      if (!this.started) {
        this.diagnose('provider_protocol', 'result_before_task_started');
        return;
      }
      this.handleResult(message);
      return;
    }
    if (eventName === 'task-finished') {
      if (!this.started) {
        this.fail('provider_protocol', 'task_finished_before_task_started');
        return;
      }
      this.handleFinished(message);
      return;
    }
    if (eventName === 'task-failed') {
      this.fail('provider_task_failed', 'provider_task_failed');
      return;
    }
    this.diagnose('provider_protocol', 'unknown_provider_event');
  }

  private handleResult(message: ProviderMessage): void {
    const sentence = message.payload?.output?.sentence;
    if (!sentence || sentence.heartbeat === true) return;
    const sentenceId = numberValue(sentence.sentence_id);
    const text = typeof sentence.text === 'string' ? sentence.text.trim() : '';
    if (sentenceId === undefined || !Number.isInteger(sentenceId) || sentenceId < 1 || !text)
      return;
    const revision = (this.nextRevision.get(sentenceId) ?? 0) + 1;
    this.nextRevision.set(sentenceId, revision);
    const base = {
      formatVersion: CONTRACT_FORMAT_VERSION,
      sessionId: this.options.sessionId,
      sessionGeneration: this.options.sessionGeneration,
      eventId: this.idFactory(),
      occurredAt: timestamp(this.clock.now()),
      inputRoute: this.inputRoute,
      taskId: this.taskId,
      taskRotationGeneration: this.taskRotationGeneration,
      utteranceId: this.taskId + ':utterance:' + String(sentenceId),
      revision,
      text,
    } as const;
    if (sentence.sentence_end === true) {
      const providerStartMs = numberValue(sentence.begin_time);
      const providerEndMs = numberValue(sentence.end_time);
      const taskOffsetMs = this.timelineOffsetMs ?? this.taskStartedAtMs - this.sessionStartedAtMs;
      const startMs =
        providerStartMs === undefined ? undefined : Math.trunc(taskOffsetMs + providerStartMs);
      const endMs =
        providerEndMs === undefined ? undefined : Math.trunc(taskOffsetMs + providerEndMs);
      if (
        startMs === undefined ||
        endMs === undefined ||
        !Number.isSafeInteger(startMs) ||
        !Number.isSafeInteger(endMs) ||
        startMs < 0 ||
        endMs < startMs
      ) {
        this.diagnose('provider_protocol', 'final_result_missing_time_range');
        return;
      }
      this.emit({ ...base, type: 'asr.utterance.final', startMs, endMs });
    } else {
      this.emit({ ...base, type: 'asr.utterance.partial' });
    }
    this.reportStatus('streaming');
  }

  private handleFinished(message: ProviderMessage): void {
    if (this.completed) return;
    const settlementOnly = this.settlingOnly;
    this.completed = true;
    this.finishing = false;
    this.settlingOnly = false;
    this.clearHeartbeat();
    this.clearTimeouts();
    const usage = message.payload?.usage;
    if (!usage || !this.toUsageReport(usage)) {
      this.diagnose('provider_protocol', 'task_finished_usage_missing');
    }
    if (!settlementOnly) this.reportStatus('finished');
    this.finishedResolve();
    try {
      this.socket?.close?.(1000, 'task-finished');
    } catch {
      // Ignore close races.
    }
    this.socket = undefined;
  }

  private toUsageReport(
    usage: NonNullable<ProviderMessage['payload']>['usage'],
  ): AsrUsageReport | undefined {
    if (!usage) return undefined;
    const duration = numberValue(usage.duration);
    const inputTokens = numberValue(usage.input_tokens);
    const outputTokens = numberValue(usage.output_tokens);
    const totalTokens = numberValue(usage.total_tokens);
    let normalized: AsrUsageReport['usage'] | undefined;
    if (this.lease.service === 'asr30' && duration !== undefined && duration >= 0) {
      const value: AsrDurationUsage = { audioSeconds: duration };
      normalized = value;
    } else if (
      this.lease.service === 'asr31' &&
      inputTokens !== undefined &&
      outputTokens !== undefined &&
      Number.isSafeInteger(inputTokens) &&
      Number.isSafeInteger(outputTokens) &&
      inputTokens >= 0 &&
      outputTokens >= 0 &&
      (totalTokens === undefined || (Number.isSafeInteger(totalTokens) && totalTokens >= 0))
    ) {
      const value: AsrTokenUsage = { inputTokens, outputTokens };
      normalized = value;
    }
    if (!normalized || this.usageReported) return undefined;
    this.usageReported = true;
    const report: AsrUsageReport = {
      sessionId: this.options.sessionId,
      sessionGeneration: this.options.sessionGeneration,
      inputRoute: this.inputRoute,
      taskId: this.taskId,
      taskRotationGeneration: this.taskRotationGeneration,
      operationId: this.operationId,
      leaseId: this.lease.leaseId,
      service: this.lease.service,
      usage: normalized,
      ...(totalTokens === undefined ? {} : { totalTokens }),
      createdAt: timestamp(this.clock.now()),
    };
    try {
      const result = this.options.onUsage?.(report);
      if (isThenable(result)) void Promise.resolve(result).catch(() => undefined);
    } catch {
      // Reporting failures are handled by the caller's outbox; no network retry here.
    }
    return report;
  }

  private modelForLease(): string {
    if (this.options.model) return this.options.model;
    return this.lease.service === 'asr30'
      ? 'qwen-audio-3.0-asr-flash-streaming'
      : 'qwen-audio-3.1-asr-flash-streaming';
  }

  private sendJson(value: unknown): void {
    if (!this.socket) throw new Error('websocket_not_connected');
    const result = this.socket.send(JSON.stringify(value));
    if (isThenable(result)) {
      void Promise.resolve(result).catch(() => {
        this.fail('task_send_failed', 'websocket_control_send_failed');
      });
    }
  }

  private beginSettlementDrain(): void {
    this.finishing = true;
    const timeout = this.options.finishTimeoutMs ?? 15_000;
    this.finishTimeoutHandle = this.clock.setTimeout(() => {
      if (this.finishing && !this.completed) {
        this.fail('provider_protocol', 'task_finish_timeout');
      }
    }, timeout);
    try {
      this.sendJson({
        header: { action: 'finish-task', task_id: this.taskId, streaming: 'duplex' },
        payload: { input: {} },
      });
    } catch {
      this.fail('task_send_failed', 'finish_task_send_failed');
    }
  }

  private emit(event: LocalEvent): void {
    try {
      this.options.onEvent?.(event);
    } catch {
      this.diagnose('provider_protocol', 'event_sink_failed');
    }
  }

  private startHeartbeat(): void {
    const interval = this.options.heartbeatIntervalMs;
    if (!interval || interval <= 0 || !this.clock.setInterval) return;
    this.heartbeatHandle = this.clock.setInterval(() => {
      if (!this.started || this.finishing || this.stopped || this.completed) return;
      if (this.clock.now() - this.lastLiveFrameAtMs < interval) return;
      this.sendFrame({
        inputRoute: this.inputRoute,
        sessionGeneration: this.options.sessionGeneration,
        pcm: new Uint8Array(FRAME_BYTES),
        isSilence: true,
      });
    }, interval);
  }

  private clearHeartbeat(): void {
    if (this.heartbeatHandle !== undefined && this.clock.clearInterval) {
      this.clock.clearInterval(this.heartbeatHandle);
      this.heartbeatHandle = undefined;
    }
  }

  private clearTimeouts(): void {
    if (this.startupTimeoutHandle !== undefined) {
      this.clock.clearTimeout(this.startupTimeoutHandle);
      this.startupTimeoutHandle = undefined;
    }
    if (this.finishTimeoutHandle !== undefined) {
      this.clock.clearTimeout(this.finishTimeoutHandle);
      this.finishTimeoutHandle = undefined;
    }
  }

  private handleError(): void {
    this.diagnose('socket_error', 'websocket_error');
    this.fail('socket_error', 'websocket_error');
  }

  private handleClose(event: unknown): void {
    if (this.stopped || this.completed) return;
    const closeEvent = eventData(event);
    const code = isRecord(closeEvent) ? closeEvent.code : undefined;
    this.diagnose(
      'socket_disconnected',
      typeof code === 'number' ? 'close_' + String(code) : 'websocket_closed',
    );
    this.fail('socket_disconnected', 'websocket_closed');
  }

  private fail(code: AsrDiagnostic['code'], detail: string): void {
    if ((this.stopped && !this.settlingOnly) || this.completed) return;
    const settlementOnly = this.settlingOnly;
    this.completed = true;
    this.finishing = false;
    this.settlingOnly = false;
    this.clearHeartbeat();
    this.clearTimeouts();
    this.diagnose(code, detail);
    this.readyReject(new Error(detail));
    this.finishedReject(new Error(detail));
    if (!settlementOnly) this.reportStatus('failed');
    try {
      this.socket?.close?.(1011, detail);
    } catch {
      // Ignore close races.
    }
    this.socket = undefined;
  }

  private diagnose(code: AsrDiagnostic['code'], detail?: string): void {
    const diagnostic: AsrDiagnostic = {
      code,
      inputRoute: this.inputRoute,
      taskId: this.taskId,
      taskRotationGeneration: this.taskRotationGeneration,
      ...(detail ? { detail } : {}),
    };
    try {
      this.options.onDiagnostic?.(diagnostic);
    } catch {
      // Diagnostics must never disrupt the streaming task.
    }
  }

  private reportStatus(state: AsrStatus['state']): void {
    try {
      this.options.onStatus?.({
        inputRoute: this.inputRoute,
        taskId: this.taskId,
        taskRotationGeneration: this.taskRotationGeneration,
        state,
      });
    } catch {
      // Status observers are isolated from transport state.
    }
  }
}

export function taskStartOptions(options?: TaskStartOptions): number | undefined {
  return options?.taskRotationGeneration;
}
