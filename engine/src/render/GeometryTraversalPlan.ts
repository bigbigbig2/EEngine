import type { GeometryProductDescriptorV1 } from "../assets/geometry-product/GeometryProductV1.js";
import {
  geometryControlIndex,
  type GeometryTraversalAsset
} from "../assets/geometry-product/GeometryControlIndex.js";
import { VIEW_GEOMETRY_NODE_CAPACITY, VIEW_GEOMETRY_REF_QUEUE_CAPACITY } from "../gpu/ViewGeometryAbi.js";
import {
  hierarchyNodeChildCountV4,
  hierarchyNodeChildStartV4,
  hierarchyNodeGroupIdV4,
  hierarchyNodeIsGroupV4,
  hierarchyNodeMeshletCountV4
} from "../assets/GeometryAbiV4.js";

export interface GeometryTraversalSeed {
  readonly instance: number;
  readonly geometry: number;
  readonly node: number;
  readonly upperBound: number;
  readonly nodeBound: number;
}
export interface GeometryTraversalBatch {
  readonly first: number;
  readonly count: number;
  readonly upperBound: number;
  readonly nodeBound: number;
  readonly maxDepth: number;
}
export interface GeometryTraversalPlan {
  readonly seeds: Uint32Array<ArrayBuffer>;
  readonly batches: readonly GeometryTraversalBatch[];
  readonly nodeBound: number;
  readonly clusterBound: number;
  readonly visitBound: number;
}
interface ForestBounds {
  readonly clusters: Float64Array;
  readonly nodes: Uint32Array;
  readonly depths: Uint32Array;
  readonly assets: DataView;
  readonly hierarchy: DataView;
}
const forests = new WeakMap<GeometryProductDescriptorV1, ForestBounds>();

function forestBounds(descriptor: GeometryProductDescriptorV1): ForestBounds {
  const cached = forests.get(descriptor);
  if (cached) return cached;
  const view = new DataView(
    descriptor.hierarchyNodes.buffer,
    descriptor.hierarchyNodes.byteOffset,
    descriptor.hierarchyNodes.byteLength
  );
  const count = view.byteLength / 48;
  const clusters = new Float64Array(count),
    nodes = new Uint32Array(count),
    depths = new Uint32Array(count),
    state = new Uint8Array(count);
  const visit = (node: number): void => {
    if (node >= count || state[node] === 1) throw new Error("Traversal forest cycle or invalid node");
    if (state[node] === 2) return;
    state[node] = 1;
    const packed = view.getUint32(node * 48 + 44, true);
    let clusterCount = 0,
      nodeCount = 1,
      depth = 1;
    if (hierarchyNodeIsGroupV4(packed)) {
      if (hierarchyNodeGroupIdV4(packed) >= descriptor.groupDirectory.length / 16)
        throw new Error("Traversal forest group escapes Product");
      clusterCount = hierarchyNodeMeshletCountV4(packed);
    } else {
      const first = hierarchyNodeChildStartV4(packed),
        children = hierarchyNodeChildCountV4(packed);
      for (let child = first; child < first + children; child++) {
        visit(child);
        clusterCount += clusters[child]!;
        nodeCount += nodes[child]!;
        depth = Math.max(depth, depths[child]! + 1);
      }
    }
    if (!Number.isSafeInteger(clusterCount) || nodeCount > 0xffffffff)
      throw new RangeError("Traversal certificate exceeds host/u32 namespace");
    clusters[node] = clusterCount;
    nodes[node] = nodeCount;
    depths[node] = depth;
    state[node] = 2;
  };
  for (const root of descriptor.rootNodeIds) visit(root);
  const result = Object.freeze({ clusters, nodes, depths, hierarchy: view,
    assets: new DataView(descriptor.assetRecords.buffer, descriptor.assetRecords.byteOffset,
      descriptor.assetRecords.byteLength) });
  forests.set(descriptor, result);
  return result;
}

/** Static complementary DAG cut bound over immutable control metadata when the
 * asset's strict downward-closed metric containment witness holds; falls back to
 * the all-LOD cluster sum otherwise. Never depends on camera or readback. */
