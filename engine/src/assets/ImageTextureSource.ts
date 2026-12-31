import { bindImagePayloads, locateImageItem, type ImagePayloadLocation } from "./ImageTexturePayload.js";
import { copyImagePayloadBinding } from "./ImageTexturePayload.js";
import type { ImageTextureDirectory } from "./ImageTextureProduct.js";
import { ImageTexturePages, imagePageSource, type ImagePagePlan } from "./ImageTexturePages.js";
import { cookedAssetPreparation, type CookedAssetPreparation } from "./codec/CookedAssetPreparation.js";
import type { ImageTextureLease } from "./codec/ImageTexturePreparation.js";
import { imagePlaneConstant, imageTextureHash, writeImageTextureDirectory } from "./ImageTextureProduct.js";
import type { ImageTextureImportTask } from "./codec/ImageTextureImport.js";
import type { AssetAccessObserver } from "./AssetRelease.js";
import type { ImagePageDelivery } from "./codec/CookedAssetPreparation.js";
import type { AssetRangeRead } from "./AssetRangeScheduler.js";

/** Device-independent immutable ordinary/VT source. Owns one session in the existing
 * CPU preparation owner, never a GPU object or a second Worker pool. close retires
 * outstanding work and exclusive ready images; re-open to establish a new lifetime.
 * Directory bytes/hash and complete source domains are checked before registration. */
export class ImageTextureSource {
  readonly #views = new Map<string, ImageTextureSource>();
  #localOwner: ImageTextureSource | undefined;
  #hasLocalPayloads = false;
  #closeOwner: ImageTextureSource | undefined;
  readonly directory: ImageTextureDirectory;
  readonly pages: ImageTexturePages;
  readonly #session: string;
  readonly #deliveryOrder: Uint32Array;
  #closed = false;
  #observeAccess: AssetAccessObserver | undefined;

