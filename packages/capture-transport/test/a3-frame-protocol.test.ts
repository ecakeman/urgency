import { describe, expect, it } from 'vitest';
import {
  CAPTURE_FRAME_VERSION,
  CAPTURE_RECORD_LENGTH,
  CAPTURE_WIRE_BYTES,
  CaptureFrameStreamDecoder,
  CaptureTransportError,
  LocalCaptureReceiver,
  SyntheticCaptureSource,
  decodeCaptureFrame,
  encodeCaptureFrame,
  type CaptureFrame,
} from '@urgency/capture-transport';

function makeFrame(
  inputRoute: CaptureFrame['inputRoute'],
  sessionGeneration = 12,
  monotonicTimeNs = 987_654_321n,
): CaptureFrame {
  const pcm = new Uint8Array(3_200);
  pcm[0] = inputRoute === 'microphone' ? 0x11 : 0x22;
  pcm[1] = 0x7f;
  pcm[pcm.length - 1] = 0x55;
  return {
    version: CAPTURE_FRAME_VERSION,
    inputRoute,
    sessionGeneration,
    monotonicTimeNs,
    sampleRateHz: 16_000,
    channelCount: 1,
    bitsPerSample: 16,
    pcm,
  };
}

function append(...parts: Uint8Array[]): Uint8Array {
  const combined = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    combined.set(part, offset);
    offset += part.length;
  }
  return combined;
}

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

