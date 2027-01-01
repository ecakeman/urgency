import { InputRouteSchema, type InputRoute } from '@urgency/contracts';

export const CAPTURE_FRAME_VERSION = 1 as const;
export const CAPTURE_SAMPLE_RATE_HZ = 16_000 as const;
export const CAPTURE_CHANNEL_COUNT = 1 as const;
export const CAPTURE_BITS_PER_SAMPLE = 16 as const;
export const CAPTURE_FRAME_DURATION_MS = 100 as const;
export const CAPTURE_PCM_BYTES_PER_FRAME = 3_200 as const;
export const CAPTURE_FRAME_HEADER_BYTES = 24 as const;
export const CAPTURE_RECORD_PREFIX_BYTES = 4 as const;
export const CAPTURE_RECORD_LENGTH = CAPTURE_FRAME_HEADER_BYTES + CAPTURE_PCM_BYTES_PER_FRAME;
export const CAPTURE_WIRE_BYTES = CAPTURE_RECORD_PREFIX_BYTES + CAPTURE_RECORD_LENGTH;
export const MAX_IN_FLIGHT_FRAMES = 2 as const;

const MAX_U64 = (1n << 64n) - 1n;
const ROUTE_TO_WIRE: Readonly<Record<InputRoute, number>> = { microphone: 0, systemAudio: 1 };
const WIRE_TO_ROUTE: Readonly<Record<number, InputRoute>> = { 0: 'microphone', 1: 'systemAudio' };

export interface CaptureFrame {
  readonly version: typeof CAPTURE_FRAME_VERSION;
  readonly inputRoute: InputRoute;
  readonly sessionGeneration: number;
  readonly monotonicTimeNs: bigint;
  readonly sampleRateHz: typeof CAPTURE_SAMPLE_RATE_HZ;
  readonly channelCount: typeof CAPTURE_CHANNEL_COUNT;
  readonly bitsPerSample: typeof CAPTURE_BITS_PER_SAMPLE;
  readonly pcm: Uint8Array;
}

export type CaptureTransportErrorCode =
  | 'invalid_frame'
  | 'invalid_control'
  | 'session_mismatch'
  | 'wrong_route'
  | 'stale_generation'
  | 'transport_overrun'
  | 'stopped';

export class CaptureTransportError extends Error {
  readonly code: CaptureTransportErrorCode;

  constructor(code: CaptureTransportErrorCode, message: string) {
    super(message);
    this.name = 'CaptureTransportError';
    this.code = code;
  }
}

function invalidFrame(message: string): never {
  throw new CaptureTransportError('invalid_frame', message);
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function assertGeneration(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    invalidFrame('sessionGeneration must be a non-negative safe integer');
  }
}

function assertMonotonicTime(value: bigint): void {
  if (value < 0n || value > MAX_U64) {
    invalidFrame('monotonicTimeNs must fit an unsigned 64-bit integer');
  }
}

function assertFrame(frame: CaptureFrame): void {
  if (!isObject(frame)) {
    invalidFrame('Capture frame must be an object');
  }
  if (frame.version !== CAPTURE_FRAME_VERSION) {
    invalidFrame('Unsupported capture frame version');
  }
  if (!InputRouteSchema.safeParse(frame.inputRoute).success) {
    invalidFrame('Unknown capture input route');
  }
  assertGeneration(frame.sessionGeneration);
  if (typeof frame.monotonicTimeNs !== 'bigint') {
    invalidFrame('monotonicTimeNs must be a bigint');
  }
  assertMonotonicTime(frame.monotonicTimeNs);
  if (frame.sampleRateHz !== CAPTURE_SAMPLE_RATE_HZ) {
    invalidFrame('Capture sample rate must be 16000 Hz');
  }
  if (frame.channelCount !== CAPTURE_CHANNEL_COUNT) {
    invalidFrame('Capture frame must be mono');
  }
  if (frame.bitsPerSample !== CAPTURE_BITS_PER_SAMPLE) {
    invalidFrame('Capture frame must use PCM16');
  }
  if (!(frame.pcm instanceof Uint8Array) || frame.pcm.byteLength !== CAPTURE_PCM_BYTES_PER_FRAME) {
    invalidFrame('Capture frame must contain exactly 3200 PCM bytes');
  }
}

/** Encode one fixed-size A3 frame with a length prefix; it carries no block ID or ACK. */
export function encodeCaptureFrame(frame: CaptureFrame): Uint8Array {
  assertFrame(frame);

  const wire = new Uint8Array(CAPTURE_WIRE_BYTES);
  const view = new DataView(wire.buffer);
  view.setUint32(0, CAPTURE_RECORD_LENGTH, true);
  view.setUint8(4, frame.version);
  view.setUint8(5, ROUTE_TO_WIRE[frame.inputRoute]);
  view.setBigUint64(6, BigInt(frame.sessionGeneration), true);
  view.setBigUint64(14, frame.monotonicTimeNs, true);
  view.setUint32(22, frame.sampleRateHz, true);
  view.setUint8(26, frame.channelCount);
  view.setUint8(27, frame.bitsPerSample);
  wire.set(frame.pcm, 28);
  return wire;
}

