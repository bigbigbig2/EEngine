import { GEOMETRY_V5_MESHLET_HEADER_BYTES } from "../GeometryAbiV5.js";
import type { GeometryProductDescriptorV1 } from "./GeometryProductV1.js";
import type { GeometryTraversalBounds } from "./GeometryTraversalBounds.js";

export const GEOMETRY_CONTROL_GROUP_BYTES = 80;
export const GEOMETRY_CONTROL_CLUSTER_BYTES = 16;
export const GEOMETRY_RESIDENT_GROUP_BYTES = 96;
export interface GeometryTraversalAsset {
  readonly descriptor: GeometryProductDescriptorV1;
  readonly asset: number;
  readonly hierarchyRelocation: number;
  readonly bounds: GeometryTraversalBounds;
}

export interface GeometryControlIndex {
  readonly bytes: Uint8Array;
  readonly view: DataView;
  readonly groupCount: number;
  readonly clusterCount: number;
  readonly groups: number;
  readonly clusters: number;
  readonly incomingOffsets: Uint32Array;
  readonly incomingClusters: Uint32Array;
  readonly roots: Uint32Array;
}

const indices = new WeakMap<GeometryProductDescriptorV1, GeometryControlIndex>();

/** Installed only by the authenticated metadata Worker receipt. */
export function importGeometryControlIndex(descriptor: GeometryProductDescriptorV1,
  index: Omit<GeometryControlIndex, "bytes" | "view">): void {
  const bytes = descriptor.controlIndex;
  indices.set(descriptor, Object.freeze({ ...index, bytes,
    view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) }));
}

/** Render control never reads Query closure/correspondence. This validation is
 * cached only for an immutable descriptor and preserves all refinement edges. */
