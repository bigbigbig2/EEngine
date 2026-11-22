// Staged range bytes (review 10.11, D1).
//
// A coalesced geometry envelope is fetched by an IO Worker and stays there.
// The decode Worker that receives the batch claims exact slices over a
// MessagePort, so encoded bytes never return to the UI thread and decode no
// longer waits for the UI thread to deliver an IO result while it runs a
// frame. The UI thread still owns admission, cancellation and release and
// receives only byte-less receipts.
//
// Ordering: the UI thread opens ids in increasing order on the IO Worker's own
// channel and posts a batch only after opening its envelopes, but a claim
// arrives on a different port. A claim for an id above every opened id is
// therefore parked until the open arrives; a claim for an opened id that is no
// longer present was released and fails as aborted.

export interface RangeClaimRequest {
  readonly claim: number;
  readonly id: number;
  readonly at: number;
  readonly bytes: number;
}

export interface RangeClaimReply {
  readonly claim: number;
  readonly ok: boolean;
  readonly buffer?: ArrayBuffer;
  readonly message?: string;
  readonly abort?: boolean;
}

interface Waiter {
  readonly port: MessagePort;
  readonly request: RangeClaimRequest;
}

interface Entry {
  buffer?: ArrayBuffer;
  failure?: { readonly message: string; readonly abort: boolean };
  readonly waiters: Waiter[];
}

function reply(port: MessagePort, value: RangeClaimReply, transfer: Transferable[] = []): void {
  try {
    port.postMessage(value, transfer);
  } catch {
    // A retired decode Worker closed its end; nothing waits for this claim.
  }
}

/** IO Worker side: staged envelopes and the decode Worker ports that claim from them. */
export class RangeStageStore {
  readonly #entries = new Map<number, Entry>();
  /** Claims for ids not opened yet (see the ordering note above). */
  readonly #early = new Map<number, Waiter[]>();
  readonly #ports = new Map<number, MessagePort>();
  #highestOpened = 0;
  #bytes = 0;

  get stagedBytes(): number {
    return this.#bytes;
  }

  get openEntries(): number {
    return this.#entries.size;
  }

  open(id: number): void {
    if (!Number.isSafeInteger(id) || id <= this.#highestOpened) {
      throw new Error("Staged range ids must open in increasing order");
    }
    this.#highestOpened = id;
    const waiters = this.#early.get(id) ?? [];
    this.#early.delete(id);
    this.#entries.set(id, { waiters });
  }

  /** False when the range was released while it was being fetched. */
  fulfil(id: number, buffer: ArrayBuffer): boolean {
    const entry = this.#entries.get(id);
    if (!entry || entry.buffer || entry.failure) {
      return false;
    }
    entry.buffer = buffer;
    this.#bytes += buffer.byteLength;
    for (const waiter of entry.waiters.splice(0)) {
      this.#serve(entry, waiter.port, waiter.request);
    }
    return true;
  }

  fail(id: number, message: string, abort: boolean): void {
    const entry = this.#entries.get(id);
    if (!entry || entry.buffer || entry.failure) {
      return;
    }
    entry.failure = { message, abort };
    for (const waiter of entry.waiters.splice(0)) {
      this.#serve(entry, waiter.port, waiter.request);
    }
  }

  release(id: number): void {
    const entry = this.#entries.get(id);
    if (!entry) {
      return;
    }
    this.#entries.delete(id);
    if (entry.buffer) {
      this.#bytes -= entry.buffer.byteLength;
    }
    for (const waiter of entry.waiters.splice(0)) {
      reply(waiter.port, {
        claim: waiter.request.claim,
        ok: false,
        abort: true,
        message: "Staged range was released",
      });
    }
  }

  connect(client: number, port: MessagePort): void {
    this.disconnect(client);
    this.#ports.set(client, port);
    port.onmessage = (event: MessageEvent) => this.claim(port, event.data as RangeClaimRequest);
    port.start?.();
  }

