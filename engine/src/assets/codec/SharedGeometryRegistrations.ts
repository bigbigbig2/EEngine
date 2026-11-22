import { shareColumns, sharedColumnsAvailable } from "../SharedColumns.js";

/** Shared registration values for decode Workers (review 10.20).
 *
 * A geometry batch registers every Product it touches with the Worker that
 * runs it. Structured-cloning a Product's descriptor and derived indices to
 * each Worker cost the UI thread about 1 ms per registration and a private
 * copy in every Worker. Here each Product's registration value is built once
 * with SharedArrayBuffer-backed columns: posting it shares that memory, so a
 * registration costs a small object clone and no Worker copy.
 *
 * UI-side descriptors stay ordinary buffers (WebCrypto, TextDecoder and Blob
 * reject shared views). The shared copies are an LRU bounded by bytes; an
 * evicted Product is copied again on its next registration. Without
 * cross-origin isolation values are posted as before.
 */
export class SharedGeometryRegistrations<K extends object, V extends object> {
  readonly #entries = new Map<K, { value: V; bytes: number }>();
  #bytes = 0;
  #created = 0;
  #evicted = 0;

  constructor(
    private readonly maxBytes: number,
    private readonly enabled = sharedColumnsAvailable(),
  ) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
      throw new RangeError("Shared registration budget must be a non-negative integer");
    }
  }

  /** Whether posted values carry shared columns (and so cost Workers no copy). */
  get shared(): boolean {
    return this.enabled;
  }

  /** The value to post for key; `build` runs only on a miss. */
  get(key: K, build: () => V): V {
    if (!this.enabled) {
      return build();
    }
    const hit = this.#entries.get(key);
    if (hit) {
      this.#entries.delete(key);
      this.#entries.set(key, hit);
      return hit.value;
    }
    const value = shareColumns(build());
    const bytes = sharedBytes(value);
    this.#created++;
    this.#entries.set(key, { value, bytes });
    this.#bytes += bytes;
    for (const [oldest, entry] of this.#entries) {
      if (this.#bytes <= this.maxBytes || oldest === key) {
        break;
      }
      this.#entries.delete(oldest);
      this.#bytes -= entry.bytes;
      this.#evicted++;
    }
    return value;
  }

  evidence(): { entries: number; bytes: number; created: number; evicted: number; shared: boolean } {
    return {
      entries: this.#entries.size,
      bytes: this.#bytes,
      created: this.#created,
      evicted: this.#evicted,
      shared: this.enabled,
    };
  }
}

function sharedBytes(value: unknown, depth = 4): number {
  if (value === null || typeof value !== "object" || depth < 0) {
    return 0;
  }
  if (ArrayBuffer.isView(value)) {
    return value.byteLength;
  }
  let bytes = 0;
  for (const child of Object.values(value)) {
    bytes += sharedBytes(child, depth - 1);
  }
  return bytes;
}
