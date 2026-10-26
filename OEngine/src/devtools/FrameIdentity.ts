/** An admitted attempt is distinct from a renderer success counter, including retries. */
export interface FrameKey {
  readonly sessionId: string;
  readonly deviceEpoch: number;
  readonly attemptSerial: number;
}

export interface FrameContext {
  readonly rendererFrameIndex: number;
  readonly submissionSerial: number | null;
  readonly topologyId: number | null;
  readonly configRevision: number;
  readonly outputRevision: number;
  readonly temporalRevision: number;
  readonly temporalFrameIndex: number | null;
}

/** Opaque storage receipt. Never reconstruct a receipt using rendererFrameIndex. */
export interface FrameHandle extends FrameKey {
  readonly slot: number;
  readonly generation: number;
}

/** Assigned by the queue owner only AFTER submit returns; not proof of GPU success. */
export interface IssuedSubmission {
  readonly deviceEpoch: number;
  readonly serial: number;
  readonly issuedAtHostMs: number;
}

export class FrameIdentity {
  private serial = 0;
  private epoch = 0;

  constructor(readonly sessionId: string) {
    if (sessionId.length === 0 || sessionId.length > 256) {
      throw new RangeError("Invalid diagnostics session id");
    }
  }

  get deviceEpoch(): number {
    return this.epoch;
  }

  nextAttempt(): number {
    this.serial = incrementSerial(this.serial);
    return this.serial;
  }

  replaceDevice(): void {
    this.epoch = incrementSerial(this.epoch);
  }
}

export function incrementSerial(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value === Number.MAX_SAFE_INTEGER) {
    throw new RangeError("Diagnostics serial exhausted; create a new session");
  }
  return value + 1;
}

export function assertSerial(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`Invalid ${name}`);
  }
}

export function frameKeyString(key: FrameKey): string {
  return `${key.sessionId}:${key.deviceEpoch}:${key.attemptSerial}`;
}
