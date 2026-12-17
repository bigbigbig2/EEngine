import { locateImageItem, type LocatedImageItem } from "../ImageTexturePayload.js";
import { decodeGeometryZstd, geometryZstdMemoryBytes } from "./GeometryZstd.js";
import type { ImageTextureDirectory, ImageTextureItem, ImageTexturePlane } from "../ImageTextureProduct.js";
import { imageTextureHash, validateImageTextureDirectory } from "../ImageTextureProduct.js";
import { validateImageAvif } from "./ImageTextureAvif.js";
import { assertAssetWorkerResult } from "./AssetWorkerPool.js";
const validatedDirectories = new WeakSet<ImageTextureDirectory>();

export interface ImageTextureTask {
  readonly version: 7;
  readonly kind: "image-item";
  readonly session: string;
  readonly epoch: number;
  readonly task: number;
  readonly sourceRevision: string;
  readonly recipe: string;
  readonly baseUrl: string;
  /** Bounded per-item records avoid transferring the complete product directory. */
  readonly item: LocatedImageItem;
  readonly plane: ImageTexturePlane;
  /** Exclusive admitted encoded input. Fetch is owned by CPU preparation,
   * independent of decode Worker admission; never a second replay cache. */
  readonly input?: ArrayBuffer;
}

export type ImageTextureResult = Omit<ImageTextureTask, "baseUrl" | "item" | "plane" | "kind"> & {
  readonly itemId: number;
  readonly decoderMemoryBytes: number;
} & (
    | { readonly ok: false; readonly message: string }
    | {
        readonly ok: true;
        readonly representation: "decoded-image";
        readonly image: ImageBitmap;
        readonly encodedBytes: number;
        readonly ioMs: number;
        readonly busyMs: number;
      }
    | {
        readonly ok: true;
        readonly representation: "exact-bytes";
        readonly bytes: ArrayBuffer;
        readonly encodedBytes: number;
        readonly ioMs: number;
        readonly busyMs: number;
      }
  );

const liveLeases = new WeakSet<ImageTextureLease>();
const importedResults = new WeakSet<object>();
export type ImageTextureLeaseDirectory = Pick<
  ImageTextureDirectory,
  "planes" | "mipCount" | "recipe" | "sourceRevision"
>;
const directoryOrigins = new WeakMap<ImageTextureLeaseDirectory, ImageTextureDirectory>();

/** Only the shared preparation owner registers its frozen snapshot. The original
 * immutable directory identity is used for O(1) page/source matching, not JSON
 * serialization or source-texel walks during command recording. */
export function registerImageDirectorySnapshot(
  snapshot: ImageTextureDirectory,
  source: ImageTextureDirectory
): void {
  if (!Object.isFrozen(snapshot)) {
    throw new Error("Image receipt snapshot must be immutable");
  }
  directoryOrigins.set(snapshot, source);
}

export function imageLeaseSource(lease: ImageTextureLease): ImageTextureDirectory {
  assertImageTextureLease(lease);
  const source = directoryOrigins.get(lease.directory);
  if (!source) {
    throw new Error("Image receipt directory was not registered by its preparation owner");
  }
  return source;
}

/** Unique consumer handles share immutable CPU backing; closed handles cannot record again. */
export class ImageTextureLease {
  private readonly backing: { refs: number; retired: boolean; release(): void };
  private constructor(
    readonly directory: ImageTextureLeaseDirectory,
    readonly item: ImageTextureItem,
    readonly result: Extract<ImageTextureResult, { ok: true }>,
    releaseCredit: () => void,
    backing?: { refs: number; retired: boolean; release(): void }
  ) {
    this.backing = backing ?? {
      refs: 1,
      retired: false,
      release: () => {
        try {
          if (result.representation === "decoded-image") {
            result.image.close();
          } else {
            structuredClone(result.bytes, { transfer: [result.bytes] });
          }
        } finally {
          releaseCredit();
        }
      }
    };
    liveLeases.add(this);
  }

  /** Shared immutable decoded owner; each consumer still has a unique lease.
   * Only the last reference closes the bitmap/bytes and returns its credit. */
  retain(): ImageTextureLease {
    assertImageTextureLease(this);
    this.backing.refs++;
    return new ImageTextureLease(this.directory, this.item, this.result, () => {}, this.backing);
  }

  get live(): boolean {
    return liveLeases.has(this) && !this.backing.retired;
  }

  /** Source retirement invalidates all retained consumer references at once. */
  retire(): void {
    if (!this.backing.retired) {
      this.backing.retired = true;
      this.backing.release();
    }
    liveLeases.delete(this);
  }

  static import(
    directory: ImageTextureLeaseDirectory,
    item: ImageTextureItem,
    result: Extract<ImageTextureResult, { ok: true }>,
    releaseCredit: () => void
  ): ImageTextureLease {
    assertAssetWorkerResult(result);
    if (importedResults.has(result)) {
      throw new Error("Image receipt has already been consumed");
    }
    importedResults.add(result);
    Object.freeze(item);
    Object.freeze(result);
    return new ImageTextureLease(directory, item, result, releaseCredit);
  }

