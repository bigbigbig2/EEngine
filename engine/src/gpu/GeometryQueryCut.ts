import type { GeometryProductDescriptorV1 } from "../assets/geometry-product/GeometryProductV1.js";
import {
  geometryQueryIndex,
  geometryQueryClusterGroup
} from "../assets/geometry-product/GeometryQueryProduct.js";
import type { GeometryQueryDomain } from "./GeometryQueryDomain.js";
import { geometryQueryDomain } from "./GeometryQueryDomain.js";

/** An object-space envelope of every relevant instance of one asset. The GPU
 * produces these envelopes; a delayed publication may use a wider envelope.
 * Empty means no relevant instance, null means the entire asset. */
export interface GeometryQueryAssetDemand {
  readonly domain: GeometryQueryDomain | null;
  readonly active: boolean;
  readonly maximumError: number;
}

/** How a cut may replace exact source surfaces.
 * - "exact": every relevant cluster refines to the original leaves (ray query hit
 *   identity needs the source surface); `maximumError` is ignored.
 * - "coverage-error": a coarse cluster stands for its refinement group while that
 *   group's error (query index group + 28: the cook's parentError, under the
 *   certified recipe the accumulated certified coverage bound of replacing the
 *   group with its coarse clusters, monotone towards the roots) is within the
 *   demand's `maximumError` (object space). Consumers that only need surface
 *   coverage at a known scale use it (GI world voxels). */
export type GeometryQueryRefinement = "exact" | "coverage-error";

/** Immutable cold-publication plan. Physical page addresses are acquired only
 * after the existing streaming owner has published the complete selected cut. */
export interface GeometryQueryCut {
  readonly descriptor: GeometryProductDescriptorV1;
  readonly assets: readonly GeometryQueryAssetDemand[];
  readonly clusters: readonly number[];
  readonly pages: readonly number[];
  readonly primitiveCount: number;
}

export function geometryQueryCut(
  descriptor: GeometryProductDescriptorV1,
  demands?: readonly GeometryQueryAssetDemand[],
  refinement: GeometryQueryRefinement = "exact"
): GeometryQueryCut {
  const index = geometryQueryIndex(descriptor);
  if (demands !== undefined && demands.length !== index.assetCount) {
    throw new RangeError("Query demand must cover the Product asset domain");
  }
  const assets = Object.freeze(
    Array.from({ length: index.assetCount }, (_, asset) => {
      const demand = demands?.[asset] ?? { active: true, domain: null, maximumError: 0 };
      if (!Number.isFinite(demand.maximumError) || demand.maximumError < 0) {
        throw new RangeError("Query cut error must be finite and nonnegative");
      }
      return Object.freeze({
        active: demand.active,
        maximumError: demand.maximumError,
        domain: demand.domain === null ? null : geometryQueryDomain([demand.domain], 0)
      });
    })
  );
  const word = (at: number) => index.view.getUint32(at, true);
  const groupOf = (cluster: number) => geometryQueryClusterGroup(index, cluster);
  const fineOf = (cluster: number) => word(index.clusters + cluster * 8);
  const errorOf = (group: number) => index.view.getFloat32(index.groups + group * 64 + 28, true);
  const relevant = new Uint8Array(index.groupCount);
  const refine = new Uint8Array(index.clusterCount);
  const queue: number[] = [];
  const force = (cluster: number) => {
    if (refine[cluster] === 0) {
      refine[cluster] = 1;
      queue.push(cluster);
    }
  };
  for (let group = 0; group < index.groupCount; group++) {
    const at = index.groups + group * 64,
      demand = assets[word(at + 4)]!;
    let intersects = demand.active;
    for (let axis = 0; intersects && demand.domain !== null && axis < 3; axis++) {
      intersects =
        index.view.getFloat32(at + 44 + axis * 4, true) >= demand.domain.min[axis]! &&
        index.view.getFloat32(at + 32 + axis * 4, true) <= demand.domain.max[axis]!;
    }
    relevant[group] = intersects ? 1 : 0;
    if (intersects) {
      const begin = word(at + 8),
        end = begin + word(at + 12);
      // "exact": error never authorizes replacing exact source surfaces.
      // "coverage-error": refine where the replaced group's bound exceeds the demand;
      // the cohort / ancestor closure below keeps the cut consistent.
      for (let cluster = begin; cluster < end; cluster++) {
        const fine = fineOf(cluster);
        if (fine !== 0xffffffff && (refinement === "exact" || !(errorOf(fine) <= demand.maximumError))) force(cluster);
      }
    }
  }
  const expanded = new Uint8Array(index.groupCount);
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const cluster = queue[cursor]!,
      group = groupOf(cluster);
    for (let edge = index.incomingOffsets[group]!; edge < index.incomingOffsets[group + 1]!; edge++) {
      force(index.incomingClusters[edge]!);
    }
    const fine = fineOf(cluster);
    if (fine !== 0xffffffff && expanded[fine] === 0) {
      expanded[fine] = 1;
      for (let edge = index.incomingOffsets[fine]!; edge < index.incomingOffsets[fine + 1]!; edge++) {
        force(index.incomingClusters[edge]!);
      }
    }
  }
  const visited = new Uint8Array(index.clusterCount),
    stack: number[] = [];
  const clusters: number[] = [],
    pages = new Set<number>();
  let primitiveCount = 0;
  const appendGroup = (group: number) => {
    const at = index.groups + group * 64,
      begin = word(at + 8),
      end = begin + word(at + 12);
    for (let cluster = begin; cluster < end; cluster++) stack.push(cluster);
  };
  for (const group of index.roots) appendGroup(group);
  while (stack.length) {
    const cluster = stack.pop()!;
    if (visited[cluster] !== 0) continue;
    visited[cluster] = 1;
    const group = groupOf(cluster),
      at = index.groups + group * 64;
    if (relevant[group] === 0) continue;
    const fine = fineOf(cluster);
    if (refine[cluster] !== 0 && fine !== 0xffffffff) appendGroup(fine);
    else {
      clusters.push(cluster);
      pages.add(word(at));
      primitiveCount += word(index.clusters + cluster * 8 + 4) & 65535;
    }
  }
  clusters.sort((a, b) => a - b);
  return Object.freeze({
    descriptor,
    assets,
    clusters: Object.freeze(clusters),
    pages: Object.freeze([...pages].sort((a, b) => a - b)),
    primitiveCount
  });
}
