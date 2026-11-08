import { geometryControlIndex } from "./GeometryControlIndex.js";
import {
  hierarchyNodeChildCountV4,
  hierarchyNodeChildStartV4,
  hierarchyNodeGroupIdV4,
  hierarchyNodeIsGroupV4,
  hierarchyNodeMeshletCountV4,
  OEGPACK_V4_ASSET_STRIDE,
  OEGPACK_V4_GROUP_DIRECTORY_STRIDE,
  OEGPACK_V4_HIERARCHY_STRIDE
} from "../GeometryAbiV4.js";
import { assertGeometryProductDescriptorV1, type GeometryProductDescriptorV1 } from "./GeometryProductV1.js";
import { GPU_FRAME_INSTANCE_STRIDE } from "../../gpu/GpuFrameInstanceAbi.js";

export interface GeometryProductAssetWorkload {
  readonly maxDepth: number;
  readonly maxFrontier: number;
  readonly visibleGroups: number;
  readonly meshlets: number;
  readonly rootMeshlets: number;
}

export interface GeometryProductWorkload {
  readonly assets: readonly GeometryProductAssetWorkload[];
  readonly groupMeshletCounts: Uint16Array;
}

export interface GeometryProductSceneWorkload {
  readonly hierarchyMaxDepth: number;
  readonly hierarchyTraversalCapacity: number;
  readonly hierarchyVisibleClusterCapacity: number;
  /** Full-refinement logical bound, not a frame-local VisibilityKey slot count. */
  readonly hierarchyRasterWorkCapacity: number;
}

// Product descriptors are immutable publications. This analysis is performed
// once per descriptor, not per frame or per streamed page.
const workloads = new WeakMap<GeometryProductDescriptorV1, GeometryProductWorkload>();

export function importGeometryProductWorkload(
  descriptor: GeometryProductDescriptorV1,
  workload: GeometryProductWorkload
): void {
  workloads.set(descriptor, workload);
}

/** Bound all legal SSE/residency cuts, not just the current camera's cut.
 * Spatial leaves describe every refinement group; they are not renderable
 * ancestors. A wavefront queue needs the widest level of this root forest,
 * while the selected queue may accumulate all leaves across levels. */
export function geometryProductWorkload(descriptor: GeometryProductDescriptorV1): GeometryProductWorkload {
  const cached = workloads.get(descriptor);
  if (cached !== undefined) {
    return cached;
  }
  assertGeometryProductDescriptorV1(descriptor);
  const assetView = new DataView(
    descriptor.assetRecords.buffer,
    descriptor.assetRecords.byteOffset,
    descriptor.assetRecords.byteLength
  );
  const nodeView = new DataView(
    descriptor.hierarchyNodes.buffer,
    descriptor.hierarchyNodes.byteOffset,
    descriptor.hierarchyNodes.byteLength
  );
  const groupMeshletCounts = new Uint16Array(
    descriptor.groupDirectory.byteLength / OEGPACK_V4_GROUP_DIRECTORY_STRIDE
  );
  const assets: GeometryProductAssetWorkload[] = [];
  const query = geometryControlIndex(descriptor);
  const visitedNodes = new Uint32Array(descriptor.hierarchyNodes.byteLength / OEGPACK_V4_HIERARCHY_STRIDE);
  const terminalMeshlets = new Uint32Array(descriptor.assetRecords.byteLength / OEGPACK_V4_ASSET_STRIDE);
  for (const root of query.roots) {
    const at = query.groups + root * 80;
    const asset = query.view.getUint32(at + 4, true);
    terminalMeshlets[asset] = checkedGeometryWorkCount(
      terminalMeshlets[asset]! + query.view.getUint32(at + 12, true),
      "Product root meshlets"
    );
  }
  for (let asset = 0; asset < descriptor.assetRecords.byteLength / OEGPACK_V4_ASSET_STRIDE; asset++) {
    const rootBegin = assetView.getUint32(asset * OEGPACK_V4_ASSET_STRIDE + 72, true);
    const rootCount = assetView.getUint32(asset * OEGPACK_V4_ASSET_STRIDE + 76, true);
    const nodes: number[] = [];
    const depths: number[] = [];
    const widths: number[] = [];
    const groups = new Set<number>();
    for (let root = 0; root < rootCount; root++) {
      nodes.push(descriptor.rootNodeIds[rootBegin + root]!);
      depths.push(0);
    }
    let maxDepth = 0;
    let meshlets = 0;
    while (nodes.length > 0) {
      const node = nodes.pop()!;
      const depth = depths.pop()!;
      if (visitedNodes[node] === asset + 1)
        throw new RangeError("Product spatial hierarchy repeats a node or contains a cycle");
      visitedNodes[node] = asset + 1;
      widths[depth] = (widths[depth] ?? 0) + 1;
      maxDepth = Math.max(maxDepth, depth);
      const packed = nodeView.getUint32(node * OEGPACK_V4_HIERARCHY_STRIDE + 44, true);
      if (hierarchyNodeIsGroupV4(packed)) {
        const group = hierarchyNodeGroupIdV4(packed);
        if (groups.has(group)) {
          throw new RangeError("Product hierarchy selects a group more than once");
        }
        groups.add(group);
        const count = hierarchyNodeMeshletCountV4(packed);
        if (groupMeshletCounts[group] !== 0 && groupMeshletCounts[group] !== count) {
          throw new RangeError("Product hierarchy group meshlet counts disagree");
        }
        groupMeshletCounts[group] = count;
        meshlets = checkedGeometryWorkCount(meshlets + count, "Product asset meshlets");
      } else {
        const begin = hierarchyNodeChildStartV4(packed);
        const count = hierarchyNodeChildCountV4(packed);
        for (let child = 0; child < count; child++) {
          nodes.push(begin + child);
          depths.push(depth + 1);
        }
      }
    }
    let maxFrontier = 0;
    for (const width of widths) {
      maxFrontier = Math.max(maxFrontier, width);
    }
    const rootMeshlets = terminalMeshlets[asset]!;
    assets.push(Object.freeze({ maxDepth, maxFrontier, visibleGroups: groups.size, meshlets, rootMeshlets }));
  }
  const result = Object.freeze({ assets: Object.freeze(assets), groupMeshletCounts });
  workloads.set(descriptor, result);
  return result;
}

