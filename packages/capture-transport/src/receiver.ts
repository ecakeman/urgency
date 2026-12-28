import { IdentifierSchema, InputRouteSchema, type InputRoute } from '@urgency/contracts';
import {
  CaptureFrameStreamDecoder,
  CaptureTransportError,
  MAX_IN_FLIGHT_FRAMES,
  decodeCaptureFrame,
  type CaptureFrame,
} from './frame.js';

export type CapturePipeStatus = 'open' | 'transport_overrun' | 'closed' | 'fault';
export type CaptureReceiveResult = 'accepted' | 'transport_overrun' | 'closed';

interface RouteState {
  readonly frames: CaptureFrame[];
  decoder: CaptureFrameStreamDecoder;
  status: CapturePipeStatus;
}

export interface LocalCaptureReceiverOptions {
  readonly sessionId: string;
  readonly sessionGeneration: number;
}

/**
 * Binds two independent local pipe receivers to one session generation. Each lane keeps at most
 * two frames, and a lane overrun does not stop the other lane.
 */
export class LocalCaptureReceiver {
  readonly sessionId: string;
  readonly sessionGeneration: number;

  private readonly routes: Readonly<Record<InputRoute, RouteState>>;

  constructor(options: LocalCaptureReceiverOptions) {
    if (!IdentifierSchema.safeParse(options.sessionId).success) {
      throw new CaptureTransportError('invalid_frame', 'sessionId must be a non-blank identifier');
    }
    if (!Number.isSafeInteger(options.sessionGeneration) || options.sessionGeneration < 0) {
      throw new CaptureTransportError(
        'invalid_frame',
        'sessionGeneration must be a non-negative safe integer',
      );
    }

    this.sessionId = options.sessionId;
    this.sessionGeneration = options.sessionGeneration;
    this.routes = {
      microphone: this.newRouteState(),
      systemAudio: this.newRouteState(),
    };
  }

  receiveFromPipe(inputRoute: InputRoute, chunk: Uint8Array): CaptureReceiveResult {
    if (!InputRouteSchema.safeParse(inputRoute).success) {
      throw new CaptureTransportError('wrong_route', 'Unknown pipe input route');
    }
    const state = this.routes[inputRoute];
    if (state.status === 'closed') {
      return 'closed';
    }
    if (state.status === 'transport_overrun') {
      return 'transport_overrun';
    }
    if (state.status === 'fault') {
      throw new CaptureTransportError('stopped', 'Capture pipe is faulted');
    }

    try {
      state.decoder.push(
        chunk,
        (frame) => this.acceptDecodedFrame(inputRoute, state, frame),
        () => state.frames.length < MAX_IN_FLIGHT_FRAMES,
      );
      return 'accepted';
    } catch (error) {
      if (error instanceof CaptureTransportError && error.code === 'transport_overrun') {
        this.stopForOverrun(state);
        return 'transport_overrun';
      }
      state.status = 'fault';
      state.frames.length = 0;
      state.decoder.reset();
      throw error;
    }
  }

  /** Accept exactly one complete record, useful for synchronous synthetic harnesses. */
  receiveRecordFromPipe(inputRoute: InputRoute, wire: Uint8Array): CaptureReceiveResult {
    if (!InputRouteSchema.safeParse(inputRoute).success) {
      throw new CaptureTransportError('wrong_route', 'Unknown pipe input route');
    }
    const state = this.routes[inputRoute];
    if (state.status === 'closed') {
      return 'closed';
    }
    if (state.status === 'transport_overrun') {
      return 'transport_overrun';
    }
    if (state.status === 'fault') {
      throw new CaptureTransportError('stopped', 'Capture pipe is faulted');
    }
    try {
      const frame = decodeCaptureFrame(wire);
      this.acceptDecodedFrame(inputRoute, state, frame);
      return 'accepted';
    } catch (error) {
      if (error instanceof CaptureTransportError && error.code === 'transport_overrun') {
        this.stopForOverrun(state);
        return 'transport_overrun';
      }
      state.status = 'fault';
      state.frames.length = 0;
      throw error;
    }
  }

  read(inputRoute: InputRoute): CaptureFrame | undefined {
    if (!InputRouteSchema.safeParse(inputRoute).success) {
      throw new CaptureTransportError('wrong_route', 'Unknown pipe input route');
    }
    const state = this.routes[inputRoute];
    if (state.status !== 'open') {
      return undefined;
    }
    return state.frames.shift();
  }

  status(inputRoute: InputRoute): CapturePipeStatus {
    if (!InputRouteSchema.safeParse(inputRoute).success) {
      throw new CaptureTransportError('wrong_route', 'Unknown pipe input route');
    }
    return this.routes[inputRoute].status;
  }

  pendingCount(inputRoute: InputRoute): number {
    if (!InputRouteSchema.safeParse(inputRoute).success) {
      throw new CaptureTransportError('wrong_route', 'Unknown pipe input route');
    }
    return this.routes[inputRoute].frames.length;
  }

  close(inputRoute: InputRoute): void {
    if (!InputRouteSchema.safeParse(inputRoute).success) {
      throw new CaptureTransportError('wrong_route', 'Unknown pipe input route');
    }
    const state = this.routes[inputRoute];
    state.status = 'closed';
    state.frames.length = 0;
    state.decoder.reset();
  }

  private newRouteState(): RouteState {
    return { frames: [], decoder: new CaptureFrameStreamDecoder(), status: 'open' };
  }

  private acceptDecodedFrame(
    expectedRoute: InputRoute,
    state: RouteState,
    frame: CaptureFrame,
  ): void {
    if (frame.inputRoute !== expectedRoute) {
      throw new CaptureTransportError('wrong_route', 'Frame route does not match its pipe');
    }
    if (frame.sessionGeneration !== this.sessionGeneration) {
      throw new CaptureTransportError(
        'stale_generation',
        'Frame generation does not match its pipe',
      );
    }
    if (state.frames.length >= MAX_IN_FLIGHT_FRAMES) {
      throw new CaptureTransportError(
        'transport_overrun',
        'Capture pipe exceeded its two-frame bound',
      );
    }
    state.frames.push(frame);
  }

  private stopForOverrun(state: RouteState): void {
    state.status = 'transport_overrun';
    state.frames.length = 0;
    state.decoder.reset();
  }
}
