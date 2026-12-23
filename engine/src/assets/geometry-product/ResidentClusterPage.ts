import { decodeGroupHeaderV4 } from "../GeometryAbiV4.js";
import {
  decodeMeshletHeaderV5,
  decodeMeshletPositionsV5,
  decodeVertexFormatV5,
  geometryMeshletVertexBytesV5,
  GEOMETRY_V5_MESHLET_FLAGS,
  GEOMETRY_V5_MESHLET_HEADER_BYTES,
  GEOMETRY_V5_MESHLET_LAYOUT
} from "../GeometryAbiV5.js";
import {
  geometryControlIndex,
  GEOMETRY_CONTROL_CLUSTER_BYTES,
  GEOMETRY_CONTROL_GROUP_BYTES
} from "./GeometryControlIndex.js";
import {
  decodeGeometryQueryPage,
  geometryQueryPageRecord,
  type GeometryQueryPage
} from "./GeometryQueryProduct.js";
import type { GeometryProductDescriptorV1 } from "./GeometryProductV1.js";
import {
  generateProvokingMeshlet8Bit,
  inspectOfflineProvokingMeshlet8Bit,
  provokingMeshletExtraWords,
  writeProvokingMeshletTables,
  type OfflineProvokingMeshletSlice,
  type ProvokingMeshlet8Bit
} from "../../geometry/ProvokingMeshlet8Bit.js";
import {
  COLD_CLUSTER_META_WORDS,
  HOT_CULL_CLUSTER_WORDS,
  HOT_RASTER_CLUSTER_WORDS,
  RESIDENT_AOS_STRIDE_8B,
  RESIDENT_AOS_STRIDE_24B,
  RESIDENT_CLUSTER_BYTES,
  computeResidentClusterCone,
  packHotRasterCountsFormatFlags,
  residentAosStrideCode,
  residentAosStrideWords,
  residentClusterFormat
} from "../../gpu/ResidentClusterAbi.js";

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

export interface ResidentClusterPageProvokingStats {
  readonly offlineClusters: number;
  readonly runtimeClusters: number;
  readonly skippedClusters: number;
  readonly runtimeMs: number;
}

export interface ResidentClusterPage {
  /** Address-independent HotRasterCluster rows (32 B / 8 words each). */
  readonly rasterRows: Uint32Array<ArrayBuffer>;
  /** Address-independent HotCullCluster rows (32 B / 8 words each, refineGroupId inlined). */
  readonly cullRows: Uint32Array<ArrayBuffer>;
  /** Address-independent ColdClusterMeta rows (16 B / 4 words each). */
  readonly coldRows: Uint32Array<ArrayBuffer>;
  /** Off-thread repacked aligned V5 AoS page buffer uploaded to geometry_pool (0 disk recook). */
  readonly repackedBytes: ArrayBuffer;
  /** Repacked byte offset inside repackedBytes for each page-local group (for GiSceneQuery). */
  readonly repackedGroupOffsets: Uint32Array<ArrayBuffer>;
  /** Repacked byte length inside repackedBytes for each page-local group (for GiSceneQuery). */
  readonly repackedGroupBytes: Uint32Array<ArrayBuffer>;
  readonly groupFirstCluster: Uint32Array<ArrayBuffer>;
  /** M1 telemetry: offline vs runtime ProvokingMeshlet8Bit counts and CPU time (0 ms for offline V5). */
  readonly provokingStats: ResidentClusterPageProvokingStats;
}