interface StaticAssetCutBounds {
  readonly allClusters: Float64Array;
  readonly cutClusters: Float64Array;
  readonly allTriangles: Float64Array;
  readonly cutTriangles: Float64Array;
}
const staticAssetCuts = new WeakMap<GeometryProductDescriptorV1, StaticAssetCutBounds>();

function staticAssetBounds(descriptor: GeometryProductDescriptorV1): StaticAssetCutBounds {
  const cached = staticAssetCuts.get(descriptor);
  if (cached) return cached;
  const control = geometryControlIndex(descriptor);
  const assetCount = descriptor.assetRecords.byteLength / 128;
  const allClusters = new Float64Array(assetCount);
  const cutClusters = new Float64Array(assetCount);
  const allTriangles = new Float64Array(assetCount);
  const cutTriangles = new Float64Array(assetCount);
  const groupCount = control.groupCount;
  const order = Array.from({ length: groupCount }, (_, group) => group);
  order.sort(
    (a, b) =>
      control.view.getUint32(control.groups + a * 80 + 20, true) -
      control.view.getUint32(control.groups + b * 80 + 20, true)
  );
  const groupCutClusters = new Float64Array(groupCount);
  const groupCutTriangles = new Float64Array(groupCount);
  const coarseClusters = new Map<number, number>();
  const coarseTriangles = new Map<number, number>();
  for (const group of order) {
    const at = control.groups + group * 80;
    const owner = control.view.getUint32(at + 4, true);
    const begin = control.view.getUint32(at + 8, true);
    const count = control.view.getUint32(at + 12, true);
    allClusters[owner] = allClusters[owner]! + count;
    coarseClusters.clear();
    coarseTriangles.clear();
    let leafClusters = 0;
    let leafTriangles = 0;
    for (let cluster = begin; cluster < begin + count; cluster++) {
      const c = control.clusters + cluster * 16;
      const fine = control.view.getUint32(c, true);
      const triCount = control.view.getUint32(c + 4, true) & 65535;
      allTriangles[owner] = allTriangles[owner]! + triCount;
      if (fine === 0xffffffff) {
        leafClusters += 1;
        leafTriangles += triCount;
      } else {
        coarseClusters.set(fine, (coarseClusters.get(fine) ?? 0) + 1);
        coarseTriangles.set(fine, (coarseTriangles.get(fine) ?? 0) + triCount);
      }
    }
    let groupClusters = leafClusters;
    let groupTriangles = leafTriangles;
    for (const [fine, cc] of coarseClusters) {
      groupClusters += Math.max(cc, groupCutClusters[fine]!);
    }
    for (const [fine, ct] of coarseTriangles) {
      groupTriangles += Math.max(ct, groupCutTriangles[fine]!);
    }
    groupCutClusters[group] = groupClusters;
    groupCutTriangles[group] = groupTriangles;
  }
  for (let i = 0; i < control.roots.length; i++) {
    const rootGroup = control.roots[i]!;
    const owner = control.view.getUint32(control.groups + rootGroup * 80 + 4, true);
    cutClusters[owner] = cutClusters[owner]! + groupCutClusters[rootGroup]!;
    cutTriangles[owner] = cutTriangles[owner]! + groupCutTriangles[rootGroup]!;
  }
  const result = Object.freeze({ allClusters, cutClusters, allTriangles, cutTriangles });
  staticAssetCuts.set(descriptor, result);
  return result;
}

export function geometryTraversalClusterUpperBound(input: GeometryTraversalAsset): number {
  const { descriptor, asset } = input;
  const cuts = staticAssetBounds(descriptor);
  const all = cuts.allClusters[asset] ?? 0;
  return Number.isFinite(input.bounds.assetCutBounds?.[asset])
    ? Math.min(all, cuts.cutClusters[asset] ?? all)
    : all;
}

export function geometryTraversalTriangleUpperBound(input: GeometryTraversalAsset): number {
  const { descriptor, asset } = input;
  const cuts = staticAssetBounds(descriptor);
  const all = cuts.allTriangles[asset] ?? 0;
  return Number.isFinite(input.bounds.assetCutBounds?.[asset])
    ? Math.min(all, cuts.cutTriangles[asset] ?? all)
    : all;
}

