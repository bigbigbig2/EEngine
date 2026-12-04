import {
  meshSdfBrickRangePagesV1,
  type GeometryMeshSdfSourceV1,
} from "../../assets/geometry-product/GeometryMeshSdfSourceV1.js";
import {
  MESH_SDF_ASSET_FLAGS,
  MESH_SDF_BRICKS_PER_PAGE_V1,
  MESH_SDF_BRICK_BYTES_V1,
  meshSdfMipBrixelMetresV1,
} from "../../assets/MeshSdfFormatV1.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { GeometryQueryGeometryLease, VirtualGeometryResidency } from "../../gpu/VirtualGeometryResidency.js";
import type { GiSceneQueryDistance } from "./GiSceneQuery.js";

/** World SDF asset directory entry (G1 §3.1 "合成"): one row per (lease, local asset),
 * sorted by the same (product, generation, reference) key `gi_query_asset` already uses,
 * so the compose kernel's binary search mirrors it exactly without touching the shared
 * `GiSceneIndex`/`gi_assets` table or its byte layout (kept independent on purpose: that
 * table is also read by the exact/empty-skip trace kernel and is out of scope here).
 * Each row carries BOTH mip 0 (fine) and mip 2 (coarse) index/page offsets into one shared
 * index/page buffer pair; a mip with no usable SDF (masked/blend-excluded, or over the
 * admitted byte budget) stores `GI_WORLD_SDF_NO_INDEX` in both its words. */
export const GI_WORLD_SDF_ASSET_ENTRY_WORDS = 8;
export const GI_WORLD_SDF_NO_INDEX = 0xffffffff;

export interface GiWorldSdfAssetDirectory {
  /** Sorted rows, `GI_WORLD_SDF_ASSET_ENTRY_WORDS` u32 each: key.xyz (product, generation,
   * reference), pad, mip0 (indexWords, pageWords), mip2 (indexWords, pageWords). */
  readonly directory: GPUBuffer;
  readonly index: GPUBuffer;
  readonly pages: GPUBuffer;
  readonly rows: number;
  readonly mip0FallbackRows: number;
  readonly bytes: number;
  destroy(): void;
}

/** Builds the World SDF asset directory for the leases a GiSceneLease generation retains
 * (G1 step 2; read-only reuse of `giAssetDistanceMip`/`MeshSdfFormatV1` — never modifies
 * the asset SDF format or the cooker). Deformable instances are excluded at compose time
 * per candidate (`dynamic_revision != 0`, anchor A8), not here: this directory is keyed by
 * asset, not by instance, and the same asset may be referenced by both rigid and deformed
 * instances. */
