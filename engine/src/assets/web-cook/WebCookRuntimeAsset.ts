import type {
  GeometryProductProviderV1,
  GeometryProductRevisionSourceV1
} from "../geometry-product/GeometryProductV1.js";
import {
  WebCookClient,
  type WebCookClientEvidence,
  type WebCookClientOptions,
  type WebCookSceneCatalogSnapshot
} from "./WebCookClient.js";
import {
  openGlbRangeSource,
  type GlbRangeReadableSource
} from "../../loaders/gltf/streaming/GlbRangeSource.js";
import { SharedRead } from "../SharedRead.js";

/**
 * Runtime-side handle for a Web GLB CookSession.
 *
 * The handle owns only the Worker transport and CPU Product provider. GPU
 * admission, residency and Scene publication remain explicit renderer-owner
 * operations, so disposing this handle can never destroy a GPU resource.
 */
export class WebCookRuntimeAsset implements GeometryProductProviderV1 {
  readonly #client: WebCookClient;
  readonly #url: string;
  readonly #sourceOptions: WebCookClientOptions["source"];
  #ownedObjectUrl: string | undefined;
  #imageSource: GlbRangeReadableSource | undefined;
  #imageSourcePending: Promise<GlbRangeReadableSource> | undefined;
  readonly #lifetime = new AbortController();
  readonly #imageReads = new Map<
    number,
    SharedRead<{ readonly bytes: ArrayBuffer; readonly mimeType?: string }>
  >();
  readonly #imageHashes = new Map<number, Uint8Array>();
  #imageBlocksPending: Promise<ReadonlyMap<string, Uint8Array> | undefined> | undefined;
  /** Set by `cancel`/`dispose`; the only thing that invalidates image reads. */
  #released = false;

  private constructor(
    url: string,
    client: WebCookClient,
    sourceOptions: WebCookClientOptions["source"],
    ownedObjectUrl?: string
  ) {
    this.#url = url;
    this.#client = client;
    this.#sourceOptions = sourceOptions;
    this.#ownedObjectUrl = ownedObjectUrl;
  }

  static open(source: string | Blob, options: WebCookClientOptions): WebCookRuntimeAsset {
    let url: string;
    let ownedObjectUrl: string | undefined;
    if (typeof source === "string") {
      if (source.length === 0) throw new TypeError("Web Cook asset URL must be a non-empty string");
      url = source;
    } else if (typeof Blob !== "undefined" && source instanceof Blob) {
      if (typeof URL.createObjectURL !== "function")
        throw new Error("Web Cook Blob source requires URL.createObjectURL");
      ownedObjectUrl = URL.createObjectURL(source);
      url = ownedObjectUrl;
    } else {
      throw new TypeError("Web Cook asset source must be a URL, Blob or File");
    }
    const client = new WebCookClient(options);
    try {
      client.open(url);
      return new WebCookRuntimeAsset(url, client, options.source, ownedObjectUrl);
    } catch (error) {
      client.dispose();
      if (ownedObjectUrl) URL.revokeObjectURL(ownedObjectUrl);
      throw error;
    }
  }

  get url(): string {
    return this.#url;
  }
  get state(): WebCookClientEvidence["state"] {
    return this.#client.state;
  }
  get catalog(): WebCookSceneCatalogSnapshot | undefined {
    return this.#client.catalog;
  }

