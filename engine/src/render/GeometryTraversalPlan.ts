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
  /** Static bound of the widest node wave (first or recovery pass). */
  readonly nodeBound: number;
  /** Static bound of the cumulative group queue. */
  readonly groupBound: number;
  readonly maxDepth: number;
  /** Static bound of total hierarchy nodes visited across this batch (offline asset metadata). */
  readonly visitBound?: number;
  /** Static bound of non-root/extra-root nodes pushed into `wg_queue` across this batch. */
  readonly nonRootVisitBound?: number;
  /** Max root count per instance across this batch (offline asset metadata). */
  readonly maxRoots?: number;
}

/**
 * R2.05 short-tree zero-overflow proof for `traverse_level1_bvh` (4 local BFS steps, 64 pops/step, 256-slot LDS queue):
 * - Case 1: pure single-root leaf batch (`maxDepth <= 1 && maxRoots <= 1`), where every instance emits 0 children and
 *   0 extra roots (`push_count == 0` unconditionally for any instance count).
 * - Case 2: 2-level single-root batch (`maxDepth == 2 && maxRoots <= 1 && nonRootVisitBound <= 192`), where step 0
 *   pushes only leaves into `wg_queue[256]` and steps 1..3 drain up to `3 * 64 = 192` leaves with 0 further pushes.
 * - Case 3: shallow bounded batch (`maxDepth + (maxRoots > 1 ? 1 : 0) <= 4 && nonRootVisitBound <= 64`), where all
 *   pushed nodes in the entire batch fit within one 64-lane pop per step across steps 1..3 with 0 overflow.
 * Any unexpected spill into `tasks.words[0]` is still self-checked by `prepare_select_groups` into `traversal_dropped`.
 */
