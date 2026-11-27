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
import type { GeometryQueryGeometryLease, VirtualGeometryResidency } from "../../gpu/VirtualGeometryResidency.js";
import type { GiSceneQueryDistance } from "./GiSceneQuery.js";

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
