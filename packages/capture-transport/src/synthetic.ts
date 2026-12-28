import type { InputRoute } from '@urgency/contracts';
import { encodeCaptureFrame, type CaptureFrame } from './frame.js';
import { LocalCaptureReceiver, type CaptureReceiveResult } from './receiver.js';

/** Sends only caller-created PCM bytes to a local receiver; it never opens audio devices. */
export class SyntheticCaptureSource {
  constructor(private readonly receiver: LocalCaptureReceiver) {}

  sendOn(inputRoute: InputRoute, frame: CaptureFrame): CaptureReceiveResult {
    return this.receiver.receiveRecordFromPipe(inputRoute, encodeCaptureFrame(frame));
  }
}
