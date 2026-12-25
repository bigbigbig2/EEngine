import {
  cachedVertexFormatV5,
  geometryMeshletVertexBytesV5,
  GEOMETRY_V5_MESHLET_FLAGS,
  GEOMETRY_V5_MESHLET_HEADER_BYTES,
  GEOMETRY_V5_MESHLET_LAYOUT as M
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
  encodeProvokingMeshlet8BitDirect,
  packOfflineProvokingTrianglesU32,
  provokingMeshletExtraWords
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

// Reusable per-thread scratch buffers for single-pass conversion into GPU upload layout
// (0 intermediate provoking/position/header heap allocations; sliced to exact length on return).
const CONE_POS_SCRATCH = new Float32Array(128 * 3);
let repackScratchBuf = new ArrayBuffer(512 * 1024);
let repackScratchU8 = new Uint8Array(repackScratchBuf);
let repackScratchU32 = new Uint32Array(repackScratchBuf);
let repackScratchF32 = new Float32Array(repackScratchBuf);
let repackScratchView = new DataView(repackScratchBuf);

function ensureRepackScratch(requiredBytes: number): void {
  if (requiredBytes <= repackScratchBuf.byteLength) return;
  let nextBytes = repackScratchBuf.byteLength;
  while (nextBytes < requiredBytes) nextBytes *= 2;
  const nextBuf = new ArrayBuffer(nextBytes);
  const nextU8 = new Uint8Array(nextBuf);
  nextU8.set(repackScratchU8);
  repackScratchBuf = nextBuf;
  repackScratchU8 = nextU8;
  repackScratchU32 = new Uint32Array(nextBuf);
  repackScratchF32 = new Float32Array(nextBuf);
  repackScratchView = new DataView(nextBuf);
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
  /** Actual decoded render vertices checked against immutable asset AABB; listed assets are uncertified. Missing receipt is unknown. */
  readonly uncertifiedAssetRenderBounds?: readonly number[];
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
  const page = new DataView(descriptor.pageRecords.buffer, descriptor.pageRecords.byteOffset + pageId * 32, 32);
  const first = page.getUint32(16, true);
  const groups = page.getUint32(20, true);
  let bytes = 0;
  for (let group = first; group < first + groups; group++) {
    const at = control.groups + group * GEOMETRY_CONTROL_GROUP_BYTES;
    const begin = control.view.getUint32(at + 8, true);
    const count = control.view.getUint32(at + 12, true);
    const formatId = control.view.getUint32(at + 16, true);
    const format = cachedVertexFormatV5(descriptor.vertexFormats, formatId);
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
  return prepareResidentClusterPageSync(descriptor, pageId, bytes, options);
}

/**
 * Synchronous single-pass page conversion directly into the GPU upload layout (R1.09).
 * Preserves the compact wire format (3 B/tri + 2-bit rotCodes / raw 3 B/tri) and eliminates:
 *   - Pass 1/Pass 2 redundant group/meshlet/format decoding and per-meshlet provoking arrays
 *   - Second vertex position decode + SoA transpose for backface cone computation
 *   - Per-field DataView reads/writes on aligned V5 vertex/attribute/triangle streams
 */
export function prepareResidentClusterPageSync(
  descriptor: GeometryProductDescriptorV1,
  pageId: number,
  bytes: ArrayBuffer,
  options?: { readonly skipProvoking?: boolean; readonly queryBytes?: ArrayBuffer }
): ResidentClusterPage {
  const control = geometryControlIndex(descriptor);
  const directory = new DataView(
    descriptor.groupDirectory.buffer,
    descriptor.groupDirectory.byteOffset,
    descriptor.groupDirectory.byteLength
  );
  const page = new DataView(bytes);
  const pageU8 = new Uint8Array(bytes);
  const alignedPage = (bytes.byteLength & 3) === 0;
  const pageU32 = alignedPage ? new Uint32Array(bytes) : undefined;
  const pageU16 = alignedPage ? new Uint16Array(bytes) : undefined;
  const pageI16 = alignedPage ? new Int16Array(bytes) : undefined;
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

  const repackedGroupOffsets = new Uint32Array(groups);
  const repackedGroupBytes = new Uint32Array(groups);
  const skipProvoking = options?.skipProvoking === true;
  let offlineClusters = 0;
  let runtimeClusters = 0;
  let skippedClusters = 0;
  let runtimeProvokingMs = 0;
  let totalRepackedBytes = 0;

  const rasterRows = new Uint32Array(count * HOT_RASTER_CLUSTER_WORDS);
  const rasterI32 = new Int32Array(rasterRows.buffer);
  const rasterF32 = new Float32Array(rasterRows.buffer);
  const cullRows = new Uint32Array(count * HOT_CULL_CLUSTER_WORDS);
  const cullF32 = new Float32Array(cullRows.buffer);
  const coldRows = new Uint32Array(count * COLD_CLUSTER_META_WORDS);
  let cursor = 0;
  const uncertifiedAssetRenderBounds=new Set<number>();
  const assetRecords=new DataView(descriptor.assetRecords.buffer,descriptor.assetRecords.byteOffset,descriptor.assetRecords.byteLength);

  // Exact-leaf sequential original-triangle bases for VSM SW-OMM (ColdClusterMeta.reserved):
  // ONLY populated when a verified GeometryQueryPage explicitly proves `primitiveMode === 0`
  // (contiguous sequential source triangles). Never fabricate sequential indices without queryBytes
  // on web-runtime geometries whose meshlet clusterizer spatially reorders triangles!
  const queryPage: GeometryQueryPage | undefined =
    options?.queryBytes !== undefined
      ? decodeGeometryQueryPage(descriptor, pageId, options.queryBytes)
      : undefined;

  // Single fused pass: convert vertices + triangles + provoking tables directly into reusable scratch,
  // fill SoA positions inline for backface cone computation, and populate 3-stream cluster rows.
  for (let localGroup = 0; localGroup < groups; localGroup++) {
    const group = first + localGroup;
    const groupAt = control.groups + group * 80;
    const srcGroupOffset = directory.getUint32(group * 16 + 4, true);
    const dstGroupOffset = totalRepackedBytes;
    repackedGroupOffsets[localGroup] = dstGroupOffset;

    const meshletCount = page.getUint16(srcGroupOffset + 44, true);
    const vertexFormatId = page.getUint8(srcGroupOffset + 47);
    const meshletHeaderOffset = page.getUint32(srcGroupOffset + 48, true);
    const vertexDataOffset = page.getUint32(srcGroupOffset + 56, true);
    const format = cachedVertexFormatV5(descriptor.vertexFormats, vertexFormatId);
    // Validate format contract via canonical validator.
    residentClusterFormat(format.attributeMask, format.tangentSignEncoding);

    const headerEnd = meshletHeaderOffset + meshletCount * GEOMETRY_V5_MESHLET_HEADER_BYTES;
    let relCursor = (headerEnd + 3) & ~3;
    ensureRepackScratch(dstGroupOffset + relCursor + 16);
    repackScratchU8.set(pageU8.subarray(srcGroupOffset, srcGroupOffset + headerEnd), dstGroupOffset);
    if (relCursor > headerEnd) {
      repackScratchU8.fill(0, dstGroupOffset + headerEnd, dstGroupOffset + relCursor);
    }

    const assetId = control.view.getUint32(groupAt + 4, true);
    const assetAt=assetId*128;
    const lo=[assetRecords.getFloat32(assetAt+48,true),assetRecords.getFloat32(assetAt+52,true),assetRecords.getFloat32(assetAt+56,true)];
    const hi=[assetRecords.getFloat32(assetAt+60,true),assetRecords.getFloat32(assetAt+64,true),assetRecords.getFloat32(assetAt+68,true)];
    let certifiedAssetRenderBounds=!uncertifiedAssetRenderBounds.has(assetId)&&lo.every((x,i)=>Number.isFinite(x)&&Number.isFinite(hi[i])&&x<=hi[i]!);
    const clusterBegin = control.view.getUint32(groupAt + 8, true);
    const lodLevel = control.view.getUint32(groupAt + 20, true);
    const posScale = Math.pow(2, format.positionStepLog2);
    const attrMask = format.attributeMask;
    const hasNormal = (attrMask & 2) !== 0;
    const hasTangent = (attrMask & 4) !== 0;
    const hasUv0 = (attrMask & 8) !== 0;
    const hasUv1 = (attrMask & 16) !== 0;
    const hasColor = (attrMask & 32) !== 0;
    const signEncoding = format.tangentSignEncoding;
    const offlineLimit = Math.min(bytes.byteLength, srcGroupOffset + vertexDataOffset);

    for (let local = 0; local < meshletCount; local++, cursor++) {
      const mHeaderRel = meshletHeaderOffset + local * GEOMETRY_V5_MESHLET_HEADER_BYTES;
      const mAt = srcGroupOffset + mHeaderRel;
      const n = page.getUint8(mAt + M.vertexCount);
      const tCount = page.getUint8(mAt + M.triangleCount);
      const flags = page.getUint16(mAt + M.flags, true);
      const vertexByteOffset = page.getUint32(mAt + M.vertexByteOffset, true);
      const triangleByteOffset = page.getUint32(mAt + M.triangleByteOffset, true);
      const refineGroupId = page.getUint32(mAt + M.refineGroupId, true);
      const materialId = page.getUint32(mAt + M.materialId, true);
      const originX = page.getInt32(mAt + M.positionOrigin, true);
      const originY = page.getInt32(mAt + M.positionOrigin + 4, true);
      const originZ = page.getInt32(mAt + M.positionOrigin + 8, true);

      const wide = (flags & GEOMETRY_V5_MESHLET_FLAGS.widePosition) !== 0;
      const strideCode = residentAosStrideCode(attrMask, wide);
      const attrStrideWords = residentAosStrideWords(strideCode);
      const attrStrideBytes = attrStrideWords * 4;
      const srcVertexBase = srcGroupOffset + vertexByteOffset;
      const srcTriangleBase = srcGroupOffset + triangleByteOffset;
      const hasTriSpan = srcTriangleBase + tCount * 3 <= bytes.byteLength;

      // Check whether offline-baked ProvokingMeshlet8Bit tables are present (zero-alloc header inspect).
      let offlineValid = false;
      let offlineTablesOffset = 0;
      let offlineTablesBytes = 0;
      let offlineRotCodesOffset = 0;
      const canProvoke = !skipProvoking && n >= 1 && n <= 128 && tCount >= 1 && tCount <= 128;
      if (skipProvoking) {
        skippedClusters++;
      } else if (canProvoke && (flags & GEOMETRY_V5_MESHLET_FLAGS.provoking8Bit) !== 0) {
        const rotTriBytes = ((tCount * 3 + 3) >>> 2) * 4;
        const pHdrOff = srcTriangleBase + rotTriBytes;
        if (pHdrOff + 4 <= offlineLimit) {
          const totalSlots = page.getUint32(pHdrOff, true) & 0xffff;
          if (totalSlots >= tCount && totalSlots <= 256) {
            const tablesOff = pHdrOff + 4;
            const tablesLen = provokingMeshletExtraWords(tCount, totalSlots) * 4;
            const rotOff = tablesOff + tablesLen;
            const rotBytes = ((tCount + 15) >>> 4) * 4;
            if (rotOff + rotBytes <= offlineLimit) {
              offlineValid = true;
              offlineTablesOffset = tablesOff;
              offlineTablesBytes = tablesLen;
              offlineRotCodesOffset = rotOff;
            }
          }
        }
      }

      const posRel = relCursor;
      const posAbs = dstGroupOffset + posRel;
      const posBytes = n * (wide ? 12 : 8);
      const attrRel = posRel + posBytes;
      const attrAbs = dstGroupOffset + attrRel;
      const attrBytes = n * attrStrideBytes;
      const triRel = attrRel + attrBytes;
      const triAbs = dstGroupOffset + triRel;
      const triBytes = tCount * 4;
      const maxProvokingBytes = offlineValid
        ? offlineTablesBytes
        : canProvoke && hasTriSpan
          ? provokingMeshletExtraWords(tCount, Math.min(255, tCount + n)) * 4
          : 0;
      ensureRepackScratch(triAbs + triBytes + maxProvokingBytes + 16);

      // Patch repacked V5 meshlet header so GiSceneQuery/gi_exact_leaf reads the aligned AoS streams.
      const dstHdrOff = dstGroupOffset + mHeaderRel;
      if ((dstHdrOff & 3) === 0) {
        const dstHdrWord = dstHdrOff >>> 2;
        repackScratchU32[dstHdrWord + (M.vertexByteOffset >>> 2)] = posRel;
        repackScratchU32[dstHdrWord + (M.triangleByteOffset >>> 2)] = triRel;
      } else {
        repackScratchView.setUint32(dstHdrOff + M.vertexByteOffset, posRel, true);
        repackScratchView.setUint32(dstHdrOff + M.triangleByteOffset, triRel, true);
      }

      // Repack positions (8 B/v standard u16x3 + bit16 tangent sign, or 12 B/v wide u32x3)
      // and attributes into aligned AoS words while filling SoA positions for backface cone fit.
      const srcZBase = srcVertexBase + format.positionZOffset * n;
      const srcSignBitBase = srcVertexBase + n * format.streamBytesPerVertex;
      const srcHighBase = srcSignBitBase + (signEncoding === 1 ? ((n + 7) >>> 3) : 0);
      const srcNormalBase = srcVertexBase + format.normalOffset * n;
      const srcTangentBase = srcVertexBase + format.tangentOffset * n;
      const srcUv0Base = srcVertexBase + format.uv0Offset * n;
      const srcUv1Base = srcVertexBase + format.uv1Offset * n;
      const srcColorBase = srcVertexBase + format.colorOffset * n;
      const srcSignI16Base = srcVertexBase + (format.positionZOffset + 2) * n;

      const canComputeCone =
        hasTriSpan &&
        n >= 3 &&
        tCount >= 1 &&
        srcVertexBase + geometryMeshletVertexBytesV5(n, format, wide) <= bytes.byteLength;
      const conePos = canComputeCone ? (n <= 128 ? CONE_POS_SCRATCH : new Float32Array(n * 3)) : undefined;
      const coneY = n;
      const coneZ = n * 2;
      const alignedSrc = pageU32 !== undefined && (srcVertexBase & 3) === 0;
      const dstU32 = repackScratchU32;
      const dstF32 = repackScratchF32;
      let posWord = posAbs >>> 2;
      let attrWord = attrAbs >>> 2;

      if (alignedSrc) {
        const xyW = srcVertexBase >>> 2;
        const zH = srcZBase >>> 1;
        const normW = srcNormalBase >>> 2;
        const tangW = srcTangentBase >>> 2;
        const uv0W = srcUv0Base >>> 2;
        const uv1W = srcUv1Base >>> 2;
        const colW = srcColorBase >>> 2;
        const signI16H = srcSignI16Base >>> 1;
        const u32 = pageU32;
        const u16 = pageU16!;
        const i16 = pageI16!;

        for (let v = 0; v < n; v++) {
          const xyWord = u32[xyW + v]!;
          const zLow = u16[zH + v]!;
          let tangentSign = 1.0;
          if (hasTangent) {
            if (signEncoding === 1) {
              tangentSign = ((pageU8[srcSignBitBase + (v >>> 3)]! >>> (v & 7)) & 1) !== 0 ? -1.0 : 1.0;
            } else {
              const s = i16[signI16H + v]! / 32767.0;
              tangentSign = s < -1.0 ? -1.0 : s;
            }
          }
          if (wide) {
            const hBase = srcHighBase + v * 6;
            const hXy = page.getUint32(hBase, true);
            const hZ = page.getUint16(hBase + 4, true);
            const x = ((xyWord & 0xffff) | ((hXy & 0xffff) << 16)) >>> 0;
            const y = ((xyWord >>> 16) | (hXy & 0xffff0000)) >>> 0;
            const z = (zLow | (hZ << 16)) >>> 0;
            dstU32[posWord++] = x;
            dstU32[posWord++] = y;
            dstU32[posWord++] = z;
            if (conePos !== undefined) {
              conePos[v] = (originX + x) * posScale;
              conePos[coneY + v] = (originY + y) * posScale;
              conePos[coneZ + v] = (originZ + z) * posScale;
            }
          } else {
            dstU32[posWord++] = xyWord;
            dstU32[posWord++] = (zLow | (tangentSign < 0 ? 0x10000 : 0)) >>> 0;
            if (conePos !== undefined) {
              conePos[v] = (originX + (xyWord & 0xffff)) * posScale;
              conePos[coneY + v] = (originY + (xyWord >>> 16)) * posScale;
              conePos[coneZ + v] = (originZ + zLow) * posScale;
            }
          }

          if (attrStrideWords !== 0) {
            const normalWord = hasNormal ? u32[normW + v]! : 0;
            const uv0Word = hasUv0 ? u32[uv0W + v]! : 0;
            if (strideCode === RESIDENT_AOS_STRIDE_8B) {
              dstU32[attrWord++] = normalWord;
              dstU32[attrWord++] = uv0Word;
            } else {
              dstU32[attrWord++] = normalWord;
              dstU32[attrWord++] = hasTangent ? u32[tangW + v]! : 0;
              dstU32[attrWord++] = uv0Word;
              if (strideCode === RESIDENT_AOS_STRIDE_24B) {
                dstU32[attrWord++] = hasUv1 ? u32[uv1W + v]! : 0;
                dstU32[attrWord++] = hasColor ? u32[colW + v]! : 0xffffffff;
                dstF32[attrWord++] = tangentSign;
              }
            }
          }
        }
      } else {
        for (let v = 0; v < n; v++) {
          const xyWord = page.getUint32(srcVertexBase + v * 4, true);
          const zLow = page.getUint16(srcZBase + v * 2, true);
          let tangentSign = 1.0;
          if (hasTangent) {
            if (signEncoding === 1) {
              tangentSign = ((pageU8[srcSignBitBase + (v >>> 3)]! >>> (v & 7)) & 1) !== 0 ? -1.0 : 1.0;
            } else {
              const s = page.getInt16(srcSignI16Base + v * 2, true) / 32767.0;
              tangentSign = s < -1.0 ? -1.0 : s;
            }
          }
          if (wide) {
            const hBase = srcHighBase + v * 6;
            const hXy = page.getUint32(hBase, true);
            const hZ = page.getUint16(hBase + 4, true);
            const x = ((xyWord & 0xffff) | ((hXy & 0xffff) << 16)) >>> 0;
            const y = ((xyWord >>> 16) | (hXy & 0xffff0000)) >>> 0;
            const z = (zLow | (hZ << 16)) >>> 0;
            dstU32[posWord++] = x;
            dstU32[posWord++] = y;
            dstU32[posWord++] = z;
            if (conePos !== undefined) {
              conePos[v] = (originX + x) * posScale;
              conePos[coneY + v] = (originY + y) * posScale;
              conePos[coneZ + v] = (originZ + z) * posScale;
            }
          } else {
            dstU32[posWord++] = xyWord;
            dstU32[posWord++] = (zLow | (tangentSign < 0 ? 0x10000 : 0)) >>> 0;
            if (conePos !== undefined) {
              conePos[v] = (originX + (xyWord & 0xffff)) * posScale;
              conePos[coneY + v] = (originY + (xyWord >>> 16)) * posScale;
              conePos[coneZ + v] = (originZ + zLow) * posScale;
            }
          }

          if (attrStrideWords !== 0) {
            const normalWord = hasNormal ? page.getUint32(srcNormalBase + v * 4, true) : 0;
            const uv0Word = hasUv0 ? page.getUint32(srcUv0Base + v * 4, true) : 0;
            if (strideCode === RESIDENT_AOS_STRIDE_8B) {
              dstU32[attrWord++] = normalWord;
              dstU32[attrWord++] = uv0Word;
            } else {
              dstU32[attrWord++] = normalWord;
              dstU32[attrWord++] = hasTangent ? page.getUint32(srcTangentBase + v * 4, true) : 0;
              dstU32[attrWord++] = uv0Word;
              if (strideCode === RESIDENT_AOS_STRIDE_24B) {
                dstU32[attrWord++] = hasUv1 ? page.getUint32(srcUv1Base + v * 4, true) : 0;
                dstU32[attrWord++] = hasColor ? page.getUint32(srcColorBase + v * 4, true) : 0xffffffff;
                dstF32[attrWord++] = tangentSign;
              }
            }
          }
        }
      }

      // Convert compact 3 B/tri (+ 2-bit rotCodes) directly into aligned 4 B/tri upload words + provoking tables in one pass.
      const triWord = triAbs >>> 2;
      let hasProvoking = false;
      let provokingBytes = 0;
      if (offlineValid) {
        offlineClusters++;
        hasProvoking = true;
        provokingBytes = offlineTablesBytes;
        packOfflineProvokingTrianglesU32(pageU8, srcTriangleBase, offlineRotCodesOffset, tCount, dstU32, triWord);
        repackScratchU8.set(
          pageU8.subarray(offlineTablesOffset, offlineTablesOffset + offlineTablesBytes),
          triAbs + triBytes
        );
      } else if (canProvoke && hasTriSpan) {
        const t0 = performance.now();
        const extraWords = encodeProvokingMeshlet8BitDirect(pageU8, srcTriangleBase, tCount, n, dstU32, triWord);
        runtimeProvokingMs += performance.now() - t0;
        runtimeClusters++;
        hasProvoking = true;
        provokingBytes = extraWords * 4;
      } else {
        if (hasTriSpan) {
          let srcT = srcTriangleBase;
          for (let t = 0; t < tCount; t++, srcT += 3) {
            dstU32[triWord + t] = (pageU8[srcT]! | (pageU8[srcT + 1]! << 8) | (pageU8[srcT + 2]! << 16)) >>> 0;
          }
        } else {
          dstU32.fill(0, triWord, triWord + tCount);
        }
      }
      relCursor = triRel + triBytes + provokingBytes;

      // Stream 1: HotRasterCluster (32 B = 8 words; payload word offset & bank patched on upload).
      const rAt = cursor * HOT_RASTER_CLUSTER_WORDS;
      rasterRows[rAt] = posAbs >>> 2;
      rasterRows[rAt + 1] = attrAbs >>> 2;
      rasterRows[rAt + 2] = triAbs >>> 2;
      rasterRows[rAt + 3] = packHotRasterCountsFormatFlags(
        n,
        tCount,
        attrMask,
        strideCode,
        0,
        wide,
        hasProvoking
      );
      rasterI32[rAt + 4] = originX;
      rasterI32[rAt + 5] = originY;
      rasterI32[rAt + 6] = originZ;
      rasterF32[rAt + 7] = posScale;

      // Reuse the exact decoded render coordinates already produced for cone fit.
      // GPU resident_position uses signed i32 add, f32 conversion and power-of-two scale.
      // Wide/wrapping/unknown variants are legal render inputs but not certified here.
      if(certifiedAssetRenderBounds){
        if(!conePos||wide||originX>2147483647-65535||originY>2147483647-65535||originZ>2147483647-65535||
          !Number.isFinite(posScale)||posScale<2**-126)certifiedAssetRenderBounds=false;
        else for(let axis=0;axis<3&&certifiedAssetRenderBounds;axis++)for(let v=0;v<n;v++){
          const value=conePos[axis*n+v]!;
          if(!Number.isFinite(value)||value<lo[axis]!||value>hi[axis]!){certifiedAssetRenderBounds=false;break;}
        }
      }

      // Stream 2: HotCullCluster (32 B = 8 words; refineGroupId inlined -> 0 bank reads in culling!).
      const cAt = cursor * HOT_CULL_CLUSTER_WORDS;
      cullF32[cAt] = page.getFloat32(mAt + M.bboxMin, true);
      cullF32[cAt + 1] = page.getFloat32(mAt + M.bboxMin + 4, true);
      cullF32[cAt + 2] = page.getFloat32(mAt + M.bboxMin + 8, true);
      cullRows[cAt + 3] =
        conePos !== undefined ? computeResidentClusterCone(conePos, n, pageU8, tCount, srcTriangleBase) : 0;
      cullF32[cAt + 4] = page.getFloat32(mAt + M.bboxMax, true);
      cullF32[cAt + 5] = page.getFloat32(mAt + M.bboxMax + 4, true);
      cullF32[cAt + 6] = page.getFloat32(mAt + M.bboxMax + 8, true);
      cullRows[cAt + 7] = refineGroupId >>> 0;

      // Stream 3: ColdClusterMeta (16 B = 4 words). Word 2 stores verified sequential LOD0 triangle start for VSM SW-OMM.
      const clusterId = clusterBegin + local;
      let firstTri = 0xffffffff;
      if (lodLevel === 0 && queryPage !== undefined) {
        const ctrlAt = control.clusters + clusterId * 16;
        if (control.view.getUint32(ctrlAt, true) === 0xffffffff) {
          const record = geometryQueryPageRecord(queryPage, clusterId);
          const at = 64 + record * 20;
          const primitiveMode = queryPage.view.getUint32(at + 4, true);
          firstTri = primitiveMode === 0 ? queryPage.view.getUint32(at + 8, true) : 0xffffffff;
        }
      }
      const mAtCold = cursor * COLD_CLUSTER_META_WORDS;
      coldRows[mAtCold] = 0; // generation patched on heap allocate
      coldRows[mAtCold + 1] = clusterId >>> 0;
      coldRows[mAtCold + 2] = firstTri >>> 0;
      coldRows[mAtCold + 3] = ((materialId & 0xffff) << 16) >>> 0; // low 16 bits product patched on allocate
    }

    if(!certifiedAssetRenderBounds)uncertifiedAssetRenderBounds.add(assetId);
    const alignedGroupBytes = (relCursor + 15) & ~15;
    if (alignedGroupBytes > relCursor) {
      ensureRepackScratch(dstGroupOffset + alignedGroupBytes);
      repackScratchU8.fill(0, dstGroupOffset + relCursor, dstGroupOffset + alignedGroupBytes);
    }
    repackedGroupBytes[localGroup] = alignedGroupBytes;
    totalRepackedBytes += alignedGroupBytes;
  }

  if (totalRepackedBytes < 16) {
    ensureRepackScratch(16);
    repackScratchU8.fill(0, totalRepackedBytes, 16);
    totalRepackedBytes = 16;
  } else {
    const alignedTotal = (totalRepackedBytes + 15) & ~15;
    if (alignedTotal > totalRepackedBytes) {
      ensureRepackScratch(alignedTotal);
      repackScratchU8.fill(0, totalRepackedBytes, alignedTotal);
    }
    totalRepackedBytes = alignedTotal;
  }
  const repackedBytes = repackScratchBuf.slice(0, totalRepackedBytes);

  return Object.freeze({
    rasterRows,
    cullRows,
    coldRows,
    repackedBytes,
    repackedGroupOffsets,
    repackedGroupBytes,
    groupFirstCluster,
    uncertifiedAssetRenderBounds:Object.freeze([...uncertifiedAssetRenderBounds]),
    provokingStats: Object.freeze({
      offlineClusters,
      runtimeClusters,
      skippedClusters,
      runtimeMs: runtimeProvokingMs
    })
  });
}