describe('A3 bounded capture frame protocol', () => {
  it('encodes and decodes the fixed 100 ms PCM record with metadata intact', () => {
    const original = makeFrame('systemAudio', 4_294_967_300, 9_876_543_210n);
    const wire = encodeCaptureFrame(original);
    const view = new DataView(wire.buffer, wire.byteOffset, wire.byteLength);
    const decoded = decodeCaptureFrame(wire);

    expect(wire.byteLength).toBe(CAPTURE_WIRE_BYTES);
    expect(view.getUint32(0, true)).toBe(CAPTURE_RECORD_LENGTH);
    expect(view.getUint8(4)).toBe(CAPTURE_FRAME_VERSION);
    expect(view.getUint8(5)).toBe(1);
    expect(decoded).toMatchObject({
      inputRoute: 'systemAudio',
      sessionGeneration: 4_294_967_300,
      monotonicTimeNs: 9_876_543_210n,
      sampleRateHz: 16_000,
      channelCount: 1,
      bitsPerSample: 16,
    });
    expect(decoded.pcm).toEqual(original.pcm);
    expect(decoded.pcm).not.toBe(original.pcm);
  });

  it('rejects truncated, unknown-version, wrong-route, unsafe-generation, and wrong-format records', () => {
    const valid = encodeCaptureFrame(makeFrame('microphone'));
    expectErrorCode(() => decodeCaptureFrame(valid.subarray(0, valid.length - 1)), 'invalid_frame');

    const wrongVersion = new Uint8Array(valid);
    wrongVersion[4] = 2;
    expectErrorCode(() => decodeCaptureFrame(wrongVersion), 'invalid_frame');

    const wrongRoute = new Uint8Array(valid);
    wrongRoute[5] = 3;
    expectErrorCode(() => decodeCaptureFrame(wrongRoute), 'invalid_frame');

    const unsafeGeneration = new Uint8Array(valid);
    new DataView(unsafeGeneration.buffer).setBigUint64(
      6,
      BigInt(Number.MAX_SAFE_INTEGER) + 1n,
      true,
    );
    expectErrorCode(() => decodeCaptureFrame(unsafeGeneration), 'invalid_frame');

    const wrongSampleRate = new Uint8Array(valid);
    new DataView(wrongSampleRate.buffer).setUint32(22, 44_100, true);
    expectErrorCode(() => decodeCaptureFrame(wrongSampleRate), 'invalid_frame');

    const wrongRecordLength = new Uint8Array(valid);
    new DataView(wrongRecordLength.buffer).setUint32(0, CAPTURE_RECORD_LENGTH - 1, true);
    expectErrorCode(() => decodeCaptureFrame(wrongRecordLength), 'invalid_frame');
  });

  it('rejects invalid encoder inputs and marks a malformed pipe as faulted', () => {
    const invalidPcm = makeFrame('microphone');
    const shortPcm = { ...invalidPcm, pcm: invalidPcm.pcm.subarray(1) };
    expectErrorCode(() => encodeCaptureFrame(shortPcm), 'invalid_frame');

    const invalidGeneration = { ...makeFrame('microphone'), sessionGeneration: -1 };
    expectErrorCode(() => encodeCaptureFrame(invalidGeneration), 'invalid_frame');

    const receiver = new LocalCaptureReceiver({
      sessionId: 'synthetic-session',
      sessionGeneration: 12,
    });
    const malformedWire = encodeCaptureFrame(makeFrame('microphone'));
    malformedWire[4] = 7;
    expectErrorCode(
      () => receiver.receiveRecordFromPipe('microphone', malformedWire),
      'invalid_frame',
    );
    expect(receiver.status('microphone')).toBe('fault');
  });

  it('turns hostile runtime inputs into capture protocol errors', () => {
    expectErrorCode(() => encodeCaptureFrame(null as unknown as CaptureFrame), 'invalid_frame');
    expectErrorCode(
      () => new CaptureFrameStreamDecoder().push(null as unknown as Uint8Array, () => undefined),
      'invalid_frame',
    );

    for (const invalidChunk of [null, 'not-bytes', 3]) {
      const receiver = new LocalCaptureReceiver({
        sessionId: 'synthetic-session',
        sessionGeneration: 12,
      });
      expectErrorCode(
        () => receiver.receiveFromPipe('microphone', invalidChunk as unknown as Uint8Array),
        'invalid_frame',
      );
      expect(receiver.status('microphone')).toBe('fault');
    }
  });

  it('assembles fragmented stream records and rejects an incomplete record at EOF', () => {
    const first = encodeCaptureFrame(makeFrame('microphone', 12, 10n));
    const second = encodeCaptureFrame(makeFrame('systemAudio', 12, 20n));
    const decoder = new CaptureFrameStreamDecoder();
    const received: CaptureFrame[] = [];

    decoder.push(first.subarray(0, 1), (frame) => received.push(frame));
    decoder.push(first.subarray(1, 4), (frame) => received.push(frame));
    decoder.push(append(first.subarray(4), second), (frame) => received.push(frame));
    decoder.finish();

    expect(received.map((frame) => [frame.inputRoute, frame.monotonicTimeNs])).toEqual([
      ['microphone', 10n],
      ['systemAudio', 20n],
    ]);

    const incomplete = new CaptureFrameStreamDecoder();
    incomplete.push(first.subarray(0, first.length - 2), () => undefined);
    expectErrorCode(() => incomplete.finish(), 'invalid_frame');
  });

  it('reports a half-frame EOF as fault while an intentional close is a distinct stop', () => {
    const frameWire = encodeCaptureFrame(makeFrame('microphone'));
    const eofReceiver = new LocalCaptureReceiver({
      sessionId: 'synthetic-session',
      sessionGeneration: 12,
    });
    expect(eofReceiver.receiveFromPipe('microphone', frameWire.subarray(0, 9))).toBe('accepted');
    expectErrorCode(() => eofReceiver.endOfStream('microphone'), 'invalid_frame');
    expect(eofReceiver.status('microphone')).toBe('fault');

    const stoppedReceiver = new LocalCaptureReceiver({
      sessionId: 'synthetic-session',
      sessionGeneration: 12,
    });
    expect(stoppedReceiver.receiveFromPipe('microphone', frameWire.subarray(0, 9))).toBe(
      'accepted',
    );
    expect(() => stoppedReceiver.close('microphone')).not.toThrow();
    expect(stoppedReceiver.status('microphone')).toBe('closed');
  });

  it('rejects mixing record and byte-stream entry points on one route', () => {
    const frameWire = encodeCaptureFrame(makeFrame('microphone'));
    const streamFirst = new LocalCaptureReceiver({
      sessionId: 'synthetic-session',
      sessionGeneration: 12,
    });
    const source = new SyntheticCaptureSource(streamFirst);
    expect(streamFirst.receiveFromPipe('microphone', frameWire.subarray(0, 1))).toBe('accepted');
    expectErrorCode(() => source.sendOn('microphone', makeFrame('microphone')), 'invalid_frame');
    expect(streamFirst.status('microphone')).toBe('fault');

    const recordFirst = new LocalCaptureReceiver({
      sessionId: 'synthetic-session',
      sessionGeneration: 12,
    });
    expect(recordFirst.receiveRecordFromPipe('microphone', frameWire)).toBe('accepted');
    expectErrorCode(
      () => recordFirst.receiveFromPipe('microphone', frameWire.subarray(0, 1)),
      'invalid_frame',
    );
    expect(recordFirst.status('microphone')).toBe('fault');
  });

  it('rejects wrong-route and stale-generation frames at the pipe binding', () => {
    const receiver = new LocalCaptureReceiver({
      sessionId: 'synthetic-session',
      sessionGeneration: 12,
    });
    const source = new SyntheticCaptureSource(receiver);

    expectErrorCode(() => source.sendOn('microphone', makeFrame('systemAudio')), 'wrong_route');
    expect(receiver.status('microphone')).toBe('fault');

    const freshReceiver = new LocalCaptureReceiver({
      sessionId: 'synthetic-session',
      sessionGeneration: 12,
    });
    const freshSource = new SyntheticCaptureSource(freshReceiver);
    expectErrorCode(
      () => freshSource.sendOn('microphone', makeFrame('microphone', 11)),
      'stale_generation',
    );
    expect(freshReceiver.pendingCount('microphone')).toBe(0);
  });

  it('stops only the overrun route and keeps the other route independently usable', () => {
    const receiver = new LocalCaptureReceiver({
      sessionId: 'synthetic-session',
      sessionGeneration: 12,
    });
    const source = new SyntheticCaptureSource(receiver);

    expect(source.sendOn('microphone', makeFrame('microphone', 12, 1n))).toBe('accepted');
    expect(source.sendOn('microphone', makeFrame('microphone', 12, 2n))).toBe('accepted');
    expect(receiver.pendingCount('microphone')).toBe(2);
    expect(source.sendOn('systemAudio', makeFrame('systemAudio', 12, 3n))).toBe('accepted');

    expect(source.sendOn('microphone', makeFrame('microphone', 12, 4n))).toBe('transport_overrun');
    expect(receiver.status('microphone')).toBe('transport_overrun');
    expect(receiver.pendingCount('microphone')).toBe(0);
    expect(source.sendOn('microphone', makeFrame('microphone', 12, 5n))).toBe('transport_overrun');

    expect(receiver.status('systemAudio')).toBe('open');
    expect(receiver.read('systemAudio')?.monotonicTimeNs).toBe(3n);
    expect(source.sendOn('systemAudio', makeFrame('systemAudio', 12, 6n))).toBe('accepted');
    expect(receiver.read('systemAudio')?.monotonicTimeNs).toBe(6n);
  });

  it('enforces the two-frame bound while incrementally parsing one pipe', () => {
    const receiver = new LocalCaptureReceiver({
      sessionId: 'synthetic-session',
      sessionGeneration: 12,
    });
    const onePipeChunk = append(
      encodeCaptureFrame(makeFrame('microphone', 12, 1n)),
      encodeCaptureFrame(makeFrame('microphone', 12, 2n)),
      encodeCaptureFrame(makeFrame('microphone', 12, 3n)),
    );

    expect(receiver.receiveFromPipe('microphone', onePipeChunk)).toBe('transport_overrun');
    expect(receiver.pendingCount('microphone')).toBe(0);
    expect(receiver.status('microphone')).toBe('transport_overrun');
  });

  it('overruns only one route when a full two-frame queue sees the next prefix byte', () => {
    const receiver = new LocalCaptureReceiver({
      sessionId: 'synthetic-session',
      sessionGeneration: 12,
    });
    const first = encodeCaptureFrame(makeFrame('microphone', 12, 1n));
    const second = encodeCaptureFrame(makeFrame('microphone', 12, 2n));
    const next = encodeCaptureFrame(makeFrame('microphone', 12, 3n));

    expect(receiver.receiveFromPipe('microphone', append(first, second))).toBe('accepted');
    expect(receiver.pendingCount('microphone')).toBe(2);
    expect(receiver.receiveFromPipe('microphone', next.subarray(0, 1))).toBe('transport_overrun');
    expect(receiver.status('microphone')).toBe('transport_overrun');

    const otherRoute = encodeCaptureFrame(makeFrame('systemAudio', 12, 4n));
    expect(receiver.receiveFromPipe('systemAudio', otherRoute)).toBe('accepted');
    expect(receiver.status('systemAudio')).toBe('open');
    expect(receiver.read('systemAudio')?.monotonicTimeNs).toBe(4n);
  });
});
