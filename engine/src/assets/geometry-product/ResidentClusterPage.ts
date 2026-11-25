import { decodeGroupHeaderV4 } from "../GeometryAbiV4.js";
import { decodeMeshletHeaderV5, decodeMeshletPositionsV5, decodeVertexFormatV5, geometryMeshletVertexBytesV5, GEOMETRY_V5_MESHLET_HEADER_BYTES, GEOMETRY_V5_MESHLET_FLAGS } from "../GeometryAbiV5.js";
import { geometryControlIndex, GEOMETRY_CONTROL_CLUSTER_BYTES, GEOMETRY_CONTROL_GROUP_BYTES } from "./GeometryControlIndex.js";
import type { GeometryProductDescriptorV1 } from "./GeometryProductV1.js";
import {
  RESIDENT_CLUSTER_BYTES,
  RESIDENT_CLUSTER_OFFSETS,
  RESIDENT_CLUSTER_WORDS,
  computeResidentClusterCone,
  residentClusterFormat
} from "../../gpu/ResidentClusterAbi.js";
import { geometryProvokingTopology } from "../codec/GeometryZstd.js";

/** decodeMeshletPositionsV5 yields interleaved xyz; the cone fit consumes SoA. */
function residentSoAPositions(xyz: Float32Array, count: number): Float32Array {
  const soa = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    soa[i] = xyz[i * 3]!;
    soa[count + i] = xyz[i * 3 + 1]!;
    soa[count * 2 + i] = xyz[i * 3 + 2]!;
  }
  return soa;
}

export interface ResidentClusterPage {
  /** Address-independent rows; device owner patches payload and lifetime only. */
  readonly rows: Uint32Array<ArrayBuffer>;
  /** One word per alias (original local vertex); then packed u16 draw indices.
   * Per-cluster topology records start with aliasCount and index word count. */
  readonly topology: Uint32Array<ArrayBuffer>;
  readonly groupFirstCluster: Uint32Array<ArrayBuffer>;
  /** True when topology holds provoking aliases; that variant serves every device. */
  readonly provoking: boolean;
}

/** CPU/Worker ready credit includes descriptors and the donor's exact V+T alias
 * bound, plus its packed u16 topology. Cold-page work only, never per frame. */
export function residentClusterPageByteBound(descriptor: GeometryProductDescriptorV1,
  pageId: number): number {
  const control = geometryControlIndex(descriptor);
  const page = new DataView(descriptor.pageRecords.buffer, descriptor.pageRecords.byteOffset + pageId * 32, 32);
  const first = page.getUint32(16, true), groups = page.getUint32(20, true);
  let bytes = groups * 4;
  for (let group = first; group < first + groups; group++) {
    const at = control.groups + group * GEOMETRY_CONTROL_GROUP_BYTES;
    const begin = control.view.getUint32(at + 8, true), count = control.view.getUint32(at + 12, true);
    for (let cluster = begin; cluster < begin + count; cluster++) {
      const counts = control.view.getUint32(control.clusters + cluster * GEOMETRY_CONTROL_CLUSTER_BYTES + 4, true);
      const vertices = counts >>> 16, triangles = counts & 65535;
      bytes += RESIDENT_CLUSTER_BYTES + (2 + vertices + triangles + Math.ceil(triangles * 3 / 2)) * 4;
    }
  }
  return bytes;
}

/** Immutable page preparation; descriptor/source validation happens before this
 * function. Optional topology is prepared once, never per instance or frame. */
