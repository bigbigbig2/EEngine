import { decodeVertexFormatV4, geometryVertexPayloadBytes } from "../GeometryAbiV4.js";
import {
  decodeGroupHeaderV4,
  decodeMeshletHeaderV4,
  OEGPACK_V4_PAGE_BYTES,
  OEGPACK_V4_MESHLET_HEADER_BYTES
} from "../GeometryAbiV4.js";
import { decodeGeometryProductPageRecordV1, type GeometryProductDescriptorV1 } from "./GeometryProductV1.js";
import { geometryProductWorkload } from "./GeometryProductWorkload.js";
import { geometryControlIndex } from "./GeometryControlIndex.js";
import { prepareResidentClusterPage, type ResidentClusterPage } from "./ResidentClusterPage.js";
import type { GeometryPageProductV1 } from "./GeometryProductV1.js";
import { assertAssetWorkerResult } from "../codec/AssetWorkerPool.js";
import { geometryPagePayloadBytes } from "./GeometryPagePayload.js";
import {
  geometryQueryIndex,
  decodeGeometryQueryPage,
  geometryQueryContentHash
} from "./GeometryQueryProduct.js";
export { geometryQueryContentHash } from "./GeometryQueryProduct.js";

const preparedPages = new WeakMap<GeometryPageProductV1, ProductResidentPage>();
/** Typed-array position reads match DataView little-endian reads only on LE hosts. */
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const pageCredits = new WeakMap<GeometryPageProductV1, () => void>();
const drawPages = new WeakMap<ArrayBuffer, Map<boolean, Promise<ResidentClusterPage>>>();

export function prepareResidentDrawPage(descriptor: GeometryProductDescriptorV1,
  pageId: number, bytes: ArrayBuffer, provoking: boolean): Promise<ResidentClusterPage> {
  let variants = drawPages.get(bytes);
  if (!variants) { variants = new Map(); drawPages.set(bytes, variants); }
  let pending = variants.get(provoking);
  if (!pending) {
    pending = prepareResidentClusterPage(descriptor, pageId, bytes, provoking);
    variants.set(provoking, pending);
    void pending.catch(() => variants.delete(provoking));
  }
  return pending;
}

/** Internal ready ownership ends after staging, bootstrap upload, or discard. */
export function releasePreparedPage(page: GeometryPageProductV1): void {
  pageCredits.get(page)?.();
  pageCredits.delete(page);
}

export function importPreparedResidentPage(
  receipt: unknown,
  page: GeometryPageProductV1,
  prepared: ProductResidentPage,
  release?: () => void
): void {
  assertAssetWorkerResult(receipt);
  if (
    page.bytes.byteLength < 1 ||
    page.bytes.byteLength > OEGPACK_V4_PAGE_BYTES ||
    typeof prepared.controlContentHash !== "string" ||
    !/^[0-9a-f]{64}$/.test(prepared.controlContentHash) ||
    prepared.groupBounds.length !== prepared.groupCount * 6 ||
    prepared.rawPayloadBytes < 1 ||
    prepared.rawPayloadBytes > page.bytes.byteLength ||
    prepared.uploadBytes !== prepared.rawPayloadBytes ||
    prepared.refineEdges.length % 2 !== 0 ||
    !Number.isSafeInteger(prepared.triangleCount)
  ) {
    throw new Error("Cooked resident page receipt extent is invalid");
  }
  preparedPages.set(page, Object.freeze(prepared));
  if (release) {
    pageCredits.set(page, release);
  }
}

export function preparedResidentPage(page: GeometryPageProductV1): ProductResidentPage | undefined {
  return preparedPages.get(page);
}

export interface ProductResidentPage {
  readonly draw?: ResidentClusterPage;
  /** Query metadata against which the worker validated the decoded payload. */
  readonly controlContentHash: string;
  readonly queryBytes?: ArrayBuffer;
  readonly queryGeometry?: Uint8Array;
  readonly rawPayloadBytes: number;
  readonly uploadBytes: number;
  readonly triangleCount: number;
  /** Group id covered first by this page. Page groups are a contiguous range. */
  readonly groupBegin: number;
  readonly groupCount: number;
  /** Object-space AABB per page-local group: 6 floats (min xyz, max xyz). */
  readonly groupBounds: Float32Array;
  /** Product-local refine edges as (fineRefineGroupId, coarseGroupId) pairs. A
   * coarse meshlet's refineGroupId names the *finer* group it simplifies, so the
   * pair reads "coarse group is a parent of fine group". */
  readonly refineEdges: Uint32Array;
}

/** Validate compact geometry before publication, without expanding attributes.
 * Startup admission and runtime streaming share this single numeric owner. */
