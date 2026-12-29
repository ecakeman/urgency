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