/** Decode and copy one complete wire record. */
export function decodeCaptureFrame(wire: Uint8Array): CaptureFrame {
  if (!(wire instanceof Uint8Array) || wire.byteLength !== CAPTURE_WIRE_BYTES) {
    invalidFrame('Capture record must be exactly 3228 bytes');
  }

  const view = new DataView(wire.buffer, wire.byteOffset, wire.byteLength);
  if (view.getUint32(0, true) !== CAPTURE_RECORD_LENGTH) {
    invalidFrame('Capture record length must be exactly 3224 bytes');
  }
  const version = view.getUint8(4);
  if (version !== CAPTURE_FRAME_VERSION) {
    invalidFrame('Unsupported capture frame version');
  }
  const inputRoute = WIRE_TO_ROUTE[view.getUint8(5)];
  if (inputRoute === undefined) {
    invalidFrame('Unknown capture input route');
  }
  const generation = view.getBigUint64(6, true);
  if (generation > BigInt(Number.MAX_SAFE_INTEGER)) {
    invalidFrame('sessionGeneration cannot be represented safely');
  }
  const monotonicTimeNs = view.getBigUint64(14, true);
  const sampleRateHz = view.getUint32(22, true);
  const channelCount = view.getUint8(26);
  const bitsPerSample = view.getUint8(27);
  if (sampleRateHz !== CAPTURE_SAMPLE_RATE_HZ) {
    invalidFrame('Capture sample rate must be 16000 Hz');
  }
  if (channelCount !== CAPTURE_CHANNEL_COUNT || bitsPerSample !== CAPTURE_BITS_PER_SAMPLE) {
    invalidFrame('Capture format must be mono PCM16 little-endian');
  }

  return Object.freeze({
    version,
    inputRoute,
    sessionGeneration: Number(generation),
    monotonicTimeNs,
    sampleRateHz: CAPTURE_SAMPLE_RATE_HZ,
    channelCount: CAPTURE_CHANNEL_COUNT,
    bitsPerSample: CAPTURE_BITS_PER_SAMPLE,
    pcm: new Uint8Array(wire.subarray(28)),
  });
}

/** Incrementally decode byte-stream records while holding at most one partial frame. */
export class CaptureFrameStreamDecoder {
  private readonly buffer = new Uint8Array(CAPTURE_WIRE_BYTES);
  private receivedBytes = 0;
  private expectedBytes: number = CAPTURE_RECORD_PREFIX_BYTES;
  private hasReservation = false;

  push(
    chunk: Uint8Array,
    onFrame: (frame: CaptureFrame) => void,
    canStartFrame: () => boolean = () => true,
  ): void {
    if (!(chunk instanceof Uint8Array)) {
      invalidFrame('Capture stream chunk must be a Uint8Array');
    }
    if (typeof onFrame !== 'function') {
      invalidFrame('Capture stream callback must be a function');
    }
    if (typeof canStartFrame !== 'function') {
      invalidFrame('Capture stream capacity check must be a function');
    }

    let offset = 0;
    while (offset < chunk.byteLength) {
      if (this.receivedBytes === 0 && !this.hasReservation) {
        if (!canStartFrame()) {
          throw new CaptureTransportError(
            'transport_overrun',
            'No in-flight frame slot is available',
          );
        }
        this.hasReservation = true;
      }

      const copyLength = Math.min(
        this.expectedBytes - this.receivedBytes,
        chunk.byteLength - offset,
      );
      this.buffer.set(chunk.subarray(offset, offset + copyLength), this.receivedBytes);
      this.receivedBytes += copyLength;
      offset += copyLength;

      if (this.receivedBytes !== this.expectedBytes) {
        continue;
      }
      if (this.expectedBytes === CAPTURE_RECORD_PREFIX_BYTES) {
        const recordLength = new DataView(this.buffer.buffer).getUint32(0, true);
        if (recordLength !== CAPTURE_RECORD_LENGTH) {
          invalidFrame('Capture record length must be exactly 3224 bytes');
        }
        this.expectedBytes = CAPTURE_WIRE_BYTES;
        continue;
      }

      const frame = decodeCaptureFrame(this.buffer.subarray(0, CAPTURE_WIRE_BYTES));
      this.reset();
      onFrame(frame);
    }
  }

  finish(): void {
    if (this.receivedBytes !== 0 || this.hasReservation) {
      invalidFrame('Pipe ended in the middle of a capture record');
    }
  }

  reset(): void {
    this.receivedBytes = 0;
    this.expectedBytes = CAPTURE_RECORD_PREFIX_BYTES;
    this.hasReservation = false;
  }
}
