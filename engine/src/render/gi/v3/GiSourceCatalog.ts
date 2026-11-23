import { geometryQueryIndex, geometryQueryClusterGroup } from "../../../assets/geometry-product/GeometryQueryProduct.js";
import type { GeometryProductDescriptorV1 } from "../../../assets/geometry-product/GeometryProductV1.js";
import { geometryQueryCut, type GeometryQueryAssetDemand, type GeometryQueryCut } from "../../../gpu/GeometryQueryCut.js";
import { GI_V3_WORLD_ABI as ABI } from "./GiV3Abi.js";
import type { GeometryQueryGeometryLease } from "../../../gpu/VirtualGeometryResidency.js";

/**
 * GI world V4 unit A: one Product cut serving every clipmap level. `levels[k]` is the
 * sorted cluster set level k voxelizes; `clusters` / `pages` are their union (the
 * lease pins and segments the union once).
 */
export interface GiLevelCut extends GeometryQueryCut {
  readonly levels: readonly (readonly number[])[];
}

/** Union of per-level cluster sets of one Product (sorted, unique). */
export function giMergeLevelCuts(
  descriptor: GeometryProductDescriptorV1,
  assets: GeometryQueryCut["assets"],
  levels: readonly (readonly number[])[]
): GiLevelCut {
  const index = geometryQueryIndex(descriptor);
  const clusters = [...new Set(levels.flat())].sort((a, b) => a - b);
  const pages = new Set<number>();
  let primitiveCount = 0;
  for (const cluster of clusters) {
    pages.add(index.view.getUint32(index.groups + geometryQueryClusterGroup(index, cluster) * 64, true));
    primitiveCount += index.view.getUint32(index.clusters + cluster * 8 + 4, true) & 65535;
  }
  return Object.freeze({
    descriptor,
    assets,
    clusters: Object.freeze(clusters),
    pages: Object.freeze([...pages].sort((a, b) => a - b)),
    primitiveCount,
    levels: Object.freeze(levels.map((level) => Object.freeze([...level].sort((a, b) => a - b))))
  });
}

/**
 * Per-level coverage-error cuts from one delayed demand. The demand's error is level
 * 0's (GeometryQueryWorkingSet: voxel size x error fraction / instance scale, object
 * space); level k doubles it k times, like its voxel size. A coarse cluster replaces
 * its refinement group only within that bound (GeometryQueryCut "coverage-error").
 */
export function giLevelCut(
  descriptor: GeometryProductDescriptorV1,
  demands: readonly GeometryQueryAssetDemand[],
  levels: number
): GiLevelCut {
  const cuts = Array.from({ length: levels }, (_, level) =>
    geometryQueryCut(
      descriptor,
      demands.map((demand) => ({ ...demand, maximumError: demand.maximumError * 2 ** level })),
      "coverage-error"
    )
  );
  return giMergeLevelCuts(descriptor, cuts[0]!.assets, cuts.map((cut) => cut.clusters));
}

/** The same cluster set at every level (exact cuts of oracles, empty seeds). */
export function giUniformLevelCut(cut: GeometryQueryCut, levels: number): GiLevelCut {
  const level = (cut as Partial<GiLevelCut>).levels;
  if (level !== undefined) {
    if (level.length !== levels) {
      throw new Error("GI source cut does not cover every clipmap level");
    }
    return cut as GiLevelCut;
  }
  return Object.freeze({ ...cut, levels: Object.freeze(Array.from({ length: levels }, () => cut.clusters)) });
}

/** One 64B cold cluster record per (level, cluster): product / asset / cluster
 * identity, segment / local cluster / page / level, object group bounds; sorted by
 * (product slot, generation, asset reference, level). Original geometry stays in the
 * lease banks; a cluster several levels use is segmented once and catalogued per level. */
export function giSourceCatalog(
  leases: readonly GeometryQueryGeometryLease[],
  levels: number
): { readonly bytes: Uint8Array<ArrayBuffer>; readonly rows: number } {
  const cuts = leases.map((lease) => giUniformLevelCut(lease.cut, levels));
  let rows = 0;
  for (const cut of cuts) {
    rows += cut.levels.reduce((sum, level) => sum + level.length, 0);
  }
  if (!Number.isSafeInteger(rows) || rows >= 0xffffffff) {
    throw new RangeError("GI source cluster catalog exceeds u32");
  }
  const bytes = new Uint8Array(Math.max(ABI.clusterBytes, rows * ABI.clusterBytes));
  const words = new Uint32Array(bytes.buffer);
  const floats = new Float32Array(bytes.buffer);
  let record = 0;
  let globalSegment = 0;
  leases.forEach((lease, leaseIndex) => {
    const cut = cuts[leaseIndex]!;
    const index = geometryQueryIndex(lease.cut.descriptor);
    const located = new Map<number, readonly [number, number]>();
    let cursor = 0;
    for (const segment of lease.segments) {
      const segmentCount = segment.queryAssets.reduce((sum, asset) => sum + asset.cutCount, 0);
      for (let local = 0; local < segmentCount; local++) {
        located.set(lease.cut.clusters[cursor++]!, [globalSegment, local]);
      }
      globalSegment++;
    }
    if (cursor !== lease.cut.clusters.length) {
      throw new Error("GI catalog did not cover the complete retained Query Cut");
    }
    cut.levels.forEach((clusters, level) => {
      for (const cluster of clusters) {
        const place = located.get(cluster);
        if (place === undefined) {
          throw new Error("GI level cluster is not retained by its lease");
        }
        const group = geometryQueryClusterGroup(index, cluster);
        const at = index.groups + group * 64;
        const asset = index.view.getUint32(at + 4, true);
        const row = record++ * 16;
        words.set([lease.productTableSlot, lease.productGeneration, lease.assetReferenceBegin + asset, cluster], row);
        words.set([place[0], place[1], index.view.getUint32(at, true), level], row + 4);
        // Query root contains conservative group bounds, not exact cluster bounds.
        // Extra candidates are safe; M2 reads the exact segment cluster payload.
        for (let axis = 0; axis < 3; axis++) {
          floats[row + 8 + axis] = index.view.getFloat32(at + 32 + axis * 4, true);
          floats[row + 12 + axis] = index.view.getFloat32(at + 44 + axis * 4, true);
        }
      }
    });
  });
  const order = Array.from({ length: rows }, (_, i) => i);
  order.sort((a, b) => words[a * 16]! - words[b * 16]! ||
    words[a * 16 + 1]! - words[b * 16 + 1]! || words[a * 16 + 2]! - words[b * 16 + 2]! ||
    words[a * 16 + 7]! - words[b * 16 + 7]! || words[a * 16 + 3]! - words[b * 16 + 3]!);
  const sorted = new Uint8Array(bytes.byteLength);
  order.forEach((source, i) => sorted.set(bytes.subarray(source * 64, source * 64 + 64), i * 64));
  return { bytes: sorted, rows };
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