/** Instance multiplicity is part of capacity; uninstantiated assets cost no
 * frame work. Summed per-asset frontier maxima are conservative when the
 * assets reach their widest levels at different depths. */
export function geometryProductSceneWorkload(
  descriptor: GeometryProductDescriptorV1,
  instances: readonly { readonly assetIndex: number }[]
): GeometryProductSceneWorkload {
  const product = geometryProductWorkload(descriptor);
  let hierarchyMaxDepth = 0;
  let traversal = 0;
  let visible = 0;
  let raster = 0;
  for (const instance of instances) {
    const asset = product.assets[instance.assetIndex];
    if (asset === undefined) {
      throw new RangeError("Product instance is outside the asset dictionary");
    }
    hierarchyMaxDepth = Math.max(hierarchyMaxDepth, asset.maxDepth);
    traversal = checkedGeometryWorkCount(traversal + asset.maxFrontier, "Product traversal capacity");
    visible = checkedGeometryWorkCount(visible + asset.visibleGroups, "Product visible capacity");
    raster = checkedGeometryWorkCount(raster + asset.meshlets, "Product MeshletWork capacity");
  }
  return Object.freeze({
    hierarchyMaxDepth,
    hierarchyTraversalCapacity: Math.max(1, traversal),
    hierarchyVisibleClusterCapacity: Math.max(1, visible),
    hierarchyRasterWorkCapacity: Math.max(1, raster)
  });
}

export function checkedGeometryWorkCount(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${label} exceeds the u32 work namespace`);
  }
  return value;
}

/** World admission checks persistent input only. Complete cuts are certified
 * and processed in bounded spatial batches by the View execution owner. */
export function validateGeometryProductSceneWorkLimits(_work: GeometryProductSceneWorkload,
  instanceCount: number, limits: Pick<GPUSupportedLimits,
    "maxBufferSize" | "maxStorageBufferBindingSize" | "maxComputeWorkgroupsPerDimension">): void {
  const bytes = Math.max(1, instanceCount) * GPU_FRAME_INSTANCE_STRIDE;
  if (bytes > Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize) ||
      Math.ceil(instanceCount / 64) > limits.maxComputeWorkgroupsPerDimension ** 2) {
    throw new RangeError("Geometry instance snapshot exceeds negotiated device limits");
  }
}
