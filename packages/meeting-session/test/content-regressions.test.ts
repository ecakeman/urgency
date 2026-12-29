import { describe, expect, it } from 'vitest';
import { CONTRACT_FORMAT_VERSION, type LocalEvent } from '@urgency/contracts';
import { createMeetingSession, type MeetingModelAdapter } from '@urgency/meeting-session';

const sessionId = 'content-regression';
const generation = 1;
const at = (second: number) => `2026-03-01T09:00:${String(second).padStart(2, '0')}.000Z`;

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
    eventId: 'start',
    occurredAt: at(0),
    type: 'session.started',
    inputRoutes: [route('microphone'), route('systemAudio')],
  };
}

function final(
  eventId: string,
  second: number,
  text: string,
  inputRoute: 'microphone' | 'systemAudio' = 'systemAudio',
  utteranceId = eventId,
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
    endMs: second * 1000 + 600,
  };
}

function speech(
  type: 'microphone.speechStarted' | 'asr.segment.ended',
  eventId: string,
  second: number,
  utteranceId = 'user-turn',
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

describe('meeting session content regressions', () => {
  it('requires a concrete request object and ignores reported questions or unrelated date changes', async () => {
    const session = createMeetingSession();
    await session.apply(started());
    await session.apply(final('generic-confirm', 1, '请确认。'));
    await session.apply(final('generic-confirm-you', 2, '请你确认一下。'));
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard).toBeNull();

    await session.apply(
      final('reported-question', 3, '同事刚才问我能否提前，我已经告诉她可以了。'),
    );
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard).toBeNull();

    await session.apply(final('inventory', 4, '上周五完成了物料盘点。'));
    await session.apply(final('printer', 5, '办公区的打印机还没有换墨盒。'));
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard).toBeNull();

    await session.apply(final('concrete-request', 6, '你能把培训的时间和地点发过来吗？'));
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard?.focus).toContain('培训的时间和地点');
  });

  it('keeps a same-topic conflict explicit instead of asserting the latest sentence as fact', async () => {
    const session = createMeetingSession();
    await session.apply(started());
    await session.apply(final('conflict-a', 1, '测试环境将在三月十五日完成切换。'));
    await session.apply(final('conflict-b', 2, '切换安排仍是三月十八日，三月十五日只是演练日期。'));
    await session.waitForIdle();
    const card = session.getNodeSnapshot().currentCard;
    expect(card?.focus.startsWith('同一事项出现冲突')).toBe(true);
    expect(card?.focus).not.toBe('切换安排仍是三月十八日，三月十五日只是演练日期。');
  });

  it('uses the omitted concrete requirement in a continuation instead of a category label', async () => {
    const session = createMeetingSession();
    await session.apply(started());
    await session.apply(final('meeting', 1, '上线日取决于回滚演练负责人和演练时段是否确定。'));
    await session.waitForIdle();
    await session.apply(speech('microphone.speechStarted', 'speech-start', 2));
    await session.apply(
      final('user-final', 3, '我会在周五前确认回滚演练负责人。', 'microphone', 'user-turn'),
    );
    await session.apply(speech('asr.segment.ended', 'segment-ended', 4));
    await session.waitForIdle();
    const continuation = session.getNodeSnapshot().currentCard?.continuations[0];
    expect(continuation?.naturalSupplement).toContain('演练时段');
    expect(continuation?.naturalSupplement).not.toContain('条件或门槛');
  });

  it('does not reuse a prior user turn when checking the current turn requirements', async () => {
    const session = createMeetingSession();
    await session.apply(started());
    await session.apply(final('first-card', 1, '你能把培训的时间和地点发过来吗？'));
    await session.waitForIdle();
    await session.apply(speech('microphone.speechStarted', 'first-speech-start', 2, 'first-turn'));
    await session.apply(
      final('first-user-final', 3, '培训的时间和地点我都已经确认了。', 'microphone', 'first-turn'),
    );
    await session.apply(speech('asr.segment.ended', 'first-segment-ended', 4, 'first-turn'));
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard?.continuations).toHaveLength(0);

    await session.apply(final('second-card', 5, '你能把培训的时间和地点再发过来吗？'));
    await session.waitForIdle();
    await session.apply(
      speech('microphone.speechStarted', 'second-speech-start', 6, 'second-turn'),
    );
    await session.apply(final('second-user-final', 7, '我会跟进。', 'microphone', 'second-turn'));
    await session.apply(speech('asr.segment.ended', 'second-segment-ended', 8, 'second-turn'));
    await session.waitForIdle();
    const continuation = session.getNodeSnapshot().currentCard?.continuations[0];
    expect(continuation?.naturalSupplement).toContain('培训的时间');
  });

  it('rejects unsupported money, dates, ownership, and commitment claims from a model draft', async () => {
    const model: MeetingModelAdapter = {
      generate: (context) => ({
        kind: 'newFocus' as const,
        focus: '会场租金确定为五万元。',
        naturalSupplement: '总经理已签字，周一完成交付。',
        speakableExpression: '我已经同意了五万元的租金，并承诺周一交付。',
        sourceIds: [context.request.sourceIds[0]!],
      }),
    };
    const session = createMeetingSession({ model, maxDraftAttempts: 1 });
    await session.apply(started());
    await session.apply(final('unsupported-draft', 1, '请你确认会场的租金和交付日期。'));
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard).toBeNull();
    expect(session.getRendererState()?.view.kind).toBe('error');
  });

  it('does not ground a claim in a source the draft did not cite', async () => {
    const model: MeetingModelAdapter = {
      generate: (context) => ({
        kind: 'newFocus' as const,
        focus: '切换安排仍需确认。',
        naturalSupplement: '会议当前的可用时间是下周五。',
        speakableExpression: '我可以下周五参加。',
        sourceIds: [context.request.sourceIds.at(-1)!],
      }),
    };
    const session = createMeetingSession({
      model,
      analyzeOpportunity: ({ trigger, evidence }) =>
        trigger === 'meeting-final' && evidence.length > 1
          ? {
              kind: 'request',
              classification: 'fact-conflict',
              sourceIds: evidence.map(({ sourceId }) => sourceId),
            }
          : { kind: 'none' },
    });
    await session.apply(started());
    await session.apply(final('prior-date', 1, '下周五完成部署安排。'));
    await session.apply(final('current-focus', 2, '切换安排仍需确认。'));
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard).toBeNull();
    expect(session.getRendererState()?.view.kind).toBe('error');
  });

  it('cancels pending generation after speech freeze so quality rewrite cannot start another model call', async () => {
    let calls = 0;
    let release: (() => void) | undefined;
    const model: MeetingModelAdapter = {
      generate: () => {
        calls += 1;
        return new Promise((resolve) => {
          release = () =>
            resolve({
              kind: 'newFocus',
              focus: '请确认会场的租金和交付日期。',
              naturalSupplement: '保持原卡。',
              speakableExpression: '请确认会场的租金和交付日期。',
              sourceIds: ['unused'],
            });
        });
      },
    };
    const session = createMeetingSession({ model });
    await session.apply(started());
    await session.apply(final('pending', 1, '请你确认会场的租金和交付日期。'));
    while (release === undefined) await new Promise((resolve) => setTimeout(resolve, 0));
    await session.apply(speech('microphone.speechStarted', 'freeze', 2));
    release();
    await session.waitForIdle();
    expect(calls).toBe(1);
    expect(session.getNodeSnapshot().currentCard).toBeNull();
  });

  it('does not let pause, emergency stop, or end wait for or restart a pending model', async () => {
    for (const lifecycle of [
      'session.paused',
      'session.emergencyStopped',
      'session.ended',
    ] as const) {
      let release: (() => void) | undefined;
      let calls = 0;
      const model: MeetingModelAdapter = {
        generate: () => {
          calls += 1;
          return new Promise((resolve) => {
            release = () =>
              resolve({
                kind: 'newFocus',
                focus: '请确认会场的租金和交付日期。',
                naturalSupplement: '保持原卡。',
                speakableExpression: '请确认会场的租金和交付日期。',
                sourceIds: ['unused'],
              });
          });
        },
      };
      const session = createMeetingSession({ model });
      await session.apply(started());
      await session.apply(final(`pending-${lifecycle}`, 1, '请你确认会场的租金和交付日期。'));
      while (release === undefined) await new Promise((resolve) => setTimeout(resolve, 0));
      const event: LocalEvent =
        lifecycle === 'session.paused'
          ? {
              formatVersion: CONTRACT_FORMAT_VERSION,
              sessionId,
              sessionGeneration: generation,
              eventId: `${lifecycle}-event`,
              occurredAt: at(2),
              type: 'session.paused',
              reason: 'user',
            }
          : lifecycle === 'session.ended'
            ? {
                formatVersion: CONTRACT_FORMAT_VERSION,
                sessionId,
                sessionGeneration: generation,
                eventId: `${lifecycle}-event`,
                occurredAt: at(2),
                type: 'session.ended',
                reason: 'user',
              }
            : {
                formatVersion: CONTRACT_FORMAT_VERSION,
                sessionId,
                sessionGeneration: generation,
                eventId: `${lifecycle}-event`,
                occurredAt: at(2),
                type: 'session.emergencyStopped',
              };
      await session.apply(event);
      release();
      await session.waitForIdle();
      expect(calls).toBe(1);
      expect(session.getNodeSnapshot().currentCard).toBeNull();
      expect(session.getRendererState()?.status).toBe(
        lifecycle === 'session.paused' ? 'paused' : 'ended',
      );
    }
  });
});