export function geometryTraversalNodeUpperBound(input: GeometryTraversalAsset): number {
  const { descriptor, asset } = input;
  const assets = new DataView(descriptor.assetRecords.buffer,
    descriptor.assetRecords.byteOffset, descriptor.assetRecords.byteLength);
  return assets.getUint32(asset * 128 + 84, true);
}

/** Reused only by its owning plan page; queue.writeBuffer copies the active
 * prefix before the next update. Retained plans require their own workspace. */
export class GeometryTraversalSeedStorage {
  private buffer = new Uint32Array(0);
  private length = 0;

  reset(): void {
    this.length = 0;
  }

  push(instance: number, geometry: number, node: number, bound: number): void {
    if (this.length + 4 > this.buffer.length) {
      const next = new Uint32Array(Math.max(256, this.buffer.length * 2));
      next.set(this.buffer);
      this.buffer = next;
    }
    this.buffer[this.length++] = instance;
    this.buffer[this.length++] = geometry;
    this.buffer[this.length++] = node;
    this.buffer[this.length++] = bound;
  }

  active(): Uint32Array<ArrayBuffer> {
    return this.buffer.subarray(0, this.length);
  }
}

export interface GeometryTraversalPlanInput {
  readonly instance: number;
  readonly geometry: number;
  readonly asset: GeometryTraversalAsset;
  readonly roleExcluded?: boolean;
}

/** Root seeds of every admitted instance, in batches whose roots fit the node
 * queue. No camera certificate (review 10.20): the GPU knows the real queue and
 * ref counts, drops what a full queue cannot hold and reports it, and the
 * renderer widens SSE while drops continue. Static all-LOD bounds still report
 * a conservative cluster bound per batch for consumers that size scratch. */
export function geometryTraversalPlan(
  instances: Iterable<GeometryTraversalPlanInput>,
  capacity: number,
  nodeCapacity = VIEW_GEOMETRY_NODE_CAPACITY,
  seeds = new GeometryTraversalSeedStorage()
): GeometryTraversalPlan {
  if (!Number.isInteger(capacity) || capacity < 128 || capacity > VIEW_GEOMETRY_REF_QUEUE_CAPACITY ||
      !Number.isInteger(nodeCapacity) || nodeCapacity < 16 || nodeCapacity > VIEW_GEOMETRY_NODE_CAPACITY) {
    throw new RangeError("Invalid geometry traversal queue capacity");
  }
  seeds.reset();
  const batches: GeometryTraversalBatch[] = [];
  let first = 0,
    count = 0,
    upperBound = 0,
    nodeBound = 0,
    maxDepth = 0,
    totalNodes = 0,
    totalVisits = 0,
    totalClusters = 0;
  const finish = () => {
    if (!count) {
      return;
    }
    batches.push(Object.freeze({ first, count, upperBound: Math.min(upperBound, capacity), nodeBound, maxDepth }));
    first += count;
    count = 0;
    upperBound = 0;
    nodeBound = 0;
    maxDepth = 0;
  };
  for (const input of instances) {
    if (input.roleExcluded) {
      continue;
    }
    const { descriptor, asset, hierarchyRelocation } = input.asset;
    const bounds = forestBounds(descriptor);
    const rootBegin = bounds.assets.getUint32(asset * 128 + 72, true),
      rootCount = bounds.assets.getUint32(asset * 128 + 76, true);
    if (rootCount > nodeCapacity) {
      throw new RangeError("Root seeds exceed traversal queue capacity");
    }
    if (count && nodeBound + rootCount > nodeCapacity) {
      finish();
    }
    for (let root = 0; root < rootCount; root++) {
      const node = descriptor.rootNodeIds[rootBegin + root]!;
      seeds.push(input.instance, input.geometry, node + hierarchyRelocation, 0);
      count++;
      maxDepth = Math.max(maxDepth, bounds.depths[node]!);
      totalVisits += bounds.nodes[node]!;
    }
    // Immutable per asset: residency revisions change neither seeds nor this.
    const assetBound = geometryTraversalClusterUpperBound(input.asset);
    upperBound += assetBound;
    totalClusters += assetBound;
    nodeBound += rootCount;
    totalNodes += rootCount;
  }
  finish();
  return Object.freeze({
    seeds: seeds.active(),
    batches: Object.freeze(batches),
    nodeBound: totalNodes,
    clusterBound: totalClusters,
    visitBound: totalVisits
  });
}
