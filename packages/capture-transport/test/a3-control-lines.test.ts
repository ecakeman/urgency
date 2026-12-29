import { describe, expect, it } from 'vitest';
import {
  CAPTURE_CONTROL_FORMAT_VERSION,
  CAPTURE_FRAME_VERSION,
  MAX_CONTROL_LINE_CHARACTERS,
  CaptureControlLineDecoder,
  CaptureTransportError,
  LocalCaptureReceiver,
  SyntheticCaptureSource,
  decodeCaptureControlLine,
  encodeCaptureControlLine,
  encodeCaptureFrame,
  type CaptureControlBinding,
  type CaptureControlCommand,
  type CaptureControlMessage,
  type CaptureControlStatus,
  type CaptureFrame,
} from '@urgency/capture-transport';

const binding: CaptureControlBinding = {
  sessionId: 'control-session',
  sessionGeneration: 8,
  inputRoute: 'microphone',
};

function expectErrorCode(action: () => unknown, code: CaptureTransportError['code']): void {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CaptureTransportError);
  expect((caught as CaptureTransportError).code).toBe(code);
}

function statusMessage(status: CaptureControlStatus['status']): CaptureControlStatus {
  return {
    formatVersion: CAPTURE_CONTROL_FORMAT_VERSION,
    sessionId: binding.sessionId,
    sessionGeneration: binding.sessionGeneration,
    inputRoute: binding.inputRoute,
    type: 'status',
    status,
  };
}

function frame(): CaptureFrame {
  return {
    version: CAPTURE_FRAME_VERSION,
    inputRoute: 'microphone',
    sessionGeneration: binding.sessionGeneration,
    monotonicTimeNs: 55n,
    sampleRateHz: 16_000,
    channelCount: 1,
    bitsPerSample: 16,
    pcm: new Uint8Array(3_200),
  };
}