export function prepareProductResidentAttributes(
  descriptor: GeometryProductDescriptorV1,
  pageId: number,
  bytes: ArrayBuffer,
  queryBytes?: ArrayBuffer
): ProductResidentPage {
  const page = new DataView(bytes);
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
  if (bytes.byteLength !== geometryPagePayloadBytes(descriptor, pageId)) {
    throw new RangeError("Product resident page must be 256 KiB");
  }
  const rawPayloadBytes = geometryPagePayloadBytes(descriptor, pageId);
  let triangleCount = 0;
  const pageRecord = decodeGeometryProductPageRecordV1(descriptor, pageId);
  const workload = geometryProductWorkload(descriptor);
  const index = geometryControlIndex(descriptor);
  const query = index.view;
  const queryPage =
    queryBytes === undefined ? undefined : decodeGeometryQueryPage(descriptor, pageId, queryBytes);
  const queryGeometry = queryPage === undefined ? undefined : new Uint8Array(queryPage.clusterCount * 32);
  const geometry = queryGeometry === undefined ? undefined : new DataView(queryGeometry.buffer);
  let queryCursor = 0;
  const groupBounds = new Float32Array(pageRecord.groupCount * 6);
  const refineEdges: number[] = [];
  const pageBytes = new Uint8Array(bytes);
  // Per-axis tightest enclosing bound of meshlet, group and query graph. A
  // NaN bound never rejected a coordinate before (comparisons were false), so
  // it is skipped here; every finite bound still applies.
  const low = new Float64Array(3);
  const high = new Float64Array(3);
  for (let group = pageRecord.firstGroup; group < pageRecord.firstGroup + pageRecord.groupCount; group++) {
    const offset = directory.getUint32(group * 16 + 4, true);
    const payload = directory.getUint32(group * 16 + 8, true);
    if (offset + payload > bytes.byteLength) {
      throw new RangeError("Product group exceeds the decoded page");
    }
    const header = decodeGroupHeaderV4(page, offset);
    if (
      header.payloadBytes !== payload ||
      header.meshletCount < 1 ||
      header.meshletCount > 128 ||
      header.meshletHeaderOffset < 64 ||
      header.meshletHeaderOffset + header.meshletCount * OEGPACK_V4_MESHLET_HEADER_BYTES >
        header.triangleDataOffset ||
      header.triangleDataOffset > header.vertexDataOffset ||
      header.vertexDataOffset > payload ||
      header.vertexFormatId * 16 + 16 > formats.byteLength
    ) {
      throw new RangeError("Product resident group layout is invalid");
    }
    if (header.meshletCount !== workload.groupMeshletCounts[group]) {
      throw new RangeError("Product page meshlet count disagrees with its hierarchy work bound");
    }
    const localGroup = group - pageRecord.firstGroup;
    const bounds = header.bboxMin;
    const boundsMax = header.bboxMax;
    for (let axis = 0; axis < 3; axis++) {
      groupBounds[localGroup * 6 + axis] = bounds[axis]!;
      groupBounds[localGroup * 6 + 3 + axis] = boundsMax[axis]!;
    }
    const format = decodeVertexFormatV4(formats, header.vertexFormatId * 16);
    const mask = format.attributeMask;
    const hasUv0 = (mask & 8) !== 0,
      hasUv1 = (mask & 16) !== 0;
    for (let local = 0; local < header.meshletCount; local++) {
      const meshlet = decodeMeshletHeaderV4(
        page,
        offset + header.meshletHeaderOffset + local * OEGPACK_V4_MESHLET_HEADER_BYTES
      );
      if (
        meshlet.vertexCount < 1 ||
        meshlet.vertexCount > 128 ||
        meshlet.triangleCount < 1 ||
        meshlet.triangleCount > 128 ||
        meshlet.vertexByteOffset < header.vertexDataOffset ||
        ((offset + meshlet.vertexByteOffset) & 3) !== 0 ||
        meshlet.vertexByteOffset + geometryVertexPayloadBytes(meshlet.vertexCount, format) > payload ||
        meshlet.triangleByteOffset < header.triangleDataOffset ||
        meshlet.triangleByteOffset + meshlet.triangleCount * 3 > header.vertexDataOffset
      ) {
        throw new RangeError("Product resident meshlet layout is invalid");
      }
      const graphAt = index.groups + group * 80;
      const cluster = query.getUint32(graphAt + 8, true) + local;
      const packed = query.getUint32(index.clusters + cluster * 16 + 4, true);
      if (
        query.getUint32(graphAt, true) !== pageId ||
        query.getUint32(graphAt + 12, true) !== header.meshletCount ||
        query.getUint32(graphAt + 16, true) !== header.vertexFormatId ||
        query.getUint32(graphAt + 20, true) !== header.lodLevel ||
        (packed & 65535) !== meshlet.triangleCount ||
        packed >>> 16 !== meshlet.vertexCount ||
        query.getUint32(index.clusters + cluster * 16, true) !== meshlet.refineGroupId ||
        (queryPage !== undefined &&
          (queryCursor >= queryPage.clusterCount ||
            queryPage.view.getUint32(64 + queryCursor * 20, true) !== cluster))
      ) {
        throw new Error("Query graph, identity page and shared meshlet disagree");
      }
      geometry?.setUint32(queryCursor * 32, meshlet.materialId, true);
      for (let axis = 0; axis < 3; axis++) {
        const low = meshlet.bboxMin[axis]!,
          high = meshlet.bboxMax[axis]!;
        if (
          !Number.isFinite(low) ||
          !Number.isFinite(high) ||
          low > high ||
          query.getFloat32(graphAt + 48 + axis * 4, true) > low ||
          query.getFloat32(graphAt + 60 + axis * 4, true) < high
        )
          throw new Error("Query graph does not enclose shared meshlet");
        geometry?.setFloat32(queryCursor * 32 + 4 + axis * 4, low, true);
        geometry?.setFloat32(queryCursor * 32 + 16 + axis * 4, high, true);
      }
      queryCursor++;
      triangleCount += meshlet.triangleCount;
      // The refine id names the finer group this coarse meshlet simplifies, so
      // the pair is (fine group, this coarse group). Roots carry no refine id.
      if (meshlet.refineGroupId !== 0xffffffff) {
        refineEdges.push(meshlet.refineGroupId, group);
      }
      const triStart = offset + meshlet.triangleByteOffset;
      const triEnd = triStart + meshlet.triangleCount * 3;
      const vCount = meshlet.vertexCount;
      if (triEnd > pageBytes.length) {
        throw new RangeError("Offset is outside the bounds of the DataView");
      }
      for (let corner = triStart; corner < triEnd; corner++) {
        if (pageBytes[corner]! >= vCount) {
          throw new RangeError("Product triangle references a missing resident vertex");
        }
      }
      const vertexBase = offset + meshlet.vertexByteOffset;
      for (let axis = 0; axis < 3; axis++) {
        let lo = -Infinity;
        let hi = Infinity;
        for (const bound of [
          meshlet.bboxMin[axis]!,
          header.bboxMin[axis]!,
          query.getFloat32(graphAt + 48 + axis * 4, true),
        ]) {
          if (bound > lo) {
            lo = bound;
          }
        }
        for (const bound of [
          meshlet.bboxMax[axis]!,
          header.bboxMax[axis]!,
          query.getFloat32(graphAt + 60 + axis * 4, true),
        ]) {
          if (bound < hi) {
            hi = bound;
          }
        }
        low[axis] = lo;
        high[axis] = hi;
      }
      // SoA positions: axis-major runs of vertexCount floats from a 4-aligned base.
      const positions =
        LITTLE_ENDIAN && vertexBase + vCount * 12 <= bytes.byteLength
          ? new Float32Array(bytes, vertexBase, vCount * 3)
          : undefined;
      for (let vertex = 0; vertex < meshlet.vertexCount; vertex++) {
        const at = vertexBase + vertex * 4;
        for (let axis = 0; axis < 3; axis++) {
          const coordinate = positions
            ? positions[axis * vCount + vertex]!
            : page.getFloat32(at + axis * vCount * 4, true);
          if (!Number.isFinite(coordinate)) {
            throw new RangeError("Product resident attributes contain nonfinite position values");
          }
          if (coordinate < low[axis]! || coordinate > high[axis]!) {
            throw new RangeError("Product query/shared bounds do not contain decoded vertex");
          }
        }
        // Half-float exponent 31 represents infinity or NaN. Integer normal,
        // tangent and color encodings always decode to finite bounded values.
        for (let set = 0; set < 2; set++) {
          const present = set === 0 ? hasUv0 : hasUv1;
          if (present) {
            const uv = at + (set === 0 ? format.uv0Offset : format.uv1Offset) * meshlet.vertexCount;
            if (
              (page.getUint16(uv, true) & 0x7c00) === 0x7c00 ||
              (page.getUint16(uv + 2, true) & 0x7c00) === 0x7c00
            ) {
              throw new RangeError("Product resident attributes contain nonfinite UV values");
            }
          }
        }
      }
    }
  }
  if (pageRecord.groupCount === 0) {
    throw new RangeError("Product resident page has no groups");
  }
  if (queryPage !== undefined && queryCursor !== queryPage.clusterCount)
    throw new Error("Query page does not cover every resident meshlet");
  return Object.freeze({
    queryBytes,
    queryGeometry,
    controlContentHash: geometryQueryContentHash(descriptor),
    rawPayloadBytes,
    uploadBytes: rawPayloadBytes,
    triangleCount,
    groupBegin: pageRecord.firstGroup,
    groupCount: pageRecord.groupCount,
    groupBounds,
    refineEdges: Uint32Array.from(refineEdges)
  });
}