  disconnect(client: number): void {
    const port = this.#ports.get(client);
    if (!port) {
      return;
    }
    this.#ports.delete(client);
    port.onmessage = null;
    port.close();
    for (const [id, waiters] of this.#early) {
      const live = waiters.filter((waiter) => waiter.port !== port);
      if (live.length) {
        this.#early.set(id, live);
      } else {
        this.#early.delete(id);
      }
    }
    for (const entry of this.#entries.values()) {
      const live = entry.waiters.filter((waiter) => waiter.port !== port);
      entry.waiters.length = 0;
      entry.waiters.push(...live);
    }
  }

  claim(port: MessagePort, request: RangeClaimRequest): void {
    if (typeof request?.claim !== "number" || !Number.isSafeInteger(request.id) || request.id <= 0) {
      return;
    }
    const entry = this.#entries.get(request.id);
    if (!entry) {
      if (request.id > this.#highestOpened) {
        const waiters = this.#early.get(request.id) ?? [];
        waiters.push({ port, request });
        this.#early.set(request.id, waiters);
      } else {
        reply(port, { claim: request.claim, ok: false, abort: true, message: "Staged range was released" });
      }
      return;
    }
    if (!entry.buffer && !entry.failure) {
      entry.waiters.push({ port, request });
      return;
    }
    this.#serve(entry, port, request);
  }

  #serve(entry: Entry, port: MessagePort, request: RangeClaimRequest): void {
    if (entry.failure) {
      reply(port, { claim: request.claim, ok: false, ...entry.failure });
      return;
    }
    const buffer = entry.buffer!;
    if (
      !Number.isSafeInteger(request.at) ||
      !Number.isSafeInteger(request.bytes) ||
      request.at < 0 ||
      request.bytes < 1 ||
      request.at + request.bytes > buffer.byteLength
    ) {
      reply(port, { claim: request.claim, ok: false, message: "Staged range claim exceeds its envelope" });
      return;
    }
    // Every consumer gets its own slice: an envelope can gain consumers while
    // it is still being fetched, so no claim can know it is the only one.
    const slice = buffer.slice(request.at, request.at + request.bytes);
    reply(port, { claim: request.claim, ok: true, buffer: slice }, [slice]);
  }
}

/** Decode Worker side: claims exact slices from the IO Workers it is connected to. */
export class StagedRangeClient {
  readonly #ports: readonly MessagePort[];
  readonly #pending = new Map<
    number,
    {
      readonly bytes: number;
      readonly resolve: (bytes: Uint8Array<ArrayBuffer>) => void;
      readonly reject: (error: unknown) => void;
    }
  >();
  #next = 1;

  constructor(ports: readonly MessagePort[]) {
    this.#ports = ports;
    for (const port of ports) {
      port.onmessage = (event: MessageEvent) => this.#receive(event.data as RangeClaimReply);
      port.start?.();
    }
  }

  get pendingClaims(): number {
    return this.#pending.size;
  }

  claim(io: number, id: number, at: number, bytes: number): Promise<Uint8Array<ArrayBuffer>> {
    const port = this.#ports[io];
    if (!port) {
      return Promise.reject(new Error("Staged range IO Worker is not connected"));
    }
    const claim = this.#next++;
    return new Promise((resolve, reject) => {
      this.#pending.set(claim, { bytes, resolve, reject });
      const request: RangeClaimRequest = { claim, id, at, bytes };
      port.postMessage(request);
    });
  }

  close(): void {
    for (const port of this.#ports) {
      port.onmessage = null;
      port.close();
    }
    const error = new DOMException("Staged range client closed", "AbortError");
    for (const pending of this.#pending.values()) {
      pending.reject(error);
    }
    this.#pending.clear();
  }

  #receive(message: RangeClaimReply): void {
    const pending = this.#pending.get(message?.claim);
    if (!pending) {
      return;
    }
    this.#pending.delete(message.claim);
    if (message.ok && message.buffer instanceof ArrayBuffer && message.buffer.byteLength === pending.bytes) {
      pending.resolve(new Uint8Array(message.buffer));
    } else if (message.ok) {
      pending.reject(new Error("Staged range claim returned a mismatched extent"));
    } else if (message.abort) {
      pending.reject(new DOMException(message.message ?? "Staged range claim aborted", "AbortError"));
    } else {
      pending.reject(new Error(message.message ?? "Staged range claim failed"));
    }
  }
}