export async function giBuildWorldSdfAssetDirectory(device: GPUDevice,
  products: readonly { product: VirtualGeometryResidency; lease: GeometryQueryGeometryLease }[], maximumBytes: number,
  signal?: AbortSignal, accounting?: ResourceAccounting): Promise<GiWorldSdfAssetDirectory> {
  type MipRef = { readonly indexWord: number; readonly source: GeometryMeshSdfSourceV1; readonly firstPage: number } | null;
  const indices: Uint32Array<ArrayBuffer>[] = [];
  // Deduplicate shared 64 KiB pages per GeometryMeshSdfSourceV1 (within one OEGPACK,
  // adjacent assets and mip0/mip2 share boundary pages; uploading each required page once
  // in ascending page-ID order preserves contiguity for every asset's [firstPage..lastPage]
  // range while saving ~5-8 MiB on Sponza).
  const sourcePages = new Map<GeometryMeshSdfSourceV1, Set<number>>();
  let indexBytes = 0;
  let pageBytes = 0;
  const openedResults = await Promise.all(
    products.map(async ({ product, lease }) => {
      signal?.throwIfAborted();
      const source = await product.openMeshSdf(signal);
      return source !== null ? { source, lease } : null;
    })
  );
  signal?.throwIfAborted();
  const opened: { source: GeometryMeshSdfSourceV1; lease: GeometryQueryGeometryLease }[] = [];
  for (const item of openedResults) {
    if (item !== null) {
      opened.push(item);
      if (!sourcePages.has(item.source)) sourcePages.set(item.source, new Set());
    }
  }
  const take = (source: GeometryMeshSdfSourceV1, local: number, mip: 0 | 2): MipRef => {
    const remaining = maximumBytes - indexBytes - pageBytes;
    if (remaining <= 0) {
      return null;
    }
    const built = giAssetDistanceMip(source, local, mip, maximumBytes);
    if (built === null) {
      return null;
    }
    const owned = sourcePages.get(source)!;
    let addedPageBytes = 0;
    for (const page of built.pages) {
      if (!owned.has(page)) {
        addedPageBytes += source.section.pages[page]!.decodedBytes;
      }
    }
    if (built.index.byteLength + addedPageBytes > remaining) {
      return null;
    }
    const indexWord = indexBytes / 4;
    indices.push(built.index);
    indexBytes += built.index.byteLength;
    for (const page of built.pages) {
      if (!owned.has(page)) {
        owned.add(page);
        pageBytes += source.section.pages[page]!.decodedBytes;
      }
    }
    return { indexWord, source, firstPage: built.pages[0]! };
  };
  // Budget mip 2 (coarse) first across all assets so coarse coverage never starves, then
  // let mip 0 (fine) consume the remaining budget up to maximumBytes.
  const staged: { key: readonly [number, number, number]; source: GeometryMeshSdfSourceV1; local: number; mip2: MipRef }[] = [];
  for (const { source, lease } of opened) {
    for (const [local, demand] of lease.cut.assets.entries()) {
      if (!demand.active || demand.domain !== null) {
        continue;
      }
      staged.push({
        key: [lease.productTableSlot, lease.productGeneration, lease.assetReferenceBegin + local],
        source, local, mip2: take(source, local, 2),
      });
    }
  }
  const stagedFull: { key: readonly [number, number, number]; mip0: MipRef; mip2: MipRef }[] = [];
  let mip0FallbackRows = 0;
  for (const entry of staged) {
    const mip0 = take(entry.source, entry.local, 0);
    if (mip0 === null && entry.mip2 !== null) {
      mip0FallbackRows++;
    }
    stagedFull.push({ key: entry.key, mip0, mip2: entry.mip2 });
  }
  // Lay out each source's deduplicated pages in ascending page-ID order so every asset's
  // [firstPage..lastPage] range remains contiguous in the shared pages buffer.
  const pageWordOffsets = new Map<GeometryMeshSdfSourceV1, Map<number, number>>();
  const pageUploads: { source: GeometryMeshSdfSourceV1; page: number; byteOffset: number }[] = [];
  let pageCursor = 0;
  for (const [source, pageSet] of sourcePages.entries()) {
    const sorted = Array.from(pageSet).sort((a, b) => a - b);
    const offsets = new Map<number, number>();
    for (const page of sorted) {
      offsets.set(page, pageCursor / 4);
      pageUploads.push({ source, page, byteOffset: pageCursor });
      pageCursor += source.section.pages[page]!.decodedBytes;
    }
    pageWordOffsets.set(source, offsets);
  }
  const resolveRef = (ref: MipRef): readonly [number, number] =>
    ref === null ? [GI_WORLD_SDF_NO_INDEX, GI_WORLD_SDF_NO_INDEX]
      : [ref.indexWord, pageWordOffsets.get(ref.source)!.get(ref.firstPage)!];
  const rows = stagedFull.map((entry) => ({
    key: entry.key, mip0: resolveRef(entry.mip0), mip2: resolveRef(entry.mip2),
  }));
  rows.sort((left, right) => left.key[0]! - right.key[0]! || left.key[1]! - right.key[1]! || left.key[2]! - right.key[2]!);
  const directoryWords = new Uint32Array(Math.max(1, rows.length) * GI_WORLD_SDF_ASSET_ENTRY_WORDS);
  for (const [at, row] of rows.entries()) {
    directoryWords.set([...row.key, 0, ...row.mip0, ...row.mip2], at * GI_WORLD_SDF_ASSET_ENTRY_WORDS);
  }
  const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
  const directory = device.createBuffer({ label: "GI world SDF asset directory", size: Math.max(16, directoryWords.byteLength), usage });
  const index = device.createBuffer({ label: "GI world SDF asset index", size: Math.max(16, indexBytes), usage });
  const pages = device.createBuffer({ label: "GI world SDF asset pages", size: Math.max(16, pageBytes), usage });
  const handles: ResourceHandle[] = [];
  if (accounting !== undefined) {
    handles.push(
      accounting.created({ kind: "buffer", category: "resident", owner: "GI/world SDF", label: directory.label, bytes: directory.size }, directory),
      accounting.created({ kind: "buffer", category: "resident", owner: "GI/world SDF", label: index.label, bytes: index.size }, index),
      accounting.created({ kind: "buffer", category: "resident", owner: "GI/world SDF", label: pages.label, bytes: pages.size }, pages),
    );
  }
  let destroyed = false;
  const release = () => {
    if (destroyed) return;
    destroyed = true;
    directory.destroy();
    index.destroy();
    pages.destroy();
    for (const handle of handles) accounting?.destroyed(handle);
    handles.length = 0;
  };
  try {
    device.queue.writeBuffer(directory, 0, directoryWords);
    if (indexBytes > 0) {
      const mergedIndex = new Uint32Array(indexBytes / 4);
      let wordOffset = 0;
      for (const values of indices) {
        mergedIndex.set(values, wordOffset);
        wordOffset += values.length;
      }
      device.queue.writeBuffer(index, 0, mergedIndex);
    }
    const maxConcurrency = Math.min(16, Math.max(1, pageUploads.length));
    let nextUpload = 0;
    const workers = Array.from({ length: maxConcurrency }, async () => {
      while (true) {
        const idx = nextUpload++;
        if (idx >= pageUploads.length) return;
        signal?.throwIfAborted();
        const upload = pageUploads[idx]!;
        const payload = await upload.source.readPage(upload.page, signal);
        signal?.throwIfAborted();
        if (destroyed) return;
        device.queue.writeBuffer(pages, upload.byteOffset, payload.slice());
      }
    });
    await Promise.all(workers);
    return { directory, index, pages, rows: rows.length, mip0FallbackRows, bytes: directory.size + index.size + pages.size,
      destroy: release };
  } catch (error) {
    release();
    throw error;
  }
}