  /**
   * Reads one catalog-declared authored image without retaining its bytes.
   *
   * Authored images are usually packed contiguously, so the first request plans
   * a single span covering every bufferView-backed image and later requests are
   * served from that block instead of issuing one HTTP range each.
   *
   * Image bytes are read from this handle's own GLB range source, not from the
   * CookSession: the cook finishing must not make textures unreadable. A
   * revision replacement maps its materials after the producer has already
   * handed the revision over, so keying availability on the session state would
   * fail a perfectly healthy replacement. The real prerequisites are the
   * catalog (it declares which images exist) and this handle still owning a
   * readable source, which `dispose`/`cancel` revoke through `#released`.
   */
  async readImageSource(
    imageIndex: number,
    signal?: AbortSignal
  ): Promise<{ readonly bytes: ArrayBuffer; readonly mimeType?: string }> {
    if (signal?.aborted) throw signal.reason;
    let task = this.#imageReads.get(imageIndex);
    if (!task || task.cancelled) {
      if (this.#imageReads.size >= 8 && !this.#imageReads.has(imageIndex))
        throw new RangeError("Authored image read queue capacity exceeded");
      task = new SharedRead(
        async (taskSignal) => {
          const value = await this.#readImage(
            imageIndex,
            AbortSignal.any([taskSignal, this.#lifetime.signal])
          );
          const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", value.bytes));
          const previous = this.#imageHashes.get(imageIndex);
          if (previous && !hash.every((byte, i) => byte === previous[i]))
            throw new Error("Authored image source changed within a fixed model version");
          this.#imageHashes.set(imageIndex, hash);
          return value;
        },
        () => {
          if (this.#imageReads.get(imageIndex) === task) this.#imageReads.delete(imageIndex);
        }
      );
      this.#imageReads.set(imageIndex, task);
    }
    const value = await task.read(signal);
    if (this.#released) throw new Error("Web Cook image source has been released");
    return Object.freeze({ ...value, bytes: value.bytes.slice(0) });
  }

  async #readImage(
    imageIndex: number,
    signal?: AbortSignal
  ): Promise<{ readonly bytes: ArrayBuffer; readonly mimeType?: string }> {
    if (this.#released) throw new Error("Web Cook image source has been released");
    const image = this.#client.catalog?.images.find((value) => value.imageIndex === imageIndex);
    if (!image) throw new RangeError(`Web Cook image ${imageIndex} is not declared by the catalog`);
    if (image.bufferView !== undefined) {
      const block = await this.#imageBlocks(signal);
      const view = image.bufferView;
      const key = `${view.bufferIndex}:${view.byteOffset}:${view.byteLength}`;
      const cached = block?.get(key);
      if (cached !== undefined)
        return Object.freeze({
          bytes: toArrayBuffer(cached),
          ...(image.mimeType === undefined ? {} : { mimeType: image.mimeType })
        });
      const source = await this.readSourceMetadata();
      const bytes = await source.readBufferRange(view.bufferIndex, view.byteOffset, view.byteLength, signal);
      return Object.freeze({ bytes, ...(image.mimeType === undefined ? {} : { mimeType: image.mimeType }) });
    }
    if (!image.uri) throw new Error(`Web Cook image ${imageIndex} has no readable URI`);
    if (signal?.aborted)
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException("The operation was aborted", "AbortError");
    const fetchImpl = this.#sourceOptions?.fetch ?? globalThis.fetch.bind(globalThis);
    const response = await fetchImpl(image.uri, { ...(this.#sourceOptions?.init ?? {}), signal });
    if (!response.ok)
      throw new Error(`Web Cook image ${imageIndex} fetch failed with HTTP ${response.status}`);
    const maxBytes = this.#sourceOptions?.wholeSourceFallbackBytes ?? 64 * 1024 * 1024;
    const bytes = await readBoundedImageBody(response, maxBytes, signal);
    return Object.freeze({ bytes, ...(image.mimeType === undefined ? {} : { mimeType: image.mimeType }) });
  }

  #imageBlocks(signal?: AbortSignal): Promise<ReadonlyMap<string, Uint8Array> | undefined> {
    void signal;
    this.#imageBlocksPending ??= this.#prefetchImageBlocks(this.#lifetime.signal).catch((error) => {
      this.#imageBlocksPending = undefined;
      throw error;
    });
    return this.#imageBlocksPending;
  }

  async #prefetchImageBlocks(signal?: AbortSignal): Promise<ReadonlyMap<string, Uint8Array> | undefined> {
    const images = this.#client.catalog?.images.filter((image) => image.bufferView !== undefined) ?? [];
    if (images.length < 2) return undefined;
    const options = this.#sourceOptions;
    const maxBlockBytes = options?.imagePrefetchMaxBytes ?? 8 * 1024 * 1024;
    const maxGapBytes = options?.imagePrefetchMaxGapBytes ?? 256 * 1024;
    const first = images[0]!.bufferView!;
    const bufferIndex = first.bufferIndex;
    if (images.some((image) => image.bufferView!.bufferIndex !== bufferIndex)) return undefined;
    const spans = images
      .map((image) => image.bufferView!)
      .sort((left, right) => left.byteOffset - right.byteOffset);
    const start = spans[0]!.byteOffset;
    const end = spans.at(-1)!.byteOffset + spans.at(-1)!.byteLength;
    if (end - start > maxBlockBytes) return undefined;
    // A large gap means the images are interleaved with geometry; a single span
    // would pull unrelated bytes, so fall back to per-image ranges.
    let previousEnd = start;
    for (const span of spans) {
      if (span.byteOffset - previousEnd > maxGapBytes) return undefined;
      previousEnd = Math.max(previousEnd, span.byteOffset + span.byteLength);
    }
    {
      const source = await this.readSourceMetadata();
      const bytes = new Uint8Array(await source.readBufferRange(bufferIndex, start, end - start, signal));
      const blocks = new Map<string, Uint8Array>();
      for (const span of spans) {
        const key = `${span.bufferIndex}:${span.byteOffset}:${span.byteLength}`;
        blocks.set(key, bytes.subarray(span.byteOffset - start, span.byteOffset - start + span.byteLength));
      }
      return blocks;
    }
  }

  /** @internal Borrowed only while this content source remains alive. */
  readSourceMetadata(): Promise<GlbRangeReadableSource> {
    if (this.#released) return Promise.reject(new Error("Web Cook source has been released"));
    this.#imageSourcePending ??= openGlbRangeSource(this.#url, {
      ...this.#sourceOptions,
      init: { ...this.#sourceOptions?.init, signal: this.#lifetime.signal }
    })
      .then((source) => {
        if (
          this.#released ||
          (source.sourceIdentity.kind === "strong-http-validator" &&
            this.catalog &&
            !source.sourceIdentity.hash.every((byte, i) => byte === this.catalog!.sourceIdentityHash[i]))
        ) {
          source.release();
          throw new Error("Web Cook source validator changed or content was released");
        }
        this.#imageSource = source;
        return source;
      })
      .catch((error) => {
        this.#imageSourcePending = undefined;
        throw error;
      });
    return this.#imageSourcePending;
  }

  /** @internal Artifacts have moved to their content owner; retire only the task. */
  finishCookSession(): Promise<Readonly<Record<string, number>>> {
    return this.#client.disposeAsync();
  }

  revisions(signal?: AbortSignal): AsyncIterable<GeometryProductRevisionSourceV1> {
    return this.#client.revisions(signal);
  }

  requestPages(productId: Uint8Array, revision: number, pageIds: Uint32Array, priority = 0): void {
    this.#client.requestPages(productId, revision, pageIds, priority);
  }

  setSourcePriority(assetKey: string, score: number, cameraHintRevision: number): void {
    this.#client.setSourcePriority(assetKey, score, cameraHintRevision);
  }

  cancel(reason = "asset-cancelled"): void {
    this.#released = true;
    try {
      this.#client.cancel(reason);
    } finally {
      this.#releaseImageSource();
      this.#revokeObjectUrl();
    }
  }
  dispose(): void {
    this.#released = true;
    try {
      this.#client.dispose();
    } finally {
      this.#releaseImageSource();
      this.#revokeObjectUrl();
    }
  }
  /** After cook settlement, awaits artifact cleanup before terminating the Worker.
   * Rejects on cleanup failure/timeout; CPU resources are released in all cases. */
  async disposeAsync(): Promise<Readonly<Record<string, number>>> {
    this.#released = true;
    try {
      return await this.#client.disposeAsync();
    } finally {
      this.#releaseImageSource();
      this.#revokeObjectUrl();
    }
  }
  evidence(): WebCookClientEvidence {
    return this.#client.evidence();
  }

  #revokeObjectUrl(): void {
    if (this.#ownedObjectUrl !== undefined) {
      URL.revokeObjectURL(this.#ownedObjectUrl);
      this.#ownedObjectUrl = undefined;
    }
  }
  #releaseImageSource(): void {
    this.#lifetime.abort(new Error("Web Cook content source released"));
    this.#imageSource?.release();
    this.#imageSource = undefined;
    this.#imageBlocksPending = undefined;
    this.#imageSourcePending = undefined;
    this.#imageReads.clear();
    this.#imageHashes.clear();
  }
}

/** Copies a view out of a prefetched block so callers own an independent buffer. */
function toArrayBuffer(view: Uint8Array): ArrayBuffer {
  return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
}

async function readBoundedImageBody(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal
): Promise<ArrayBuffer> {
  const advertised = Number(response.headers.get("content-length"));
  if (advertised > maxBytes) {
    await response.body?.cancel();
    throw new RangeError("Authored image exceeds the source byte budget");
  }
  if (!response.body) return new ArrayBuffer(0);
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let total = 0;
  const abort = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      if (signal?.aborted) throw signal.reason;
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new RangeError("Authored image exceeds the source byte budget");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel(error);
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }
  if (signal?.aborted) throw signal.reason;
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes.buffer;
}
