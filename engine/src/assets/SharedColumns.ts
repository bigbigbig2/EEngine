/** Immutable typed columns in SharedArrayBuffer-backed views (review 10.20).
 *
 * Posting a shared view shares its memory instead of copying it. Product
 * metadata that every geometry Worker needs (query/control indices, hierarchy,
 * page and group directories) is created once in the metadata Worker as shared
 * views; re-registering a Product with another decode Worker then costs a small
 * object clone, not a copy of its columns, and no Worker holds a private copy.
 *
 * Only for data that is never written after creation. Consumers that reject
 * shared memory (WebCrypto, TextDecoder) must copy first, e.g. with slice().
 */

type View = ArrayBufferView & { readonly length?: number };

/** Shared memory is available only in a cross-origin isolated context. */
export function sharedColumnsAvailable(): boolean {
  return (
    (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true &&
    typeof SharedArrayBuffer === "function"
  );
}

export function isSharedView(view: ArrayBufferView): boolean {
  return typeof SharedArrayBuffer === "function" && view.buffer instanceof SharedArrayBuffer;
}

/** A shared copy of exactly the view's bytes, with the same element type. */
export function shareView<T extends ArrayBufferView>(view: T): T {
  if (isSharedView(view)) {
    return view;
  }
  const buffer = new SharedArrayBuffer(view.byteLength);
  if (view instanceof DataView) {
    new Uint8Array(buffer).set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
    return new DataView(buffer) as unknown as T;
  }
  const constructor = view.constructor as new (buffer: ArrayBufferLike, offset: number, length: number) => T;
  const copy = new constructor(buffer, 0, (view as View).length!);
  (copy as unknown as { set(source: ArrayLike<number> | ArrayLike<bigint>): void }).set(
    view as unknown as ArrayLike<number>,
  );
  return copy;
}

const plain = (value: object): boolean => {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/**
 * Returns value with every typed column of its plain objects and arrays
 * replaced by a shared copy. Other values are returned unchanged; frozen
 * objects stay frozen. Depth-bounded: metadata records are shallow.
 */
export function shareColumns<T>(value: T, depth = 4): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (ArrayBuffer.isView(value)) {
    return shareView(value);
  }
  if (depth <= 0) {
    return value;
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => shareColumns(item, depth - 1));
    return (Object.isFrozen(value) ? Object.freeze(items) : items) as T;
  }
  if (!plain(value)) {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    result[key] = shareColumns(child, depth - 1);
  }
  return (Object.isFrozen(value) ? Object.freeze(result) : result) as T;
}

/** Bytes of the typed columns directly on value that are not shared memory. */
export function privateColumnBytes(value: object): number {
  let bytes = 0;
  for (const part of Object.values(value)) {
    if (ArrayBuffer.isView(part) && !isSharedView(part)) {
      bytes += part.byteLength;
    }
  }
  return bytes;
}
