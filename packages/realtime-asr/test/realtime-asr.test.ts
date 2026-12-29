import { describe, expect, it } from 'vitest';
import {
  createAuthorizedWebSocketFactory,
  RealtimeAsrSession,
  type AsrLease,
  type AsrWebSocket,
  type AudioFrame,
  type WebSocketEvent,
} from '../src/index.js';

class ManualClock {
  nowMs = 1_000;
  private nextId = 1;
  private timers = new Map<number, { at: number; callback: () => void; interval?: number }>();

  now(): number {
    return this.nowMs;
  }

  setTimeout(callback: () => void, delayMs: number): number {
    const id = this.nextId++;
    this.timers.set(id, { at: this.nowMs + delayMs, callback });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  setInterval(callback: () => void, interval: number): number {
    const id = this.nextId++;
    this.timers.set(id, { at: this.nowMs + interval, callback, interval });
    return id;
  }

  clearInterval(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  advance(ms: number): void {
    const target = this.nowMs + ms;
    while (true) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort(([, left], [, right]) => left.at - right.at)[0];
      if (!due) break;
      const [id, timer] = due;
      this.nowMs = timer.at;
      if (timer.interval === undefined) this.timers.delete(id);
      else timer.at += timer.interval;
      timer.callback();
    }
    this.nowMs = target;
  }
}

class FakeSocket implements AsrWebSocket {
  readyState = 0;
  bufferedAmount = 0;
  readonly sent: Array<string | Uint8Array> = [];
  readonly closeReasons: string[] = [];
  onopen?: (event: WebSocketEvent) => void;
  onmessage?: (event: WebSocketEvent) => void;
  onerror?: (event: WebSocketEvent) => void;
  onclose?: (event: WebSocketEvent) => void;
  slow = false;
  private pending: Array<() => void> = [];

  send(data: string | Uint8Array): void | PromiseLike<void> {
    this.sent.push(data);
    if (!this.slow || typeof data === 'string') return;
    return new Promise<void>((resolve) => this.pending.push(resolve));
  }

