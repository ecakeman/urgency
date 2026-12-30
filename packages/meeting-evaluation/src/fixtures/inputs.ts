import type { LocalEvent } from '@urgency/contracts';
import { FIXTURE_VERSION, type ScenarioCategory } from '../model.js';

export type FixtureInputRow = {
  fixtureVersion: typeof FIXTURE_VERSION;
  scenarioId: string;
  category: ScenarioCategory;
  events: LocalEvent[];
};

const at = (second: number): string =>
  '2026-01-01T00:00:' + String(second).padStart(2, '0') + '.000Z';

function envelope(sessionId: string, eventId: string, second: number, sessionGeneration = 1) {
  return {
    formatVersion: 1 as const,
    sessionId,
    sessionGeneration,
    eventId,
    occurredAt: at(second),
  };
}

function route(sessionId: string, inputRoute: 'microphone' | 'systemAudio', sessionGeneration = 1) {
  return {
    formatVersion: 1 as const,
    sessionId,
    sessionGeneration,
    inputRoute,
    permissionStatus: 'granted' as const,
    deviceStatus: 'available' as const,
    connectionStatus: 'connected' as const,
    captureStatus: 'capturing' as const,
    asrStatus: 'streaming' as const,
    updatedAt: at(0),
  };
}

function sessionStart(sessionId: string, generation = 1): LocalEvent {
  return {
    ...envelope(sessionId, sessionId + '-start-' + generation, 0, generation),
    type: 'session.started',
    inputRoutes: [
      route(sessionId, 'microphone', generation),
      route(sessionId, 'systemAudio', generation),
    ],
  };
}

function systemFinal(
  sessionId: string,
  eventId: string,
  second: number,
  utteranceId: string,
  text: string,
  generation = 1,
): LocalEvent {
  return {
    ...envelope(sessionId, eventId, second, generation),
    type: 'asr.utterance.final',
    inputRoute: 'systemAudio',
    taskId: 'system-task-' + generation,
    taskRotationGeneration: 0,
    utteranceId,
    revision: 1,
    text,
    startMs: second * 1000,
    endMs: second * 1000 + 800,
  };
}

function userSpeechStarted(
  sessionId: string,
  eventId: string,
  second: number,
  utteranceId: string,
) {
  return {
    ...envelope(sessionId, eventId, second),
    type: 'microphone.speechStarted' as const,
    inputRoute: 'microphone' as const,
    taskId: 'microphone-task-1',
    taskRotationGeneration: 0,
    utteranceId,
  };
}

function userPartial(
  sessionId: string,
  eventId: string,
  second: number,
  utteranceId: string,
  revision: number,
  text: string,
): LocalEvent {
  return {
    ...envelope(sessionId, eventId, second),
    type: 'asr.utterance.partial',
    inputRoute: 'microphone',
    taskId: 'microphone-task-1',
    taskRotationGeneration: 0,
    utteranceId,
    revision,
    text,
  };
}

function userFinal(
  sessionId: string,
  eventId: string,
  second: number,
  utteranceId: string,
  text: string,
): LocalEvent {
  return {
    ...envelope(sessionId, eventId, second),
    type: 'asr.utterance.final',
    inputRoute: 'microphone',
    taskId: 'microphone-task-1',
    taskRotationGeneration: 0,
    utteranceId,
    revision: 2,
    text,
    startMs: second * 1000 - 500,
    endMs: second * 1000 + 1200,
  };
}

function userSegmentEnded(sessionId: string, eventId: string, second: number, utteranceId: string) {
  return {
    ...envelope(sessionId, eventId, second),
    type: 'asr.segment.ended' as const,
    inputRoute: 'microphone' as const,
    taskId: 'microphone-task-1',
    taskRotationGeneration: 0,
    utteranceId,
  };
}

const silence01 = 'silence-01';
const silence02 = 'silence-02';
const silence03 = 'silence-03';
const explicit01 = 'explicit-01';
const explicit02 = 'explicit-02';
const explicit03 = 'explicit-03';
const continuation01 = 'continuation-01';
const continuation02 = 'continuation-02';
const conflict01 = 'conflict-01';
const duplicateLate01 = 'duplicate-late-01';

const repeatedFinal = systemFinal(
  duplicateLate01,
  'duplicate-late-01-final-v1',
  1,
  'duplicate-late-old-utterance',
  '合成场景：这次发布需要确认回滚负责人。',
  1,
);

