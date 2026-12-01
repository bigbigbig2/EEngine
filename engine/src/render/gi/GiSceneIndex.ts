import {
  GEOMETRY_QUERY_CLUSTER_BYTES,
  GEOMETRY_QUERY_GROUP_BYTES,
  geometryQueryClusterGroup,
  geometryQueryIndex,
} from "../../assets/geometry-product/GeometryQueryProduct.js";
import { GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES, GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES } from "../../gpu/GeometryQueryDirectory.js";
import type { GeometryQueryGeometryLease } from "../../gpu/VirtualGeometryResidency.js";

export const GI_SCENE_NODE_BYTES = 32;
export const GI_SCENE_ASSET_BYTES = 32;
export const GI_SCENE_NO_INDEX = 0xffffffff;

interface Leaf {
  readonly bounds: readonly [number, number, number, number, number, number];
  readonly directory: number;
  readonly row: number;
  readonly cluster: number;
}

interface Node {
  readonly bounds: Leaf["bounds"];
  readonly first: number;
  readonly second: number;
  readonly level: number;
}

interface Asset {
  readonly product: number;
  readonly generation: number;
  readonly reference: number;
  readonly local: number;
  readonly root: number;
  readonly distance: readonly [number, number];
}

export function giSceneIndex(
  leases: readonly GeometryQueryGeometryLease[],
  maximumBytes: number,
  distanceOffsets: ReadonlyMap<GeometryQueryGeometryLease, ReadonlyMap<number, readonly [number, number]>> = new Map(),
  wide = false
) {
  const minimum = leases.reduce((total, lease) => total + lease.metadataByteLength +
    lease.cut.assets.length * GI_SCENE_ASSET_BYTES + lease.cut.clusters.length * 2 * GI_SCENE_NODE_BYTES, 0);
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < minimum) {
    throw new RangeError("GI scene index exceeds its admitted metadata budget");
  }
  const nodes: Node[] = [];
  const assets: Asset[] = [];
  const copies: { buffer: GPUBuffer; offset: number; firstPrimitive: number; productPrimitive: number; rows: number }[] = [];
  let directoryBytes = 0;
  let primitives = 0;
  function build(leaves: Leaf[], first: number, end: number): number {
    if (end - first === 1) {
      const leaf = leaves[first]!;
      return nodes.push({ bounds: leaf.bounds, first: leaf.directory | 0x80000000, second: leaf.row, level: 0 }) - 1;
    }
    const bounds: [number, number, number, number, number, number] = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (let index = first; index < end; index++) {
      const leaf = leaves[index]!;
      for (let axis = 0; axis < 3; axis++) {
        bounds[axis] = Math.min(bounds[axis]!, leaf.bounds[axis]!);
        bounds[axis + 3] = Math.max(bounds[axis + 3]!, leaf.bounds[axis + 3]!);
      }
    }
    let splitAxis = 0;
    for (let axis = 1; axis < 3; axis++) {
      if (bounds[axis + 3]! - bounds[axis]! > bounds[splitAxis + 3]! - bounds[splitAxis]!) {
        splitAxis = axis;
      }
    }
    const sorted = leaves.slice(first, end).sort((left, right) =>
      (left.bounds[splitAxis]! + left.bounds[splitAxis + 3]!) - (right.bounds[splitAxis]! + right.bounds[splitAxis + 3]!) ||
      left.cluster - right.cluster);
    for (let index = first; index < end; index++) {
      leaves[index] = sorted[index - first]!;
    }
    const middle = first + Math.floor((end - first) / 2);
    const left = build(leaves, first, middle);
    const right = build(leaves, middle, end);
    return nodes.push({ bounds, first: left, second: right, level: Math.max(nodes[left]!.level, nodes[right]!.level) + 1 }) - 1;
  }
  for (const lease of leases) {
    const index = geometryQueryIndex(lease.cut.descriptor);
    const byAsset = Array.from({ length: index.assetCount }, (): Leaf[] => []);
    let begin = 0;
    for (const segment of lease.segments) {
      const rows = (segment.queryTrianglePrefixWordOffset * 4 - GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES) /
        GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES;
      if (!Number.isInteger(rows) || rows < 0 || begin + rows > lease.cut.clusters.length) {
        throw new RangeError("GI query segment disagrees with its immutable cut");
      }
      const word = directoryBytes / 4;
      const firstPrimitive = primitives;
      const productPrimitive = Math.min(...segment.queryAssets.filter((asset) => asset.cutCount !== 0).map((asset) => asset.primitiveBegin));
      copies.push({ buffer: segment.metadata, offset: directoryBytes, firstPrimitive, productPrimitive: rows === 0 ? 0 : productPrimitive, rows });
      directoryBytes += segment.metadata.size;
      for (let row = 0; row < rows; row++) {
        const cluster = lease.cut.clusters[begin + row]!;
        const group = index.groups + geometryQueryClusterGroup(index, cluster) * GEOMETRY_QUERY_GROUP_BYTES;
        const assetLocal = index.view.getUint32(group + 4, true);
        // A coverage-error cut may legitimately select a coarse (non-leaf) cluster for an
        // asset whose demand tolerates it (e.g. GiSceneLease's far/occlusion tier); only
        // assets still demanding an exact cut (maximumError 0) must bottom out at leaves.
        const toleratesCoarse = (lease.cut.assets[assetLocal]?.maximumError ?? 0) > 0;
        if (!toleratesCoarse &&
          index.view.getUint32(index.clusters + cluster * GEOMETRY_QUERY_CLUSTER_BYTES, true) !== GI_SCENE_NO_INDEX) {
          throw new Error("GI query index requires exact Product leaves");
        }
        primitives += index.view.getUint32(index.clusters + cluster * GEOMETRY_QUERY_CLUSTER_BYTES + 4, true) & 65535;
        const bounds: Leaf["bounds"] = [
          index.view.getFloat32(group + 32, true), index.view.getFloat32(group + 36, true), index.view.getFloat32(group + 40, true),
          index.view.getFloat32(group + 44, true), index.view.getFloat32(group + 48, true), index.view.getFloat32(group + 52, true),
        ];
        byAsset[assetLocal]!.push({ bounds, directory: word, row, cluster });
      }
      begin += rows;
    }
    if (begin !== lease.cut.clusters.length) {
      throw new Error("GI query index omitted an exact cut row");
    }
    for (const [local, demand] of lease.cut.assets.entries()) {
      if (!demand.active || demand.domain !== null) {
        continue;
      }
      const leaves = byAsset[local]!;
      assets.push({ product: lease.productTableSlot, generation: lease.productGeneration,
        reference: lease.assetReferenceBegin + local, local,
        root: leaves.length === 0 ? GI_SCENE_NO_INDEX : build(leaves, 0, leaves.length),
        distance: distanceOffsets.get(lease)?.get(local) ?? [GI_SCENE_NO_INDEX, GI_SCENE_NO_INDEX] });
    }
  }
  assets.sort((left, right) => left.product - right.product || left.generation - right.generation || left.reference - right.reference);
  if (wide) {
    // Collapse each binary tree into BVH4 groups (pmndrs/bvh 6163232 wide-nodes; tinybvh BVH4
    // collapse): a group is four consecutive slots, the largest-area inner child is opened
    // until four children exist. Slot records keep the binary node layout.
    const slots: Node[] = [];
    const empty: Node = { bounds: [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], first: GI_SCENE_NO_INDEX, second: 0, level: 0 };
    const area = (node: Node) => {
      const [a, b, c, d, e, f] = node.bounds;
      const x = d - a, y = e - b, z = f - c;
      return x * y + y * z + z * x;
    };
    const group = (root: number): number => {
      const children = [root];
      for (;;) {
        let open = -1;
        for (const [at, child] of children.entries()) {
          if ((nodes[child]!.first & 0x80000000) === 0 && (open < 0 || area(nodes[child]!) > area(nodes[children[open]!]!))) {
            open = at;
          }
        }
        if (open < 0 || children.length > 3) break;
        const opened = nodes[children[open]!]!;
        children.splice(open, 1, opened.first, opened.second);
      }
      const base = slots.length;
      for (let k = 0; k < 4; k++) slots.push(empty);
      for (const [k, child] of children.entries()) {
        const node = nodes[child]!;
        if ((node.first & 0x80000000) !== 0) {
          slots[base + k] = { ...node, level: 0 };
        } else {
          const inner = group(child);
          let level = 0;
          for (let s = 0; s < 4; s++) level = Math.max(level, slots[inner * 4 + s]!.level);
          slots[base + k] = { bounds: node.bounds, first: inner, second: 0, level: level + 1 };
        }
      }
      return base / 4;
    };
    for (const [at, asset] of assets.entries()) {
      if (asset.root !== GI_SCENE_NO_INDEX) {
        assets[at] = { ...asset, root: group(asset.root) };
      }
    }
    nodes.length = 0;
    nodes.push(...slots);
  }
  for (let index = 1; index < assets.length; index++) {
    const left = assets[index - 1]!;
    const right = assets[index]!;
    if (left.product === right.product && left.generation === right.generation && left.reference === right.reference) {
      throw new Error("GI scene index has duplicate Product asset identity");
    }
  }
  const nodeWords = new Uint32Array(Math.max(1, nodes.length) * GI_SCENE_NODE_BYTES / 4);
  const nodeFloats = new Float32Array(nodeWords.buffer);
  for (const [index, node] of nodes.entries()) {
    const at = index * GI_SCENE_NODE_BYTES / 4;
    nodeFloats.set(node.bounds.slice(0, 3), at);
    nodeWords[at + 3] = node.first;
    nodeFloats.set(node.bounds.slice(3, 6), at + 4);
    nodeWords[at + 7] = node.second;
  }
  const assetWords = new Uint32Array(4 + assets.length * GI_SCENE_ASSET_BYTES / 4);
  assetWords[0] = assets.length;
  for (const [index, asset] of assets.entries()) {
    assetWords.set([asset.product, asset.generation, asset.reference, asset.local, asset.root,
      asset.distance[0], asset.distance[1], 0], 4 + index * GI_SCENE_ASSET_BYTES / 4);
  }
  const levels: number[][] = [];
  for (const [index, node] of nodes.entries()) {
    if (node.first !== GI_SCENE_NO_INDEX) {
      (levels[node.level] ??= []).push(index);
    }
  }
  const order = new Uint32Array(Math.max(4, 1 + levels.length * 2 + nodes.length));
  order[0] = levels.length;
  let cursor = 1 + levels.length * 2;
  for (const [level, indices] of levels.entries()) {
    order.set([cursor, indices.length], 1 + level * 2);
    order.set(indices, cursor);
    cursor += indices.length;
  }
  return { nodeWords, assetWords, order, copies, primitives, directoryBytes: Math.max(4, directoryBytes), assets: assets.length };
}
