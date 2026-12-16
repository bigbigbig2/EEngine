/// <reference lib="webworker" />
// Range IO Worker: fetch + validate + drain one HTTP byte range off the UI
// thread and transfer the payload back. Optionally keeps exact ranges in an
// origin-private (OPFS) cache; see RangeIoTransport.ts for the contract.
//
// The response checks and their messages are the ones HttpRangeReadablePackV6
// applies on the calling thread; the caller rethrows them with its own type.
//
// A staged read keeps the payload here instead of transferring it back; decode
// Workers claim slices over their own MessagePorts (RangeIoStaging.ts).

import { RangeStageStore } from "../RangeIoStaging.js";

interface ReadMessage {
  readonly kind: "read";
  readonly id: number;
  readonly url: string;
  readonly init: RequestInit;
  readonly start: string;
  readonly bytes: number;
}
interface ConfigureMessage {
  readonly kind: "configure";
  readonly index: number;
  readonly cache: "none" | "opfs";
  readonly cacheBytes: number;
  readonly cacheMatch?: string;
}
interface StageMessage extends Omit<ReadMessage, "kind"> {
  readonly kind: "stage";
}
type Message =
  | ReadMessage
  | StageMessage
  | ConfigureMessage
  | { readonly kind: "cancel"; readonly id: number }
  | { readonly kind: "release"; readonly id: number }
  | { readonly kind: "connect"; readonly client: number; readonly port: MessagePort }
  | { readonly kind: "disconnect"; readonly client: number };

const scope = self as unknown as DedicatedWorkerGlobalScope;
const controllers = new Map<number, AbortController>();
let cache: RangeCache | null = null;
const staged = new RangeStageStore();

scope.onmessage = (event: MessageEvent<Message>) => {
  const message = event.data;
  if (message.kind === "configure") {
    cache =
      message.cache === "opfs" && typeof navigator.storage?.getDirectory === "function"
        ? new RangeCache(message.index, message.cacheBytes, message.cacheMatch)
        : null;
  } else if (message.kind === "cancel") {
    controllers.get(message.id)?.abort(new DOMException("Range read cancelled", "AbortError"));
  } else if (message.kind === "read") {
    void read(message);
  } else if (message.kind === "stage") {
    void stage(message);
  } else if (message.kind === "release") {
    controllers.get(message.id)?.abort(new DOMException("Staged range released", "AbortError"));
    staged.release(message.id);
  } else if (message.kind === "connect") {
    staged.connect(message.client, message.port);
  } else if (message.kind === "disconnect") {
    staged.disconnect(message.client);
  }
};

const MAX_PENDING_OPFS_WRITE_BYTES = 32 * 1024 * 1024;
const textEncoder = new TextEncoder();

async function fetchOrCached(message: ReadMessage | StageMessage, signal: AbortSignal): Promise<ArrayBuffer> {
  if (signal.aborted) {
    throw new DOMException("Range read cancelled", "AbortError");
  }
  const start = BigInt(message.start);
  const cached = cache?.accepts(message.url) ? await cache.get(message.url, start, message.bytes) : undefined;
  if (signal.aborted) {
    throw new DOMException("Range read cancelled", "AbortError");
  }
  const buffer = cached ?? (await fetchRange(message.url, message.init, start, message.bytes, signal));
  if (signal.aborted) {
    throw new DOMException("Range read cancelled", "AbortError");
  }
  if (!cached && cache?.accepts(message.url) && cache.canEnqueueWrite(buffer.byteLength)) {
    // Copy before returning so read()'s postMessage([buffer]) transfer never detaches the
    // background OPFS write payload, and keep OPFS persistence completely off the fetch critical path.
    const cacheCopy = new Uint8Array(buffer.slice(0));
    void cache.put(message.url, start, cacheCopy);
  }
  return buffer;
}

/** Fetch into the stage store; the UI thread gets a receipt without bytes. */
async function stage(message: StageMessage): Promise<void> {
  const controller = new AbortController();
  controllers.set(message.id, controller);
  staged.open(message.id);
  try {
    const buffer = await fetchOrCached(message, controller.signal);
    if (!staged.fulfil(message.id, buffer)) {
      throw new DOMException("Staged range released", "AbortError");
    }
    scope.postMessage({ kind: "staged", id: message.id, ok: true, bytes: buffer.byteLength });
  } catch (error) {
    const abort = controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError");
    const text = error instanceof Error ? error.message : String(error);
    staged.fail(message.id, text, abort);
    scope.postMessage({ kind: "staged", id: message.id, ok: false, abort, message: text });
  } finally {
    controllers.delete(message.id);
    cache?.reportSoon();
  }
}