  close(code = 1000, reason = ''): void {
    this.readyState = 3;
    this.closeReasons.push(reason);
    this.onclose?.({ code, reason });
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  message(data: unknown): void {
    this.onmessage?.({ data });
  }

  messageStandard(data: string): void {
    this.onmessage?.(new MessageEvent('message', { data }));
  }

  fail(event: unknown = {}): void {
    this.onerror?.(event as WebSocketEvent);
  }

  drain(): void {
    const pending = this.pending.splice(0);
    for (const resolve of pending) resolve();
  }
}

const lease = (service: AsrLease['service'] = 'asr31', suffix = 'one'): AsrLease => ({
  leaseId: 'lease-' + suffix,
  credential: 'secret-' + suffix,
  expiresAt: '2030-01-01T00:00:00.000Z',
  service,
});

const frame = (
  route: AudioFrame['inputRoute'],
  generation = 7,
  monotonicTimeNs?: bigint,
): AudioFrame => ({
  inputRoute: route,
  sessionGeneration: generation,
  pcm: new Uint8Array(3_200),
  ...(monotonicTimeNs === undefined ? {} : { monotonicTimeNs }),
});

const taskStarted = (taskId: string) =>
  JSON.stringify({ header: { task_id: taskId, event: 'task-started' }, payload: {} });
const taskFinished = (taskId: string, usage: unknown) =>
  JSON.stringify({ header: { task_id: taskId, event: 'task-finished' }, payload: { usage } });
const result = (taskId: string, sentence: Record<string, unknown>) =>
  JSON.stringify({
    header: { task_id: taskId, event: 'result-generated' },
    payload: { output: { sentence } },
  });

function setup(clock = new ManualClock(), overlapMs = 30_000) {
  const sockets: FakeSocket[] = [];
  const events: unknown[] = [];
  const diagnostics: unknown[] = [];
  const usage: unknown[] = [];
  let sequence = 0;
  const session = new RealtimeAsrSession({
    sessionId: 'session-1',
    sessionGeneration: 7,
    sessionStartedAtMs: 1_000,
    endpoint: 'wss://example.invalid/asr',
    region: 'cn-beijing',
    clock,
    idFactory: () => 'id-' + String(++sequence),
    webSocketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    onEvent: (event) => events.push(event),
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    onUsage: (report) => {
      usage.push(report);
    },
    overlapMs,
  });
  return { clock, sockets, events, diagnostics, usage, session };
}

describe('realtime ASR adapter', () => {
  it('waits for task-started, maps result events, and never invents a segment boundary', async () => {
    const { sockets, events, session } = setup();
    const task = session.startRoute('microphone', lease());
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.sent).toHaveLength(0);
    session.sendFrame(frame('microphone'));
    expect(sockets[0]?.sent).toHaveLength(0);

    sockets[0]?.open();
    expect(sockets[0]?.sent).toHaveLength(1);
    expect(typeof sockets[0]?.sent[0]).toBe('string');
    sockets[0]?.message(taskStarted(task.taskId));
    session.sendFrame(frame('microphone'));
    expect(sockets[0]?.sent).toHaveLength(2);
    expect(sockets[0]?.sent[1]).toBeInstanceOf(Uint8Array);

    sockets[0]?.message(
      result(task.taskId, {
        sentence_id: 1,
        begin_time: 10,
        end_time: null,
        text: '正在讨论',
        sentence_end: false,
        heartbeat: false,
      }),
    );
    sockets[0]?.message(
      result(task.taskId, {
        sentence_id: 1,
        begin_time: 10,
        end_time: 25,
        text: '正在讨论预算',
        sentence_end: true,
        heartbeat: false,
      }),
    );
    expect(events).toHaveLength(2);
    expect((events[0] as { type: string }).type).toBe('asr.utterance.partial');
    expect((events[1] as { type: string }).type).toBe('asr.utterance.final');
    expect((events[1] as { startMs: number; endMs: number }).startMs).toBe(10);
    expect((events[1] as { startMs: number; endMs: number }).endMs).toBe(25);
    expect(events.some((event) => (event as { type?: string }).type === 'asr.segment.ended')).toBe(
      false,
    );
  });

  it('keeps a single session timeline through 30 second overlap and reports each final usage separately', async () => {
    const { clock, sockets, events, usage, session } = setup();
    const oldTask = session.startRoute('systemAudio', lease('asr31', 'old'));
    sockets[0]?.open();
    sockets[0]?.message(taskStarted(oldTask.taskId));
    session.sendFrame(frame('systemAudio', 7, 1_000_000_000n));
    clock.advance(30_000);
    const newTask = session.rotateRoute('systemAudio', lease('asr31', 'new'));
    sockets[1]?.open();
    sockets[1]?.message(taskStarted(newTask.taskId));
    await Promise.resolve();
    session.sendFrame(frame('systemAudio', 7, 31_000_000_000n));
    expect(sockets[0]?.sent.filter((entry) => entry instanceof Uint8Array)).toHaveLength(2);
    expect(sockets[1]?.sent.filter((entry) => entry instanceof Uint8Array)).toHaveLength(1);
    sockets[0]?.message(
      result(oldTask.taskId, {
        sentence_id: 1,
        begin_time: 100,
        end_time: 120,
        text: '旧',
        sentence_end: true,
      }),
    );
    sockets[1]?.message(
      result(newTask.taskId, {
        sentence_id: 1,
        begin_time: 10,
        end_time: 20,
        text: '新',
        sentence_end: true,
      }),
    );
    const oldEvent = events.find(
      (event) => (event as { taskId?: string }).taskId === oldTask.taskId,
    ) as { startMs: number; endMs: number } | undefined;
    const newEvent = events.find(
      (event) => (event as { taskId?: string }).taskId === newTask.taskId,
    ) as { startMs: number; endMs: number } | undefined;
    expect(oldEvent).toMatchObject({ startMs: 100, endMs: 120 });
    expect(newEvent).toMatchObject({ startMs: 30010, endMs: 30020 });
    clock.advance(30_000);
    expect(JSON.parse(String(sockets[0]?.sent.at(-1))).header.action).toBe('finish-task');
    sockets[0]?.message(
      taskFinished(oldTask.taskId, { input_tokens: 10, output_tokens: 2, total_tokens: 12 }),
    );
    sockets[1]?.message(
      taskFinished(newTask.taskId, { input_tokens: 11, output_tokens: 3, total_tokens: 14 }),
    );
    await Promise.resolve();
    expect(usage).toHaveLength(2);
    expect(new Set((usage as Array<{ taskId: string }>).map((entry) => entry.taskId)).size).toBe(2);
    expect((usage[0] as { usage: object; totalTokens: number }).usage).toEqual({
      inputTokens: 10,
      outputTokens: 2,
    });
    expect((usage[0] as { totalTokens: number }).totalTokens).toBe(12);
    const report = usage[0] as {
      operationId: string;
      leaseId: string;
      usage: Record<string, number>;
      createdAt: string;
    };
    const outboxInput = {
      operationId: report.operationId,
      leaseId: report.leaseId,
      usage: report.usage,
      createdAt: report.createdAt,
    };
    expect(Object.keys(outboxInput).sort()).toEqual([
      'createdAt',
      'leaseId',
      'operationId',
      'usage',
    ]);
    expect(Object.keys(outboxInput.usage).sort()).toEqual(['inputTokens', 'outputTokens']);
    expect(Number.isSafeInteger(outboxInput.usage.inputTokens)).toBe(true);
    expect(Number.isSafeInteger(outboxInput.usage.outputTokens)).toBe(true);
    expect(Number.isFinite(Date.parse(outboxInput.createdAt))).toBe(true);
  });

  it('accepts standard MessageEvent data and rejects early results before task-started', () => {
    const { sockets, events, diagnostics, session } = setup();
    const task = session.startRoute('microphone', lease());
    sockets[0]!.open();
    sockets[0]!.messageStandard(taskStarted(task.taskId));
    session.sendFrame(frame('microphone'));
    expect(sockets[0]!.sent.filter((entry) => entry instanceof Uint8Array)).toHaveLength(1);
    const second = session.startRoute('systemAudio', lease('asr31', 'early'));
    sockets[1]!.open();
    sockets[1]!.messageStandard(
      result(second.taskId, {
        sentence_id: 1,
        begin_time: 0,
        end_time: 1,
        text: '早到',
        sentence_end: true,
      }),
    );
    expect(events).toHaveLength(0);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'provider_protocol', detail: 'result_before_task_started' }),
    );
  });

  it('times out a handshake and rejects a third frame when bufferedAmount already holds two', () => {
    const { clock, sockets, diagnostics, session } = setup();
    session.startRoute('microphone', lease());
    clock.advance(10_001);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'provider_protocol', detail: 'task_start_timeout' }),
    );
    const ready = session.startRoute('systemAudio', lease('asr31', 'buffered'));
    sockets[1]!.open();
    sockets[1]!.message(taskStarted(ready.taskId));
    sockets[1]!.bufferedAmount = 6_400;
    session.sendFrame(frame('systemAudio'));
    expect(sockets[1]!.sent.filter((entry) => entry instanceof Uint8Array)).toHaveLength(0);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'asr_backpressure', inputRoute: 'systemAudio' }),
    );
  });

  it('rejects a frame when bufferedAmount plus the new frame exceeds two frame sizes', () => {
    const { sockets, diagnostics, session } = setup();
    const task = session.startRoute('microphone', lease());
    sockets[0]!.open();
    sockets[0]!.message(taskStarted(task.taskId));
    sockets[0]!.bufferedAmount = 3_201;

    session.sendFrame(frame('microphone'));

    expect(sockets[0]!.sent.filter((entry) => entry instanceof Uint8Array)).toHaveLength(0);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'asr_backpressure', inputRoute: 'microphone' }),
    );
  });

  it('ignores a lease acquisition that resolves after route disconnect', async () => {
    const clock = new ManualClock();
    const sockets: FakeSocket[] = [];
    let resolveLease!: (next: AsrLease) => void;
    const session = new RealtimeAsrSession({
      sessionId: 'session-1',
      sessionGeneration: 7,
      sessionStartedAtMs: 1_000,
      endpoint: 'wss://example.invalid/asr',
      region: 'cn-beijing',
      clock,
      idFactory: (() => {
        let n = 0;
        return () => 'late-' + String(++n);
      })(),
      webSocketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      leaseProvider: {
        acquire: () =>
          new Promise<AsrLease>((resolve) => {
            resolveLease = resolve;
          }),
      },
      renewBeforeMs: 5_000,
    });
    const initial = {
      ...lease('asr31', 'disconnect-expiry'),
      expiresAt: '1970-01-01T00:00:40.000Z',
    };
    session.startRoute('microphone', initial);
    sockets[0]!.open();
    sockets[0]!.message(taskStarted('late-1'));
    clock.advance(36_000);
    session.tick();
    session.disconnect('microphone');
    resolveLease(lease('asr31', 'late-result'));
    await Promise.resolve();
    expect(sockets).toHaveLength(1);
    expect(session.activeTaskCount('microphone')).toBe(0);
  });

  it('cancels overlap when the replacement fails and keeps the old task healthy', async () => {
    const { clock, sockets, session } = setup();
    const oldTask = session.startRoute('microphone', lease('asr31', 'old-failure'));
    sockets[0]!.open();
    sockets[0]!.message(taskStarted(oldTask.taskId));
    const newTask = session.rotateRoute('microphone', lease('asr31', 'new-failure'));
    sockets[1]!.open();
    sockets[1]!.message(taskStarted(newTask.taskId));
    await Promise.resolve();
    sockets[1]!.fail();
    await Promise.resolve();
    clock.advance(30_000);
    expect(
      sockets[0]!.sent.filter(
        (entry) => typeof entry === 'string' && entry.includes('finish-task'),
      ),
    ).toHaveLength(0);
    expect(session.activeTaskCount('microphone')).toBe(1);
    session.sendFrame(frame('microphone'));
    expect(sockets[0]!.sent.filter((entry) => entry instanceof Uint8Array)).toHaveLength(1);
  });

  it('sets heartbeat in run-task and sends silence only after live input is idle', () => {
    const clock = new ManualClock();
    const sockets: FakeSocket[] = [];
    const session = new RealtimeAsrSession({
      sessionId: 'session-1',
      sessionGeneration: 7,
      sessionStartedAtMs: 1_000,
      endpoint: 'wss://example.invalid/asr',
      region: 'cn-beijing',
      clock,
      heartbeatIntervalMs: 10_000,
      idFactory: (() => {
        let n = 0;
        return () => 'heartbeat-' + String(++n);
      })(),
      webSocketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
    });
    const task = session.startRoute('microphone', lease());
    sockets[0]!.open();
    const run = JSON.parse(String(sockets[0]!.sent[0])) as {
      payload: { parameters: { heartbeat?: boolean } };
    };
    expect(run.payload.parameters.heartbeat).toBe(true);
    sockets[0]!.message(taskStarted(task.taskId));
    session.sendFrame(frame('microphone'));
    clock.advance(5_000);
    expect(sockets[0]!.sent.filter((entry) => entry instanceof Uint8Array)).toHaveLength(1);
    clock.advance(5_000);
    expect(sockets[0]!.sent.filter((entry) => entry instanceof Uint8Array)).toHaveLength(2);
  });

  it('provides an authorization-header factory without making a connection by default', () => {
    let seen: { endpoint: string; headers: Readonly<Record<string, string>> } | undefined;
    const factory = createAuthorizedWebSocketFactory((endpoint, options) => {
      seen = { endpoint, headers: options.headers };
      return new FakeSocket();
    });
    factory({
      endpoint: 'wss://example.invalid/asr',
      region: 'cn-beijing',
      model: 'qwen',
      taskId: 'task',
      authorization: 'Bearer secret',
      leaseId: 'lease',
    });
    expect(seen).toEqual({
      endpoint: 'wss://example.invalid/asr',
      headers: { Authorization: 'Bearer secret' },
    });
  });

  it('isolates a slow task at the two frame bound and keeps a separate route alive', () => {
    const { sockets, diagnostics, session } = setup();
    const microphoneTask = session.startRoute('microphone', lease('asr31', 'mic'));
    const systemTask = session.startRoute('systemAudio', lease('asr31', 'sys'));
    sockets[0]!.slow = true;
    sockets[0]!.open();
    sockets[1]!.open();
    sockets[0]!.message(taskStarted(microphoneTask.taskId));
    sockets[1]!.message(taskStarted(systemTask.taskId));
    session.sendFrame(frame('microphone'));
    session.sendFrame(frame('microphone'));
    session.sendFrame(frame('microphone'));
    session.sendFrame(frame('systemAudio'));
    expect(sockets[1]!.sent.filter((entry) => entry instanceof Uint8Array)).toHaveLength(1);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'asr_backpressure', inputRoute: 'microphone' }),
    );
  });

  it('drops stale, paused, and post-stop frames without replaying them', () => {
    const { diagnostics, sockets, session } = setup();
    const task = session.startRoute('microphone', lease());
    sockets[0]!.open();
    sockets[0]!.message(taskStarted(task.taskId));
    session.sendFrame(frame('microphone', 8));
    session.pause();
    session.sendFrame(frame('microphone'));
    session.emergencyStop();
    session.sendFrame(frame('microphone'));
    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'stale_generation' }),
        expect.objectContaining({ code: 'session_paused' }),
        expect.objectContaining({ code: 'stopped' }),
      ]),
    );
    expect(sockets[0]!.sent.filter((entry) => entry instanceof Uint8Array)).toHaveLength(0);
  });

  it('keeps the replacement task alive when the old overlap socket disconnects', async () => {
    const { clock, sockets, diagnostics, session } = setup();
    const oldTask = session.startRoute('microphone', lease('asr31', 'old-disconnect'));
    sockets[0]!.open();
    sockets[0]!.message(taskStarted(oldTask.taskId));
    const newTask = session.rotateRoute('microphone', lease('asr31', 'new-disconnect'));
    sockets[1]!.open();
    sockets[1]!.message(taskStarted(newTask.taskId));
    await Promise.resolve();
    sockets[0]!.close(1006, 'network');
    session.sendFrame(frame('microphone'));
    expect(sockets[1]!.sent.filter((entry) => entry instanceof Uint8Array)).toHaveLength(1);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'socket_disconnected', taskId: oldTask.taskId }),
    );
    clock.advance(30_000);
    expect(session.activeTaskCount('microphone')).toBe(1);
  });

  it('does not turn a final sentence into a paragraph boundary when its time range is invalid', () => {
    const { sockets, events, diagnostics, session } = setup();
    const task = session.startRoute('microphone', lease());
    sockets[0]!.open();
    sockets[0]!.message(taskStarted(task.taskId));
    sockets[0]!.message(
      result(task.taskId, {
        sentence_id: 1,
        begin_time: 3,
        end_time: null,
        text: '稳定句',
        sentence_end: true,
      }),
    );
    expect(events).toHaveLength(0);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'provider_protocol',
        detail: 'final_result_missing_time_range',
      }),
    );
  });

  it('renews from an absolute expiresAt and keeps the old lease task until replacement is ready', async () => {
    const clock = new ManualClock();
    const { sockets } = setup(clock);
    let acquired = 0;
    const withProvider = new RealtimeAsrSession({
      sessionId: 'session-1',
      sessionGeneration: 7,
      sessionStartedAtMs: 1_000,
      endpoint: 'wss://example.invalid/asr',
      region: 'cn-beijing',
      clock,
      idFactory: (() => {
        let n = 0;
        return () => 'renew-' + String(++n);
      })(),
      webSocketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      leaseProvider: {
        acquire: async () => {
          acquired += 1;
          return lease('asr31', 'renewed');
        },
      },
      onEvent: () => undefined,
      renewBeforeMs: 5_000,
    });
    const initial = { ...lease('asr31', 'expiring'), expiresAt: '1970-01-01T00:00:40.000Z' };
    withProvider.startRoute('microphone', initial);
    sockets[0]!.open();
    sockets[0]!.message(taskStarted('renew-1'));
    clock.advance(36_000);
    withProvider.tick();
    await Promise.resolve();
    expect(acquired).toBe(1);
    expect(sockets).toHaveLength(2);
    expect(withProvider.activeTaskCount('microphone')).toBe(2);
  });

  it('uses one current and one next lease across both routes and never exceeds four tasks', async () => {
    const clock = new ManualClock();
    const sockets: FakeSocket[] = [];
    const openedLeaseIds: string[] = [];
    let acquisitions = 0;
    let sequence = 0;
    const session = new RealtimeAsrSession({
      sessionId: 'session-1',
      sessionGeneration: 7,
      sessionStartedAtMs: 1_000,
      endpoint: 'wss://example.invalid/asr',
      region: 'cn-beijing',
      clock,
      renewBeforeMs: 5_000,
      idFactory: () => 'shared-' + String(++sequence),
      webSocketFactory: (options) => {
        openedLeaseIds.push(options.leaseId);
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      leaseProvider: {
        acquire: async () => {
          acquisitions += 1;
          return lease('asr31', 'shared-next');
        },
      },
    });
    const current = { ...lease('asr31', 'shared-current'), expiresAt: '1970-01-01T00:00:40.000Z' };
    const mic = session.startRoute('microphone', current);
    const system = session.startRoute('systemAudio', lease('asr31', 'ignored-route-lease'));
    expect(openedLeaseIds).toEqual(['lease-shared-current', 'lease-shared-current']);
    sockets[0]!.open();
    sockets[1]!.open();
    sockets[0]!.message(taskStarted(mic.taskId));
    sockets[1]!.message(taskStarted(system.taskId));

    clock.advance(36_000);
    session.tick();
    session.tick();
    await Promise.resolve();
    expect(acquisitions).toBe(1);
    expect(sockets).toHaveLength(4);
    expect(openedLeaseIds.slice(2)).toEqual(['lease-shared-next', 'lease-shared-next']);
    expect(session.activeTaskCount()).toBe(4);
    sockets[2]!.open();
    sockets[3]!.open();
    sockets[2]!.message(taskStarted('shared-5'));
    sockets[3]!.message(taskStarted('shared-7'));
    await Promise.resolve();
    expect(session.activeTaskCount()).toBe(4);
    clock.advance(30_000);
    expect(session.activeTaskCount()).toBe(4);
    expect(() => session.rotateRoute('microphone', lease('asr31', 'third'))).toThrow();
    sockets[0]!.message(taskFinished(mic.taskId, { input_tokens: 1, output_tokens: 1 }));
    sockets[1]!.message(taskFinished(system.taskId, { input_tokens: 1, output_tokens: 1 }));
    await Promise.resolve();
    expect(session.activeTaskCount()).toBe(2);
  });

  it('keeps the shared renewal alive when one of two routes disconnects', async () => {
    const clock = new ManualClock();
    const sockets: FakeSocket[] = [];
    const openedLeaseIds: string[] = [];
    const openedTaskIds: string[] = [];
    let resolveLease!: (next: AsrLease) => void;
    let acquisitions = 0;
    let sequence = 0;
    const session = new RealtimeAsrSession({
      sessionId: 'session-1',
      sessionGeneration: 7,
      sessionStartedAtMs: 1_000,
      endpoint: 'wss://example.invalid/asr',
      region: 'cn-beijing',
      clock,
      renewBeforeMs: 5_000,
      idFactory: () => 'shared-disconnect-' + String(++sequence),
      webSocketFactory: (options) => {
        openedLeaseIds.push(options.leaseId);
        openedTaskIds.push(options.taskId);
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      leaseProvider: {
        acquire: () => {
          acquisitions += 1;
          return new Promise<AsrLease>((resolve) => {
            resolveLease = resolve;
          });
        },
      },
    });
    const current = {
      ...lease('asr31', 'shared-disconnect-current'),
      expiresAt: '1970-01-01T00:00:40.000Z',
    };
    const mic = session.startRoute('microphone', current);
    const system = session.startRoute('systemAudio', lease('asr31', 'ignored-second-route'));
    sockets[0]!.open();
    sockets[1]!.open();
    sockets[0]!.message(taskStarted(mic.taskId));
    sockets[1]!.message(taskStarted(system.taskId));

    clock.advance(36_000);
    session.tick();
    session.disconnect('microphone');
    session.tick();
    expect(acquisitions).toBe(1);

    resolveLease(lease('asr31', 'shared-disconnect-next'));
    await Promise.resolve();
    await Promise.resolve();
    expect(sockets).toHaveLength(3);
    expect(openedLeaseIds[2]).toBe('lease-shared-disconnect-next');
    expect(session.activeTaskCount('microphone')).toBe(0);
    expect(session.activeTaskCount('systemAudio')).toBe(2);
    const nextTaskId = openedTaskIds[2]!;
    sockets[2]!.open();
    sockets[2]!.message(taskStarted(nextTaskId));
    await Promise.resolve();
    expect(session.activeTaskCount('systemAudio')).toBe(2);
  });

  it('does not exceed four tasks when startRoute opens an unused route during draining', async () => {
    const { sockets, diagnostics, session } = setup(new ManualClock(), 0);
    let current = session.startRoute('microphone', lease('asr31', 'cap-0'));
    sockets[0]!.open();
    sockets[0]!.message(taskStarted(current.taskId));

    for (let index = 1; index <= 3; index += 1) {
      current = session.rotateRoute('microphone', lease('asr31', 'cap-' + String(index)));
      sockets[index]!.open();
      sockets[index]!.message(taskStarted(current.taskId));
      await Promise.resolve();
    }

    expect(session.activeTaskCount()).toBe(4);
    expect(() => session.startRoute('systemAudio', lease('asr31', 'cap-system'))).toThrow(
      'maximum of four ASR tasks is active',
    );
    expect(session.activeTaskCount()).toBe(4);
    expect(sockets).toHaveLength(4);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'route_limit', inputRoute: 'systemAudio' }),
    );
  });

  it('accepts a ws Buffer message without exposing provider payload in diagnostics', () => {
    const { sockets, diagnostics, session } = setup();
    const task = session.startRoute('microphone', lease());
    sockets[0]!.open();
    const nodeBuffer = (globalThis as unknown as { Buffer: { from(value: string): Uint8Array } })
      .Buffer;
    sockets[0]!.message(nodeBuffer.from(taskStarted(task.taskId)));
    session.sendFrame(frame('microphone'));
    expect(sockets[0]!.sent.filter((entry) => entry instanceof Uint8Array)).toHaveLength(1);
    sockets[0]!.message(
      nodeBuffer.from(
        JSON.stringify({
          header: {
            task_id: task.taskId,
            event: 'task-failed',
            error_code: 'PRIVATE_PROVIDER_TEXT',
            error_message: 'secret text',
          },
          payload: {},
        }),
      ),
    );
    expect(JSON.stringify(diagnostics)).not.toContain('secret text');
    expect(JSON.stringify(diagnostics)).not.toContain('PRIVATE_PROVIDER_TEXT');
  });

  it('times out a terminal drain after finish-task and does not estimate missing usage', async () => {
    const { clock, sockets, diagnostics, usage, session } = setup();
    const task = session.startRoute('microphone', lease());
    sockets[0]!.open();
    sockets[0]!.message(taskStarted(task.taskId));
    const finishing = task.finish().catch(() => undefined);
    clock.advance(15_001);
    await finishing;
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'provider_protocol', detail: 'task_finish_timeout' }),
    );
    expect(usage).toHaveLength(0);
  });

  it('rejects task-finished before task-started instead of leaving ready pending', async () => {
    const { sockets, diagnostics, session } = setup();
    const task = session.startRoute('microphone', lease());
    const readyOutcome = task.ready.then(
      () => 'ready',
      () => 'rejected',
    );
    sockets[0]!.open();
    sockets[0]!.message(taskFinished(task.taskId, { input_tokens: 1, output_tokens: 1 }));

    await expect(readyOutcome).resolves.toBe('rejected');
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'provider_protocol',
        detail: 'task_finished_before_task_started',
      }),
    );
    expect(session.activeTaskCount('microphone')).toBe(0);
  });

  it('catches asynchronous finish-task send rejection and clears the finish timeout', async () => {
    const clock = new ManualClock();
    const sockets: FakeSocket[] = [];
    const diagnostics: unknown[] = [];
    let sequence = 0;
    const session = new RealtimeAsrSession({
      sessionId: 'session-1',
      sessionGeneration: 7,
      endpoint: 'wss://example.invalid/asr',
      region: 'cn-beijing',
      clock,
      idFactory: () => 'finish-send-' + String(++sequence),
      webSocketFactory: () => {
        const socket = new FakeSocket();
        socket.send = (data) => {
          socket.sent.push(data);
          if (typeof data === 'string' && JSON.parse(data).header.action === 'finish-task') {
            return Promise.reject(new Error('private finish send error'));
          }
        };
        sockets.push(socket);
        return socket;
      },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
    const task = session.startRoute('microphone', lease());
    sockets[0]!.open();
    sockets[0]!.message(taskStarted(task.taskId));

    const finishing = task.finish();
    await expect(finishing).rejects.toThrow('websocket_control_send_failed');
    clock.advance(15_001);

    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'task_send_failed',
        detail: 'websocket_control_send_failed',
      }),
    );
    expect(JSON.stringify(diagnostics)).not.toContain('private finish send error');
  });

  it('catches asynchronous control-send rejection without an unhandled promise', async () => {
    const sockets: FakeSocket[] = [];
    const diagnostics: unknown[] = [];
    let sequence = 0;
    const session = new RealtimeAsrSession({
      sessionId: 'session-1',
      sessionGeneration: 7,
      endpoint: 'wss://example.invalid/asr',
      region: 'cn-beijing',
      idFactory: () => 'send-' + String(++sequence),
      webSocketFactory: () => {
        const socket = new FakeSocket();
        socket.send = (data) => {
          socket.sent.push(data);
          if (typeof data === 'string') return Promise.reject(new Error('private send error'));
        };
        sockets.push(socket);
        return socket;
      },
      onDiagnostic: (diagnostic) => {
        diagnostics.push(diagnostic);
      },
    });
    session.startRoute('microphone', lease());
    sockets[0]!.open();
    await Promise.resolve();
    await Promise.resolve();
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'task_send_failed',
        detail: 'websocket_control_send_failed',
      }),
    );
    expect(JSON.stringify(diagnostics)).not.toContain('private send error');
  });

  it('uses only final duration for an asr30 task and ignores heartbeat results', async () => {
    const { sockets, usage, session } = setup();
    const task = session.startRoute('microphone', lease('asr30', 'duration'));
    sockets[0]!.open();
    sockets[0]!.message(taskStarted(task.taskId));
    sockets[0]!.message(
      result(task.taskId, { sentence_id: 0, text: '', heartbeat: true, sentence_end: false }),
    );
    sockets[0]!.message(taskFinished(task.taskId, { duration: 4 }));
    await Promise.resolve();
    expect(usage).toHaveLength(1);
    expect((usage[0] as { usage: { audioSeconds: number } }).usage.audioSeconds).toBe(4);
    expect(Object.keys((usage[0] as { usage: object }).usage).sort()).toEqual(['audioSeconds']);
  });

  it('does not report fractional or unsafe final token counts to the usage outbox', async () => {
    const { sockets, diagnostics, usage, session } = setup();
    const task = session.startRoute('microphone', lease('asr31', 'invalid-final-usage'));
    sockets[0]!.open();
    sockets[0]!.message(taskStarted(task.taskId));
    sockets[0]!.message(
      taskFinished(task.taskId, {
        input_tokens: 1.5,
        output_tokens: Number.MAX_SAFE_INTEGER + 1,
        total_tokens: 3,
      }),
    );
    await Promise.resolve();

    expect(usage).toHaveLength(0);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'provider_protocol',
        detail: 'task_finished_usage_missing',
      }),
    );
  });

  it('uses the newly supplied live lease instead of an expired shared lease on another route', () => {
    const clock = new ManualClock();
    const openedLeaseIds: string[] = [];
    const session = new RealtimeAsrSession({
      sessionId: 'session-1',
      sessionGeneration: 7,
      endpoint: 'wss://example.invalid/asr',
      region: 'cn-beijing',
      clock,
      webSocketFactory: (options) => {
        openedLeaseIds.push(options.leaseId);
        return new FakeSocket();
      },
    });
    const expired = { ...lease('asr31', 'expired-a'), expiresAt: '1970-01-01T00:01:31.000Z' };
    session.startRoute('microphone', expired);
    clock.advance(95_000);

    session.startRoute('systemAudio', lease('asr31', 'valid-b'));

    expect(openedLeaseIds).toEqual(['lease-expired-a', 'lease-valid-b', 'lease-valid-b']);
  });

  it('keeps factory and socket error text out of diagnostics, ready errors, and close reasons', async () => {
    const diagnostics: unknown[] = [];
    const factoryFailure = new RealtimeAsrSession({
      sessionId: 'session-factory-error',
      sessionGeneration: 7,
      endpoint: 'wss://example.invalid/asr',
      region: 'cn-beijing',
      clock: new ManualClock(),
      webSocketFactory: () => {
        throw 'private factory exception text';
      },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
    const failedTask = factoryFailure.startRoute('microphone', lease('asr31', 'factory-fail'));
    const readyOutcome = failedTask.ready.then(
      () => 'ready',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );

    await expect(readyOutcome).resolves.toBe('websocket_factory_failed');
    expect(JSON.stringify(diagnostics)).not.toContain('private factory exception text');
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'socket_error', detail: 'websocket_factory_failed' }),
    );

    const sockets: FakeSocket[] = [];
    const socketFailure = new RealtimeAsrSession({
      sessionId: 'session-socket-error',
      sessionGeneration: 7,
      endpoint: 'wss://example.invalid/asr',
      region: 'cn-beijing',
      clock: new ManualClock(),
      webSocketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
    const socketTask = socketFailure.startRoute('microphone', lease('asr31', 'socket-fail'));
    const socketReady = socketTask.ready.then(
      () => 'ready',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    sockets[0]!.open();
    sockets[0]!.fail({ data: 'private websocket error payload' });

    await expect(socketReady).resolves.toBe('websocket_error');
    expect(JSON.stringify(diagnostics)).not.toContain('private websocket error payload');
    expect(sockets[0]!.closeReasons).toEqual(['websocket_error']);
  });

  it('settles already-sent tasks after pause or emergency stop without publishing late results', async () => {
    for (const stop of ['pause', 'emergencyStop'] as const) {
      const { sockets, events, usage, session } = setup();
      const task = session.startRoute('microphone', lease('asr31', stop));
      sockets[0]!.open();
      sockets[0]!.message(taskStarted(task.taskId));
      session.sendFrame(frame('microphone'));
      const frameCountBeforeStop = sockets[0]!.sent.filter(
        (entry) => entry instanceof Uint8Array,
      ).length;

      session[stop]();
      expect(JSON.parse(String(sockets[0]!.sent.at(-1))).header.action).toBe('finish-task');
      session.sendFrame(frame('microphone'));
      expect(sockets[0]!.sent.filter((entry) => entry instanceof Uint8Array)).toHaveLength(
        frameCountBeforeStop,
      );

      sockets[0]!.message(
        result(task.taskId, {
          sentence_id: 1,
          begin_time: 0,
          end_time: 1,
          text: 'late private transcript',
          sentence_end: true,
        }),
      );
      sockets[0]!.message(taskFinished(task.taskId, { input_tokens: 2, output_tokens: 1 }));
      sockets[0]!.message(taskFinished(task.taskId, { input_tokens: 2, output_tokens: 1 }));
      await Promise.resolve();
      await Promise.resolve();

      expect(events).toEqual([]);
      expect(usage).toHaveLength(1);
      expect(usage[0]).toMatchObject({
        taskId: task.taskId,
        usage: { inputTokens: 2, outputTokens: 1 },
      });
      expect(session.activeTaskCount()).toBe(0);
    }
  });

  it('settles one route current, next, and draining tasks while the other route keeps streaming', async () => {
    for (const afterOverlap of [false, true]) {
      const { clock, sockets, usage, session } = setup();
      const microphoneOld = session.startRoute('microphone', lease('asr31', 'route-shared'));
      const systemAudio = session.startRoute('systemAudio', lease('asr31', 'route-shared'));
      sockets[0]!.open();
      sockets[0]!.message(taskStarted(microphoneOld.taskId));
      sockets[1]!.open();
      sockets[1]!.message(taskStarted(systemAudio.taskId));

      const microphoneNext = session.rotateRoute('microphone', lease('asr31', 'route-next'));
      sockets[2]!.open();
      sockets[2]!.message(taskStarted(microphoneNext.taskId));
      await Promise.resolve();
      if (afterOverlap) {
        clock.advance(30_000);
        expect(JSON.parse(String(sockets[0]!.sent.at(-1))).header.action).toBe('finish-task');
      }

      session.stopRoute('microphone');
      expect(JSON.parse(String(sockets[0]!.sent.at(-1))).header.action).toBe('finish-task');
      expect(JSON.parse(String(sockets[2]!.sent.at(-1))).header.action).toBe('finish-task');
      session.sendFrame(frame('microphone'));
      session.sendFrame(frame('systemAudio'));
      expect(sockets[1]!.sent.filter((entry) => entry instanceof Uint8Array)).toHaveLength(1);

      sockets[0]!.message(
        taskFinished(microphoneOld.taskId, { input_tokens: 1, output_tokens: 2 }),
      );
      sockets[2]!.message(
        taskFinished(microphoneNext.taskId, { input_tokens: 4, output_tokens: 5 }),
      );
      await Promise.resolve();
      await Promise.resolve();

      expect(usage).toHaveLength(2);
      expect(new Set((usage as Array<{ taskId: string }>).map((report) => report.taskId))).toEqual(
        new Set([microphoneOld.taskId, microphoneNext.taskId]),
      );
      expect(session.activeTaskCount('microphone')).toBe(0);
      expect(session.activeTaskCount('systemAudio')).toBe(1);
      expect(systemAudio.finished).toBeInstanceOf(Promise);
    }
  });

  it('allows a stopped route to restart before the old route task reports its final usage', async () => {
    const { sockets, usage, session } = setup();
    const oldTask = session.startRoute('microphone', lease('asr31', 'restart-old'));
    sockets[0]!.open();
    sockets[0]!.message(taskStarted(oldTask.taskId));
    session.stopRoute('microphone');

    const currentTask = session.startRoute('microphone', lease('asr31', 'restart-new'));
    sockets[1]!.open();
    sockets[1]!.message(taskStarted(currentTask.taskId));
    sockets[0]!.message(taskFinished(oldTask.taskId, { input_tokens: 2, output_tokens: 1 }));
    await Promise.resolve();

    session.sendFrame(frame('microphone'));
    expect(sockets[1]!.sent.filter((entry) => entry instanceof Uint8Array)).toHaveLength(1);
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      taskId: oldTask.taskId,
      usage: { inputTokens: 2, outputTokens: 1 },
    });
    expect(session.activeTaskCount('microphone')).toBe(1);
  });

  it('bounds a stopped task settlement drain and releases its task slot on timeout', async () => {
    const { clock, sockets, diagnostics, session } = setup();
    const task = session.startRoute('microphone', lease('asr31', 'stop-timeout'));
    const finished = task.finished.catch(() => undefined);
    sockets[0]!.open();
    sockets[0]!.message(taskStarted(task.taskId));
    session.sendFrame(frame('microphone'));
    session.pause();

    expect(session.activeTaskCount()).toBe(1);
    clock.advance(15_001);
    await finished;
    await Promise.resolve();

    expect(session.activeTaskCount()).toBe(0);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'provider_protocol',
        detail: 'task_finish_timeout',
      }),
    );
  });
});