describe('A3 strict control and status JSON Lines', () => {
  it('round-trips all six command kinds with session, generation, and route binding', () => {
    const commands: CaptureControlCommand[] = [
      {
        ...binding,
        formatVersion: CAPTURE_CONTROL_FORMAT_VERSION,
        type: 'command',
        command: 'start',
      },
      {
        ...binding,
        formatVersion: CAPTURE_CONTROL_FORMAT_VERSION,
        type: 'command',
        command: 'stop',
      },
      {
        ...binding,
        formatVersion: CAPTURE_CONTROL_FORMAT_VERSION,
        type: 'command',
        command: 'pause',
      },
      {
        ...binding,
        formatVersion: CAPTURE_CONTROL_FORMAT_VERSION,
        type: 'command',
        command: 'resume',
      },
      {
        ...binding,
        formatVersion: CAPTURE_CONTROL_FORMAT_VERSION,
        type: 'command',
        command: 'selectDevice',
        deviceId: 'device-mic-1',
      },
      {
        ...binding,
        formatVersion: CAPTURE_CONTROL_FORMAT_VERSION,
        type: 'command',
        command: 'exit',
      },
    ];

    for (const command of commands) {
      const line = encodeCaptureControlLine(command);
      expect(line.endsWith('\n')).toBe(true);
      expect(decodeCaptureControlLine(line.slice(0, -1), binding)).toEqual(command);
    }
  });

  it('round-trips all nine capture status kinds as strict one-line messages', () => {
    const statuses: CaptureControlStatus['status'][] = [
      'starting',
      'capturing',
      'silent',
      'device_missing',
      'permission_denied',
      'device_changed',
      'transport_overrun',
      'stopped',
      'fault',
    ];

    for (const status of statuses) {
      const message = statusMessage(status);
      const line = encodeCaptureControlLine(message);
      expect(decodeCaptureControlLine(line.slice(0, -1), binding)).toEqual(message);
    }
  });

  it('rejects PCM, credentials, unknown fields, unknown values, and unsupported versions', () => {
    const baseStatus = statusMessage('capturing');
    for (const extra of [{ pcm: 'AAAA' }, { apiKey: 'never-accepted' }, { unexpected: true }]) {
      expectErrorCode(
        () => decodeCaptureControlLine(JSON.stringify({ ...baseStatus, ...extra }), binding),
        'invalid_control',
      );
    }
    expectErrorCode(
      () => decodeCaptureControlLine(JSON.stringify({ ...baseStatus, status: 'healthy' }), binding),
      'invalid_control',
    );
    expectErrorCode(
      () => decodeCaptureControlLine(JSON.stringify({ ...baseStatus, formatVersion: 2 }), binding),
      'invalid_control',
    );
  });

  it('turns hostile runtime input and oversized lines into invalid_control', () => {
    expectErrorCode(
      () => decodeCaptureControlLine(null as unknown as string, binding),
      'invalid_control',
    );
    expectErrorCode(
      () => encodeCaptureControlLine(null as unknown as CaptureControlStatus),
      'invalid_control',
    );
    expectErrorCode(
      () =>
        encodeCaptureControlLine({
          ...statusMessage('capturing'),
          metadata: 1n,
        } as unknown as CaptureControlStatus),
      'invalid_control',
    );
    expectErrorCode(
      () => decodeCaptureControlLine('x'.repeat(MAX_CONTROL_LINE_CHARACTERS + 1), binding),
      'invalid_control',
    );

    const decoder = new CaptureControlLineDecoder(binding);
    expectErrorCode(
      () => decoder.push(null as unknown as string, () => undefined),
      'invalid_control',
    );
    expectErrorCode(
      () => decoder.push('', null as unknown as (message: CaptureControlMessage) => void),
      'invalid_control',
    );
  });

  it('rejects stale session, generation, and route bindings', () => {
    const message = statusMessage('capturing');
    expectErrorCode(
      () =>
        decodeCaptureControlLine(
          JSON.stringify({ ...message, sessionId: 'another-session' }),
          binding,
        ),
      'session_mismatch',
    );
    expectErrorCode(
      () => decodeCaptureControlLine(JSON.stringify({ ...message, sessionGeneration: 7 }), binding),
      'stale_generation',
    );
    expectErrorCode(
      () =>
        decodeCaptureControlLine(
          JSON.stringify({ ...message, inputRoute: 'systemAudio' }),
          binding,
        ),
      'wrong_route',
    );
  });

  it('assembles JSON Lines across chunks and rejects EOF without LF', () => {
    const decoder = new CaptureControlLineDecoder(binding);
    const statusLine = encodeCaptureControlLine(statusMessage('silent'));
    const received: CaptureControlStatus[] = [];
    const onMessage = (message: CaptureControlStatus | CaptureControlCommand) => {
      received.push(message as CaptureControlStatus);
    };

    decoder.push(statusLine.slice(0, 4), onMessage);
    decoder.push(statusLine.slice(4), onMessage);
    decoder.finish();
    expect(received).toEqual([statusMessage('silent')]);

    const incomplete = new CaptureControlLineDecoder(binding);
    incomplete.push(statusLine.slice(0, -1), onMessage);
    expectErrorCode(() => incomplete.finish(), 'invalid_control');
  });

  it('keeps synthetic binary frames and status lines on separate parsers', () => {
    const receiver = new LocalCaptureReceiver({
      sessionId: binding.sessionId,
      sessionGeneration: binding.sessionGeneration,
    });
    const source = new SyntheticCaptureSource(receiver);
    const syntheticFrame = frame();
    expect(source.sendOn('microphone', syntheticFrame)).toBe('accepted');

    const statusLine = encodeCaptureControlLine(statusMessage('capturing'));
    const lineDecoder = new CaptureControlLineDecoder(binding);
    const receivedStatuses: CaptureControlStatus[] = [];
    lineDecoder.push(statusLine, (message) =>
      receivedStatuses.push(message as CaptureControlStatus),
    );
    lineDecoder.finish();

    expect(receivedStatuses).toEqual([statusMessage('capturing')]);
    expect(receiver.pendingCount('microphone')).toBe(1);
    expectErrorCode(
      () =>
        decodeCaptureControlLine(
          new TextDecoder().decode(encodeCaptureFrame(syntheticFrame)),
          binding,
        ),
      'invalid_control',
    );

    const otherReceiver = new LocalCaptureReceiver({
      sessionId: binding.sessionId,
      sessionGeneration: binding.sessionGeneration,
    });
    expectErrorCode(
      () => otherReceiver.receiveFromPipe('microphone', new TextEncoder().encode(statusLine)),
      'invalid_frame',
    );
  });
});