export function geometryControlIndex(descriptor: GeometryProductDescriptorV1): GeometryControlIndex {
  const cached = indices.get(descriptor);
  if (cached) {
    return cached;
  }
  const bytes = descriptor.controlIndex;
  if (!(bytes instanceof Uint8Array) || bytes.length < 64 || bytes.length > 64 * 1024 ** 2) {
    throw new RangeError("G5 control index extent is invalid");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const read = (at: number) => view.getUint32(at, true);
  const groupCount = read(12), clusterCount = read(16), groups = read(20), clusters = read(24);
  if (read(0) !== 0x3543474f || read(4) !== 5 || read(8) !== bytes.length ||
      groups !== 64 || clusters !== 64 + groupCount * GEOMETRY_CONTROL_GROUP_BYTES ||
      clusters + clusterCount * GEOMETRY_CONTROL_CLUSTER_BYTES !== bytes.length ||
      groupCount !== descriptor.groupDirectory.length / 16 || clusterCount < 1 ||
      bytes.subarray(28, 64).some((value) => value !== 0)) {
    throw new Error("G5 control header/counts are invalid");
  }
  const assets = new DataView(descriptor.assetRecords.buffer, descriptor.assetRecords.byteOffset, descriptor.assetRecords.byteLength);
  const directory = new DataView(descriptor.groupDirectory.buffer, descriptor.groupDirectory.byteOffset, descriptor.groupDirectory.byteLength);
  const incomingOffsets = new Uint32Array(groupCount + 1);
  let cursor = 0;
  const roots: number[] = [];
  for (let group = 0; group < groupCount; group++) {
    const at = groups + group * GEOMETRY_CONTROL_GROUP_BYTES;
    const owner = read(at + 4), begin = read(at + 8), count = read(at + 12), lod = read(at + 20);
    const error = view.getFloat32(at + 28, true);
    if (owner >= assets.byteLength / 128 || group < assets.getUint32(owner * 128 + 88, true) ||
        group >= assets.getUint32(owner * 128 + 88, true) + assets.getUint32(owner * 128 + 92, true) ||
        read(at) !== directory.getUint32(group * 16, true) || begin !== cursor || count < 1 || count > 128 ||
        begin + count > clusterCount || read(at + 16) >= descriptor.vertexFormats.length / 16 ||
        read(at + 24) !== directory.getUint32(group * 16 + 12, true) || lod > 254 ||
        !Number.isFinite(error) || error < 0 || read(at + 72) || read(at + 76)) {
      throw new Error("G5 control group identity/metric is invalid");
    }
    for (let axis = 0; axis < 4; axis++) {
      const metric = view.getFloat32(at + 32 + axis * 4, true);
      if (!Number.isFinite(metric) || (axis === 3 && metric < 0)) {
        throw new Error("G5 metric support is invalid");
      }
    }
    for (let axis = 0; axis < 3; axis++) {
      const low = view.getFloat32(at + 48 + axis * 4, true);
      const high = view.getFloat32(at + 60 + axis * 4, true);
      if (!Number.isFinite(low) || !Number.isFinite(high) || low > high) {
        throw new Error("G5 Render bounds are invalid");
      }
    }
    cursor += count;
    for (let cluster = begin; cluster < cursor; cluster++) {
      const c = clusters + cluster * GEOMETRY_CONTROL_CLUSTER_BYTES;
      const fine = read(c), packed = read(c + 4);
      if ((packed & 65535) < 1 || (packed & 65535) > 128 || packed >>> 16 < 1 || packed >>> 16 > 128 ||
          read(c + 12) !== 64 + (cluster - begin) * GEOMETRY_V5_MESHLET_HEADER_BYTES) {
        throw new Error("G5 cluster counts/layout are invalid");
      }
      if (fine === 0xffffffff) {
        if (lod !== 0) {
          throw new Error("G5 exact leaf must have LOD zero");
        }
      } else {
        if (fine >= groupCount || read(groups + fine * 80 + 4) !== owner ||
            read(groups + fine * 80 + 20) >= lod) {
          throw new Error("G5 refinement cycle or asset escape");
        }
        incomingOffsets[fine + 1] = incomingOffsets[fine + 1]! + 1;
      }
    }
  }
  if (cursor !== clusterCount) {
    throw new Error("G5 contains unowned clusters");
  }
  for (let group = 0; group < groupCount; group++) {
    const root = incomingOffsets[group + 1] === 0;
    if (((read(groups + group * 80 + 24) & 1) !== 0) !== root) {
      throw new Error("G5 bootstrap is not the complete terminal cut");
    }
    if (root) {
      roots.push(group);
    }
  }
  for (let group = 0; group < groupCount; group++) {
    incomingOffsets[group + 1] = incomingOffsets[group + 1]! + incomingOffsets[group]!;
  }
  const incomingClusters = new Uint32Array(incomingOffsets[groupCount]!);
  const next = incomingOffsets.slice(0, groupCount);
  for (let cluster = 0; cluster < clusterCount; cluster++) {
    const fine = read(clusters + cluster * 16);
    if (fine !== 0xffffffff) {
      incomingClusters[next[fine]!] = cluster;
      next[fine] = next[fine]! + 1;
    }
  }
  const result = Object.freeze({ bytes, view, groupCount, clusterCount, groups, clusters,
    incomingOffsets, incomingClusters, roots: Uint32Array.from(roots) });
  indices.set(descriptor, result);
  return result;
}

/** GPU-only directory specialization. Low18 bits are the byte offset; high14
 * bits are this group's descriptor offset in the contiguous resident page.
 * Immutable file bytes retain independent decoded page identity. */
export function residentGroupDirectory(descriptor: GeometryProductDescriptorV1,
  bytes: Uint8Array<ArrayBuffer> = new Uint8Array(descriptor.groupDirectory)): Uint8Array<ArrayBuffer> {
  const graph = geometryControlIndex(descriptor);
  const output = new Uint8Array(graph.groupCount * GEOMETRY_RESIDENT_GROUP_BYTES);
  const source = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const view = new DataView(output.buffer);
  const firstCluster = new Uint32Array(descriptor.pageRecords.length / 32).fill(0xffffffff);
  for (let group = 0; group < graph.groupCount; group++) {
    const at = graph.groups + group * 80;
    const page = graph.view.getUint32(at, true), cluster = graph.view.getUint32(at + 8, true);
    if (firstCluster[page] === 0xffffffff) firstCluster[page] = cluster;
    const local = cluster - firstCluster[page]!;
    const offset = source.getUint32(group * 16 + 4, true);
    if (local >= 16384 || offset >= 262144) {
      throw new RangeError("Resident group directory packed offset exceeds its certified page bounds");
    }
    output.set(bytes.subarray(group * 16, group * 16 + 16), group * GEOMETRY_RESIDENT_GROUP_BYTES);
    output.set(graph.bytes.subarray(at, at + GEOMETRY_CONTROL_GROUP_BYTES), group * GEOMETRY_RESIDENT_GROUP_BYTES + 16);
    view.setUint32(group * GEOMETRY_RESIDENT_GROUP_BYTES + 4, offset | (local << 18), true);
  }
  return output;
}
