import { decodeVertexFormatV5, geometryMeshletVertexBytesV5, GEOMETRY_V5_MESHLET_HEADER_BYTES, GEOMETRY_V5_MESHLET_LAYOUT as M, GEOMETRY_V5_MESHLET_FLAGS } from "../GeometryAbiV5.js";
import {
  decodeGroupHeaderV4,
  OEGPACK_V4_PAGE_BYTES,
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

/** Validate compact geometry layout before publication, without expanding attributes.
 * Vertex values are trusted from the cook's page validation (see the meshlet loop).
 * Startup admission and runtime streaming share this single numeric owner. */
export function prepareProductResidentAttributes(
  descriptor: GeometryProductDescriptorV1,
  pageId: number,
  bytes: ArrayBuffer,
  queryBytes?: ArrayBuffer,
  /** Diagnostic: receives the setup time (directories, cached indices, query page). */
  timing?: { setupMs: number; indexMs: number }
): ProductResidentPage {
  const setupStarted = timing ? performance.now() : 0;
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
  const indexStarted = timing ? performance.now() : 0;
  // Whole-Product scans, cached per descriptor object.
  const workload = geometryProductWorkload(descriptor);
  const index = geometryControlIndex(descriptor);
  if (timing) {
    timing.indexMs = performance.now() - indexStarted;
  }
  const query = index.view;
  const queryPage =
    queryBytes === undefined ? undefined : decodeGeometryQueryPage(descriptor, pageId, queryBytes);
  const queryGeometry = queryPage === undefined ? undefined : new Uint8Array(queryPage.clusterCount * 32);
  const geometry = queryGeometry === undefined ? undefined : new DataView(queryGeometry.buffer);
  let queryCursor = 0;
  const groupBounds = new Float32Array(pageRecord.groupCount * 6);
  const refineEdges: number[] = [];
  if (timing) {
    timing.setupMs = performance.now() - setupStarted;
  }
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
      header.meshletHeaderOffset + header.meshletCount * GEOMETRY_V5_MESHLET_HEADER_BYTES >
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
    const format = decodeVertexFormatV5(formats, header.vertexFormatId * 16);
    for (let local = 0; local < header.meshletCount; local++) {
      // Fields are read in place: no header object or bound arrays per meshlet.
      const at = offset + header.meshletHeaderOffset + local * GEOMETRY_V5_MESHLET_HEADER_BYTES;
      const vertexCount = page.getUint8(at + M.vertexCount);
      const meshletTriangles = page.getUint8(at + M.triangleCount);
      const vertexByteOffset = page.getUint32(at + M.vertexByteOffset, true);
      const triangleByteOffset = page.getUint32(at + M.triangleByteOffset, true);
      const refineGroupId = page.getUint32(at + M.refineGroupId, true);
      if (
        vertexCount < 1 ||
        vertexCount > 128 ||
        meshletTriangles < 1 ||
        meshletTriangles > 128 ||
        vertexByteOffset < header.vertexDataOffset ||
        ((offset + vertexByteOffset) & 3) !== 0 ||
        vertexByteOffset + geometryMeshletVertexBytesV5(vertexCount, format, (page.getUint16(at + M.flags, true) & GEOMETRY_V5_MESHLET_FLAGS.widePosition) !== 0) > payload ||
        triangleByteOffset < header.triangleDataOffset ||
        triangleByteOffset + meshletTriangles * 3 > header.vertexDataOffset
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
        (packed & 65535) !== meshletTriangles ||
        packed >>> 16 !== vertexCount ||
        query.getUint32(index.clusters + cluster * 16, true) !== refineGroupId ||
        (queryPage !== undefined &&
          (queryCursor >= queryPage.clusterCount ||
            queryPage.view.getUint32(64 + queryCursor * 20, true) !== cluster))
      ) {
        throw new Error("Query graph, identity page and shared meshlet disagree");
      }
      geometry?.setUint32(queryCursor * 32, page.getUint32(at + M.materialId, true), true);
      for (let axis = 0; axis < 3; axis++) {
        const low = page.getFloat32(at + M.bboxMin + axis * 4, true),
          high = page.getFloat32(at + M.bboxMax + axis * 4, true);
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
      triangleCount += meshletTriangles;
      // The refine id names the finer group this coarse meshlet simplifies, so
      // the pair is (fine group, this coarse group). Roots carry no refine id.
      if (refineGroupId !== 0xffffffff) {
        refineEdges.push(refineGroupId, group);
      }
      // Local indices and vertex values are not rescanned here. Every page that
      // reaches this point is content-authenticated (encoded block SHA-256 against
      // the Product directory, or a decoded SHA-256), and those exact bytes passed
      // the cook's ValidateOegPackV4File: local indices below vertexCount, finite
      // positions inside meshlet, group and query bounds, finite half-float UVs.
      // validateDecodedPage still bounds every local index on the decode path.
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