async function read(message: ReadMessage): Promise<void> {
  const controller = new AbortController();
  controllers.set(message.id, controller);
  try {
    const buffer = await fetchOrCached(message, controller.signal);
    scope.postMessage({ kind: "read", id: message.id, ok: true, buffer }, [buffer]);
  } catch (error) {
    scope.postMessage({
      kind: "read",
      id: message.id,
      ok: false,
      abort: controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError"),
      message: error instanceof Error ? error.message : String(error)
    });
  } finally {
    controllers.delete(message.id);
    cache?.reportSoon();
  }
}

async function fetchRange(
  url: string,
  init: RequestInit,
  byteOffset: bigint,
  byteLength: number,
  signal: AbortSignal
): Promise<ArrayBuffer> {
  if (!Number.isInteger(byteLength) || byteLength <= 0) {
    throw new Error("HTTP range length must be positive");
  }
  const end = byteOffset + BigInt(byteLength) - 1n;
  const response = await fetch(url, {
    ...init,
    signal,
    headers: { Range: `bytes=${byteOffset}-${end}`, "Accept-Encoding": "identity" }
  });
  if (response.status !== 206) {
    await response.body?.cancel();
    throw new Error(`server did not honor byte range (${response.status})`);
  }
  const contentRange = response.headers.get("content-range");
  const expectedRange = `bytes ${byteOffset}-${end}/`;
  if (!contentRange?.startsWith(expectedRange) || !/^bytes \d+-\d+\/(?:\d+|\*)$/u.test(contentRange)) {
    await response.body?.cancel();
    throw new Error("HTTP Content-Range does not match the requested byte interval");
  }
  const encoding = response.headers.get("content-encoding");
  if (encoding && encoding !== "identity") {
    await response.body?.cancel();
    throw new Error(`oegpack range used forbidden Content-Encoding '${encoding}'`);
  }
  const declared = response.headers.get("content-length");
  if (declared !== null && Number(declared) !== byteLength) {
    await response.body?.cancel();
    throw new Error("HTTP range response length mismatch");
  }
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("HTTP range response has no body");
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
        throw new Error("HTTP range response exceeded its reserved byte domain");
      }
      bytes.set(chunk.value, size);
      size += chunk.value.byteLength;
    }
    if (size !== byteLength) {
      throw new Error("HTTP range response length mismatch");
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

/**
 * Exact-range cache in OPFS. One file per range, named by a 64-bit FNV-1a of
 * (url, start, bytes); the file starts with the UTF-8 key so a name collision
 * is a miss, never wrong bytes. Each IO Worker owns its own subdirectory and a
 * share of the byte budget, and the transport routes a key to one Worker, so
 * no two Workers write the same file. Least recently used files leave first.
 */
class RangeCache {
  readonly #budget: number;
  readonly #match: string | undefined;
  readonly #directory: Promise<FileSystemDirectoryHandle>;
  readonly #index = new Map<string, { bytes: number; used: number }>();
  readonly #inFlightWrites = new Set<string>();
  #bytes = 0;
  #pendingWriteBytes = 0;
  #isLoaded = false;
  #loaded: Promise<void>;
  #stats = { hits: 0, hitBytes: 0, writes: 0, bytes: 0, evictions: 0, errors: 0 };
  #reportTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(index: number, budget: number, match?: string) {
    this.#budget = budget;
    this.#match = match;
    this.#directory = navigator.storage
      .getDirectory()
      .then((root) => root.getDirectoryHandle("eengine-range-cache-v1", { create: true }))
      .then((root) => root.getDirectoryHandle(`w${index}`, { create: true }));
    this.#loaded = this.#load()
      .catch(() => {
        this.#stats.errors++;
      })
      .finally(() => {
        this.#isLoaded = true;
      });
  }

  accepts(url: string): boolean {
    return this.#match === undefined || url.includes(this.#match);
  }

  canEnqueueWrite(byteLength: number): boolean {
    return (
      this.#budget > 0 &&
      byteLength > 0 &&
      byteLength <= this.#budget &&
      this.#pendingWriteBytes + byteLength <= MAX_PENDING_OPFS_WRITE_BYTES
    );
  }

  async get(url: string, start: bigint, bytes: number): Promise<ArrayBuffer | undefined> {
    // Non-blocking cold path: never stall initial HTTP range fetches behind full OPFS directory scan.
    if (!this.#isLoaded) {
      return undefined;
    }
    const key = `${url}|${start}|${bytes}`;
    const name = cacheName(key, bytes);
    if (this.#inFlightWrites.has(name)) {
      return undefined;
    }
    const entry = this.#index.get(name);
    if (!entry) {
      return undefined;
    }
    try {
      const directory = await this.#directory;
      const file = await (await directory.getFileHandle(name)).getFile();
      const all = new Uint8Array(await file.arrayBuffer());
      const keyBytes = textEncoder.encode(key);
      const header = 4 + keyBytes.length;
      const view = new DataView(all.buffer);
      if (
        all.length !== header + bytes ||
        view.getUint32(0, true) !== keyBytes.length ||
        !keyBytes.every((value, at) => all[4 + at] === value)
      ) {
        return undefined;
      }
      entry.used = performance.now();
      this.#stats.hits++;
      this.#stats.hitBytes += bytes;
      return all.slice(header).buffer;
    } catch {
      this.#stats.errors++;
      this.#forget(name);
      return undefined;
    }
  }

  async put(url: string, start: bigint, payload: Uint8Array): Promise<void> {
    if (this.#budget === 0 || payload.length > this.#budget) {
      return;
    }
    const key = `${url}|${start}|${payload.length}`;
    const name = cacheName(key, payload.length);
    if (this.#inFlightWrites.has(name)) {
      return;
    }
    this.#inFlightWrites.add(name);
    this.#pendingWriteBytes += payload.byteLength;
    try {
      await this.#loaded;
      if (this.#index.has(name)) {
        return;
      }
      const directory = await this.#directory;
      const handle = await directory.getFileHandle(name, { create: true });
      const keyBytes = textEncoder.encode(key);
      const header = new Uint8Array(4 + keyBytes.length);
      new DataView(header.buffer).setUint32(0, keyBytes.length, true);
      header.set(keyBytes, 4);
      try {
        const access = await handle.createSyncAccessHandle();
        try {
          access.truncate(0);
          access.write(header, { at: 0 });
          access.write(payload, { at: header.length });
          access.flush();
        } finally {
          access.close();
        }
      } catch (writeError) {
        // Remove any partially written file so subsequent reads never observe truncated OPFS state.
        await directory.removeEntry(name).catch(() => {});
        throw writeError;
      }
      const total = header.length + payload.length;
      this.#index.set(name, { bytes: total, used: performance.now() });
      this.#bytes += total;
      this.#stats.writes++;
      await this.#evict(directory);
    } catch {
      this.#stats.errors++;
    } finally {
      this.#inFlightWrites.delete(name);
      this.#pendingWriteBytes = Math.max(0, this.#pendingWriteBytes - payload.byteLength);
      this.reportSoon();
    }
  }

  reportSoon(): void {
    if (this.#reportTimer !== undefined) {
      return;
    }
    this.#reportTimer = setTimeout(() => {
      this.#reportTimer = undefined;
      this.#stats.bytes = this.#bytes;
      scope.postMessage({ kind: "cache-stats", cache: { ...this.#stats } });
    }, 250);
  }

  async #load(): Promise<void> {
    const directory = await this.#directory;
    const entries: { name: string; bytes: number; used: number }[] = [];
    for await (const [name, handle] of directory as unknown as AsyncIterable<[string, FileSystemHandle]>) {
      if (handle.kind !== "file") {
        continue;
      }
      const file = await (handle as FileSystemFileHandle).getFile();
      entries.push({ name, bytes: file.size, used: file.lastModified - Date.now() });
    }
    entries.sort((a, b) => a.used - b.used);
    for (const entry of entries) {
      this.#index.set(entry.name, { bytes: entry.bytes, used: entry.used });
      this.#bytes += entry.bytes;
    }
    await this.#evict(directory);
  }

  async #evict(directory: FileSystemDirectoryHandle): Promise<void> {
    if (this.#bytes <= this.#budget) {
      return;
    }
    const order = [...this.#index.entries()].sort((a, b) => a[1].used - b[1].used);
    for (const [name] of order) {
      if (this.#bytes <= this.#budget * 0.9) {
        break;
      }
      this.#forget(name);
      this.#stats.evictions++;
      await directory.removeEntry(name).catch(() => {
        this.#stats.errors++;
      });
    }
  }

  #forget(name: string): void {
    const entry = this.#index.get(name);
    if (!entry) {
      return;
    }
    this.#index.delete(name);
    this.#bytes -= entry.bytes;
  }
}

function cacheName(key: string, bytes: number): string {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < key.length; index++) {
    hash ^= BigInt(key.charCodeAt(index));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return `${hash.toString(16).padStart(16, "0")}-${bytes}`;
}