  private constructor(
    readonly identity: string,
    readonly url: string,
    directory: ImageTextureDirectory,
    private readonly preparation: CookedAssetPreparation,
    locations?: ReadonlyMap<string, ImagePayloadLocation>
  ) {
    if (locations) bindImagePayloads(directory, locations);
    this.pages = new ImageTexturePages(directory);
    this.directory = this.pages.directory;
    this.#deliveryOrder = new Uint32Array(directory.items.length);
    const locationsByOrder = directory.items.map((item) => {
      const location = locateImageItem(this.directory, item);
      return { id: item.id, uri: location.uri, offset: BigInt(location.offset ?? 0) };
    }).sort((a, b) => a.uri.localeCompare(b.uri) ||
      (a.offset < b.offset ? -1 : a.offset > b.offset ? 1 : a.id - b.id));
    locationsByOrder.forEach((item, rank) => { this.#deliveryOrder[item.id] = rank; });
    this.#session = this.preparation.openSession();
    try {
      this.preparation.registerImageSource(this.#session, this.directory,
        this.pages.indexBytes + this.#deliveryOrder.byteLength);
    } catch (error) {
      this.preparation.closeSession(this.#session);
      throw error;
    }
  }

  static async open(
    url: string,
    identity: string,
    byteLength: number,
    signal?: AbortSignal,
    preparation = cookedAssetPreparation()
  ): Promise<ImageTextureSource> {
    const directory = await preparation.readImageDirectory(url, identity, byteLength, signal);
    return new ImageTextureSource(identity, new URL(url).href, directory, preparation);
  }

  /** Validated immutable directory from an authenticated Release blob. */
  static fromDirectory(
    identity: string,
    url: string,
    directory: ImageTextureDirectory,
    locations: ReadonlyMap<string, ImagePayloadLocation>,
    preparation = cookedAssetPreparation()
  ): ImageTextureSource {
    return new ImageTextureSource(identity, url, directory, preparation, locations);
  }

  /** Optional cold-read observation inherited by sampler/address views. */
  observeAccess(observer: AssetAccessObserver): void {
    this.#observeAccess = observer;
    this.preparation.observeSession(this.#session, observer);
    for (const source of this.#views.values()) source.observeAccess(observer);
  }

  setRangeReader(read: AssetRangeRead): void {
    this.preparation.setRangeReader(this.#session, read);
    for (const view of this.#views.values()) view.setRangeReader(read);
  }

  /** Address affects VT border reconstruction, never interior payload identity. */
  withAddress(
    addressU: "clamp-to-edge" | "repeat" | "mirror-repeat",
    addressV: "clamp-to-edge" | "repeat" | "mirror-repeat"
  ): ImageTextureSource {
    if (this.#closed) throw new Error("Image source closed");
    if (this.directory.planes.every((plane) => plane.addressU === addressU && plane.addressV === addressV))
      return this;
    if (
      this.directory.planes.some(
        (plane) =>
          plane.mode === "virtual" &&
          !imagePlaneConstant(plane) &&
          (plane.addressU !== addressU || plane.addressV !== addressV)
      )
    ) {
      throw new Error("Virtual super-tile address mode cannot change after offline gutter baking");
    }
    const key = `${addressU}/${addressV}`;
    let source = this.#views.get(key);
    if (!source) {
      const directory = {
        ...this.directory,
        planes: this.directory.planes.map((plane) => ({ ...plane, addressU, addressV }))
      };
      copyImagePayloadBinding(this.directory, directory);
      source = new ImageTextureSource(
        this.identity + (directory.planes.some((plane) => plane.mode === "virtual") ? `/${key}` : ""),
        this.url,
        directory,
        this.preparation
      );
      const read = this.preparation.rangeReader(this.#session);
      if (read) source.setRangeReader(read);
      if (this.#hasLocalPayloads || this.#localOwner) source.#localOwner = this.#localOwner ?? this;
      if (this.#observeAccess) source.observeAccess(this.#observeAccess);
      this.#views.set(key, source);
    }
    return source;
  }

  static async importWeb(
    input: Omit<ImageTextureImportTask, "version" | "session" | "task">,
    signal?: AbortSignal,
    preparation = cookedAssetPreparation()
  ): Promise<{ source: ImageTextureSource; decodeMs: number }> {
    const session = preparation.openSession();
    try {
      const result = await preparation.importImage(session, input, signal);
      try {
        signal?.throwIfAborted();
        const identity = await imageTextureHash(writeImageTextureDirectory(result.directory));
        signal?.throwIfAborted();
        const source = new ImageTextureSource(
          identity,
          "https://local.invalid/image-import/",
          result.directory,
          preparation
        );
        try {
          preparation.registerLocalImagePayloads(source.#session, source.directory, result.payloads);
          source.#hasLocalPayloads = true;
        } catch (error) {
          source.close();
          throw error;
        }
        const view = source.withAddress(input.addressU, input.addressV);
        if (view !== source) view.#closeOwner = source;
        return { source: view, decodeMs: result.decodeMs };
      } finally {
        result.release();
      }
    } finally {
      preparation.closeSession(session);
    }
  }

  /** Pack three authenticated exact-r channel sources into one lossless resident exact-rgba
   * source (RGB from the three channels, A=255) preserving every mip tile byte-for-byte. */
  static async packExactRgb(
    channels: readonly [ImageTextureSource, ImageTextureSource, ImageTextureSource],
    signal?: AbortSignal,
    preparation = cookedAssetPreparation()
  ): Promise<ImageTextureSource> {
    const [rSrc, gSrc, bSrc] = channels;
    const dirs = [rSrc.directory, gSrc.directory, bSrc.directory] as const;
    const baseDir = dirs[0];
    const planeIndices = dirs.map((dir) =>
      dir.planes.findIndex((plane) => plane.semantic === "exact-r" && plane.target === "r8" && plane.mode === "resident")
    );
    if (planeIndices.some((idx) => idx < 0)) {
      throw new Error("Exact RGB packing requires resident exact-r planes on all three channels");
    }
    for (let k = 1; k < 3; k++) {
      const dir = dirs[k]!;
      if (
        dir.width !== baseDir.width ||
        dir.height !== baseDir.height ||
        dir.mipCount !== baseDir.mipCount ||
        dir.quality !== baseDir.quality
      ) {
        throw new Error("Exact RGB channel dimensions or mip counts disagree");
      }
    }
    const channelItems = dirs.map((dir, k) =>
      dir.items
        .filter((item) => item.plane === planeIndices[k])
        .sort((a, b) => a.mip - b.mip || a.y - b.y || a.x - b.x)
    );
    const itemCount = channelItems[0]!.length;
    if (channelItems[1]!.length !== itemCount || channelItems[2]!.length !== itemCount) {
      throw new Error("Exact RGB channel tile counts disagree");
    }
    const payloads = new Map<string, ArrayBuffer>();
    const packedItems: import("./ImageTextureProduct.js").ImageTextureItem[] = [];
    for (let i = 0; i < itemCount; i++) {
      signal?.throwIfAborted();
      const rItem = channelItems[0]![i]!;
      const gItem = channelItems[1]![i]!;
      const bItem = channelItems[2]![i]!;
      if (
        gItem.mip !== rItem.mip ||
        bItem.mip !== rItem.mip ||
        gItem.x !== rItem.x ||
        bItem.x !== rItem.x ||
        gItem.y !== rItem.y ||
        bItem.y !== rItem.y ||
        gItem.width !== rItem.width ||
        bItem.width !== rItem.width ||
        gItem.height !== rItem.height ||
        bItem.height !== rItem.height
      ) {
        throw new Error("Exact RGB channel tile grids disagree");
      }
      const [rLeases, gLeases, bLeases] = await Promise.all([
        rSrc.read([rItem.id], signal, 0),
        gSrc.read([gItem.id], signal, 0),
        bSrc.read([bItem.id], signal, 0)
      ]);
      const rLease = rLeases[0];
      const gLease = gLeases[0];
      const bLease = bLeases[0];
      try {
        if (
          !rLease ||
          !gLease ||
          !bLease ||
          rLease.result.representation !== "exact-bytes" ||
          gLease.result.representation !== "exact-bytes" ||
          bLease.result.representation !== "exact-bytes"
        ) {
          throw new Error("Exact RGB channel read did not return exact-bytes");
        }
        const pixelCount = rItem.width * rItem.height;
        const rBytes = new Uint8Array(rLease.result.bytes);
        const gBytes = new Uint8Array(gLease.result.bytes);
        const bBytes = new Uint8Array(bLease.result.bytes);
        if (rBytes.length !== pixelCount || gBytes.length !== pixelCount || bBytes.length !== pixelCount) {
          throw new Error("Exact RGB tile byte length mismatch");
        }
        const rgba = new Uint8Array(pixelCount * 4);
        for (let p = 0, o = 0; p < pixelCount; p++, o += 4) {
          rgba[o] = rBytes[p]!;
          rgba[o + 1] = gBytes[p]!;
          rgba[o + 2] = bBytes[p]!;
          rgba[o + 3] = 255;
        }
        const sha256 = await imageTextureHash(rgba);
        payloads.set(sha256, rgba.buffer);
        packedItems.push({
          id: i,
          plane: 0,
          mip: rItem.mip,
          x: rItem.x,
          y: rItem.y,
          width: rItem.width,
          height: rItem.height,
          kind: "exact",
          codec: "raw",
          bytes: rgba.byteLength,
          decodedBytes: rgba.byteLength,
          sha256
        });
      } finally {
        for (const lease of rLeases) lease.close();
        for (const lease of gLeases) lease.close();
        for (const lease of bLeases) lease.close();
      }
    }
    const rPlane = baseDir.planes[planeIndices[0]!]!;
    const encoder = new TextEncoder();
    const sourceRevision = await imageTextureHash(
      encoder.encode(`${rSrc.identity}:${gSrc.identity}:${bSrc.identity}`)
    );
    const recipe = await imageTextureHash(encoder.encode("exact-rgba-pack-v1"));
    const directory: ImageTextureDirectory = {
      schemaVersion: 6,
      sourceRevision,
      recipe,
      width: baseDir.width,
      height: baseDir.height,
      mipCount: baseDir.mipCount,
      quality: baseDir.quality,
      logicalSemantic: "exact-rgba",
      planes: [
        {
          semantic: "exact-rgba",
          mode: "resident",
          mips: "provided",
          target: "rgba8",
          addressU: rPlane.addressU,
          addressV: rPlane.addressV,
          alphaScales: [],
          constants: [null, null, null, null]
        }
      ],
      items: packedItems
    };
    signal?.throwIfAborted();
    const identity = await imageTextureHash(writeImageTextureDirectory(directory));
    signal?.throwIfAborted();
    const source = new ImageTextureSource(
      identity,
      "https://local.invalid/exact-rgba/",
      directory,
      preparation
    );
    try {
      preparation.registerLocalImagePayloads(source.#session, source.directory, payloads);
      source.#hasLocalPayloads = true;
    } catch (error) {
      source.close();
      throw error;
    }
    return source;
  }

  read(
    items: readonly number[],
    signal?: AbortSignal,
    priority: 0 | 1 | 2 = 1
  ): Promise<readonly ImageTextureLease[]> {
    if (this.#closed) {
      return Promise.reject(new Error("Image texture source is closed"));
    }
    if (this.#localOwner) return this.#localOwner.read(items, signal, priority);
    return this.preparation.readImageItems(this.#session, this.directory, items, this.url, signal, priority);
  }

  /** Stable physical locality within a source; urgency is decided by residency. */
  deliveryOrder(item: number): number {
    if (!Number.isSafeInteger(item) || item < 0 || item >= this.#deliveryOrder.length)
      throw new RangeError("Image delivery item is outside its source");
    return this.#deliveryOrder[item]!;
  }

  /** Independent immutable BC receipts. The sink owns each delivered lease,
   * including while sibling pages are loading or fail. Rejection means batch
   * admission/cancellation failed; per-page failures are reported to the sink. */
  async readPages(items: readonly number[], delivery: ImagePageDelivery,
    signal?: AbortSignal, priority: 0 | 1 | 2 = 1): Promise<void> {
    if (this.#closed) throw new Error("Image texture source is closed");
    if (this.#localOwner) return this.#localOwner.readPages(items, delivery, signal, priority);
    await this.preparation.readImageItems(this.#session, this.directory, items, this.url,
      signal, priority, undefined, delivery);
  }

  readPage(
    page: ImagePagePlan,
    signal?: AbortSignal,
    priority: 0 | 1 | 2 = 1
  ): Promise<readonly ImageTextureLease[]> {
    if (imagePageSource(page) !== this.directory) {
      throw new Error("Image page belongs to another immutable source lifetime");
    }
    if (this.#closed) return Promise.reject(new Error("Image texture source is closed"));
    if (!this.#observeAccess || this.#localOwner) return this.read(page.owners, signal, priority);
    return this.preparation.readImageItems(
      this.#session,
      this.directory,
      page.owners,
      this.url,
      signal,
      priority,
      {
        mip: page.mip,
        plane: page.plane,
        pageX: page.x,
        pageY: page.y
      }
    );
  }

  close(): void {
    if (!this.#closed) {
      this.#closed = true;
      for (const view of this.#views.values()) view.close();
      this.#views.clear();
      this.preparation.closeSession(this.#session);
      this.#closeOwner?.close();
    }
  }

  evidence() {
    return this.preparation.evidence();
  }
}