export async function prepareResidentClusterPage(
  descriptor: GeometryProductDescriptorV1,
  pageId: number,
  bytes: ArrayBuffer,
  provoking: boolean
): Promise<ResidentClusterPage> {
  const control = geometryControlIndex(descriptor);
  const directory = new DataView(descriptor.groupDirectory.buffer, descriptor.groupDirectory.byteOffset, descriptor.groupDirectory.byteLength);
  const formats = new DataView(descriptor.vertexFormats.buffer, descriptor.vertexFormats.byteOffset, descriptor.vertexFormats.byteLength);
  const page = new DataView(bytes);
  const pageRecord = new DataView(descriptor.pageRecords.buffer, descriptor.pageRecords.byteOffset + pageId * 32, 32);
  const first = pageRecord.getUint32(16, true), groups = pageRecord.getUint32(20, true);
  let count = 0;
  const groupFirstCluster = new Uint32Array(groups);
  for (let local = 0; local < groups; local++) {
    groupFirstCluster[local] = count;
    count += control.view.getUint32(control.groups + (first + local) * 80 + 12, true);
  }
  const rows = new Uint32Array(count * RESIDENT_CLUSTER_BYTES / 4);
  const view = new DataView(rows.buffer);
  const topology: number[] = [];
  let cursor = 0;
  for (let localGroup = 0; localGroup < groups; localGroup++) {
    const group = first + localGroup;
    const groupAt = control.groups + group * 80;
    const offset = directory.getUint32(group * 16 + 4, true);
    const header = decodeGroupHeaderV4(page, offset);
    const format = decodeVertexFormatV5(formats, header.vertexFormatId * 16);
    const clusterBegin = control.view.getUint32(groupAt + 8, true);
    for (let local = 0; local < header.meshletCount; local++, cursor++) {
      const cluster = decodeMeshletHeaderV5(page, offset + header.meshletHeaderOffset + local * GEOMETRY_V5_MESHLET_HEADER_BYTES);
      const at = cursor * RESIDENT_CLUSTER_WORDS;
      rows[at + 1] = offset + cluster.vertexByteOffset;
      rows[at + 2] = offset + cluster.triangleByteOffset;
      rows[at + 3] = cluster.vertexCount | (cluster.triangleCount << 8);
      rows[at + 4] = residentClusterFormat(format.attributeMask, format.tangentSignEncoding);
      rows[at + 6] = control.view.getUint32(groupAt + 4, true);
      rows[at + 7] = group;
      rows[at + 8] = clusterBegin + local;
      rows[at + 9] = cluster.materialId;
      rows[at + 11] = cluster.flags;
      const vertexBytes = offset + cluster.vertexByteOffset;
      const triangleBytes = offset + cluster.triangleByteOffset;
      const original =
        triangleBytes + cluster.triangleCount * 3 <= bytes.byteLength
          ? new Uint8Array(bytes, triangleBytes, cluster.triangleCount * 3)
          : undefined;
      rows[at + 18] =
        original && vertexBytes + geometryMeshletVertexBytesV5(cluster.vertexCount, format, (cluster.flags & GEOMETRY_V5_MESHLET_FLAGS.widePosition) !== 0) <= bytes.byteLength
          ? computeResidentClusterCone(
              residentSoAPositions(decodeMeshletPositionsV5(new DataView(bytes, offset), cluster, format), cluster.vertexCount),
              cluster.vertexCount,
              original,
              cluster.triangleCount
            )
          : 0;
      rows[at + 19] = 0xffffffff;
      for (let axis = 0; axis < 3; axis++) {
        view.setInt32((at + RESIDENT_CLUSTER_OFFSETS.positionOrigin + axis) * 4, cluster.positionOrigin[axis]!, true);
      }
      view.setInt32((at + RESIDENT_CLUSTER_OFFSETS.positionStep) * 4, format.positionStepLog2, true);
      for (let axis = 0; axis < 3; axis++) {
        view.setFloat32((at + 12 + axis) * 4, cluster.bboxMin[axis]!, true);
        view.setFloat32((at + 15 + axis) * 4, cluster.bboxMax[axis]!, true);
      }
      if (provoking) {
        const sourceTriangles =
          original ?? new Uint8Array(bytes, triangleBytes, cluster.triangleCount * 3);
        const derived = await geometryProvokingTopology(sourceTriangles, cluster.vertexCount);
        rows[at + 19] = topology.length;
        topology.push(derived.reorder.length, cluster.triangleCount);
        for (const vertex of derived.reorder) topology.push(vertex);
        for (let corner = 0; corner < derived.indices.length; corner += 2) {
          topology.push(derived.indices[corner]! | ((derived.indices[corner + 1] ?? 0) << 16));
        }
      }
    }
  }
  return Object.freeze({ rows, groupFirstCluster, topology: Uint32Array.from(topology), provoking });
}