export function geometryTraversalBatchNeedsLevel2(
  batch: Pick<GeometryTraversalBatch, "maxDepth" | "visitBound" | "nonRootVisitBound" | "maxRoots">
): boolean {
  const maxRoots = batch.maxRoots ?? 2;
  if (batch.maxDepth <= 1 && maxRoots <= 1) {
    return false;
  }
  const nonRootVisits = batch.nonRootVisitBound ?? batch.visitBound ?? Number.POSITIVE_INFINITY;
  if (batch.maxDepth === 2 && maxRoots <= 1 && nonRootVisits <= 192) {
    return false;
  }
  const effectiveDepth = batch.maxDepth + (maxRoots > 1 ? 1 : 0);
  return !(effectiveDepth <= 4 && nonRootVisits <= 64);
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

/** Static queue certificate of one asset's root forest; camera and residency
 * independent. A first pass enters every root at wave 0, so wave k holds at most
 * the forest's depth-k nodes. A recovery pass re-enters rejected nodes of mixed
 * depth; per instance they form an antichain (a rejected node is never expanded,
 * its ancestors always were), so wave k holds at most
 * f(n,k) = max(|desc_k(n)|, sum over children f(c,k)), which also bounds the first
 * pass. `groups` bounds the cumulative group queue: one task per group node. */
export interface GeometryTraversalQueueBounds {
  readonly wave: number;
  readonly groups: number;
}
interface ForestQueues {
  readonly groups: Float64Array;
  readonly assets: Map<number, GeometryTraversalQueueBounds>;
}
const forestQueues = new WeakMap<GeometryProductDescriptorV1, ForestQueues>();

export function geometryTraversalQueueBounds(input: GeometryTraversalAsset): GeometryTraversalQueueBounds {
  const { descriptor, asset } = input;
  const bounds = forestBounds(descriptor);
  let queues = forestQueues.get(descriptor);
  if (!queues) {
    const count = bounds.hierarchy.byteLength / 48;
    queues = { groups: new Float64Array(count), assets: new Map() };
    forestQueues.set(descriptor, queues);
  }
  const cached = queues.assets.get(asset);
  if (cached) return cached;
  const { groups } = queues;
  // Returns f(node, k) for k < depth(node); widths are rebuilt per call frame.
  const visit = (node: number): { width: Float64Array; wave: Float64Array } => {
    const depth = bounds.depths[node]!;
    const width = new Float64Array(depth), wave = new Float64Array(depth);
    width[0] = 1;
    const packed = bounds.hierarchy.getUint32(node * 48 + 44, true);
    let groupCount = 0;
    if (hierarchyNodeIsGroupV4(packed)) {
      groupCount = 1;
    } else {
      const first = hierarchyNodeChildStartV4(packed), children = hierarchyNodeChildCountV4(packed);
      for (let child = first; child < first + children; child++) {
        const below = visit(child);
        groupCount += groups[child]!;
        for (let k = 0; k < below.width.length; k++) {
          width[k + 1] = width[k + 1]! + below.width[k]!;
          wave[k] = wave[k]! + below.wave[k]!;
        }
      }
    }
    for (let k = 0; k < depth; k++) wave[k] = Math.max(wave[k]!, width[k]!);
    groups[node] = groupCount;
    return { width, wave };
  };
  const rootBegin = bounds.assets.getUint32(asset * 128 + 72, true),
    rootCount = bounds.assets.getUint32(asset * 128 + 76, true);
  const total: number[] = [];
  let groupTotal = 0;
  for (let root = 0; root < rootCount; root++) {
    const node = descriptor.rootNodeIds[rootBegin + root]!;
    const { wave } = visit(node);
    for (let k = 0; k < wave.length; k++) total[k] = (total[k] ?? 0) + wave[k]!;
    groupTotal += groups[node]!;
  }
  const result = Object.freeze({ wave: total.reduce((a, b) => Math.max(a, b), 0), groups: groupTotal });
  queues.assets.set(asset, result);
  return result;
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

/** Root seeds of every admitted instance, in batches whose static node-wave,
 * group-queue and ref bounds fit the GPU queues, so no camera can overflow
 * them (G1). Still no camera certificate (review 10.20): batches depend only on
 * which instances take part in the role. A single asset larger than a queue
 * keeps a batch of its own; the GPU then still drops and reports the excess. */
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
    groupBound = 0,
    maxDepth = 0,
    batchVisits = 0,
    batchNonRootVisits = 0,
    maxRoots = 0,
    totalNodes = 0,
    totalVisits = 0,
    totalClusters = 0;
  const finish = () => {
    if (!count) {
      return;
    }
    batches.push(
      Object.freeze({
        first,
        count,
        upperBound: Math.min(upperBound, capacity),
        nodeBound,
        groupBound,
        maxDepth,
        visitBound: batchVisits,
        nonRootVisitBound: batchNonRootVisits,
        maxRoots
      })
    );
    first += count;
    count = 0;
    upperBound = 0;
    nodeBound = 0;
    groupBound = 0;
    maxDepth = 0;
    batchVisits = 0;
    batchNonRootVisits = 0;
    maxRoots = 0;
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
    const queue = geometryTraversalQueueBounds(input.asset);
    const assetBound = geometryTraversalClusterUpperBound(input.asset);
    // A batch is closed before any of its node, group or ref queues could
    // overflow on any camera; an asset that alone exceeds a queue keeps its
    // own batch and the GPU still counts what that queue cannot hold.
    if (count && (nodeBound + queue.wave > nodeCapacity || groupBound + queue.groups > nodeCapacity ||
        upperBound + assetBound > capacity)) {
      finish();
    }
    let instanceVisits = 0;
    for (let root = 0; root < rootCount; root++) {
      const node = descriptor.rootNodeIds[rootBegin + root]!;
      seeds.push(input.instance, input.geometry, node + hierarchyRelocation, 0);
      count++;
      maxDepth = Math.max(maxDepth, bounds.depths[node]!);
      const nodeVisits = bounds.nodes[node]!;
      batchVisits += nodeVisits;
      instanceVisits += nodeVisits;
      totalVisits += nodeVisits;
    }
    if (instanceVisits > 1) {
      batchNonRootVisits += instanceVisits - 1;
    }
    maxRoots = Math.max(maxRoots, rootCount);
    // Immutable per asset: residency revisions change neither seeds nor this.
    upperBound += assetBound;
    totalClusters += assetBound;
    nodeBound += queue.wave;
    groupBound += queue.groups;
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
