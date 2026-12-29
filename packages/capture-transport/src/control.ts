import {
  GenerationSchema,
  IdentifierSchema,
  InputRouteSchema,
  type InputRoute,
} from '@urgency/contracts';
import { CaptureTransportError } from './frame.js';

export const CAPTURE_CONTROL_FORMAT_VERSION = 1 as const;
export const MAX_CONTROL_LINE_CHARACTERS = 4_096 as const;

export type CaptureControlCommandName =
  | 'start'
  | 'stop'
  | 'pause'
  | 'resume'
  | 'selectDevice'
  | 'exit';

export type CaptureControlStatusName =
  | 'starting'
  | 'capturing'
  | 'silent'
  | 'device_missing'
  | 'permission_denied'
  | 'device_changed'
  | 'transport_overrun'
  | 'stopped'
  | 'fault';

export interface CaptureControlBinding {
  readonly sessionId: string;
  readonly sessionGeneration: number;
  readonly inputRoute: InputRoute;
}

interface CaptureControlEnvelope extends CaptureControlBinding {
  readonly formatVersion: typeof CAPTURE_CONTROL_FORMAT_VERSION;
}

export type CaptureControlCommand =
  | (CaptureControlEnvelope & {
      readonly type: 'command';
      readonly command: Exclude<CaptureControlCommandName, 'selectDevice'>;
    })
  | (CaptureControlEnvelope & {
      readonly type: 'command';
      readonly command: 'selectDevice';
      readonly deviceId: string;
    });

export interface CaptureControlStatus extends CaptureControlEnvelope {
  readonly type: 'status';
  readonly status: CaptureControlStatusName;
}

export type CaptureControlMessage = CaptureControlCommand | CaptureControlStatus;

const COMMANDS = new Set<CaptureControlCommandName>([
  'start',
  'stop',
  'pause',
  'resume',
  'selectDevice',
  'exit',
]);
const STATUSES = new Set<CaptureControlStatusName>([
  'starting',
  'capturing',
  'silent',
  'device_missing',
  'permission_denied',
  'device_changed',
  'transport_overrun',
  'stopped',
  'fault',
]);
const BASE_KEYS = ['formatVersion', 'sessionId', 'sessionGeneration', 'inputRoute', 'type'];

