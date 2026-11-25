import type { GeometryPageReadPurpose } from "./GeometryProductV1.js";
import { descriptorFromOegPack } from "./OegPackDescriptor.js";
export { descriptorFromOegPack } from "./OegPackDescriptor.js";
import { cookedAssetPreparation } from "../codec/CookedAssetPreparation.js";
import type { OegPackV7DecodedPage as OegPackDecodedPageV5, OegPackV7 } from "../OegPackV7.js";
import { meshSdfSourceFromPackV1, type GeometryMeshSdfSourceV1 } from "./GeometryMeshSdfSourceV1.js";
import {
  markPageIntegrityPreverifiedV1,
  type GeometryProductDescriptorV1,
  type GeometryProductProviderV1,
  type GeometryProductRevisionSourceV1,
  type GeometryPageProductV1
} from "./GeometryProductV1.js";

export interface OegPackPreparedReader {
  readPages(
    pageIds: ArrayLike<number>,
    signal?: AbortSignal,
    priority?: 0 | 1 | 2,
    purpose?: GeometryPageReadPurpose
  ): Promise<readonly GeometryPageProductV1[]>;
  release(): void;
}

export interface OegPackPreparation {
  open(): OegPackPreparedReader;
  release(): void;
}

export class OegPackProductProvider implements GeometryProductProviderV1 {
  readonly #packPromise: Promise<OegPackV7>;
  #released = false;

  constructor(
    pack: OegPackV7 | Promise<OegPackV7>,
    readonly preparation?: OegPackPreparation
  ) {
    this.#packPromise = Promise.resolve(pack);
  }

  async *revisions(signal?: AbortSignal): AsyncIterable<GeometryProductRevisionSourceV1> {
    throwIfAborted(signal);
    if (this.#released) return;
    const pack = await this.#packPromise;
    throwIfAborted(signal);
    if (this.#released) return;
    const descriptor = descriptorFromOegPack(pack);
    await cookedAssetPreparation().prepareGeometryDescriptor(descriptor, signal);
    throwIfAborted(signal);
    if (this.#released) return;
    yield new OegPackProductRevisionSource(pack, descriptor, this.preparation?.open());
  }

  release(): void {
    this.#released = true;
    this.preparation?.release();
  }
}

export class OegPackProductRevisionSource implements GeometryProductRevisionSourceV1 {
  #released = false;
  constructor(
    readonly pack: OegPackV7,
    readonly descriptor: GeometryProductDescriptorV1,
    readonly prepared?: OegPackPreparedReader
  ) {}
  #toPageProduct(pageId: number, page: OegPackDecodedPageV5): GeometryPageProductV1 {
    const recordOffset = pageId * 32;
    const expectedHash = this.descriptor.pageRecords.slice(recordOffset, recordOffset + 16);
    const decoded = page.bytes;
    if (decoded.byteLength !== this.pack.pages[pageId]!.decodedBytes)
      throw new Error("OEGPACK adapter returned a non-256 KiB page");
    // The pack's public decoded view must not alias a published Product page.
    const bytes = decoded.slice().buffer;
    return markPageIntegrityPreverifiedV1(
      Object.freeze({
        productId: this.descriptor.productId.slice(),
        revision: this.descriptor.revision,
        pageId,
        integrity: page.integrity,
        decodedHash128: expectedHash,
        decodedPageHash128:
          page.decodedPageHash128 === undefined
            ? undefined
            : fromHexBytes(page.decodedPageHash128.slice(0, 32), 16),
        bytes,
        queryBytes: page.queryBytes?.slice(0)
      })
    );
  }
  async readPage(
    pageId: number,
    signal?: AbortSignal,
    priority: 0 | 1 | 2 = 0,
    purpose: GeometryPageReadPurpose = "query"
  ): Promise<GeometryPageProductV1> {
    throwIfAborted(signal);
    if (this.#released) throw new Error("OEGPACK Product revision has been released");
    const recordOffset = pageId * 32;
    if (!Number.isInteger(pageId) || pageId < 0 || recordOffset + 32 > this.descriptor.pageRecords.byteLength)
      throw new RangeError("Geometry Product pageId is out of range");
    if (this.prepared) return (await this.prepared.readPages([pageId], signal, priority, purpose))[0]!;
    const page = await this.pack.readPage(pageId, signal, purpose);
    throwIfAborted(signal);
    return this.#toPageProduct(pageId, page);
  }
  async readPages(
    pageIds: ArrayLike<number>,
    signal?: AbortSignal,
    priority: 0 | 1 | 2 = 0,
    purpose: GeometryPageReadPurpose = "query"
  ): Promise<readonly GeometryPageProductV1[]> {
    throwIfAborted(signal);
    if (this.#released) throw new Error("OEGPACK Product revision has been released");
    for (let i = 0; i < pageIds.length; i++) {
      const pageId = pageIds[i]!;
      const recordOffset = pageId * 32;
      if (
        !Number.isInteger(pageId) ||
        pageId < 0 ||
        recordOffset + 32 > this.descriptor.pageRecords.byteLength
      )
        throw new RangeError("Geometry Product pageId is out of range");
    }
    if (this.prepared) return this.prepared.readPages(pageIds, signal, priority, purpose);
    if (this.pack.readPages) {
      const decodedPages = await this.pack.readPages(pageIds, signal, purpose);
      throwIfAborted(signal);
      return Object.freeze(decodedPages.map((page, index) => this.#toPageProduct(pageIds[index]!, page)));
    }
    const results: GeometryPageProductV1[] = [];
    for (let i = 0; i < pageIds.length; i++) {
      results.push(await this.readPage(pageIds[i]!, signal, priority, purpose));
    }
    return Object.freeze(results);
  }
  async openMeshSdf(signal?: AbortSignal): Promise<GeometryMeshSdfSourceV1 | null> {
    throwIfAborted(signal);
    if (this.#released) throw new Error("OEGPACK Product revision has been released");
    return meshSdfSourceFromPackV1(this.pack);
  }
  release(): void {
    this.#released = true;
    this.prepared?.release();
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted)
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException("The operation was aborted", "AbortError");
}
function fromHex(value: string): Uint8Array {
  return fromHexBytes(value, 32);
}
function fromHexBytes(value: string, byteLength: number): Uint8Array {
  if (!new RegExp(`^[0-9a-f]{${byteLength * 2}}$`, "u").test(value))
    throw new Error(`expected ${byteLength}-byte lowercase hex`);
  return Uint8Array.from({ length: byteLength }, (_, index) =>
    Number.parseInt(value.slice(index * 2, index * 2 + 2), 16)
  );
}
