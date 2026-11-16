import type { GeometryProductDescriptorV1 } from "../assets/geometry-product/GeometryProductV1.js";
import type { GeometryTraversalAsset } from "../assets/geometry-product/GeometryControlIndex.js";
import type { GeometryFrustumCertificate } from "./GeometryTraversalFrustum.js";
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
const cuts = new WeakMap<object, Map<string, {
  revision: number;
  proofRevision: number;
  nodes: readonly number[];
  completeBound?: number;
  queueBound: number;
  maxDepth: number;
  visits: number;
}>>();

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

/** Immutable all-LOD bound is only used to avoid oversized scratch for small
 * worlds. It never selects a camera cut or changes traversal queue capacity. */
export function geometryTraversalClusterUpperBound(input: GeometryTraversalAsset): number {
  const { descriptor, asset } = input;
  const assets = new DataView(descriptor.assetRecords.buffer,
    descriptor.assetRecords.byteOffset, descriptor.assetRecords.byteLength);
  const first = assets.getUint32(asset * 128 + 72, true);
  const count = assets.getUint32(asset * 128 + 76, true);
  const bounds = forestBounds(descriptor);
  let total = 0;
  for (let root = first; root < first + count; root++) {
    total += bounds.clusters[descriptor.rootNodeIds[root]!]!;
  }
  return total;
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
  readonly certifiedEmpty?: boolean;
  readonly certificate?: GeometryFrustumCertificate;
}

/** CPU builds a topology/capacity certificate from immutable admitted metadata,
 * never a camera cut or readback. Every disjoint spatial leaf range appears
 * exactly once. Oversize assets split into subtrees without splitting the DAG.
 * Frame-stable plans are rebuilt only for world/address/capacity changes. */
