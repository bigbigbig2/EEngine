/**
 * Format-neutral OEGPACK byte-range sources (vegetation M2-1a). Shared by the OEGPACK 6 and
 * OEGPACK 7 readers; OegPackV6.ts re-exports every name here so existing imports keep working.
 *
 * The error class keeps its historical name `OegPackV6Error` (and `error.name`) so that the
 * current runtime and its `instanceof` checks behave exactly as before; M2-1d renames it when the
 * OEGPACK 6 reader is deleted.
 */
import { RangeIoTransport } from "./RangeIoTransport.js";

export class OegPackV6Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OegPackV6Error";
  }
}

/** Neutral alias of the range / pack error class. */
export { OegPackV6Error as OegPackRangeError };

export interface RangeReadablePack {
  read(byteOffset: bigint, byteLength: number, signal?: AbortSignal): Promise<ArrayBuffer>;
}
/** Historical name, kept until M2-1d. */
export type RangeReadablePackV6 = RangeReadablePack;

function safeOffset(value: bigint, name: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER))
    throw new OegPackV6Error(`${name} exceeds exact JavaScript range`);
  return Number(value);
}

export class MemoryRangeReadablePack implements RangeReadablePack {
  readonly #bytes: Uint8Array;
  constructor(bytes: ArrayBuffer | Uint8Array) {
    this.#bytes =
      bytes instanceof Uint8Array
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : new Uint8Array(bytes);
  }
  async read(byteOffset: bigint, byteLength: number, signal?: AbortSignal): Promise<ArrayBuffer> {
    signal?.throwIfAborted();
    const offset = safeOffset(byteOffset, "memory range offset");
    if (!Number.isInteger(byteLength) || byteLength < 0 || offset + byteLength > this.#bytes.byteLength) {
      throw new OegPackV6Error("memory range is outside pack bounds");
    }
    return this.#bytes.slice(offset, offset + byteLength).buffer;
  }
}

/**
 * Browser fetch priority for one range read at engine urgency 0..2. fetch()
 * already defaults to High in Chrome, so urgency 0 stays "high" and everything
 * else is marked "low": over HTTP/1.1 the six connections per origin are the
 * transport bound, and Chrome hands a freed connection to the highest-priority
 * pending request.
 */
export function rangeFetchPriority(urgency: 0 | 1 | 2): RequestPriority {
  return urgency === 0 ? "high" : "low";
}

export class HttpRangeReadablePack implements RangeReadablePack {
  constructor(
    readonly url: string,
    readonly init: Omit<RequestInit, "headers"> = {}
  ) {}
  async read(
    byteOffset: bigint,
    byteLength: number,
    signal?: AbortSignal,
    fetchPriority?: RequestPriority
  ): Promise<ArrayBuffer> {
    if (!Number.isInteger(byteLength) || byteLength <= 0)
      throw new OegPackV6Error("HTTP range length must be positive");
    const init: Omit<RequestInit, "headers"> = fetchPriority ? { ...this.init, priority: fetchPriority } : this.init;
    // In a page, fetch and drain the body on an IO Worker (same contract).
    const transport = RangeIoTransport.shared();
    if (transport && RangeIoTransport.forwardable(init)) {
      return transport.read(
        this.url,
        init,
        byteOffset,
        byteLength,
        signal ?? this.init.signal,
        (message) => new OegPackV6Error(message)
      );
    }
    const end = byteOffset + BigInt(byteLength) - 1n;
    const response = await fetch(this.url, {
      ...init,
      signal: signal ?? this.init.signal,
      headers: { Range: `bytes=${byteOffset}-${end}`, "Accept-Encoding": "identity" }
    });
    if (response.status !== 206) {
      await response.body?.cancel();
      throw new OegPackV6Error(`server did not honor byte range (${response.status})`);
    }
    const contentRange = response.headers.get("content-range");
    const expectedRange = `bytes ${byteOffset}-${end}/`;
    if (!contentRange?.startsWith(expectedRange) || !/^bytes \d+-\d+\/(?:\d+|\*)$/u.test(contentRange)) {
      await response.body?.cancel();
      throw new OegPackV6Error("HTTP Content-Range does not match the requested byte interval");
    }
    const encoding = response.headers.get("content-encoding");
    if (encoding && encoding !== "identity") {
      await response.body?.cancel();
      throw new OegPackV6Error(`oegpack range used forbidden Content-Encoding '${encoding}'`);
    }
    const declared = response.headers.get("content-length");
    if (declared !== null && Number(declared) !== byteLength) {
      await response.body?.cancel();
      throw new OegPackV6Error("HTTP range response length mismatch");
    }
    const reader = response.body?.getReader();
    if (!reader) {
      throw new OegPackV6Error("HTTP range response has no body");
    }
    const bytes = new Uint8Array(byteLength);
    let size = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) {
          break;
        }
        if (size + chunk.value.byteLength > byteLength) {
          throw new OegPackV6Error("HTTP range response exceeded its reserved byte domain");
        }
        bytes.set(chunk.value, size);
        size += chunk.value.byteLength;
      }
      if (size !== byteLength) {
        throw new OegPackV6Error("HTTP range response length mismatch");
      }
      return bytes.buffer;
    } finally {
      try {
        await reader.cancel();
      } finally {
        reader.releaseLock();
      }
    }
  }
}

/** Historical names, kept until M2-1d. */
export { MemoryRangeReadablePack as MemoryRangeReadablePackV6, HttpRangeReadablePack as HttpRangeReadablePackV6 };