function invalidControl(message: string): never {
  throw new CaptureTransportError('invalid_control', message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(record: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(record).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function validateBinding(binding: CaptureControlBinding): void {
  if (!isRecord(binding)) {
    invalidControl('Control binding must be an object');
  }
  if (!IdentifierSchema.safeParse(binding.sessionId).success) {
    invalidControl('sessionId must be a non-blank identifier');
  }
  if (
    !GenerationSchema.safeParse(binding.sessionGeneration).success ||
    !Number.isSafeInteger(binding.sessionGeneration)
  ) {
    invalidControl('sessionGeneration must be a non-negative safe integer');
  }
  if (!InputRouteSchema.safeParse(binding.inputRoute).success) {
    invalidControl('inputRoute is invalid');
  }
}

function validateEnvelope(record: Record<string, unknown>): CaptureControlEnvelope {
  if (record.formatVersion !== CAPTURE_CONTROL_FORMAT_VERSION) {
    invalidControl('Unsupported control message version');
  }
  if (
    typeof record.sessionId !== 'string' ||
    !IdentifierSchema.safeParse(record.sessionId).success
  ) {
    invalidControl('sessionId must be a non-blank identifier');
  }
  if (
    typeof record.sessionGeneration !== 'number' ||
    !GenerationSchema.safeParse(record.sessionGeneration).success ||
    !Number.isSafeInteger(record.sessionGeneration)
  ) {
    invalidControl('sessionGeneration must be a non-negative safe integer');
  }
  if (
    typeof record.inputRoute !== 'string' ||
    !InputRouteSchema.safeParse(record.inputRoute).success
  ) {
    invalidControl('inputRoute is invalid');
  }
  return {
    formatVersion: CAPTURE_CONTROL_FORMAT_VERSION,
    sessionId: record.sessionId,
    sessionGeneration: record.sessionGeneration,
    inputRoute: record.inputRoute as InputRoute,
  };
}

/** Decode one LF-delimited JSON value without its delimiter and bind it to one pipe identity. */
export function decodeCaptureControlLine(
  line: string,
  expected: CaptureControlBinding,
): CaptureControlMessage {
  if (typeof line !== 'string') {
    invalidControl('Control line must be a string');
  }
  validateBinding(expected);
  if (line.length === 0 || line.length > MAX_CONTROL_LINE_CHARACTERS || /[\r\n]/u.test(line)) {
    invalidControl('Expected one bounded JSON Lines record without its line delimiter');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    invalidControl('Control line is not valid JSON');
  }
  if (!isRecord(parsed)) {
    invalidControl('Control line must be a JSON object');
  }

  const envelope = validateEnvelope(parsed);
  if (envelope.sessionId !== expected.sessionId) {
    throw new CaptureTransportError(
      'session_mismatch',
      'Control message belongs to another session',
    );
  }
  if (envelope.sessionGeneration !== expected.sessionGeneration) {
    throw new CaptureTransportError('stale_generation', 'Control message generation is stale');
  }
  if (envelope.inputRoute !== expected.inputRoute) {
    throw new CaptureTransportError('wrong_route', 'Control message route does not match its pipe');
  }

  if (parsed.type === 'command') {
    if (
      typeof parsed.command !== 'string' ||
      !COMMANDS.has(parsed.command as CaptureControlCommandName)
    ) {
      invalidControl('Unknown capture command');
    }
    if (parsed.command === 'selectDevice') {
      if (!hasExactKeys(parsed, [...BASE_KEYS, 'command', 'deviceId'])) {
        invalidControl('selectDevice command has unknown or missing fields');
      }
      if (
        typeof parsed.deviceId !== 'string' ||
        !IdentifierSchema.safeParse(parsed.deviceId).success
      ) {
        invalidControl('selectDevice command requires a valid deviceId');
      }
      return Object.freeze({
        ...envelope,
        type: 'command',
        command: 'selectDevice',
        deviceId: parsed.deviceId,
      });
    }
    if (!hasExactKeys(parsed, [...BASE_KEYS, 'command'])) {
      invalidControl('Capture command has unknown or missing fields');
    }
    return Object.freeze({
      ...envelope,
      type: 'command',
      command: parsed.command as Exclude<CaptureControlCommandName, 'selectDevice'>,
    });
  }

  if (parsed.type === 'status') {
    if (!hasExactKeys(parsed, [...BASE_KEYS, 'status'])) {
      invalidControl('Capture status has unknown or missing fields');
    }
    if (
      typeof parsed.status !== 'string' ||
      !STATUSES.has(parsed.status as CaptureControlStatusName)
    ) {
      invalidControl('Unknown capture status');
    }
    return Object.freeze({
      ...envelope,
      type: 'status',
      status: parsed.status as CaptureControlStatusName,
    });
  }

  invalidControl('Unknown control message type');
}

/** Validate and encode one command/status object as a single JSON Lines record. */
export function encodeCaptureControlLine(message: CaptureControlMessage): string {
  if (!isRecord(message)) {
    invalidControl('Control message must be an object');
  }

  let line: string;
  let expected: CaptureControlBinding;
  try {
    const serialized = JSON.stringify(message);
    if (typeof serialized !== 'string') {
      invalidControl('Control message could not be serialized');
    }
    line = serialized;
    expected = {
      sessionId: message.sessionId as string,
      sessionGeneration: message.sessionGeneration as number,
      inputRoute: message.inputRoute as InputRoute,
    };
  } catch (error) {
    if (error instanceof CaptureTransportError) {
      throw error;
    }
    invalidControl('Control message could not be serialized');
  }

  decodeCaptureControlLine(line, expected);
  return line + '\n';
}

/** Incrementally parse LF-delimited status/control text with a bounded partial-line buffer. */
export class CaptureControlLineDecoder {
  private pending = '';

  constructor(private readonly binding: CaptureControlBinding) {
    validateBinding(binding);
  }

  push(chunk: string, onMessage: (message: CaptureControlMessage) => void): void {
    if (typeof chunk !== 'string') {
      this.pending = '';
      invalidControl('Control stream chunk must be a string');
    }
    if (typeof onMessage !== 'function') {
      invalidControl('Control stream callback must be a function');
    }

    let segmentStart = 0;
    for (let index = 0; index < chunk.length; index += 1) {
      if (chunk[index] !== '\n') {
        continue;
      }
      const line = this.pending + chunk.slice(segmentStart, index);
      this.pending = '';
      onMessage(decodeCaptureControlLine(line, this.binding));
      segmentStart = index + 1;
    }

    this.pending += chunk.slice(segmentStart);
    if (this.pending.length > MAX_CONTROL_LINE_CHARACTERS) {
      this.pending = '';
      throw new CaptureTransportError('invalid_control', 'Control line exceeded its size bound');
    }
  }

  finish(): void {
    if (this.pending.length > 0) {
      this.pending = '';
      invalidControl('Control stream ended before LF');
    }
  }
}