export function giAssetDistanceMip(
  source: GeometryMeshSdfSourceV1,
  assetIndex: number,
  mip: number,
  maximumBytes: number
) {
  const { section } = source;
  const asset = section.assets[assetIndex];
  const count = asset?.brickCount[mip];
  const first = asset?.firstBrick[mip];
  const dimensions = asset?.gridBricks[mip];
  if (asset === undefined || dimensions === undefined || count === undefined || first === undefined) {
    throw new RangeError("GI distance mip is outside the Product");
  }
  if ((asset.flags & (MESH_SDF_ASSET_FLAGS.maskExcluded | MESH_SDF_ASSET_FLAGS.maskCoverage |
    MESH_SDF_ASSET_FLAGS.blendExcluded)) !== 0 || count === 0) {
    return null;
  }
  const volume = dimensions[0]! * dimensions[1]! * dimensions[2]!;
  const pages = meshSdfBrickRangePagesV1(first, count);
  const firstPage = pages[0]!;
  const pageBytes = pages.reduce((total, page) => total + section.pages[page]!.decodedBytes, 0);
  const indexBytes = 32 + count * 8;
  if (volume > 0xffffffff || pageBytes + indexBytes > maximumBytes) {
    return null;
  }
  const index = new Uint32Array(indexBytes / 4);
  new Float32Array(index.buffer).set([...asset.origin, meshSdfMipBrixelMetresV1(asset.brixelSize, mip)]);
  index.set([...dimensions, count], 4);
  for (let local = 0; local < count; local++) {
    const brick = first + local;
    const coord = brick * 3;
    index[8 + local * 2] = (section.brickCoords[coord + 2]! * dimensions[1]! +
      section.brickCoords[coord + 1]!) * dimensions[0]! + section.brickCoords[coord]!;
    index[9 + local * 2] = (brick - firstPage * MESH_SDF_BRICKS_PER_PAGE_V1) * MESH_SDF_BRICK_BYTES_V1;
  }
  return { index, pages, pageBytes };
}

export async function giBuildSceneDistance(device: GPUDevice,
  products: readonly { product: VirtualGeometryResidency; lease: GeometryQueryGeometryLease }[], maximumBytes: number,
  signal?: AbortSignal): Promise<GiSceneQueryDistance & { readonly bytes: number; destroy(): void }> {
  const offsets = new Map<GeometryQueryGeometryLease, Map<number, readonly [number, number]>>();
  const indices: Uint32Array<ArrayBuffer>[] = [];
  const pagePlans: { source: GeometryMeshSdfSourceV1; pages: readonly number[]; at: number }[] = [];
  let indexBytes = 0;
  let pageBytes = 0;
  const bindingLimit = device.limits.maxStorageBufferBindingSize;
  for (const { product, lease } of products) {
    signal?.throwIfAborted();
    const source = await product.openMeshSdf(signal);
    if (source === null) {
      continue;
    }
    const assetOffsets = new Map<number, readonly [number, number]>();
    for (const [asset, demand] of lease.cut.assets.entries()) {
      if (!demand.active || demand.domain !== null) {
        continue;
      }
      const mip = giAssetDistanceMip(source, asset, 2, maximumBytes - indexBytes - pageBytes);
      if (mip === null || indexBytes + mip.index.byteLength > bindingLimit || pageBytes + mip.pageBytes > bindingLimit) {
        continue;
      }
      assetOffsets.set(asset, [indexBytes / 4, pageBytes / 4]);
      indices.push(mip.index);
      pagePlans.push({ source, pages: mip.pages, at: pageBytes });
      indexBytes += mip.index.byteLength;
      pageBytes += mip.pageBytes;
    }
    offsets.set(lease, assetOffsets);
  }
  const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
  const index = device.createBuffer({ label: "GI asset distance index", size: Math.max(16, indexBytes), usage });
  const pages = device.createBuffer({ label: "GI asset distance pages", size: Math.max(16, pageBytes), usage });
  try {
    let at = 0;
    for (const values of indices) {
      device.queue.writeBuffer(index, at, values);
      at += values.byteLength;
    }
    for (const plan of pagePlans) {
      let at = plan.at;
      for (const page of plan.pages) {
        signal?.throwIfAborted();
        const payload = await plan.source.readPage(page, signal);
        device.queue.writeBuffer(pages, at, payload.slice());
        at += payload.byteLength;
      }
    }
    return { index, pages, offsets, bytes: index.size + pages.size, destroy() { index.destroy(); pages.destroy(); } };
  } catch (error) {
    index.destroy();
    pages.destroy();
    throw error;
  }
}