/** Deterministic pre-IO tight upper bound on repacked AoS payload bytes for activation-cut reservation. */
export function geometryPageRepackedBoundBytes(
  descriptor: GeometryProductDescriptorV1,
  pageId: number
): number {
  const control = geometryControlIndex(descriptor);
  const directory = new DataView(
    descriptor.groupDirectory.buffer,
    descriptor.groupDirectory.byteOffset,
    descriptor.groupDirectory.byteLength
  );
  const formats = new DataView(
    descriptor.vertexFormats.buffer,
    descriptor.vertexFormats.byteOffset,
    descriptor.vertexFormats.byteLength
  );
  const page = new DataView(descriptor.pageRecords.buffer, descriptor.pageRecords.byteOffset + pageId * 32, 32);
  const first = page.getUint32(16, true);
  const groups = page.getUint32(20, true);
  let bytes = 0;
  for (let group = first; group < first + groups; group++) {
    const at = control.groups + group * GEOMETRY_CONTROL_GROUP_BYTES;
    const begin = control.view.getUint32(at + 8, true);
    const count = control.view.getUint32(at + 12, true);
    const formatId = control.view.getUint32(at + 16, true);
    const format = decodeVertexFormatV5(formats, formatId * 16);
    const stdAttrStrideBytes = residentAosStrideWords(residentAosStrideCode(format.attributeMask, false)) * 4;
    const wideAttrStrideBytes = residentAosStrideWords(residentAosStrideCode(format.attributeMask, true)) * 4;
    const rawGroupBytes = directory.getUint32(group * 16 + 8, true);
    // 64 B group header + count * 56 B meshlet headers
    const headerBytes = 64 + count * GEOMETRY_V5_MESHLET_HEADER_BYTES;
    let groupStdRepacked = headerBytes;
    let groupMinRaw = headerBytes;
    let groupVertices = 0;
    for (let cluster = begin; cluster < begin + count; cluster++) {
      const counts = control.view.getUint32(control.clusters + cluster * GEOMETRY_CONTROL_CLUSTER_BYTES + 4, true);
      const vertices = counts >>> 16;
      const triangles = counts & 65535;
      groupVertices += vertices;
      const provokingBoundBytes =
        triangles > 0 && vertices > 0 && triangles <= 128 && vertices <= 128
          ? provokingMeshletExtraWords(triangles, Math.min(255, triangles + vertices)) * 4
          : 0;
      groupStdRepacked += vertices * (8 + stdAttrStrideBytes) + triangles * 4 + provokingBoundBytes;
      groupMinRaw +=
        vertices * format.streamBytesPerVertex +
        (format.tangentSignEncoding === 1 ? Math.ceil(vertices / 8) : 0) +
        triangles * 3;
    }
    // Each widePosition vertex adds 6 B in raw V5 and (4 + wideAttrDelta) B in repacked AoS.
    const extraRaw = Math.max(0, rawGroupBytes - groupMinRaw);
    const maxWideVertices = Math.min(groupVertices, Math.floor(extraRaw / 6));
    bytes += Math.ceil((groupStdRepacked + maxWideVertices * (4 + (wideAttrStrideBytes - stdAttrStrideBytes))) / 16) * 16;
  }
  return Math.max(16, Math.min(1024 * 1024, Math.ceil(bytes / 16) * 16));
}

/** CPU/Worker ready credit includes 3-stream descriptors and repacked AoS bound. */
export function residentClusterPageByteBound(
  descriptor: GeometryProductDescriptorV1,
  pageId: number
): number {
  const control = geometryControlIndex(descriptor);
  const page = new DataView(descriptor.pageRecords.buffer, descriptor.pageRecords.byteOffset + pageId * 32, 32);
  const first = page.getUint32(16, true);
  const groups = page.getUint32(20, true);
  let bytes = groups * 12 + geometryPageRepackedBoundBytes(descriptor, pageId);
  for (let group = first; group < first + groups; group++) {
    const at = control.groups + group * GEOMETRY_CONTROL_GROUP_BYTES;
    const count = control.view.getUint32(at + 12, true);
    bytes += count * RESIDENT_CLUSTER_BYTES;
  }
  return bytes;
}

/**
 * Immutable off-thread page preparation + V5 AoS repack (zero `.ee*` disk asset recook).
 *
 * Keeps each group's 64 B group header + N * 56 B V5 meshlet headers intact (patching each
 * meshlet header's vertexByteOffset/triangleByteOffset to the repacked aligned streams so
 * GiSceneQuery/gi_exact_leaf reads the exact same aligned AoS layout) and emits:
 *   - 8 B/v Position stream (standard u16x3: [xy_u32, z16_u32]) or 12 B/v (widePosition: [x,y,z u32])
 *   - 0 / 16 / 24 B/v AoS Attribute stream (16 B: [normal, tangent, uv0, sign]; 24 B: [+uv1, +color])
 *   - 4 B/tri aligned Index stream (v0 | v1<<8 | v2<<16)
 */
