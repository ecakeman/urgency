import { describe, expect, it } from 'vitest';
import { CONTRACT_FORMAT_VERSION, SourceSchema, type LocalEvent } from '@urgency/contracts';
import { buildMeetingSummarySafely } from '../src/summary.js';
import {
  buildMeetingSummary,
  createMeetingSession,
  createSyntheticModelAdapter,
  type MeetingModelAdapter,
} from '@urgency/meeting-session';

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

function stableRecord(
  eventId: string,
  second: number,
  text: string,
  inputRoute: 'microphone' | 'systemAudio' = 'systemAudio',
) {
  const event = final(eventId, second, text, inputRoute, eventId) as Extract<
    LocalEvent,
    { type: 'asr.utterance.final' }
  >;
  const common = {
    formatVersion: CONTRACT_FORMAT_VERSION,
    sourceId: `source-${eventId}`,
    sessionId,
    sessionGeneration: generation,
    text,
    availability: 'available' as const,
    fidelity: 'verbatim' as const,
    authorizationStatus: 'authorized' as const,
  };
  const source =
    inputRoute === 'microphone'
      ? SourceSchema.parse({
          ...common,
          sourceKind: 'userUtterance',
          locator: {
            kind: 'userUtterance',
            inputRoute,
            taskId: event.taskId,
            taskRotationGeneration: event.taskRotationGeneration,
            utteranceId: event.utteranceId,
            startMs: event.startMs,
            endMs: event.endMs,
          },
          attribution: { kind: 'user', actorId: 'test-user' },
        })
      : SourceSchema.parse({
          ...common,
          sourceKind: 'meetingQuote',
          locator: {
            kind: 'meetingTranscript',
            inputRoute,
            taskId: event.taskId,
            taskRotationGeneration: event.taskRotationGeneration,
            utteranceId: event.utteranceId,
            startMs: event.startMs,
            endMs: event.endMs,
          },
          attribution: { kind: 'meetingParticipant', participantId: null },
        });
  return { event, source };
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
    expect(session.getNodeSnapshot().currentCard?.focus).not.toContain('发过来');
    expect(session.getNodeSnapshot().currentCard?.naturalSupplement).not.toBe(
      session.getNodeSnapshot().currentCard?.speakableExpression,
    );
  });

  it('keeps background scheduling text quiet while treating an actual unresolved question as open', async () => {
    const session = createMeetingSession();
    await session.apply(started());
    const background = await session.apply(
      final('background-owner', 1, '负责人确认需要在周四前完成。'),
    );
    expect(background.trace.some(({ eventType }) => eventType === 'generation.requested')).toBe(
      false,
    );
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard).toBeNull();

    const question = await session.apply(final('pause-question', 2, '是否暂停上线？'));
    expect(question.trace.some(({ eventType }) => eventType === 'generation.requested')).toBe(true);
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard?.focus).toContain('暂停上线');
  });

  it('does not mark question-shaped time requests as settled subitems', async () => {
    const session = createMeetingSession();
    await session.apply(started());
    await session.apply(final('question-time', 1, '你能告诉我培训日期具体是哪天吗？'));
    await session.waitForIdle();
    const card = session.getNodeSnapshot().currentCard;
    expect(card).not.toBeNull();
    expect(card?.focus).toContain('培训日期');
    expect(card?.focus).toContain('尚待明确');
    expect(card?.focus).not.toContain('已确认');
    expect(card?.speakableExpression).toContain('哪天');
  });

  it('keeps direct time questions open when their question word is the request object', async () => {
    for (const [eventId, text, expected] of [
      ['question-what-time', '你能告诉我培训日期具体是什么时候吗？', '培训日期'],
      ['question-which-day', '请你确认培训安排具体是哪天？', '培训安排'],
      ['question-place-time', '你能把培训的时间和地点发过来吗？', '培训的时间和地点'],
    ] as const) {
      const session = createMeetingSession();
      await session.apply(started());
      await session.apply(final(eventId, 1, text));
      await session.waitForIdle();
      const card = session.getNodeSnapshot().currentCard;
      expect(card, text).not.toBeNull();
      expect(card?.focus, text).toContain(expected);
      expect(card?.focus, text).not.toContain('已确认');
    }
  });

  it('keeps a supported conditional impact readable without turning it into a settled fact', async () => {
    const session = createMeetingSession();
    await session.apply(started());
    await session.apply(
      final(
        'supplier-condition',
        1,
        '供应方可以按计划在下月十二日交付，前提是验收窗口和异常回退条件对齐。',
      ),
    );
    await session.waitForIdle();
    const card = session.getNodeSnapshot().currentCard;
    expect(card?.naturalSupplement).toContain('供应方能否按计划');
    expect(card?.naturalSupplement).not.toContain('这会影响供应方可以');
  });

  it('requires a concrete object before a dated pending action opens a new focus', async () => {
    const session = createMeetingSession();
    await session.apply(started());
    const background = await session.apply(
      final('generic-deadline', 1, '负责人确认需要在周四前完成。'),
    );
    expect(background.trace.some(({ eventType }) => eventType === 'generation.requested')).toBe(
      false,
    );
    const genericOwner = await session.apply(
      final('generic-release-owner', 2, '这次发布需要确认回滚负责人。'),
    );
    expect(genericOwner.trace.some(({ eventType }) => eventType === 'generation.requested')).toBe(
      false,
    );
    const completed = await session.apply(
      final('completed-deadline', 3, '当前发布的负责人已经确认，周四前完成现场同步。'),
    );
    expect(completed.trace.some(({ eventType }) => eventType === 'generation.requested')).toBe(
      false,
    );
    await session.apply(final('specific-deadline', 4, '当前发布的负责人确认需要在周四前完成。'));
    await session.waitForIdle();
    const card = session.getNodeSnapshot().currentCard;
    expect(card?.focus).toContain('发布的负责人');
    expect(card?.naturalSupplement).toContain('周四前');
    expect(card?.speakableExpression).toContain('周四前');
  });

  it('retains the threshold, action, and decision role in a conditional question', async () => {
    const session = createMeetingSession();
    await session.apply(started());
    const result = await session.apply(
      final('threshold-pause', 1, '错误率达到百分之二时是否暂停上线，请你确认门槛和决策人。'),
    );
    expect(result.trace.some(({ eventType }) => eventType === 'generation.requested')).toBe(true);
    await session.waitForIdle();
    const card = session.getNodeSnapshot().currentCard;
    expect(card?.focus).toContain('错误率达到百分之二');
    expect(card?.focus).toContain('暂停上线');
    expect(card?.naturalSupplement).toContain('决策人');
    expect(card?.speakableExpression).toContain('是否暂停上线');
    expect(card?.naturalSupplement).not.toMatch(/若.*则暂停上线/u);
  });

  it('asks the requested budget limit and retains the unapproved quote and consequence', async () => {
    const session = createMeetingSession();
    await session.apply(started());
    await session.apply(
      final(
        'budget-cap',
        1,
        '合成场景：新供应价还没有核准，若超过预算上限就需要改方案。你这边能确认预算上限吗？',
      ),
    );
    await session.waitForIdle();
    const card = session.getNodeSnapshot().currentCard;
    expect(card?.focus).toContain('预算上限');
    expect(card?.naturalSupplement).toContain('新供应价还没有核准');
    expect(card?.naturalSupplement).toContain('超过预算上限');
    expect(card?.speakableExpression).toContain('预算上限还得核对');
    expect(card?.speakableExpression).toContain('先按超出预算上限时改方案的方式讨论');
    expect(card?.speakableExpression).not.toContain('合成场景');
  });

  it('turns a direct request into a user-facing alignment statement instead of asking it back', async () => {
    const session = createMeetingSession();
    await session.apply(started());
    await session.apply(
      final('direct-request-role-time', 1, '请你在周五前确认回滚演练的负责人和可用时段，可以吗？'),
    );
    await session.waitForIdle();
    const card = session.getNodeSnapshot().currentCard;
    expect(card?.speakableExpression).toContain('要在周五前确认');
    expect(card?.speakableExpression).toContain('得先对齐');
    expect(card?.speakableExpression).not.toMatch(/谁负责.*？/u);
  });

  it('accepts a grounded role paraphrase without carrying an unrelated date into the focus', async () => {
    const model: MeetingModelAdapter = {
      generate: (context) => ({
        kind: 'newFocus' as const,
        focus: '回滚演练时段尚待明确。',
        naturalSupplement: '回滚演练的负责人是李雷。',
        speakableExpression: '回滚演练由李雷负责，演练时段仍待确认。',
        sourceIds: [context.request.sourceIds[0]!],
      }),
    };
    const session = createMeetingSession({ model, maxDraftAttempts: 1 });
    await session.apply(started());
    await session.apply(
      final(
        'supported-role-unrelated-date',
        1,
        '李雷负责回滚演练。你能确认演练时段吗？培训安排在周四。',
      ),
    );
    await session.waitForIdle();
    const card = session.getNodeSnapshot().currentCard;
    expect(card?.naturalSupplement).toContain('回滚演练的负责人是李雷');
    expect(card?.speakableExpression).toContain('回滚演练由李雷负责');
    expect(card?.focus).not.toContain('周四');
  });

  it('rejects a role paraphrase that expands the cited person to a second responsibility', async () => {
    const model: MeetingModelAdapter = {
      generate: (context) => ({
        kind: 'newFocus' as const,
        focus: '演练时段还要确认。',
        naturalSupplement: '李雷负责回滚演练和上线切换。',
        speakableExpression: '李雷负责回滚演练和上线切换，演练时段还要确认。',
        sourceIds: [context.request.sourceIds[0]!],
      }),
    };
    const session = createMeetingSession({ model, maxDraftAttempts: 1 });
    await session.apply(started());
    await session.apply(
      final('unsupported-expanded-responsibility', 1, '李雷负责回滚演练。你能确认演练时段吗？'),
    );
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard).toBeNull();
  });

  it('retains a deadline attached directly to an unresolved request', async () => {
    const model: MeetingModelAdapter = {
      generate: (context) => ({
        kind: 'newFocus' as const,
        focus: '回滚演练负责人尚待明确。',
        naturalSupplement: '负责人还需要确认。',
        speakableExpression: '谁负责回滚演练？',
        sourceIds: [context.request.sourceIds[0]!],
      }),
    };
    const session = createMeetingSession({ model, maxDraftAttempts: 1 });
    await session.apply(started());
    await session.apply(final('missing-request-deadline', 1, '请你在周五前确认回滚演练负责人。'));
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard).toBeNull();
  });

  it('allows a valid opportunity with the same wording in a fresh session generation', async () => {
    const session = createMeetingSession();
    await session.apply(started());
    const text = '请你确认回滚演练的负责人，可以吗？';
    await session.apply(final('generation-one-focus', 1, text));
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard?.sessionGeneration).toBe(generation);

    const generationTwo = 2;
    await session.apply({
      formatVersion: CONTRACT_FORMAT_VERSION,
      sessionId,
      sessionGeneration: generationTwo,
      eventId: 'start-generation-two',
      occurredAt: at(2),
      type: 'session.started',
      inputRoutes: [
        { ...route('microphone'), sessionGeneration: generationTwo },
        { ...route('systemAudio'), sessionGeneration: generationTwo },
      ],
    });
    const next = await session.apply({
      ...final('generation-two-focus', 3, text),
      sessionGeneration: generationTwo,
    });
    expect(next.trace.some(({ eventType }) => eventType === 'generation.requested')).toBe(true);
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard?.sessionGeneration).toBe(generationTwo);
    expect(session.getNodeSnapshot().history).toHaveLength(0);
  });

  it('prompts on a new generation concrete deadline and rejects a late old-generation final', async () => {
    const session = createMeetingSession();
    await session.apply(started());
    const first = final('old-release-owner', 1, '这次发布需要确认回滚负责人。');
    const firstResult = await session.apply(first);
    expect(firstResult.trace.some(({ eventType }) => eventType === 'generation.requested')).toBe(
      false,
    );
    await session.waitForIdle();
    const oldCardId = session.getNodeSnapshot().currentCard?.cardId;
    expect(oldCardId).toBeUndefined();

    const generationTwo = 2;
    await session.apply({
      formatVersion: CONTRACT_FORMAT_VERSION,
      sessionId,
      sessionGeneration: generationTwo,
      eventId: 'deadline-generation-two-start',
      occurredAt: at(2),
      type: 'session.started',
      inputRoutes: [
        { ...route('microphone'), sessionGeneration: generationTwo },
        { ...route('systemAudio'), sessionGeneration: generationTwo },
      ],
    });
    const current = await session.apply({
      ...final('current-release-owner', 3, '当前发布的负责人确认需要在周四前完成。'),
      sessionGeneration: generationTwo,
    });
    expect(current.trace.some(({ eventType }) => eventType === 'generation.requested')).toBe(true);
    await session.waitForIdle();
    const currentCard = session.getNodeSnapshot().currentCard;
    expect(currentCard?.cardId).toBeDefined();
    expect(currentCard?.naturalSupplement).toContain('周四前');

    const late = await session.apply({
      ...first,
      eventId: 'late-old-generation-new-event-id',
      occurredAt: at(4),
    });
    expect(late.status).toBe('ignored');
    expect(late.trace.some(({ eventType }) => eventType === 'generation.requested')).toBe(false);
    expect(late.trace).toContainEqual(
      expect.objectContaining({ status: 'ignored', reason: 'staleSessionGeneration' }),
    );
    expect(session.getNodeSnapshot().currentCard).toEqual(currentCard);
  });

  it('deduplicates same-topic ASR task overlap but permits a later fact to replace the card', async () => {
    const synthetic = createSyntheticModelAdapter();
    let calls = 0;
    let release: (() => void) | undefined;
    const model: MeetingModelAdapter = {
      generate: (context, feedback) => {
        calls += 1;
        return new Promise((resolve) => {
          release = () => resolve(synthetic.generate(context, feedback));
        });
      },
    };
    const session = createMeetingSession({ model });
    await session.apply(started());
    const first = {
      ...final('overlap-old', 1, '请你在周五前确认回滚演练的负责人和可用时段，可以吗？'),
      taskId: 'system-old',
      taskRotationGeneration: 3,
    };
    await session.apply(first);
    await expect.poll(() => release, { timeout: 1500 }).toBeTypeOf('function');
    const duplicate = {
      ...final('overlap-new', 2, '请你在周五前确认回滚演练的负责人和可用时段 可以吗！'),
      taskId: 'system-new',
      taskRotationGeneration: 4,
    };
    const duplicateResult = await session.apply(duplicate);
    expect(
      duplicateResult.trace.some(({ eventType }) => eventType === 'generation.requested'),
    ).toBe(false);
    expect(session.getNodeSnapshot().stableFinals).toHaveLength(2);
    release!();
    await session.waitForIdle();
    const firstCard = session.getNodeSnapshot().currentCard;
    expect(calls).toBe(1);
    expect(firstCard).not.toBeNull();
    expect(session.getNodeSnapshot().history).toHaveLength(0);

    release = undefined;
    const newFact = await session.apply(
      final('overlap-new-fact', 3, '请你确认回滚演练的负责人和可用时段，负责人已经确定为李雷。'),
    );
    expect(newFact.trace.some(({ eventType }) => eventType === 'generation.requested')).toBe(true);
    await expect.poll(() => release, { timeout: 1500 }).toBeTypeOf('function');
    release!();
    await session.waitForIdle();
    const updated = session.getNodeSnapshot();
    expect(updated.currentCard?.cardId).not.toBe(firstCard?.cardId);
    expect(updated.currentCard?.focus).toContain('可用时段');
    expect(updated.currentCard?.naturalSupplement).toContain('负责人已经确定为李雷');
    expect(updated.currentCard?.speakableExpression).not.toContain('谁负责回滚演练');
    expect(updated.history).toHaveLength(1);
    expect(updated.stableFinals).toHaveLength(3);
  }, 15000);

  it('does not append a duplicate continuation when the same user answer is repeated', async () => {
    const synthetic = createSyntheticModelAdapter();
    let continuationCalls = 0;
    const model: MeetingModelAdapter = {
      generate: (context, feedback) => {
        if (context.request.requestKind === 'continuation') continuationCalls += 1;
        return synthetic.generate(context, feedback);
      },
    };
    const session = createMeetingSession({ model });
    await session.apply(started());
    await session.apply(final('continuation-topic', 1, '你能把培训的时间和地点发过来吗？'));
    await session.waitForIdle();

    const answer = '培训的时间已经定在周四，地点稍后补。';
    await session.apply(speech('microphone.speechStarted', 'answer-start-1', 2, 'answer-1'));
    await session.apply(final('answer-final-1', 3, answer, 'microphone', 'answer-1'));
    await session.apply(speech('asr.segment.ended', 'answer-end-1', 4, 'answer-1'));
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard?.continuations).toHaveLength(1);
    expect(continuationCalls).toBe(1);

    await session.apply(speech('microphone.speechStarted', 'answer-start-2', 5, 'answer-2'));
    await session.apply(final('answer-final-2', 6, answer, 'microphone', 'answer-2'));
    const repeated = await session.apply(
      speech('asr.segment.ended', 'answer-end-2', 7, 'answer-2'),
    );
    await session.waitForIdle();
    expect(repeated.trace.some(({ eventType }) => eventType === 'generation.requested')).toBe(
      false,
    );
    expect(session.getNodeSnapshot().currentCard?.continuations).toHaveLength(1);
    expect(continuationCalls).toBe(1);
    expect(session.getNodeSnapshot().stableFinals).toHaveLength(3);
  });

  it('contains subscriber and summary failures without delaying end', async () => {
    const records = [stableRecord('safe-summary', 1, '已经确认培训时间为周四。')];
    const summaryInput = { sessionId, sessionGeneration: generation, createdAt: at(1), records };
    expect(buildMeetingSummarySafely(summaryInput)).not.toBeNull();
    expect(
      buildMeetingSummarySafely(summaryInput, () => {
        throw new Error('summary failed');
      }),
    ).toBeNull();

    const session = createMeetingSession();
    session.subscribeNode(() => {
      throw new Error('node observer failed');
    });
    session.subscribeRenderer(() => {
      throw new Error('renderer observer failed');
    });
    session.subscribeResult(() => {
      throw new Error('result observer failed');
    });
    await session.apply(started());
    await session.apply(final('summary-failure-final', 1, '上周完成了另一项物料盘点。'));
    await session.waitForIdle();
    await expect(
      session.apply({
        formatVersion: CONTRACT_FORMAT_VERSION,
        sessionId,
        sessionGeneration: generation,
        eventId: 'summary-failure-end',
        occurredAt: at(2),
        type: 'session.ended',
        reason: 'user',
      }),
    ).resolves.toMatchObject({ status: 'applied' });
    expect(session.getRendererState()?.status).toBe('ended');
  });

  it('keeps unresolved requests and future commitments out of confirmed decisions and retains conflict evidence', () => {
    const records = [
      stableRecord('asked-confirmation', 1, '请你确认负责人。'),
      stableRecord('asked-pause', 2, '是否暂停上线？'),
      stableRecord('future-user-promise', 3, '我会在周五前确认负责人。', 'microphone'),
      stableRecord('actual-decision', 4, '上线日期已经确定为周五。'),
      stableRecord('meeting-decision', 5, '会议决定暂停上线。'),
      stableRecord('conflict-first', 6, '切换日期已经确定为三月十五日。'),
      stableRecord('conflict-second', 7, '切换日期调整为三月十八日。'),
    ];
    const summary = buildMeetingSummary({
      sessionId,
      sessionGeneration: generation,
      createdAt: at(7),
      records,
    });
    const disposition = (part: string) =>
      summary.decisions.find(({ text }) => text.includes(part))?.disposition;
    expect(disposition('请你确认负责人')).toBe('unresolved');
    expect(disposition('是否暂停上线')).toBe('unresolved');
    expect(disposition('我会在周五前确认负责人')).toBe('proposed');
    expect(disposition('上线日期已经确定为周五')).toBe('confirmed');
    expect(disposition('会议决定暂停上线')).toBe('confirmed');
    expect(disposition('切换日期已经确定为三月十五日')).toBe('unresolved');
    expect(disposition('切换日期调整为三月十八日')).toBe('unresolved');
    const commitment = summary.actionItems.find(({ text }) => text.includes('我会在周五前'));
    expect(commitment?.sourceIds).toEqual(['source-future-user-promise']);
    expect(commitment?.owner).toBe('test-user');
  });

  it('keeps reported decisions and denied commitments unresolved after unrelated notes', () => {
    const records = [
      stableRecord('reported-decision', 1, '同事刚才确认预算已经确定为五万元。'),
      stableRecord('denied-commitment', 2, '小王说我会提交报价，但我没有答应。', 'microphone'),
      stableRecord('cross-conflict-a', 3, '切换日期已经确定为三月十五日。'),
      stableRecord('cross-conflict-b', 4, '切换日期调整为三月十八日。'),
      stableRecord('unrelated-budget-note', 5, '预算上限还待核对。'),
    ];
    const summary = buildMeetingSummary({
      sessionId,
      sessionGeneration: generation,
      createdAt: at(5),
      records,
    });
    const decision = (part: string) =>
      summary.decisions.find(({ text }) => text.includes(part))?.disposition;
    expect(decision('同事刚才确认预算')).toBe('unresolved');
    expect(summary.actionItems.some(({ text }) => text.includes('小王说我会提交报价'))).toBe(false);
    expect(decision('切换日期已经确定为三月十五日')).toBe('unresolved');
    expect(decision('切换日期调整为三月十八日')).toBe('unresolved');
  });

  it('keeps a same-topic conflict explicit instead of asserting the latest sentence as fact', async () => {
    const session = createMeetingSession();
    await session.apply(started());
    await session.apply(final('conflict-a', 1, '合成场景：测试环境将在三月十五日完成切换。'));
    await session.apply(
      final('conflict-b', 2, '合成场景：切换安排仍是三月十八日，三月十五日只是演练日期。'),
    );
    await session.waitForIdle();
    const card = session.getNodeSnapshot().currentCard;
    expect(card?.focus).toContain('不一致');
    expect(card?.focus).toContain('三月十五日');
    expect(card?.focus).toContain('三月十八日');
    expect(card?.focus).not.toBe('切换安排仍是三月十八日，三月十五日只是演练日期。');
    expect(card?.naturalSupplement).toContain('三月十五日只是演练日期');
    expect(card?.focus).not.toContain('合成场景');
  });

  it('uses the omitted concrete requirement in a continuation instead of a category label', async () => {
    const session = createMeetingSession();
    await session.apply(started());
    await session.apply(
      final('meeting', 1, '合成场景：上线日取决于回滚演练负责人和演练时段是否确定。'),
    );
    await session.waitForIdle();
    await session.apply(speech('microphone.speechStarted', 'speech-start', 2));
    await session.apply(
      final(
        'user-final',
        3,
        '合成用户发言：我会在周五前确认回滚演练负责人。',
        'microphone',
        'user-turn',
      ),
    );
    await session.apply(speech('asr.segment.ended', 'segment-ended', 4));
    await session.waitForIdle();
    const continuation = session.getNodeSnapshot().currentCard?.continuations[0];
    expect(continuation?.naturalSupplement).toContain('演练时段');
    expect(continuation?.naturalSupplement).toContain('周五前确认回滚演练负责人');
    expect(continuation?.speakableExpression).toContain('演练安排');
    expect(continuation?.speakableExpression).not.toContain('回滚演练负责人');
    expect(continuation?.naturalSupplement).not.toContain('合成');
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

  it('carries a resolved same-card fact across turns without asking the old requirement again', async () => {
    const session = createMeetingSession();
    await session.apply(started());
    await session.apply(final('cross-round-card', 1, '你能把培训的时间和地点发过来吗？'));
    await session.waitForIdle();

    await session.apply(speech('microphone.speechStarted', 'cross-turn-one-start', 2, 'cross-one'));
    await session.apply(
      final(
        'cross-turn-one-final',
        3,
        '培训的时间已经定在周四，地点稍后补。',
        'microphone',
        'cross-one',
      ),
    );
    await session.apply(speech('asr.segment.ended', 'cross-turn-one-end', 4, 'cross-one'));
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard?.continuations).toHaveLength(1);
    expect(session.getNodeSnapshot().currentCard?.continuations[0]?.speakableExpression).toContain(
      '地点具体在哪里',
    );

    await session.apply(speech('microphone.speechStarted', 'cross-turn-two-start', 5, 'cross-two'));
    await session.apply(
      final('cross-turn-two-final', 6, '地点是上海会议中心。', 'microphone', 'cross-two'),
    );
    const ended = await session.apply(
      speech('asr.segment.ended', 'cross-turn-two-end', 7, 'cross-two'),
    );
    expect(ended.trace.some(({ eventType }) => eventType === 'generation.requested')).toBe(false);
    await session.waitForIdle();
    const card = session.getNodeSnapshot().currentCard;
    expect(card?.continuations).toHaveLength(1);
    expect(card?.continuations[0]?.speakableExpression).not.toContain('培训的时间');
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

  it('rejects unsupported names, settled facts, and user promises even with valid source IDs', async () => {
    const drafts: readonly MeetingModelAdapter[] = [
      {
        generate: (context) => ({
          kind: 'newFocus' as const,
          focus: '回滚演练由李雷负责。',
          naturalSupplement: '周五前能确认的时段已经排好。',
          speakableExpression: '回滚演练的负责人是李雷。',
          sourceIds: [context.request.sourceIds[0]!],
        }),
      },
      {
        generate: (context) => ({
          kind: 'newFocus' as const,
          focus: '回滚演练的负责人和可用时段已确认。',
          naturalSupplement: '你已答应在周五前负责回滚演练。',
          speakableExpression: '我答应在周五前负责回滚演练。',
          sourceIds: [context.request.sourceIds[0]!],
        }),
      },
      {
        generate: (context) => ({
          kind: 'newFocus' as const,
          focus: '李雷负责回滚演练。',
          naturalSupplement: '负责人和可用时段还要核对。',
          speakableExpression: '回滚演练负责人是李雷。',
          sourceIds: [context.request.sourceIds[0]!],
        }),
      },
      {
        generate: (context) => ({
          kind: 'newFocus' as const,
          focus: '回滚演练负责人是李雷，哪天复盘？',
          naturalSupplement: '可用时段还要核对。',
          speakableExpression: '这项负责人是谁？',
          sourceIds: [context.request.sourceIds[0]!],
        }),
      },
      {
        generate: (context) => ({
          kind: 'newFocus' as const,
          focus: '哪天复盘尚未决定而李雷负责演练。',
          naturalSupplement: '用户已经答应在周五前负责回滚演练。',
          speakableExpression: '回滚演练的负责人和时段还要核对。',
          sourceIds: [context.request.sourceIds[0]!],
        }),
      },
      {
        generate: (context) => ({
          kind: 'newFocus' as const,
          focus: '李雷已被指定为回滚演练负责人。',
          naturalSupplement: '负责人和可用时段还要核对。',
          speakableExpression: '回滚演练的负责人和时段还要核对。',
          sourceIds: [context.request.sourceIds[0]!],
        }),
      },
    ];
    for (const model of drafts) {
      let calls = 0;
      const counted: MeetingModelAdapter = {
        generate: (context, feedback) => {
          calls += 1;
          return model.generate(context, feedback);
        },
      };
      const session = createMeetingSession({ model: counted, maxDraftAttempts: 2 });
      await session.apply(started());
      await session.apply(
        final(
          `unsupported-claim-${drafts.indexOf(model)}`,
          1,
          '请你在周五前确认回滚演练的负责人和可用时段，可以吗？',
        ),
      );
      await session.waitForIdle();
      expect(calls).toBe(2);
      expect(session.getNodeSnapshot().currentCard).toBeNull();
      expect(session.getRendererState()?.view.kind).toBe('error');
    }
  });

  it('rejects a draft that turns an open conditional question into a settled action', async () => {
    const model: MeetingModelAdapter = {
      generate: (context) => ({
        kind: 'newFocus' as const,
        focus: '错误率达到百分之二时暂停上线。',
        naturalSupplement: '门槛和决策人还需要确认。',
        speakableExpression: '达到百分之二时暂停上线。',
        sourceIds: [context.request.sourceIds[0]!],
      }),
    };
    const session = createMeetingSession({ model, maxDraftAttempts: 1 });
    await session.apply(started());
    await session.apply(
      final(
        'unsupported-conditional-action',
        1,
        '错误率达到百分之二时是否暂停上线，请你确认门槛和决策人。',
      ),
    );
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard).toBeNull();
    expect(session.getRendererState()?.view.kind).toBe('error');
  });

  it('rejects a named speaker invented for an anonymous meeting quote', async () => {
    const model: MeetingModelAdapter = {
      generate: (context) => ({
        kind: 'newFocus' as const,
        focus: '培训的时间和地点尚待明确。',
        naturalSupplement: '张伟刚才说培训的时间和地点由你来定。',
        speakableExpression: '请确认培训的时间和地点。',
        sourceIds: [context.request.sourceIds[0]!],
      }),
    };
    const session = createMeetingSession({ model, maxDraftAttempts: 1 });
    await session.apply(started());
    await session.apply(final('anonymous-speaker', 1, '你能把培训的时间和地点发过来吗？'));
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard).toBeNull();
    expect(session.getRendererState()?.view.kind).toBe('error');
  });

  it('retires a pending continuation only on an explicit topic transfer', async () => {
    const synthetic = createSyntheticModelAdapter();
    let releaseContinuation: (() => void) | undefined;
    const model: MeetingModelAdapter = {
      generate: (context, feedback) => {
        const draft = synthetic.generate(context, feedback);
        if (context.request.requestKind !== 'continuation') return draft;
        return new Promise((resolve) => {
          releaseContinuation = () => resolve(draft);
        });
      },
    };
    const session = createMeetingSession({ model });
    await session.apply(started());
    await session.apply(final('transfer-focus', 1, '你能把培训的时间和地点发过来吗？'));
    await session.waitForIdle();
    await session.apply(speech('microphone.speechStarted', 'transfer-turn-start', 2));
    await session.apply(
      final(
        'transfer-user-final',
        3,
        '培训的时间已经定在周四，地点稍后补。',
        'microphone',
        'user-turn',
      ),
    );
    await session.apply(speech('asr.segment.ended', 'transfer-turn-end', 4));
    while (releaseContinuation === undefined)
      await new Promise((resolve) => setTimeout(resolve, 0));

    const transfer = await session.apply(
      final('topic-transfer', 5, '培训议题已结束，接下来讨论交通安排。'),
    );
    expect(transfer.trace.some(({ eventType }) => eventType === 'generation.requested')).toBe(
      false,
    );
    releaseContinuation();
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard?.continuations).toHaveLength(0);

    await session.apply(final('new-topic-question', 6, '请你确认交通安排的负责人，可以吗？'));
    await session.waitForIdle();
    const snapshot = session.getNodeSnapshot();
    expect(snapshot.currentCard?.focus).toContain('交通安排的负责人');
    expect(snapshot.history).toHaveLength(1);
  });

  it('does not retire a continuation for an ordinary same-topic meeting statement', async () => {
    const synthetic = createSyntheticModelAdapter();
    let releaseContinuation: (() => void) | undefined;
    const model: MeetingModelAdapter = {
      generate: (context, feedback) => {
        const draft = synthetic.generate(context, feedback);
        if (context.request.requestKind !== 'continuation') return draft;
        return new Promise((resolve) => {
          releaseContinuation = () => resolve(draft);
        });
      },
    };
    const session = createMeetingSession({ model });
    await session.apply(started());
    await session.apply(final('ordinary-focus', 1, '你能把培训的时间和地点发过来吗？'));
    await session.waitForIdle();
    await session.apply(speech('microphone.speechStarted', 'ordinary-turn-start', 2));
    await session.apply(
      final(
        'ordinary-user-final',
        3,
        '培训的时间已经定在周四，地点稍后补。',
        'microphone',
        'user-turn',
      ),
    );
    await session.apply(speech('asr.segment.ended', 'ordinary-turn-end', 4));
    while (releaseContinuation === undefined)
      await new Promise((resolve) => setTimeout(resolve, 0));

    const ordinary = await session.apply(
      final('ordinary-meeting-note', 5, '培训材料已经发给参会者。'),
    );
    expect(ordinary.trace.some(({ eventType }) => eventType === 'generation.requested')).toBe(
      false,
    );
    releaseContinuation();
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard?.continuations).toHaveLength(1);
  });

  it('retires a pending first focus when an explicit transfer arrives before any card exists', async () => {
    const synthetic = createSyntheticModelAdapter();
    let releaseFirst: (() => void) | undefined;
    const model: MeetingModelAdapter = {
      generate: (context, feedback) => {
        if (context.request.requestKind === 'newFocus' && releaseFirst === undefined) {
          return new Promise((resolve) => {
            releaseFirst = () =>
              resolve({
                kind: 'newFocus',
                focus: context.evidence[0]!.textExcerpt,
                naturalSupplement: '旧议题不应在换题后发布。',
                speakableExpression: '请确认培训安排。',
                sourceIds: [context.request.sourceIds[0]!],
              });
          });
        }
        return synthetic.generate(context, feedback);
      },
    };
    const session = createMeetingSession({ model });
    await session.apply(started());
    await session.apply(final('pending-without-card', 1, '你能把培训的时间和地点发过来吗？'));
    while (releaseFirst === undefined) await new Promise((resolve) => setTimeout(resolve, 0));

    const transfer = await session.apply(
      final('transfer-without-card', 2, '培训议题已结束，接下来讨论交通安排。'),
    );
    expect(transfer.trace.some(({ eventType }) => eventType === 'generation.requested')).toBe(
      false,
    );
    releaseFirst();
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard).toBeNull();

    await session.apply(
      final('post-transfer-opportunity', 3, '请你确认交通安排的负责人，可以吗？'),
    );
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard?.focus).toContain('交通安排的负责人');
  });

  it('keeps a pending first focus for an ordinary same-topic statement before the card exists', async () => {
    const synthetic = createSyntheticModelAdapter();
    let releaseFirst: (() => void) | undefined;
    const model: MeetingModelAdapter = {
      generate: (context, feedback) => {
        if (context.request.requestKind === 'newFocus' && releaseFirst === undefined) {
          return new Promise((resolve) => {
            releaseFirst = () =>
              resolve({
                kind: 'newFocus',
                focus: context.evidence[0]!.textExcerpt,
                naturalSupplement: '保留培训议题的请求。',
                speakableExpression: '请确认培训的时间和地点。',
                sourceIds: [context.request.sourceIds[0]!],
              });
          });
        }
        return synthetic.generate(context, feedback);
      },
    };
    const session = createMeetingSession({ model });
    await session.apply(started());
    await session.apply(
      final('ordinary-pending-without-card', 1, '你能把培训的时间和地点发过来吗？'),
    );
    while (releaseFirst === undefined) await new Promise((resolve) => setTimeout(resolve, 0));

    const ordinary = await session.apply(
      final('ordinary-before-card', 2, '培训材料已经发给参会者。'),
    );
    expect(ordinary.trace.some(({ eventType }) => eventType === 'generation.requested')).toBe(
      false,
    );
    releaseFirst();
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard?.focus).toContain('培训');
  });

  it('does not let an unresolved role hide a settled conditional consequence', async () => {
    const model: MeetingModelAdapter = {
      generate: (context) => ({
        kind: 'newFocus' as const,
        focus: '错误率达到百分之二时暂停上线的负责人尚待确认。',
        naturalSupplement: '门槛和决策人还需要确认。',
        speakableExpression: '错误率达到百分之二时暂停上线的负责人仍待确认。',
        sourceIds: [context.request.sourceIds[0]!],
      }),
    };
    const session = createMeetingSession({ model, maxDraftAttempts: 1 });
    await session.apply(started());
    await session.apply(
      final(
        'unresolved-role-cannot-hide-consequence',
        1,
        '错误率达到百分之二时是否暂停上线，请你确认门槛和决策人。',
      ),
    );
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard).toBeNull();
  });

  it('accepts question punctuation, equivalent threshold notation, and only the selected condition values', async () => {
    const model: MeetingModelAdapter = {
      generate: (context) => ({
        kind: 'newFocus' as const,
        focus: '错误率达到2%时暂停上线？',
        naturalSupplement: '暂停上线的决策人尚未明确。',
        speakableExpression: '达到百分之二时暂停上线还是继续观察？',
        sourceIds: [context.request.sourceIds[0]!],
      }),
    };
    const session = createMeetingSession({ model, maxDraftAttempts: 1 });
    await session.apply(started());
    await session.apply(
      final(
        'question-notation-and-second-condition',
        1,
        '错误率达到百分之二时是否暂停上线？若积压超过五百条，则通知值班组。',
      ),
    );
    await session.waitForIdle();
    const card = session.getNodeSnapshot().currentCard;
    expect(card?.focus).toContain('达到2%');
    expect(card?.speakableExpression).toContain('还是继续观察');
    expect(card?.focus).not.toContain('五百');
  });

  it('rejects a settled conditional outcome when only an unrelated role remains open', async () => {
    const model: MeetingModelAdapter = {
      generate: (context) => ({
        kind: 'newFocus' as const,
        focus: '错误率达到百分之二时暂停上线的负责人尚待确认。',
        naturalSupplement: '门槛和决策人还需要确认。',
        speakableExpression: '错误率达到百分之二时暂停上线的负责人仍待确认。',
        sourceIds: [context.request.sourceIds[0]!],
      }),
    };
    const session = createMeetingSession({ model, maxDraftAttempts: 1 });
    await session.apply(started());
    await session.apply(
      final(
        'unsupported-conditional-role',
        1,
        '错误率达到百分之二时是否暂停上线，请你确认门槛和决策人。',
      ),
    );
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard).toBeNull();
    expect(session.getRendererState()?.view.kind).toBe('error');
  });

  it('does not let a later independent question bless an unsupported fact claim', async () => {
    const model: MeetingModelAdapter = {
      generate: (context) => ({
        kind: 'newFocus' as const,
        focus: '回滚演练负责人是李雷而负责人是否安排复盘？',
        naturalSupplement: '可用时段还要核对。',
        speakableExpression: '回滚演练负责人由李雷负责，复盘安排仍待确认。',
        sourceIds: [context.request.sourceIds[0]!],
      }),
    };
    const session = createMeetingSession({ model, maxDraftAttempts: 1 });
    await session.apply(started());
    await session.apply(
      final(
        'unsupported-fact-next-to-question',
        1,
        '请你在周五前确认回滚演练的负责人和可用时段，可以吗？',
      ),
    );
    await session.waitForIdle();
    expect(session.getNodeSnapshot().currentCard).toBeNull();
    expect(session.getRendererState()?.view.kind).toBe('error');
  });

  it('accepts a grounded role-and-time alignment statement without assigning the user a commitment', async () => {
    let calls = 0;
    const model: MeetingModelAdapter = {
      generate: (context) => {
        calls += 1;
        return {
          kind: 'newFocus' as const,
          focus: '回滚演练的负责人和可用时段还要核对。',
          naturalSupplement: '周五前需要确认负责人和可用时段。',
          speakableExpression: '要在周五前确认，得先对齐谁负责回滚演练、哪个时段能安排。',
          sourceIds: [context.request.sourceIds[0]!],
        };
      },
    };
    const session = createMeetingSession({ model, maxDraftAttempts: 1 });
    await session.apply(started());
    await session.apply(
      final('grounded-alignment', 1, '请你在周五前确认回滚演练的负责人和可用时段，可以吗？'),
    );
    await session.waitForIdle();
    expect(calls).toBe(1);
    expect(session.getNodeSnapshot().currentCard?.speakableExpression).toContain('谁负责回滚演练');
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
