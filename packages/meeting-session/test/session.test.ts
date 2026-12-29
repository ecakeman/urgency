import { describe, expect, it } from 'vitest';
import { CONTRACT_FORMAT_VERSION, type LocalEvent } from '@urgency/contracts';
import { createMeetingSession, type MeetingModelAdapter } from '@urgency/meeting-session';

const sessionId = 'session-test';
const generation = 1;
const at = (second: number) => `2026-02-01T10:00:${String(second).padStart(2, '0')}.000Z`;

function route(inputRoute: 'microphone' | 'systemAudio') {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sessionId,
    sessionGeneration: generation,
    inputRoute,
    permissionStatus: 'granted' as const,
    deviceStatus: 'available' as const,
    connectionStatus: 'connected' as const,
    captureStatus: 'capturing' as const,
    asrStatus: 'streaming' as const,
    updatedAt: at(0),
  };
}

function started(): LocalEvent {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sessionId,
    sessionGeneration: generation,
    eventId: 'session-start',
    occurredAt: at(0),
    type: 'session.started',
    inputRoutes: [route('microphone'), route('systemAudio')],
  };
}

function final(
  inputRoute: 'microphone' | 'systemAudio',
  eventId: string,
  second: number,
  utteranceId: string,
  text: string,
): LocalEvent {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sessionId,
    sessionGeneration: generation,
    eventId,
    occurredAt: at(second),
    type: 'asr.utterance.final',
    inputRoute,
    taskId: `${inputRoute}-task`,
    taskRotationGeneration: 0,
    utteranceId,
    revision: 1,
    text,
    startMs: second * 1000,
    endMs: second * 1000 + 700,
  };
}

function speechEvent(
  type: 'microphone.speechStarted' | 'asr.segment.ended',
  eventId: string,
  second: number,
  utteranceId: string,
): LocalEvent {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sessionId,
    sessionGeneration: generation,
    eventId,
    occurredAt: at(second),
    type,
    inputRoute: 'microphone',
    taskId: 'microphone-task',
    taskRotationGeneration: 0,
    utteranceId,
  };
}

function partial(eventId: string, second: number, utteranceId: string, text: string): LocalEvent {
  return {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sessionId,
    sessionGeneration: generation,
    eventId,
    occurredAt: at(second),
    type: 'asr.utterance.partial',
    inputRoute: 'microphone',
    taskId: 'microphone-task',
    taskRotationGeneration: 0,
    utteranceId,
    revision: 1,
    text,
  };
}