export async function prepareResidentClusterPage(
  descriptor: GeometryProductDescriptorV1,
  pageId: number,
  bytes: ArrayBuffer,
  options?: { readonly skipProvoking?: boolean; readonly queryBytes?: ArrayBuffer }
): Promise<ResidentClusterPage> {
  const control = geometryControlIndex(descriptor);
  const directory = new DataView(
    descriptor.groupDirectory.buffer,
    descriptor.groupDirectory.byteOffset,
    descriptor.groupDirectory.byteLength
  );
  const formats = new DataView(
    descriptor.vertexFormats.buffer,
    descriptor.vertexFormats.byteOffset,
    descriptor.vertexFormats.byteLength
  );
  const page = new DataView(bytes);
  const pageU8 = new Uint8Array(bytes);
  const pageRecord = new DataView(
    descriptor.pageRecords.buffer,
    descriptor.pageRecords.byteOffset + pageId * 32,
    32
  );
  const first = pageRecord.getUint32(16, true);
  const groups = pageRecord.getUint32(20, true);
  let count = 0;
  const groupFirstCluster = new Uint32Array(groups);
  for (let local = 0; local < groups; local++) {
    groupFirstCluster[local] = count;
    count += control.view.getUint32(control.groups + (first + local) * 80 + 12, true);
  }

  // Pass 1: Compute exact repacked AoS buffer byte length across all groups in this page.
  const repackedGroupOffsets = new Uint32Array(groups);
  const repackedGroupBytes = new Uint32Array(groups);
  const provokingByCluster: Array<ProvokingMeshlet8Bit | undefined> = [];
  const offlineProvokingByCluster: Array<OfflineProvokingMeshletSlice | undefined> = [];
  const skipProvoking = options?.skipProvoking === true;
  let offlineClusters = 0;
  let runtimeClusters = 0;
  let skippedClusters = 0;
  let runtimeProvokingMs = 0;
  let totalRepackedBytes = 0;
  for (let localGroup = 0; localGroup < groups; localGroup++) {
    const group = first + localGroup;
    const offset = directory.getUint32(group * 16 + 4, true);
    const header = decodeGroupHeaderV4(page, offset);
    const format = decodeVertexFormatV5(formats, header.vertexFormatId * 16);
    repackedGroupOffsets[localGroup] = totalRepackedBytes;
    let groupCursor = header.meshletHeaderOffset + header.meshletCount * GEOMETRY_V5_MESHLET_HEADER_BYTES;
    groupCursor = Math.ceil(groupCursor / 4) * 4;
    for (let local = 0; local < header.meshletCount; local++) {
      const cluster = decodeMeshletHeaderV5(
        page,
        offset + header.meshletHeaderOffset + local * GEOMETRY_V5_MESHLET_HEADER_BYTES
      );
      const wide = (cluster.flags & GEOMETRY_V5_MESHLET_FLAGS.widePosition) !== 0;
      const attrStrideBytes = residentAosStrideWords(residentAosStrideCode(format.attributeMask, wide)) * 4;
      const posBytes = cluster.vertexCount * (wide ? 12 : 8);
      const attrBytes = cluster.vertexCount * attrStrideBytes;
      const triBytes = cluster.triangleCount * 4;
      const srcTriBase = offset + cluster.triangleByteOffset;
      let provoking: ProvokingMeshlet8Bit | undefined;
      let offlineProvoking: OfflineProvokingMeshletSlice | undefined;
      if (skipProvoking) {
        skippedClusters++;
      } else if (
        cluster.vertexCount >= 1 &&
        cluster.vertexCount <= 128 &&
        cluster.triangleCount >= 1 &&
        cluster.triangleCount <= 128
      ) {
        const hasOfflineFlag = (cluster.flags & GEOMETRY_V5_MESHLET_FLAGS.provoking8Bit) !== 0;
        if (hasOfflineFlag) {
          offlineProvoking = inspectOfflineProvokingMeshlet8Bit(
            page,
            srcTriBase,
            cluster.triangleCount,
            cluster.vertexCount,
            Math.min(bytes.byteLength, offset + header.vertexDataOffset)
          );
        }
        if (offlineProvoking !== undefined) {
          offlineClusters++;
        } else if (srcTriBase + cluster.triangleCount * 3 <= bytes.byteLength) {
          const t0 = performance.now();
          const triSlice = new Uint8Array(bytes, srcTriBase, cluster.triangleCount * 3);
          provoking = generateProvokingMeshlet8Bit(triSlice, cluster.triangleCount, cluster.vertexCount);
          runtimeProvokingMs += performance.now() - t0;
          runtimeClusters++;
        }
      }
      provokingByCluster.push(provoking);
      offlineProvokingByCluster.push(offlineProvoking);
      const provokingBytes = offlineProvoking
        ? offlineProvoking.tablesByteLength
        : provoking
          ? provokingMeshletExtraWords(provoking.triangleCount, provoking.totalSlots) * 4
          : 0;
      groupCursor += posBytes + attrBytes + triBytes + provokingBytes;
    }
    const alignedGroupBytes = Math.ceil(groupCursor / 16) * 16;
    repackedGroupBytes[localGroup] = alignedGroupBytes;
    totalRepackedBytes += alignedGroupBytes;
  }
  totalRepackedBytes = Math.max(16, Math.ceil(totalRepackedBytes / 16) * 16);
  const repackedBytes = new ArrayBuffer(totalRepackedBytes);
  const repackedU8 = new Uint8Array(repackedBytes);
  const repackedView = new DataView(repackedBytes);

  const rasterRows = new Uint32Array(count * HOT_RASTER_CLUSTER_WORDS);
  const rasterView = new DataView(rasterRows.buffer);
  const cullRows = new Uint32Array(count * HOT_CULL_CLUSTER_WORDS);
  const cullView = new DataView(cullRows.buffer);
  const coldRows = new Uint32Array(count * COLD_CLUSTER_META_WORDS);
  let cursor = 0;

  // Precompute verified exact-leaf sequential original-triangle bases for VSM SW-OMM (ColdClusterMeta.reserved).
  // Non-leaf LOD>0 clusters or clusters with non-sequential query remapping get 0xffffffff so VSM never indexes
  // a wrong triangle in the LOD0 OMM sidecar (falls back cleanly to exact HW alpha-tested VSM rasterization).
  const assetTriCursor = new Map<number, number>();
  const clusterFirstTri = new Uint32Array(count);
  let queryPage: GeometryQueryPage | undefined;
  if (options?.queryBytes !== undefined) {
    queryPage = decodeGeometryQueryPage(descriptor, pageId, options.queryBytes);
  }
  {
    let cIdx = 0;
    for (let localGroup = 0; localGroup < groups; localGroup++) {
      const group = first + localGroup;
      const groupAt = control.groups + group * 80;
      const assetId = control.view.getUint32(groupAt + 4, true);
      const lodLevel = control.view.getUint32(groupAt + 20, true);
      const clusterBegin = control.view.getUint32(groupAt + 8, true);
      const mCount = control.view.getUint32(groupAt + 12, true);
      for (let local = 0; local < mCount; local++, cIdx++) {
        const clusterId = clusterBegin + local;
        const clusterAt = control.clusters + clusterId * 16;
        const refineGroupId = control.view.getUint32(clusterAt, true);
        const tCnt = control.view.getUint32(clusterAt + 4, true) & 65535;
        if (lodLevel === 0 && refineGroupId === 0xffffffff) {
          if (queryPage !== undefined) {
            const record = geometryQueryPageRecord(queryPage, clusterId);
            const at = 64 + record * 20;
            const primitiveMode = queryPage.view.getUint32(at + 4, true);
            const base = queryPage.view.getUint32(at + 8, true);
            clusterFirstTri[cIdx] = primitiveMode === 0 ? base : 0xffffffff;
          } else if (descriptor.producerKind === "offline-native") {
            clusterFirstTri[cIdx] = 0xffffffff;
          } else {
            const prev = assetTriCursor.get(assetId) ?? 0;
            clusterFirstTri[cIdx] = prev;
            assetTriCursor.set(assetId, prev + tCnt);
          }
        } else {
          clusterFirstTri[cIdx] = 0xffffffff;
        }
      }
    }
  }

  // Pass 2: Repack vertices + indices into aligned AoS streams and populate 3-stream cluster rows.
  for (let localGroup = 0; localGroup < groups; localGroup++) {
    const group = first + localGroup;
    const groupAt = control.groups + group * 80;
    const srcGroupOffset = directory.getUint32(group * 16 + 4, true);
    const dstGroupOffset = repackedGroupOffsets[localGroup]!;
    const header = decodeGroupHeaderV4(page, srcGroupOffset);
    const format = decodeVertexFormatV5(formats, header.vertexFormatId * 16);
    // Validate format contract via canonical validator.
    residentClusterFormat(format.attributeMask, format.tangentSignEncoding);
    const headerEnd = header.meshletHeaderOffset + header.meshletCount * GEOMETRY_V5_MESHLET_HEADER_BYTES;
    repackedU8.set(pageU8.subarray(srcGroupOffset, srcGroupOffset + headerEnd), dstGroupOffset);
    let relCursor = Math.ceil(headerEnd / 4) * 4;
    const clusterBegin = control.view.getUint32(groupAt + 8, true);
    const posScale = Math.pow(2, format.positionStepLog2);
    const hasNormal = (format.attributeMask & 2) !== 0;
    const hasTangent = (format.attributeMask & 4) !== 0;
    const hasUv0 = (format.attributeMask & 8) !== 0;
    const hasUv1 = (format.attributeMask & 16) !== 0;
    const hasColor = (format.attributeMask & 32) !== 0;

    for (let local = 0; local < header.meshletCount; local++, cursor++) {
      const mHeaderRel = header.meshletHeaderOffset + local * GEOMETRY_V5_MESHLET_HEADER_BYTES;
      const cluster = decodeMeshletHeaderV5(page, srcGroupOffset + mHeaderRel);
      const n = cluster.vertexCount;
      const tCount = cluster.triangleCount;
      const wide = (cluster.flags & GEOMETRY_V5_MESHLET_FLAGS.widePosition) !== 0;
      const strideCode = residentAosStrideCode(format.attributeMask, wide);
      const attrStrideWords = residentAosStrideWords(strideCode);
      const attrStrideBytes = attrStrideWords * 4;
      const srcVertexBase = srcGroupOffset + cluster.vertexByteOffset;
      const srcTriangleBase = srcGroupOffset + cluster.triangleByteOffset;

      const provoking = provokingByCluster[cursor];
      const offlineProvoking = offlineProvokingByCluster[cursor];
      const hasProvoking = offlineProvoking !== undefined || provoking !== undefined;
      const provokingBytes = offlineProvoking
        ? offlineProvoking.tablesByteLength
        : provoking
          ? provokingMeshletExtraWords(provoking.triangleCount, provoking.totalSlots) * 4
          : 0;
      const posRel = relCursor;
      const posAbs = dstGroupOffset + posRel;
      const posBytes = n * (wide ? 12 : 8);
      const attrRel = posRel + posBytes;
      const attrAbs = dstGroupOffset + attrRel;
      const attrBytes = n * attrStrideBytes;
      const triRel = attrRel + attrBytes;
      const triAbs = dstGroupOffset + triRel;
      const triBytes = tCount * 4;
      relCursor = triRel + triBytes + provokingBytes;

      // Patch repacked V5 meshlet header so GiSceneQuery/gi_exact_leaf reads the aligned AoS streams.
      repackedView.setUint32(dstGroupOffset + mHeaderRel + GEOMETRY_V5_MESHLET_LAYOUT.vertexByteOffset, posRel, true);
      repackedView.setUint32(dstGroupOffset + mHeaderRel + GEOMETRY_V5_MESHLET_LAYOUT.triangleByteOffset, triRel, true);

      // Repack positions (8 B/v standard u16x3 + bit16 tangent sign, or 12 B/v wide u32x3).
      const srcZBase = srcVertexBase + format.positionZOffset * n;
      const srcHighBase =
        srcVertexBase +
        n * format.streamBytesPerVertex +
        (format.tangentSignEncoding === 1 ? Math.ceil(n / 8) : 0);
      const srcNormalBase = srcVertexBase + format.normalOffset * n;
      const srcTangentBase = srcVertexBase + format.tangentOffset * n;
      const srcUv0Base = srcVertexBase + format.uv0Offset * n;
      const srcUv1Base = srcVertexBase + format.uv1Offset * n;
      const srcColorBase = srcVertexBase + format.colorOffset * n;
      const srcSignBitBase = srcVertexBase + n * format.streamBytesPerVertex;
      const srcSignI16Base = srcVertexBase + (format.positionZOffset + 2) * n;

      for (let v = 0; v < n; v++) {
        const xyWord = page.getUint32(srcVertexBase + v * 4, true);
        const zLow = page.getUint16(srcZBase + v * 2, true);
        let tangentSign = 1.0;
        if (hasTangent) {
          if (format.tangentSignEncoding === 1) {
            const bit = (page.getUint8(srcSignBitBase + (v >>> 3)) >>> (v & 7)) & 1;
            tangentSign = bit !== 0 ? -1.0 : 1.0;
          } else {
            tangentSign = Math.max(-1.0, page.getInt16(srcSignI16Base + v * 2, true) / 32767.0);
          }
        }
        if (wide) {
          const hBase = srcHighBase + v * 6;
          const hXy = page.getUint32(hBase, true);
          const hZ = page.getUint16(hBase + 4, true);
          const x = ((xyWord & 0xffff) | ((hXy & 0xffff) << 16)) >>> 0;
          const y = ((xyWord >>> 16) | (hXy & 0xffff0000)) >>> 0;
          const z = (zLow | (hZ << 16)) >>> 0;
          const pOff = posAbs + v * 12;
          repackedView.setUint32(pOff, x, true);
          repackedView.setUint32(pOff + 4, y, true);
          repackedView.setUint32(pOff + 8, z, true);
        } else {
          const pOff = posAbs + v * 8;
          repackedView.setUint32(pOff, xyWord, true);
          repackedView.setUint32(pOff + 4, (zLow | (tangentSign < 0 ? 0x10000 : 0)) >>> 0, true);
        }

        if (attrStrideBytes > 0) {
          const aOff = attrAbs + v * attrStrideBytes;
          const normalWord = hasNormal ? page.getUint32(srcNormalBase + v * 4, true) : 0;
          const uv0Word = hasUv0 ? page.getUint32(srcUv0Base + v * 4, true) : 0;
          if (strideCode === RESIDENT_AOS_STRIDE_8B) {
            repackedView.setUint32(aOff, normalWord, true);
            repackedView.setUint32(aOff + 4, uv0Word, true);
          } else {
            const tangentWord = hasTangent ? page.getUint32(srcTangentBase + v * 4, true) : 0;
            repackedView.setUint32(aOff, normalWord, true);
            repackedView.setUint32(aOff + 4, tangentWord, true);
            repackedView.setUint32(aOff + 8, uv0Word, true);
            if (strideCode === RESIDENT_AOS_STRIDE_24B) {
              const uv1Word = hasUv1 ? page.getUint32(srcUv1Base + v * 4, true) : 0;
              const colorWord = hasColor ? page.getUint32(srcColorBase + v * 4, true) : 0xffffffff;
              repackedView.setUint32(aOff + 12, uv1Word, true);
              repackedView.setUint32(aOff + 16, colorWord, true);
              repackedView.setFloat32(aOff + 20, tangentSign, true);
            }
          }
        }
      }

      // Repack 3 B/tri -> aligned 4 B/tri (v0 | v1<<8 | v2<<16 | rot<<24) using CCW-rotated provoking vertices
      // (zero-CPU memcpy when offline-baked in GeometryCooker.cpp, Card G.4d / M1), followed directly by
      // packed 8-bit secondary slots + slot8->orig_v reorder table.
      const original =
        srcTriangleBase + tCount * 3 <= bytes.byteLength
          ? new Uint8Array(bytes, srcTriangleBase, tCount * 3)
          : undefined;
      if (offlineProvoking !== undefined) {
        const rotSrc = pageU8;
        const triOff = offlineProvoking.rotTriByteOffset;
        const rotOff = offlineProvoking.rotCodesByteOffset;
        for (let t = 0; t < tCount; t++) {
          const i0 = rotSrc[triOff + t * 3]!;
          const i1 = rotSrc[triOff + t * 3 + 1]!;
          const i2 = rotSrc[triOff + t * 3 + 2]!;
          const rot = (rotSrc[rotOff + (t >>> 2)]! >>> ((t & 3) * 2)) & 3;
          repackedView.setUint32(triAbs + t * 4, (i0 | (i1 << 8) | (i2 << 16) | (rot << 24)) >>> 0, true);
        }
        repackedU8.set(
          pageU8.subarray(
            offlineProvoking.tablesByteOffset,
            offlineProvoking.tablesByteOffset + offlineProvoking.tablesByteLength
          ),
          triAbs + triBytes
        );
      } else {
        const triSource = provoking ? provoking.rotatedTriangles : original;
        for (let t = 0; t < tCount; t++) {
          const i0 = triSource ? triSource[t * 3]! : 0;
          const i1 = triSource ? triSource[t * 3 + 1]! : 0;
          const i2 = triSource ? triSource[t * 3 + 2]! : 0;
          const rot = provoking ? (provoking.rotations[t]! & 3) : 0;
          repackedView.setUint32(triAbs + t * 4, (i0 | (i1 << 8) | (i2 << 16) | (rot << 24)) >>> 0, true);
        }
        if (provoking) {
          writeProvokingMeshletTables(repackedView, triAbs + triBytes, provoking);
        }
      }

      // Stream 1: HotRasterCluster (32 B = 8 words; payload word offset & bank patched on upload).
      const rAt = cursor * HOT_RASTER_CLUSTER_WORDS;
      rasterRows[rAt] = posAbs >>> 2;
      rasterRows[rAt + 1] = attrAbs >>> 2;
      rasterRows[rAt + 2] = triAbs >>> 2;
      rasterRows[rAt + 3] = packHotRasterCountsFormatFlags(
        n,
        tCount,
        format.attributeMask,
        strideCode,
        0,
        wide,
        hasProvoking
      );
      for (let axis = 0; axis < 3; axis++) {
        rasterView.setInt32((rAt + 4 + axis) * 4, cluster.positionOrigin[axis]!, true);
      }
      rasterView.setFloat32((rAt + 7) * 4, posScale, true);

      // Stream 2: HotCullCluster (32 B = 8 words; refineGroupId inlined -> 0 bank reads in culling!).
      const cAt = cursor * HOT_CULL_CLUSTER_WORDS;
      for (let axis = 0; axis < 3; axis++) {
        cullView.setFloat32((cAt + axis) * 4, cluster.bboxMin[axis]!, true);
        cullView.setFloat32((cAt + 4 + axis) * 4, cluster.bboxMax[axis]!, true);
      }
      cullRows[cAt + 3] =
        original &&
        srcVertexBase + geometryMeshletVertexBytesV5(n, format, wide) <= bytes.byteLength
          ? computeResidentClusterCone(
              residentSoAPositions(decodeMeshletPositionsV5(new DataView(bytes, srcGroupOffset), cluster, format), n),
              n,
              original,
              tCount
            )
          : 0;
      cullRows[cAt + 7] = cluster.refineGroupId >>> 0;

      // Stream 3: ColdClusterMeta (16 B = 4 words). Word 2 stores asset-relative LOD0 triangle start for multi-cluster VSM SW-OMM.
      const mAt = cursor * COLD_CLUSTER_META_WORDS;
      coldRows[mAt] = 0; // generation patched on heap allocate
      coldRows[mAt + 1] = (clusterBegin + local) >>> 0;
      coldRows[mAt + 2] = clusterFirstTri[cursor]! >>> 0;
      coldRows[mAt + 3] = ((cluster.materialId & 0xffff) << 16) >>> 0; // low 16 bits product patched on allocate
    }
  }

  return Object.freeze({
    rasterRows,
    cullRows,
    coldRows,
    repackedBytes,
    repackedGroupOffsets,
    repackedGroupBytes,
    groupFirstCluster,
    provokingStats: Object.freeze({
      offlineClusters,
      runtimeClusters,
      skippedClusters,
      runtimeMs: runtimeProvokingMs
    })
  });
}
