import { imageTextureHash, checkedImageHash, checkedImageU64 } from "./ImageTextureProduct.js";
import { HttpRangeReadablePackV5 } from "./OegPackV5.js";
import { productBytes } from "./MaterialProduct.js";

export interface ReleaseBlobLocation {
  readonly id: string;
  readonly bytes: number;
  readonly uri: string;
  readonly offset: string;
  readonly objectBytes: string;
  readonly kind: string;
  readonly kinds: readonly string[];
  readonly decodedBytes: number;
}
export interface ReleaseRoot {
  readonly schema: "eengine-asset-release-v1";
  readonly profile: "exact-soa4-query4-image5-scene1";
  readonly releaseId: string;
  readonly scene: string;
  readonly locatorPages: Readonly<
    Record<string, { readonly uri: string; readonly id: string; readonly bytes: number }>
  >;
  readonly blobCount: number;
  readonly qualityEvaluated: boolean;
}

/** CPU range/source owner, no GPU ownership. Bounded locator cache and four
 * independent in-flight metadata/blob reads. Closing cancels every waiter/IO. */
export class AssetRelease {
  readonly #abort = new AbortController();
  readonly #pages = new Map<string, { bytes: number; records: ReadonlyMap<string, ReleaseBlobLocation> }>();
  readonly #pending = new Map<string, Promise<ReadonlyMap<string, ReleaseBlobLocation>>>();
  #metadataBytes = 0;
  #active = 0;
  #encodedBytes = 0;
  #peakEncodedBytes = 0;
  #waiters = new Set<() => void>();
  #reads = 0;
  #fetchedBytes = 0;
  private constructor(
    readonly url: string,
    readonly root: ReleaseRoot
  ) {}

  static async open(url: string, signal?: AbortSignal): Promise<AssetRelease> {
    const target = new URL(url, globalThis.location?.href).href;
    const response = await fetch(target, { signal });
    const bytes = await boundedResponse(response, 128 * 1024);
    const root = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as ReleaseRoot;
    if (
      root.schema !== "eengine-asset-release-v1" ||
      root.profile !== "exact-soa4-query4-image5-scene1" ||
      !Number.isInteger(root.blobCount) ||
      root.blobCount < 1 ||
      root.blobCount > 1_000_000 ||
      typeof root.qualityEvaluated !== "boolean" ||
      Object.keys(root.locatorPages).length > 256
    )
      throw new Error("Unsupported release root/profile/capacity");
    const { releaseId, ...content } = root;
    checkedImageHash(releaseId);
    checkedImageHash(root.scene);
    if ((await imageTextureHash(productBytes(content))) !== releaseId)
      throw new Error("Release root content hash mismatch");
    for (const [prefix, page] of Object.entries(root.locatorPages)) {
      checkedImageHash(page.id);
      if (
        !/^[0-9a-f]{2}$/.test(prefix) ||
        !Number.isSafeInteger(page.bytes) ||
        page.bytes < 1 ||
        page.bytes > 512 * 1024
      )
        throw new Error("Invalid locator page extent");
      relativeUri(page.uri);
    }
    const release = new AssetRelease(target, root);
    if (signal) {
      signal.throwIfAborted();
      signal.addEventListener("abort", () => release.close(signal.reason), { once: true });
    }
    return release;
  }