describe('meeting session', () => {
  it('runs a single synthetic focus and keeps verbatim sources Node-only', async () => {
    const session = createMeetingSession();
    await session.apply(started());
    const finalEvent = final(
      'systemAudio',
      'meeting-final',
      1,
      'meeting-utterance',
      '请你在周五前确认回滚演练的负责人和可用时段，可以吗？',
    );
    const requested = await session.apply(finalEvent);
    expect(requested.trace.some(({ eventType }) => eventType === 'generation.requested')).toBe(
      true,
    );
    await session.waitForIdle();

    const nodeSnapshot = session.getNodeSnapshot();
    expect(nodeSnapshot.currentCard?.sources[0]?.sourceKind).toBe('meetingQuote');
    expect(nodeSnapshot.stableFinals[0]?.source.text).toContain('回滚演练');
    const renderer = session.getRendererState();
    expect(renderer?.view.kind).toBe('response');
    if (renderer?.view.kind === 'response') {
      expect(Object.keys(renderer.view.card.sources[0] ?? {}).sort()).toEqual([
        'sourceId',
        'sourceKind',
      ]);
    }
    expect(JSON.stringify(renderer)).not.toContain('system-task');
  });

  it('freezes a card while a model result is pending and rejects the late result after speech starts', async () => {
    let resolveDraft:
      | ((value: {
          kind: 'newFocus';
          focus: string;
          naturalSupplement: string;
          speakableExpression: string;
          sourceIds: string[];
        }) => void)
      | undefined;
    let validDraft: Parameters<NonNullable<typeof resolveDraft>>[0] | undefined;
    const model: MeetingModelAdapter = {
      generate: (context) =>
        new Promise((resolve) => {
          resolveDraft = resolve;
          validDraft = {
            kind: 'newFocus',
            focus: context.evidence[0]!.textExcerpt,
            naturalSupplement: '发言期间保持原卡。',
            speakableExpression: '请确认上线负责人和日期。',
            sourceIds: [context.request.sourceIds[0]!],
          };
        }),
    };
    const session = createMeetingSession({ model });
    await session.apply(started());
    await session.apply(
      final(
        'systemAudio',
        'pending-final',
        1,
        'pending-utterance',
        '请你确认上线负责人和日期，可以吗？',
      ),
    );
    while (resolveDraft === undefined) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await session.apply(speechEvent('microphone.speechStarted', 'speech-start', 2, 'user-turn'));
    expect(session.getRendererState()?.status).toBe('user-speaking');
    resolveDraft(validDraft!);
    await session.waitForIdle();
    expect(session.getRendererState()?.view.kind).toBe('noCard');
  });

  it('cancels a pending generation only for accepted microphone events', async () => {
    let resolveDraft:
      | ((value: {
          kind: 'newFocus';
          focus: string;
          naturalSupplement: string;
          speakableExpression: string;
          sourceIds: string[];
        }) => void)
      | undefined;
    let validDraft:
      | {
          kind: 'newFocus';
          focus: string;
          naturalSupplement: string;
          speakableExpression: string;
          sourceIds: string[];
        }
      | undefined;
    const model: MeetingModelAdapter = {
      generate: (context) =>
        new Promise((resolve) => {
          resolveDraft = resolve;
          validDraft = {
            kind: 'newFocus',
            focus: context.evidence[0]!.textExcerpt,
            naturalSupplement: '保留会议中的具体条件。',
            speakableExpression: '请确认上线负责人和日期。',
            sourceIds: [context.request.sourceIds[0]!],
          };
        }),
    };
    const session = createMeetingSession({ model });
    await session.apply(started());
    await session.apply(
      final(
        'systemAudio',
        'accepted-boundary-pending',
        1,
        'accepted-boundary-utterance',
        '请你确认上线负责人和日期，可以吗？',
      ),
    );
    while (resolveDraft === undefined) await new Promise((resolve) => setTimeout(resolve, 0));

    const stalePartial = {
      ...partial('stale-generation-partial', 2, 'stale-utterance', '旧代次的麦克风片段'),
      sessionGeneration: 0,
    };
    const staleFinal = {
      ...final(
        'microphone',
        'stale-generation-final',
        3,
        'stale-utterance-final',
        '旧代次的麦克风终句',
      ),
      sessionGeneration: 0,
    };
    const staleSessionPartial = {
      ...partial('stale-session-partial', 4, 'stale-session-utterance', '另一场的麦克风片段'),
      sessionId: 'another-session',
    };
    for (const event of [stalePartial, staleFinal, staleSessionPartial]) {
      const result = await session.apply(event);
      expect(result.status).toBe('ignored');
      expect(result.cardChange.kind).toBe('none');
    }

    resolveDraft(validDraft!);
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard).not.toBeNull();
  });

  it('cancels the pending generation after an accepted microphone partial or final', async () => {
    let resolveDraft:
      | ((value: {
          kind: 'newFocus';
          focus: string;
          naturalSupplement: string;
          speakableExpression: string;
          sourceIds: string[];
        }) => void)
      | undefined;
    const model: MeetingModelAdapter = {
      generate: (context) =>
        new Promise((resolve) => {
          resolveDraft = resolve;
          void context;
        }),
    };
    const session = createMeetingSession({ model });
    await session.apply(started());
    await session.apply(
      final(
        'systemAudio',
        'accepted-cancel-pending',
        1,
        'accepted-cancel-utterance',
        '请你确认会场的租金，可以吗？',
      ),
    );
    while (resolveDraft === undefined) await new Promise((resolve) => setTimeout(resolve, 0));
    const partialResult = await session.apply(
      partial('accepted-cancel-partial', 2, 'accepted-cancel-user', '我正在补充说明'),
    );
    const finalResult = await session.apply(
      final('microphone', 'accepted-cancel-final', 3, 'accepted-cancel-user', '我会稍后说明。'),
    );
    expect(partialResult.status).toBe('applied');
    expect(finalResult.status).toBe('applied');
    resolveDraft({
      kind: 'newFocus',
      focus: '请你确认会场的租金，可以吗？',
      naturalSupplement: '不应在用户发言后发布。',
      speakableExpression: '请确认会场的租金。',
      sourceIds: ['unused'],
    });
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard).toBeNull();
  });

  it('keeps focus generations monotonic while a prior focus is still pending', async () => {
    type Context = Parameters<MeetingModelAdapter['generate']>[0];
    const contexts: Context[] = [];
    const releases: Array<() => void> = [];
    const model: MeetingModelAdapter = {
      generate: (context) =>
        new Promise((resolve) => {
          contexts.push(context);
          releases.push(() =>
            resolve({
              kind: 'newFocus',
              focus: context.evidence[0]!.textExcerpt,
              naturalSupplement: '保留对应会议条件。',
              speakableExpression: '请继续确认具体安排。',
              sourceIds: [context.request.sourceIds[0]!],
            }),
          );
        }),
    };
    const session = createMeetingSession({ model });
    await session.apply(started());
    await session.apply(
      final(
        'systemAudio',
        'focus-one',
        1,
        'focus-one-utterance',
        '请你确认第一项回滚负责人，可以吗？',
      ),
    );
    while (releases.length < 1) await new Promise((resolve) => setTimeout(resolve, 0));
    const second = await session.apply(
      final(
        'systemAudio',
        'focus-two',
        2,
        'focus-two-utterance',
        '请你确认第二项上线日期，可以吗？',
      ),
    );
    expect(second.trace.some(({ eventType }) => eventType === 'generation.requested')).toBe(true);
    while (releases.length < 2) await new Promise((resolve) => setTimeout(resolve, 0));
    releases[0]!();
    releases[1]!();
    await session.waitForIdle();
    const snapshot = session.getNodeSnapshot();
    expect(snapshot.currentCard?.focus).toContain('第二项上线日期');
    expect(snapshot.currentCard?.focusGeneration).toBe(1);
    expect(snapshot.history).toHaveLength(0);
    expect(contexts).toHaveLength(2);
  });

  it('can open a later focus after a model failure', async () => {
    let calls = 0;
    const model: MeetingModelAdapter = {
      generate: (context) => {
        calls += 1;
        if (calls === 1) throw new Error('synthetic provider failure');
        return {
          kind: 'newFocus' as const,
          focus: context.evidence[0]!.textExcerpt,
          naturalSupplement: '失败后保留新的会议问题。',
          speakableExpression: '请确认后续安排。',
          sourceIds: [context.request.sourceIds[0]!],
        };
      },
    };
    const session = createMeetingSession({ model });
    await session.apply(started());
    await session.apply(
      final(
        'systemAudio',
        'failed-focus',
        1,
        'failed-focus-utterance',
        '请你确认第一项上线负责人，可以吗？',
      ),
    );
    await session.waitForIdle();
    expect(session.getRendererState()?.view.kind).toBe('error');
    await session.apply(
      final(
        'systemAudio',
        'recovered-focus',
        2,
        'recovered-focus-utterance',
        '请你确认第二项上线日期，可以吗？',
      ),
    );
    await session.waitForIdle();
    expect(calls).toBe(2);
    expect(session.getNodeSnapshot().currentCard?.focus).toContain('第二项上线日期');
  });

  it('orders microphone finals by their event time before creating a continuation request', async () => {
    const model: MeetingModelAdapter = {
      generate: (context) =>
        context.request.requestKind === 'newFocus'
          ? {
              kind: 'newFocus' as const,
              focus: context.evidence[0]!.textExcerpt,
              naturalSupplement: '培训的时间和地点还需要补充。',
              speakableExpression: '请确认培训的时间和地点。',
              sourceIds: [context.request.sourceIds[0]!],
            }
          : {
              kind: 'continuation' as const,
              naturalSupplement: '培训时间定在周四，地点稍后补充。',
              speakableExpression: '培训的地点还需要确认。',
              sourceIds: [...context.request.sourceIds],
            },
    };
    const session = createMeetingSession({ model });
    await session.apply(started());
    await session.apply(
      final(
        'systemAudio',
        'unordered-focus',
        1,
        'unordered-focus-utterance',
        '你能把培训的时间和地点发过来吗？',
      ),
    );
    await session.waitForIdle();

    await session.apply(speechEvent('microphone.speechStarted', 'turn-a-start', 2, 'turn-a'));
    await session.apply(speechEvent('microphone.speechStarted', 'turn-b-start', 3, 'turn-b'));
    const finalB = {
      ...final('microphone', 'turn-b-final', 4, 'turn-b', '地点稍后补充。'),
      startMs: 3000,
      endMs: 3600,
    };
    const finalA = {
      ...final('microphone', 'turn-a-final', 5, 'turn-a', '培训时间定在周四。'),
      startMs: 2000,
      endMs: 2600,
    };
    await session.apply(finalB);
    await session.apply(finalA);
    const ended = await session.apply(
      speechEvent('asr.segment.ended', 'turn-b-ended', 6, 'turn-b'),
    );
    expect(ended.trace.some(({ reason }) => reason === 'requestPrecedesTrigger')).toBe(false);
    expect(ended.trace.some(({ eventType }) => eventType === 'generation.requested')).toBe(true);
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard?.continuations).toHaveLength(1);
  });

  it('starts the accepted continuation when the boundary arrives before the final', async () => {
    const session = createMeetingSession();
    await session.apply(started());
    await session.apply(
      final(
        'systemAudio',
        'boundary-before-final-focus',
        1,
        'boundary-focus',
        '你能把培训的时间和地点发过来吗？',
      ),
    );
    await session.waitForIdle();
    await session.apply(
      speechEvent('microphone.speechStarted', 'boundary-before-final-start', 2, 'boundary-turn'),
    );
    const waiting = await session.apply(
      speechEvent('asr.segment.ended', 'boundary-before-final-end', 3, 'boundary-turn'),
    );
    expect(waiting.trace.some(({ reason }) => reason === 'boundaryWaitingForFinal')).toBe(true);
    const finalResult = await session.apply(
      final(
        'microphone',
        'boundary-before-final-user',
        4,
        'boundary-turn',
        '培训的时间已经定在周四，地点稍后补。',
      ),
    );
    expect(finalResult.trace.some(({ eventType }) => eventType === 'generation.requested')).toBe(
      true,
    );
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard?.continuations).toHaveLength(1);
  });

  it('appends one continuation to the same card only after a healthy bounded user turn', async () => {
    const session = createMeetingSession();
    await session.apply(started());
    await session.apply(
      final(
        'systemAudio',
        'continuation-meeting-final',
        1,
        'continuation-meeting',
        '上线日取决于回滚演练的负责人和可用时段是否确定。',
      ),
    );
    await session.waitForIdle();
    const before = session.getNodeSnapshot().currentCard;
    expect(before).not.toBeNull();

    await session.apply(speechEvent('microphone.speechStarted', 'turn-start', 2, 'user-turn'));
    await session.apply(partial('turn-partial', 3, 'user-turn', '我会在周五前确认负责人'));
    await session.apply(final('microphone', 'turn-final', 4, 'user-turn', '我会确认负责人。'));
    await session.apply(speechEvent('asr.segment.ended', 'turn-ended', 5, 'user-turn'));
    await session.waitForIdle();

    const after = session.getNodeSnapshot().currentCard;
    expect(after?.cardId).toBe(before?.cardId);
    expect(after?.focusGeneration).toBe(before?.focusGeneration);
    expect(after?.continuations).toHaveLength(1);
    expect(session.getRendererState()?.view.kind).toBe('continuation');
  });

  it('retries a draft through the quality graph without accepting an unbound source', async () => {
    let calls = 0;
    const model: MeetingModelAdapter = {
      generate: (context) => {
        calls += 1;
        if (calls === 1) {
          return {
            kind: 'newFocus',
            focus: '这段内容没有引用来源。',
            naturalSupplement: '需要重写。',
            speakableExpression: '请重写。',
            sourceIds: ['outside-request'],
          };
        }
        return {
          kind: 'newFocus',
          focus: context.evidence[0]!.textExcerpt,
          naturalSupplement: '这项内容有对应的会议来源。',
          speakableExpression: '我会根据这项会议内容继续确认。',
          sourceIds: [context.request.sourceIds[0]!],
        };
      },
    };
    const session = createMeetingSession({ model, maxDraftAttempts: 2 });
    await session.apply(started());
    await session.apply(
      final('systemAudio', 'retry-final', 1, 'retry-utterance', '请你确认回滚负责人，可以吗？'),
    );
    await session.waitForIdle();
    expect(calls).toBe(2);
    expect(session.getNodeSnapshot().currentCard).not.toBeNull();
  });

  it('moves a resolved focus to Node history when a later focus is published', async () => {
    const session = createMeetingSession();
    await session.apply(started());
    await session.apply(
      final(
        'systemAudio',
        'history-final-1',
        1,
        'history-utterance-1',
        '请你确认第一项回滚负责人，可以吗？',
      ),
    );
    await session.waitForIdle();
    const first = session.getNodeSnapshot().currentCard;
    expect(first).not.toBeNull();

    await session.apply(
      final(
        'systemAudio',
        'history-final-2',
        3,
        'history-utterance-2',
        '请你确认第二项上线日期，可以吗？',
      ),
    );
    await session.waitForIdle();
    const snapshot = session.getNodeSnapshot();
    expect(snapshot.currentCard?.cardId).not.toBe(first?.cardId);
    expect(snapshot.history.map(({ cardId, status }) => ({ cardId, status }))).toEqual([
      { cardId: first?.cardId, status: 'historical' },
    ]);
    expect(session.getRendererState()?.history).toHaveLength(1);
  });
});