export const fixtureInputs: FixtureInputRow[] = [
  {
    fixtureVersion: FIXTURE_VERSION,
    scenarioId: silence01,
    category: 'silence',
    events: [
      sessionStart(silence01),
      systemFinal(
        silence01,
        'silence-01-final',
        1,
        'silence-01-utterance',
        '合成场景：团队确认今天的例行同步会提前五分钟结束。',
      ),
    ],
  },
  {
    fixtureVersion: FIXTURE_VERSION,
    scenarioId: silence02,
    category: 'silence',
    events: [
      sessionStart(silence02),
      systemFinal(
        silence02,
        'silence-02-final',
        1,
        'silence-02-utterance',
        '合成场景：仪表盘已经刷新，当前趋势与昨天相同。',
      ),
    ],
  },
  {
    fixtureVersion: FIXTURE_VERSION,
    scenarioId: silence03,
    category: 'silence',
    events: [
      sessionStart(silence03),
      systemFinal(
        silence03,
        'silence-03-final',
        1,
        'silence-03-utterance',
        '合成场景：资料已经放到共享目录，大家可以会后查看。',
      ),
    ],
  },
  {
    fixtureVersion: FIXTURE_VERSION,
    scenarioId: explicit01,
    category: 'explicit-opportunity',
    events: [
      sessionStart(explicit01),
      systemFinal(
        explicit01,
        'explicit-01-final',
        1,
        'explicit-01-utterance',
        '合成场景：请你在周五前确认回滚演练的负责人和可用时段，可以吗？',
      ),
    ],
  },
  {
    fixtureVersion: FIXTURE_VERSION,
    scenarioId: explicit02,
    category: 'explicit-opportunity',
    events: [
      sessionStart(explicit02),
      systemFinal(
        explicit02,
        'explicit-02-final',
        1,
        'explicit-02-utterance',
        '合成场景：错误率达到百分之二时是否暂停上线，请你确认门槛和决策人。',
      ),
    ],
  },
  {
    fixtureVersion: FIXTURE_VERSION,
    scenarioId: explicit03,
    category: 'explicit-opportunity',
    events: [
      sessionStart(explicit03),
      systemFinal(
        explicit03,
        'explicit-03-final',
        1,
        'explicit-03-utterance',
        '合成场景：新供应价还没有核准，若超过预算上限就需要改方案。你这边能确认预算上限吗？',
      ),
    ],
  },
  {
    fixtureVersion: FIXTURE_VERSION,
    scenarioId: continuation01,
    category: 'continuation',
    events: [
      sessionStart(continuation01),
      systemFinal(
        continuation01,
        'continuation-01-meeting-final',
        1,
        'continuation-01-meeting-utterance',
        '合成场景：上线日取决于回滚演练负责人和演练时段是否确定。',
      ),
      userSpeechStarted(
        continuation01,
        'continuation-01-speech-started',
        2,
        'continuation-01-user-utterance',
      ),
      userPartial(
        continuation01,
        'continuation-01-user-partial-1',
        3,
        'continuation-01-user-utterance',
        1,
        '合成用户发言：我会在周五前确认负责人',
      ),
      userPartial(
        continuation01,
        'continuation-01-user-partial-2',
        4,
        'continuation-01-user-utterance',
        2,
        '合成用户发言：我会在周五前确认回滚演练负责人。',
      ),
      userFinal(
        continuation01,
        'continuation-01-user-final',
        5,
        'continuation-01-user-utterance',
        '合成用户发言：我会在周五前确认回滚演练负责人。',
      ),
      userSegmentEnded(
        continuation01,
        'continuation-01-segment-ended',
        6,
        'continuation-01-user-utterance',
      ),
    ],
  },
  {
    fixtureVersion: FIXTURE_VERSION,
    scenarioId: continuation02,
    category: 'continuation',
    events: [
      sessionStart(continuation02),
      systemFinal(
        continuation02,
        'continuation-02-meeting-final',
        1,
        'continuation-02-meeting-utterance',
        '合成场景：供应方可以按计划在下月十二日交付，前提是验收窗口和异常回退条件对齐。',
      ),
      userSpeechStarted(
        continuation02,
        'continuation-02-speech-started',
        2,
        'continuation-02-user-utterance',
      ),
      userPartial(
        continuation02,
        'continuation-02-user-partial',
        3,
        'continuation-02-user-utterance',
        1,
        '合成用户发言：我先按十二日排期。',
      ),
      userFinal(
        continuation02,
        'continuation-02-user-final',
        4,
        'continuation-02-user-utterance',
        '合成用户发言：我先按十二日排期。',
      ),
      userSegmentEnded(
        continuation02,
        'continuation-02-segment-ended',
        5,
        'continuation-02-user-utterance',
      ),
    ],
  },
  {
    fixtureVersion: FIXTURE_VERSION,
    scenarioId: conflict01,
    category: 'fact-conflict',
    events: [
      sessionStart(conflict01),
      systemFinal(
        conflict01,
        'conflict-01-first-final',
        1,
        'conflict-01-first-utterance',
        '合成场景：测试环境将在三月十五日完成切换。',
      ),
      systemFinal(
        conflict01,
        'conflict-01-second-final',
        3,
        'conflict-01-second-utterance',
        '合成场景：切换安排仍是三月十八日，三月十五日只是演练日期。',
      ),
    ],
  },
  {
    fixtureVersion: FIXTURE_VERSION,
    scenarioId: duplicateLate01,
    category: 'duplicate-late',
    events: [
      sessionStart(duplicateLate01, 1),
      repeatedFinal,
      structuredClone(repeatedFinal),
      sessionStart(duplicateLate01, 2),
      systemFinal(
        duplicateLate01,
        'duplicate-late-01-final-v2',
        4,
        'duplicate-late-current-utterance',
        '合成场景：当前发布的负责人确认需要在周四前完成。',
        2,
      ),
      structuredClone(repeatedFinal),
    ],
  },
];