export function geometryTraversalPlan(
  instances: Iterable<GeometryTraversalPlanInput>,
  capacity: number,
  nodeCapacity = VIEW_GEOMETRY_NODE_CAPACITY,
  seeds = new GeometryTraversalSeedStorage()
): GeometryTraversalPlan {
  if (!Number.isInteger(capacity) || capacity < 128 || capacity > VIEW_GEOMETRY_REF_QUEUE_CAPACITY ||
      !Number.isInteger(nodeCapacity) || nodeCapacity < 16 || nodeCapacity > VIEW_GEOMETRY_NODE_CAPACITY)
    throw new RangeError("Invalid geometry traversal queue capacity");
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
    if (!count) return;
    batches.push(Object.freeze({ first, count, upperBound, nodeBound, maxDepth }));
    first += count;
    count = 0;
    upperBound = 0;
    nodeBound = 0;
    maxDepth = 0;
  };
  const checkCounters = () => {
    if (totalClusters > 0xffffffff || totalVisits * 2 > 0xffffffff)
      throw new RangeError("Geometry frame certificate exceeds complete u32 cluster/traversal counters");
  };
  for (const input of instances) {
    const { descriptor, asset, hierarchyRelocation } = input.asset;
    const bounds = forestBounds(descriptor);
    const { assets, hierarchy } = bounds;
    const rootBegin = assets.getUint32(asset * 128 + 72, true),
      rootCount = assets.getUint32(asset * 128 + 76, true);
    if (input.certifiedEmpty) {
      // A conservative all-LOD Render envelope is outside this frozen frustum.
      // Keep every instance/root seed: the normal GPU frustum predicate still
      // decides visibility. Only the output and subsequent queue bound is zero.
      if (rootCount > nodeCapacity) throw new RangeError("Root seeds exceed traversal queue capacity");
      if (count && nodeBound + rootCount > nodeCapacity) finish();
      for (let root = 0; root < rootCount; root++) {
        const node = descriptor.rootNodeIds[rootBegin + root]!;
        seeds.push(input.instance, input.geometry, node + hierarchyRelocation, 0);
        count++;
        maxDepth = Math.max(maxDepth, bounds.depths[node]!);
        totalVisits += bounds.nodes[node]!;
      }
      nodeBound += rootCount;
      totalNodes += rootCount;
      checkCounters();
      continue;
    }
    // Most admitted assets fit as one complete complementary forest. Emit
    // that common case directly: a changing view proof must not allocate a
    // per-instance Map, key, stack, cut and node list every moving frame.
    const dagBound = input.asset.bounds.assetCutBounds?.[asset];
    if (dagBound !== undefined) {
      let rootSum = 0, rootQueue = 0, depth = 0, visits = 0;
      for (let root = 0; root < rootCount; root++) {
        const node = descriptor.rootNodeIds[rootBegin + root]!;
        const proof = input.certificate?.nodes.get(node);
        const queue = proof?.[1] ?? input.asset.bounds.queueNodes[node]!;
        rootSum += proof?.[0] ?? input.asset.bounds.counts[node]!;
        rootQueue += queue;
        if (queue) {
          depth = Math.max(depth, bounds.depths[node]!);
          visits += bounds.nodes[node]!;
        }
      }
      const completeBound = Math.min(rootSum, dagBound);
      if (completeBound <= capacity && rootQueue <= nodeCapacity) {
        if (count && (upperBound + completeBound > capacity || nodeBound + rootQueue > nodeCapacity)) finish();
        for (let root = rootCount; root-- > 0;) {
          const node = descriptor.rootNodeIds[rootBegin + root]!;
          const proof = input.certificate?.nodes.get(node);
          if ((proof?.[1] ?? input.asset.bounds.queueNodes[node]!) === 0) continue;
          seeds.push(input.instance, input.geometry, node + hierarchyRelocation,
            proof?.[0] ?? input.asset.bounds.counts[node]!);
          count++;
        }
        maxDepth = Math.max(maxDepth, depth);
        totalVisits += visits;
        upperBound += completeBound;
        nodeBound += rootQueue;
        totalClusters += completeBound;
        totalNodes += rootQueue;
        checkCounters();
        continue;
      }
    }
    const refsAt = (node: number) => input.certificate?.nodes.get(node)?.[0] ?? input.asset.bounds.counts[node]!;
    const queueAt = (node: number) => input.certificate?.nodes.get(node)?.[1] ?? input.asset.bounds.queueNodes[node]!;
    const profileOwner = input.certificate ?? input.asset.bounds;
    let profiles = cuts.get(profileOwner);
    if (!profiles) cuts.set(profileOwner, (profiles = new Map()));
    const key = `${asset}/${capacity}/${nodeCapacity}`;
    let cut = profiles.get(key);
    const proofRevision = input.certificate?.revision ?? 0;
    if (cut?.revision !== input.asset.bounds.revision || cut.proofRevision !== proofRevision) {
      const stack: number[] = [], nodes: number[] = [];
      let rootQueue = 0, rootSum = 0;
      for (let root = 0; root < rootCount; root++) {
        const node = descriptor.rootNodeIds[rootBegin + root]!;
        stack.push(node);
        rootQueue += queueAt(node);
        rootSum += refsAt(node);
      }
      const dagBound = input.asset.bounds.assetCutBounds?.[asset];
      const completeAssetBound = dagBound === undefined ? undefined : Math.min(rootSum, dagBound);
      // Keep the complete spatial forest of an instance together when its
      // complementary DAG cut and simultaneous queue peaks both fit. Only
      // then is the all-root certificate valid; split subtrees keep their
      // independent conservative sum and never borrow another root's budget.
      const complete = completeAssetBound !== undefined && completeAssetBound <= capacity && rootQueue <= nodeCapacity;
      while (stack.length) {
        const node = stack.pop()!;
        const queueBound = queueAt(node);
        if (queueBound === 0) continue;
        if (!complete && (refsAt(node) > capacity || queueBound > nodeCapacity)) {
          const packed = hierarchy.getUint32(node * 48 + 44, true);
          if (hierarchyNodeIsGroupV4(packed))
            throw new Error("One logical group exceeds the certified ref queue ceiling");
          const child = hierarchyNodeChildStartV4(packed), children = hierarchyNodeChildCountV4(packed);
          for (let i = children; i-- > 0; ) stack.push(child + i);
        } else {
          nodes.push(node);
        }
      }
      let queueBound = 0, depth = 0, visits = 0;
      for (const node of nodes) {
        queueBound += queueAt(node);
        depth = Math.max(depth, bounds.depths[node]!);
        visits += bounds.nodes[node]!;
      }
      cut = { revision: input.asset.bounds.revision, proofRevision, nodes,
        completeBound: complete ? completeAssetBound : undefined,
        queueBound, maxDepth: depth, visits };
      profiles.set(key, cut);
    }
    if (cut.completeBound !== undefined) {
      const queueBound = cut.queueBound;
      if (count && (upperBound + cut.completeBound > capacity || nodeBound + queueBound > nodeCapacity)) finish();
      for (const node of cut.nodes) {
        seeds.push(input.instance, input.geometry, node + hierarchyRelocation, refsAt(node));
        count++;
      }
      maxDepth = Math.max(maxDepth, cut.maxDepth);
      totalVisits += cut.visits;
      upperBound += cut.completeBound;
      nodeBound += queueBound;
      totalClusters += cut.completeBound;
      totalNodes += queueBound;
      checkCounters();
      continue;
    }
    for (const node of cut.nodes) {
      const bound = refsAt(node);
      const queueBound = queueAt(node);
      if (count && (upperBound + bound > capacity || nodeBound + queueBound > nodeCapacity)) finish();
      seeds.push(input.instance, input.geometry, node + hierarchyRelocation, bound);
      count++;
      upperBound += bound;
      nodeBound += queueBound;
      maxDepth = Math.max(maxDepth, bounds.depths[node]!);
      totalClusters += bound;
      totalNodes += queueBound;
      totalVisits += bounds.nodes[node]!;
      checkCounters();
    }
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