  async #io<T>(
    work: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    bytes = 512 * 1024
  ): Promise<T> {
    const bounded = AbortSignal.any([
      this.#abort.signal,
      AbortSignal.timeout(30000),
      ...(signal ? [signal] : [])
    ]);
    while (this.#active >= 4 || this.#encodedBytes + bytes > 64 * 1024 ** 2) {
      bounded.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          cleanup();
          resolve();
        };
        const abort = () => {
          cleanup();
          reject(bounded.reason);
        };
        const cleanup = () => {
          this.#waiters.delete(wake);
          bounded.removeEventListener("abort", abort);
        };
        this.#waiters.add(wake);
        bounded.addEventListener("abort", abort, { once: true });
      });
    }
    bounded.throwIfAborted();
    this.#active++;
    this.#encodedBytes += bytes;
    this.#peakEncodedBytes = Math.max(this.#peakEncodedBytes, this.#encodedBytes);
    try {
      return await work(bounded);
    } finally {
      this.#active--;
      this.#encodedBytes -= bytes;
      for (const wake of [...this.#waiters]) wake();
    }
  }

  async location(id: string, signal?: AbortSignal): Promise<ReleaseBlobLocation> {
    checkedImageHash(id);
    this.#abort.signal.throwIfAborted();
    signal?.throwIfAborted();
    const prefix = id.slice(0, 2);
    let page = this.#pages.get(prefix)?.records;
    if (!page) {
      const entry = this.root.locatorPages[prefix];
      if (!entry) throw new Error("Missing release blob prefix");
      let pending = this.#pending.get(prefix);
      if (!pending) {
        pending = this.#io(async (bounded) => {
          const response = await fetch(new URL(relativeUri(entry.uri), this.url), { signal: bounded });
          const bytes = await boundedResponse(response, entry.bytes, entry.bytes);
          this.#reads++;
          this.#fetchedBytes += bytes.length;
          if ((await imageTextureHash(bytes)) !== entry.id)
            throw new Error("Release locator page hash mismatch");
          const rows = JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(bytes)
          ) as ReleaseBlobLocation[];
          if (!Array.isArray(rows) || rows.length > 4096)
            throw new Error("Release locator page capacity exceeded");
          const records = new Map<string, ReleaseBlobLocation>();
          for (const row of rows) {
            checkedImageHash(row.id);
            relativeUri(row.uri);
            if (
              !row.id.startsWith(prefix) ||
              records.has(row.id) ||
              !Number.isSafeInteger(row.bytes) ||
              row.bytes < 1 ||
              row.bytes > 64 * 1024 ** 2 ||
              !Number.isSafeInteger(row.decodedBytes) ||
              row.decodedBytes < 0 ||
              checkedImageU64(row.offset) + BigInt(row.bytes) > checkedImageU64(row.objectBytes)
            )
              throw new Error("Invalid or duplicate release blob locator");
            records.set(row.id, Object.freeze({ ...row, uri: new URL(row.uri, this.url).href }));
          }
          while (this.#pages.size && this.#metadataBytes + bytes.length * 4 > 8 * 1024 ** 2) {
            const key = this.#pages.keys().next().value!;
            this.#metadataBytes -= this.#pages.get(key)!.bytes;
            this.#pages.delete(key);
          }
          this.#metadataBytes += bytes.length * 4;
          this.#pages.set(prefix, { bytes: bytes.length * 4, records });
          return records;
        }).finally(() => this.#pending.delete(prefix));
        this.#pending.set(prefix, pending);
      }
      page = await waitFor(pending, AbortSignal.any([this.#abort.signal, ...(signal ? [signal] : [])]));
    }
    signal?.throwIfAborted();
    this.#abort.signal.throwIfAborted();
    const location = page.get(id);
    if (!location) throw new Error("Release dependency blob is missing");
    return location;
  }

  async read(id: string, maxBytes = 8 * 1024 ** 2, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    const location = await this.location(id, signal);
    if (location.bytes > maxBytes) throw new RangeError("Product exceeds consumer read budget");
    return this.#io(
      async (bounded) => {
        const bytes = new Uint8Array(
          await new HttpRangeReadablePackV5(location.uri).read(
            BigInt(location.offset),
            location.bytes,
            bounded
          )
        );
        this.#reads++;
        this.#fetchedBytes += bytes.length;
        if ((await imageTextureHash(bytes)) !== id) throw new Error("Release blob hash mismatch");
        return bytes;
      },
      signal,
      location.bytes
    );
  }
  async json<T>(id: string, maxBytes?: number, signal?: AbortSignal): Promise<T> {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(await this.read(id, maxBytes, signal))
    ) as T;
  }
  evidence() {
    return {
      reads: this.#reads,
      fetchedBytes: this.#fetchedBytes,
      locatorRetainedBytes: this.#metadataBytes,
      inFlight: this.#active,
      inFlightEncodedBytes: this.#encodedBytes,
      peakEncodedBytes: this.#peakEncodedBytes
    };
  }
  close(reason = new Error("Asset release source closed")): void {
    this.#abort.abort(reason);
    this.#pages.clear();
    this.#metadataBytes = 0;
  }
}

function waitFor<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    void pending.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      }
    );
  });
}

function relativeUri(uri: string): string {
  if (
    typeof uri !== "string" ||
    !uri ||
    uri.length > 2048 ||
    /[\\?#\u0000-\u001f]|^[a-z][a-z\d+.-]*:|^\//i.test(uri) ||
    uri.split("/").some((segment) => segment === ".." || decodeURIComponent(segment) === "..")
  )
    throw new Error("Release locator must remain a relative immutable object");
  return uri;
}
async function boundedResponse(response: Response, limit: number, exact?: number): Promise<Uint8Array> {
  if (
    response.status !== 200 ||
    (response.headers.get("content-encoding") ?? "identity") !== "identity" ||
    !response.body
  ) {
    await response.body?.cancel();
    throw new Error("Release metadata status/encoding mismatch");
  }
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > limit) throw new RangeError("Release metadata exceeds capacity");
      chunks.push(part.value);
    }
    if (exact !== undefined && size !== exact) throw new Error("Release metadata length mismatch");
    const output = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.length;
    }
    return output;
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}
