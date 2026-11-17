import { geometryQueryIndex, geometryQueryClusterGroup } from "../../../assets/geometry-product/GeometryQueryProduct.js";
import { GI_V3_WORLD_ABI as ABI } from "./GiV3Abi.js";
import type { GeometryQueryGeometryLease } from "../../../gpu/VirtualGeometryResidency.js";

/** One 64B cold cluster record: product/asset/segment/cluster, object bounds.
 * Its original geometry stays in the lease banks. No triangle payload copy. */
export function giSourceCatalog(leases: readonly GeometryQueryGeometryLease[]): Uint8Array<ArrayBuffer> {
  let count = 0;
  for (const lease of leases) {
    count += lease.cut.clusters.length;
  }
  if (!Number.isSafeInteger(count) || count >= 0xffffffff) {
    throw new RangeError("GI source cluster catalog exceeds u32");
  }
  const bytes = new Uint8Array(Math.max(ABI.clusterBytes, count * ABI.clusterBytes));
  const words = new Uint32Array(bytes.buffer);
  const floats = new Float32Array(bytes.buffer);
  let record = 0;
  let globalSegment = 0;
  for (const lease of leases) {
    const index = geometryQueryIndex(lease.cut.descriptor);
    let cursor = 0;
    for (const segment of lease.segments) {
      const segmentCount = segment.queryAssets.reduce((sum, asset) => sum + asset.cutCount, 0);
      for (let local = 0; local < segmentCount; local++) {
        const cluster = lease.cut.clusters[cursor++]!;
        const group = geometryQueryClusterGroup(index, cluster);
        const at = index.groups + group * 64;
        const asset = index.view.getUint32(at + 4, true);
        const row = record++ * 16;
        words.set([lease.productTableSlot, lease.productGeneration, lease.assetReferenceBegin + asset, cluster], row);
        words.set([globalSegment, local, index.view.getUint32(at, true), 0], row + 4);
        // Query root contains conservative group bounds, not exact cluster bounds.
        // Extra candidates are safe; M2 reads the exact segment cluster payload.
        for (let axis = 0; axis < 3; axis++) {
          floats[row + 8 + axis] = index.view.getFloat32(at + 32 + axis * 4, true);
          floats[row + 12 + axis] = index.view.getFloat32(at + 44 + axis * 4, true);
        }
      }
      globalSegment++;
    }
    if (cursor !== lease.cut.clusters.length) {
      throw new Error("GI catalog did not cover the complete retained Query Cut");
    }
  }
  const order = Array.from({ length: count }, (_, i) => i);
  order.sort((a, b) => words[a * 16]! - words[b * 16]! ||
    words[a * 16 + 1]! - words[b * 16 + 1]! || words[a * 16 + 2]! - words[b * 16 + 2]!);
  const sorted = new Uint8Array(bytes.byteLength);
  order.forEach((source, i) => sorted.set(bytes.subarray(source * 64, source * 64 + 64), i * 64));
  return sorted;
}

/** 48B sorted Product asset coverage, identical semantics to GeometryQueryCoverage.
 * Missing Products are absent; the GPU classifies only intersecting instances. */
export function giAssetCoverageCatalog(leases: readonly GeometryQueryGeometryLease[]): Uint8Array<ArrayBuffer> {
  const entries: { key: number[]; low: readonly number[]; high: readonly number[] }[] = [];
  for (const lease of leases) {
    lease.cut.assets.forEach((demand, asset) => {
      entries.push({
        key: [lease.productTableSlot, lease.productGeneration, lease.assetReferenceBegin + asset,
          demand.active ? demand.domain === null ? 2 : 1 : 0],
        low: demand.domain?.min ?? [0, 0, 0], high: demand.domain?.max ?? [0, 0, 0]
      });
    });
  }
  entries.sort((a, b) => a.key[0]! - b.key[0]! || a.key[1]! - b.key[1]! || a.key[2]! - b.key[2]!);
  const bytes = new Uint8Array(Math.max(ABI.assetCoverageBytes, entries.length * ABI.assetCoverageBytes));
  const words = new Uint32Array(bytes.buffer);
  const floats = new Float32Array(bytes.buffer);
  entries.forEach((entry, i) => {
    if (i > 0 && entries[i - 1]!.key.slice(0, 3).every((value, axis) => value === entry.key[axis])) {
      throw new Error("GI coverage catalog contains duplicate Product asset identities");
    }
    words.set(entry.key, i * 12);
    floats.set(entry.low, i * 12 + 4);
    floats.set(entry.high, i * 12 + 8);
  });
  return bytes;
}
