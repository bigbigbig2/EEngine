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
  markRetired?(): void;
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
  signal?: AbortSignal, accounting?: ResourceAccounting, coarseColdStart = false): Promise<GiWorldSdfAssetDirectory> {
  type CompactedMip = {
    readonly indexWord: number;
    readonly pageWord: number;
  };
  type BrickCopy = {
    readonly srcByteOffset: number;
    readonly dstByteOffset: number;
    readonly byteLength: number;
  };
  const indices: Uint32Array<ArrayBuffer>[] = [];
  // Compact only admitted asset-mip bricks (512 B each) contiguously into the GPU pages buffer
  // instead of uploading raw 64 KiB mixed-mip OEGPACK pages (eliminates ~5-6x page fragmentation
  // bloat where mip0/mip1/mip2 share 128-brick pages). Each referenced source page is still read
  // at most once and scattered into its admitted compacted brick ranges.
  const sourcePageCopies = new Map<GeometryMeshSdfSourceV1, Map<number, BrickCopy[]>>();
  const sourceMinBrixel = new Map<GeometryMeshSdfSourceV1, number>();
  const bindingLimit = device.limits.maxStorageBufferBindingSize;
  let indexBytes = 0;
  let brickBytes = 0;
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
      if (!sourcePageCopies.has(item.source)) {
        sourcePageCopies.set(item.source, new Map());
        let minH = Infinity;
        for (const asset of item.source.section.assets) {
          if (
            (asset.flags &
              (MESH_SDF_ASSET_FLAGS.maskExcluded |
                MESH_SDF_ASSET_FLAGS.blendExcluded)) === 0 &&
            (asset.brickCount[0]! > 0 || asset.brickCount[2]! > 0) &&
            asset.brixelSize > 0
          ) {
            if (asset.brixelSize < minH) {
              minH = asset.brixelSize;
            }
          }
        }
        sourceMinBrixel.set(item.source, Number.isFinite(minH) ? minH : 1);
      }
    }
  }
  const takeCompacted = (
    source: GeometryMeshSdfSourceV1,
    local: number,
    mip: 0 | 2
  ): CompactedMip | null => {
    const { section } = source;
    const asset = section.assets[local];
    const count = asset?.brickCount[mip];
    const first = asset?.firstBrick[mip];
    const dimensions = asset?.gridBricks[mip];
    if (asset === undefined || dimensions === undefined || count === undefined || first === undefined) {
      throw new RangeError("GI distance mip is outside the Product");
    }
    if (
      (asset.flags &
        (MESH_SDF_ASSET_FLAGS.maskExcluded |
          MESH_SDF_ASSET_FLAGS.blendExcluded)) !== 0 ||
      count === 0
    ) {
      return null;
    }
    const volume = dimensions[0]! * dimensions[1]! * dimensions[2]!;
    const addedIndexBytes = 32 + count * 8;
    const addedBrickBytes = count * MESH_SDF_BRICK_BYTES_V1;
    const remaining = maximumBytes - indexBytes - brickBytes;
    if (
      volume > 0xffffffff ||
      addedIndexBytes + addedBrickBytes > remaining ||
      indexBytes + addedIndexBytes > bindingLimit ||
      brickBytes + addedBrickBytes > bindingLimit
    ) {
      return null;
    }
    const index = new Uint32Array(addedIndexBytes / 4);
    new Float32Array(index.buffer).set([...asset.origin, meshSdfMipBrixelMetresV1(asset.brixelSize, mip)]);
    index.set([...dimensions, count], 4);
    for (let i = 0; i < count; i++) {
      const brick = first + i;
      const coord = brick * 3;
      index[8 + i * 2] =
        (section.brickCoords[coord + 2]! * dimensions[1]! + section.brickCoords[coord + 1]!) *
          dimensions[0]! +
        section.brickCoords[coord]!;
      index[9 + i * 2] = i * MESH_SDF_BRICK_BYTES_V1;
    }
    const indexWord = indexBytes / 4;
    const dstBaseByte = brickBytes;
    const pageWord = dstBaseByte / 4;
    indices.push(index);
    indexBytes += addedIndexBytes;
    brickBytes += addedBrickBytes;

    const pageMap = sourcePageCopies.get(source)!;
    let cursor = 0;
    while (cursor < count) {
      const brick = first + cursor;
      const page = Math.floor(brick / MESH_SDF_BRICKS_PER_PAGE_V1);
      const inPageStart = brick - page * MESH_SDF_BRICKS_PER_PAGE_V1;
      const runBricks = Math.min(count - cursor, MESH_SDF_BRICKS_PER_PAGE_V1 - inPageStart);
      let copies = pageMap.get(page);
      if (copies === undefined) {
        copies = [];
        pageMap.set(page, copies);
      }
      copies.push({
        srcByteOffset: inPageStart * MESH_SDF_BRICK_BYTES_V1,
        dstByteOffset: dstBaseByte + cursor * MESH_SDF_BRICK_BYTES_V1,
        byteLength: runBricks * MESH_SDF_BRICK_BYTES_V1
      });
      cursor += runBricks;
    }
    return { indexWord, pageWord };
  };
  // Phase 1: admit mip 2 (coarse) across all active (+-63 m leased) assets first so near/mid coverage never starves.
  // Phase 2: admit mip 0 (fine) for active (+-63 m) assets before inactive far-field assets so near 0.10 m fine SDF
  //          never loses budget to far silhouettes.
  // Phase 3: admit mip 2 ONLY for inactive far-field assets (63..161 m) from remaining directory budget so Level-2
  //          +-161 m SDF populates far silhouettes without coupling the +-63 m exact BLAS lease.
  const staged: {
    key: readonly [number, number, number];
    source: GeometryMeshSdfSourceV1;
    local: number;
    active: boolean;
    coarsenRatio: number;
    mip2: CompactedMip | null;
    mip0: CompactedMip | null;
  }[] = [];
  for (const { source, lease } of opened) {
    const minH = sourceMinBrixel.get(source) ?? 1;
    for (const [local, demand] of lease.cut.assets.entries()) {
      if (!demand.active) {
        continue;
      }
      const asset = source.section.assets[local];
      const coarsenRatio = asset && minH > 0 ? asset.brixelSize / minH : 1;
      staged.push({
        key: [lease.productTableSlot, lease.productGeneration, lease.assetReferenceBegin + local],
        source,
        local,
        active: true,
        coarsenRatio,
        mip2: takeCompacted(source, local, 2),
        mip0: null
      });
    }
  }
  // Phase 2: admit mip 0 (fine) strictly for active (+-63 m) assets, prioritizing auto-coarsened architectural assets
  // (whose mip 2 is 4x coarser than world voxelSize) before un-coarsened props (whose mip 2 already matches 0.4m).
  // On Gen 1 ("coarse") cold-start of large multi-asset worlds (> 4 MiB mip 0 bricks, e.g. Warehouse/Bistro),
  // publish mip 2 immediately so GI lights up within seconds, then Gen 2 ("fine") upgrades mip 0 in background.
  let estimatedMip0Bytes = 0;
  if (coarseColdStart) {
    for (const entry of staged) {
      const count0 = entry.source.section.assets[entry.local]?.brickCount[0] ?? 0;
      estimatedMip0Bytes += count0 * MESH_SDF_BRICK_BYTES_V1;
    }
  }
  const deferMip0 = coarseColdStart && estimatedMip0Bytes > 4 * 1024 * 1024;
  const mip0Order = staged.map((_, idx) => idx);
  mip0Order.sort((a, b) => {
    const ca = staged[a]!.coarsenRatio > 1.25 ? staged[a]!.coarsenRatio : 0;
    const cb = staged[b]!.coarsenRatio > 1.25 ? staged[b]!.coarsenRatio : 0;
    return cb - ca || a - b;
  });
  let mip0FallbackRows = 0;
  for (const idx of mip0Order) {
    const entry = staged[idx]!;
    const mip0 = deferMip0 ? null : takeCompacted(entry.source, entry.local, 0);
    entry.mip0 = mip0;
    if (mip0 === null && entry.mip2 !== null) {
      mip0FallbackRows++;
    }
  }
  // Phase 3: admit mip 2 ONLY for inactive far-field assets (63..161 m) from remaining budget.
  for (const { source, lease } of opened) {
    const minH = sourceMinBrixel.get(source) ?? 1;
    for (const [local, demand] of lease.cut.assets.entries()) {
      if (demand.active) {
        continue;
      }
      const asset = source.section.assets[local];
      if (asset === undefined) {
        continue;
      }
      const coarsenRatio = minH > 0 ? asset.brixelSize / minH : 1;
      staged.push({
        key: [lease.productTableSlot, lease.productGeneration, lease.assetReferenceBegin + local],
        source,
        local,
        active: false,
        coarsenRatio,
        mip2: takeCompacted(source, local, 2),
        mip0: null
      });
    }
  }
  const pageTasks: {
    readonly source: GeometryMeshSdfSourceV1;
    readonly page: number;
    readonly copies: readonly BrickCopy[];
  }[] = [];
  for (const [source, pageMap] of sourcePageCopies.entries()) {
    const sortedPages = Array.from(pageMap.keys()).sort((a, b) => a - b);
    for (const page of sortedPages) {
      pageTasks.push({ source, page, copies: pageMap.get(page)! });
    }
  }
  const resolveRef = (ref: CompactedMip | null): readonly [number, number] =>
    ref === null ? [GI_WORLD_SDF_NO_INDEX, GI_WORLD_SDF_NO_INDEX] : [ref.indexWord, ref.pageWord];
  const rows = staged.map((entry) => {
    const asset = entry.source.section.assets[entry.local];
    const excluded =
      asset === undefined ||
      (asset.flags & (MESH_SDF_ASSET_FLAGS.maskExcluded | MESH_SDF_ASSET_FLAGS.blendExcluded)) !== 0;
    const hasCookedBricks =
      asset !== undefined && ((asset.brickCount[0] ?? 0) > 0 || (asset.brickCount[2] ?? 0) > 0);
    // row.key.w representation status (Card C C5):
    //   0 = exact mip representation (or proven-empty resolved MASK coverage with 0 bricks)
    //   1 = missing representation (maskExcluded/blendExcluded or cooked bricks dropped by budget)
    //   2 = coarse proxy (mip0 had bricks in cooked asset but fell back to mip2)
    const status =
      entry.mip0 === null && entry.mip2 === null
        ? excluded || hasCookedBricks
          ? 1
          : 0
        : entry.active && entry.mip0 === null && entry.mip2 !== null && (asset?.brickCount[0] ?? 0) > 0
          ? 2
          : 0;
    return {
      key: entry.key,
      status,
      mip0: resolveRef(entry.mip0),
      mip2: resolveRef(entry.mip2)
    };
  });
  rows.sort((left, right) => left.key[0]! - right.key[0]! || left.key[1]! - right.key[1]! || left.key[2]! - right.key[2]!);
  const directoryWords = new Uint32Array(Math.max(1, rows.length) * GI_WORLD_SDF_ASSET_ENTRY_WORDS);
  if (rows.length === 0) {
    directoryWords.fill(GI_WORLD_SDF_NO_INDEX);
  }
  for (const [at, row] of rows.entries()) {
    directoryWords.set([...row.key, row.status, ...row.mip0, ...row.mip2], at * GI_WORLD_SDF_ASSET_ENTRY_WORDS);
  }
  const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
  const directory = device.createBuffer({ label: "GI world SDF asset directory", size: Math.max(16, directoryWords.byteLength), usage });
  const index = device.createBuffer({ label: "GI world SDF asset index", size: Math.max(16, indexBytes), usage });
  const pages = device.createBuffer({ label: "GI world SDF asset pages", size: Math.max(16, brickBytes), usage });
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
    const maxConcurrency = Math.min(16, Math.max(1, pageTasks.length));
    let nextTask = 0;
    const workers = Array.from({ length: maxConcurrency }, async () => {
      while (true) {
        const idx = nextTask++;
        if (idx >= pageTasks.length) {
          return;
        }
        signal?.throwIfAborted();
        const task = pageTasks[idx]!;
        const payload = await task.source.readPage(task.page, signal);
        signal?.throwIfAborted();
        if (destroyed) {
          return;
        }
        for (const copy of task.copies) {
          device.queue.writeBuffer(
            pages,
            copy.dstByteOffset,
            payload.slice(copy.srcByteOffset, copy.srcByteOffset + copy.byteLength)
          );
        }
      }
    });
    await Promise.all(workers);
    const markRetired = (): void => {
      if (destroyed) {
        return;
      }
      for (const handle of handles) {
        accounting?.setRetired(handle, true);
      }
    };
    return {
      directory,
      index,
      pages,
      rows: rows.length,
      mip0FallbackRows,
      bytes: directory.size + index.size + pages.size,
      markRetired,
      destroy: release
    };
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
  if ((asset.flags & (MESH_SDF_ASSET_FLAGS.maskExcluded |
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
