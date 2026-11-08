import type { GeometryProductDescriptorV1 } from "./GeometryProductV1.js";
import {
  hierarchyNodeIsGroupV4,
  hierarchyNodeGroupIdV4,
  hierarchyNodeChildStartV4,
  hierarchyNodeChildCountV4
} from "../GeometryAbiV4.js";

export interface GeometryResidencyDirectory {
  readonly groupAssetOffsets: Uint32Array;
  readonly groupAssets: Uint32Array;
  readonly pageAssetOffsets: Uint32Array;
  readonly pageAssets: Uint32Array;
  readonly pageImportance: Float32Array;
  readonly byteLength: number;
}
const directories = new WeakMap<GeometryProductDescriptorV1, GeometryResidencyDirectory>();

/** Immutable owner/influence lookup. The descriptor may share group ranges
 * across assets; CSR preserves every owner without allocating per-group Maps. */
export function geometryResidencyDirectory(
  descriptor: GeometryProductDescriptorV1
): GeometryResidencyDirectory {
  const cached = directories.get(descriptor);
  if (cached) return cached;
  const groups = new DataView(
    descriptor.groupDirectory.buffer,
    descriptor.groupDirectory.byteOffset,
    descriptor.groupDirectory.byteLength
  );
  const assets = new DataView(
    descriptor.assetRecords.buffer,
    descriptor.assetRecords.byteOffset,
    descriptor.assetRecords.byteLength
  );
  const nodes = new DataView(
    descriptor.hierarchyNodes.buffer,
    descriptor.hierarchyNodes.byteOffset,
    descriptor.hierarchyNodes.byteLength
  );
  const groupCount = groups.byteLength / 16,
    pageCount = descriptor.pageRecords.byteLength / 32;
  const groupAssetOffsets = new Uint32Array(groupCount + 1),
    pageAssetOffsets = new Uint32Array(pageCount + 1);
  const marks = new Uint32Array(pageCount);
  for (let asset = 0; asset < assets.byteLength / 128; asset++) {
    const begin = assets.getUint32(asset * 128 + 88, true),
      count = assets.getUint32(asset * 128 + 92, true);
    for (let group = begin; group < begin + count; group++) {
      groupAssetOffsets[group + 1] = groupAssetOffsets[group + 1]! + 1;
      const page = groups.getUint32(group * 16, true);
      if (marks[page] === asset + 1) continue;
      marks[page] = asset + 1;
      pageAssetOffsets[page + 1] = pageAssetOffsets[page + 1]! + 1;
    }
  }
  for (let group = 0; group < groupCount; group++)
    groupAssetOffsets[group + 1] = groupAssetOffsets[group + 1]! + groupAssetOffsets[group]!;
  for (let page = 0; page < pageCount; page++)
    pageAssetOffsets[page + 1] = pageAssetOffsets[page + 1]! + pageAssetOffsets[page]!;
  const groupAssets = new Uint32Array(groupAssetOffsets[groupCount]!),
    pageAssets = new Uint32Array(pageAssetOffsets[pageCount]!);
  const groupCursor = groupAssetOffsets.slice(),
    pageCursor = pageAssetOffsets.slice();
  marks.fill(0);
  for (let asset = 0; asset < assets.byteLength / 128; asset++) {
    const begin = assets.getUint32(asset * 128 + 88, true),
      count = assets.getUint32(asset * 128 + 92, true);
    for (let group = begin; group < begin + count; group++) {
      groupAssets[groupCursor[group]!] = asset;
      groupCursor[group] = groupCursor[group]! + 1;
      const page = groups.getUint32(group * 16, true);
      if (marks[page] === asset + 1) continue;
      marks[page] = asset + 1;
      pageAssets[pageCursor[page]!] = asset;
      pageCursor[page] = pageCursor[page]! + 1;
    }
  }
  const pageImportance = new Float32Array(pageCount);
  const visited = new Uint8Array(nodes.byteLength / 48);
  const stack: number[] = [],
    depths: number[] = [];
  for (const root of descriptor.rootNodeIds) {
    stack.push(root);
    depths.push(0);
  }
  while (stack.length) {
    const node = stack.pop()!,
      depth = depths.pop()!;
    if (visited[node]) continue;
    visited[node] = 1;
    const packed = nodes.getUint32(node * 48 + 44, true);
    if (hierarchyNodeIsGroupV4(packed)) {
      const page = groups.getUint32(hierarchyNodeGroupIdV4(packed) * 16, true);
      pageImportance[page] = Math.max(pageImportance[page]!, 1 / (depth + 1));
    } else {
      const begin = hierarchyNodeChildStartV4(packed),
        count = hierarchyNodeChildCountV4(packed);
      for (let child = 0; child < count; child++) {
        stack.push(begin + child);
        depths.push(depth + 1);
      }
    }
  }
  const result = {
    groupAssetOffsets,
    groupAssets,
    pageAssetOffsets,
    pageAssets,
    pageImportance,
    byteLength:
      groupAssetOffsets.byteLength +
      groupAssets.byteLength +
      pageAssetOffsets.byteLength +
      pageAssets.byteLength +
      pageImportance.byteLength
  };
  directories.set(descriptor, result);
  return result;
}

export function importGeometryResidencyDirectory(
  descriptor: GeometryProductDescriptorV1,
  directory: GeometryResidencyDirectory
): void {
  directories.set(descriptor, directory);
}