  close(): void {
    if (!liveLeases.delete(this)) {
      return;
    }
    if (--this.backing.refs === 0 && !this.backing.retired) {
      this.backing.retired = true;
      this.backing.release();
    }
  }
}

export function assertImageTextureLease(lease: ImageTextureLease): void {
  if (!liveLeases.has(lease) || !lease.live) {
    throw new Error("Image texture ready lease was released or forged");
  }
}

export function closeImageTextureResult(result: ImageTextureResult): void {
  if (result.ok && result.representation === "decoded-image") {
    result.image.close();
  }
}

export function imageTaskPeak(item: ImageTextureItem): number {
  if (item.kind === "bc-page" || item.kind === "exact" || item.kind === "ntc-guided-bc" || item.kind === "oprc-procedural-bc") {
    return item.bytes * 2 + item.decodedBytes * 2;
  }
  // Encoded fetch + Blob ownership, decoder/backing + VideoFrame/Bitmap overlap + ready.
  return item.bytes * 2 + item.decodedBytes * 4;
}

/** Called only by the existing pool owner; validates before issuing a Worker task. */
export function imageTextureTask(
  directory: ImageTextureDirectory,
  itemId: number,
  baseUrl: string,
  session: string,
  task: number
): ImageTextureTask {
  if (!validatedDirectories.has(directory) || !Object.isFrozen(directory)) {
    validateImageTextureDirectory(directory);
    if (Object.isFrozen(directory)) {
      validatedDirectories.add(directory);
    }
  }
  const item = directory.items[itemId];
  if (!item) {
    throw new RangeError("Image item is outside its product");
  }
  return {
    version: 7,
    kind: "image-item",
    session,
    epoch: 1,
    task,
    sourceRevision: directory.sourceRevision,
    recipe: directory.recipe,
    baseUrl,
    item: locateImageItem(directory, item),
    plane: structuredClone(directory.planes[item.plane]!)
  };
}

export async function prepareImageTextureTask(task: ImageTextureTask): Promise<ImageTextureResult> {
  const header = {
    version: task.version,
    session: task.session,
    epoch: task.epoch,
    task: task.task,
    sourceRevision: task.sourceRevision,
    recipe: task.recipe,
    itemId: task.item.id,
    decoderMemoryBytes: 0 as const
  };
  let image: ImageBitmap | undefined;
  try {
    if (task.version !== 7) {
      throw new Error("Unsupported image preparation protocol");
    }
    const started = performance.now();
    const item = task.item;
    if (!task.input || task.input.byteLength !== item.bytes)
      throw new Error("Image decode requires complete admitted encoded input");
    const encoded = new Uint8Array(task.input);
    if ((await imageTextureHash(encoded)) !== item.sha256) {
      throw new Error("Image item length/SHA256 mismatch");
    }
    const ioMs = performance.now() - started;
    const busy = performance.now();
    if (item.kind === "exact" || item.kind === "bc-page" || item.kind === "ntc-guided-bc" || item.kind === "oprc-procedural-bc") {
      const decoded = item.codec === "zstd" ? await decodeGeometryZstd(encoded, item.decodedBytes) : encoded;
      if (decoded.length !== item.decodedBytes) {
        throw new Error(
          item.kind === "bc-page"
            ? "BC page decoded length mismatch"
            : item.kind === "ntc-guided-bc"
              ? "MicroNTC guided-BC page decoded length mismatch"
              : item.kind === "oprc-procedural-bc"
                ? "OPRC procedural-BC page decoded length mismatch"
                : "Exact plane decoded length mismatch"
        );
      }
      const bytes =
        decoded.byteOffset === 0 && decoded.byteLength === decoded.buffer.byteLength
          ? (decoded.buffer as ArrayBuffer)
          : decoded.slice().buffer;
      return {
        ...header,
        decoderMemoryBytes: item.codec === "zstd" ? geometryZstdMemoryBytes() : 0,
        ok: true,
        representation: "exact-bytes",
        bytes,
        encodedBytes: item.bytes,
        ioMs,
        busyMs: performance.now() - busy
      };
    }
    if (item.codec === "avif") validateImageAvif(encoded, item, task.plane.semantic);
    const mime = item.codec === "avif" ? "image/avif" : "image/png";
    const blob = new Blob([encoded], { type: mime });
    // Decode the encoded image directly. Chromium exposes identity-matrix AVIF
    // as I444P10 VideoFrames with matrix=null; converting those frames to a
    // bitmap applies a YUV matrix to RGB data, corrupting roughness and normals.
    // The Blob decoder retains the AVIF matrix and preserves numeric channels.
    image = await createImageBitmap(blob, {
      imageOrientation: "none",
      colorSpaceConversion: "none",
      premultiplyAlpha: "none"
    });
    if (image.width !== item.width || image.height !== item.height) {
      throw new Error("Decoded AVIF bitmap differs from admitted owner");
    }
    return {
      ...header,
      ok: true,
      representation: "decoded-image",
      image,
      encodedBytes: item.bytes,
      ioMs,
      busyMs: performance.now() - busy
    };
  } catch (error) {
    image?.close();
    return { ...header, ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}
