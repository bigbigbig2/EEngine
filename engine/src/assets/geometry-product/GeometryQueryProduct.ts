import type { GeometryProductDescriptorV1 } from "./GeometryProductV1.js";
import {
  hierarchyNodeGroupIdV4,
  hierarchyNodeIsGroupV4,
  hierarchyNodeMeshletCountV4
} from "../GeometryAbiV4.js";

export const GEOMETRY_QUERY_VERSION = 5;
export const GEOMETRY_QUERY_INDEX_HEADER_BYTES = 128;
export const GEOMETRY_QUERY_GROUP_BYTES = 64;
export const GEOMETRY_QUERY_CLUSTER_BYTES = 8;
export const GEOMETRY_QUERY_PAGE_DIRECTORY_BYTES = 48;
const INVALID = 0xffffffff;

export interface GeometryQueryIndex {
  readonly bytes: Uint8Array;
  readonly view: DataView;
  readonly groupCount: number;
  readonly clusterCount: number;
  readonly pageCount: number;
  readonly assetCount: number;
  readonly groups: number;
  readonly clusters: number;
  readonly pages: number;
  /** CSR incoming edges: fine GroupID -> coarse ClusterIDs. The same array
   * serves replacement cohorts and ancestor closure, without expanded edges. */
  readonly incomingOffsets: Uint32Array;
  readonly incomingClusters: Uint32Array;
  readonly roots: Uint32Array;
}

export interface GeometryQueryPage {
  readonly bytes: Uint8Array;
  readonly view: DataView;
  readonly pageId: number;
  readonly clusterCount: number;
  readonly data: number;
  readonly firstCluster: number;
}

const indices = new WeakMap<GeometryProductDescriptorV1, GeometryQueryIndex>();
const verifiedIndices = new WeakSet<GeometryQueryIndex>();

export function importGeometryQueryIndex(
  descriptor: GeometryProductDescriptorV1,
  data: Omit<GeometryQueryIndex, "bytes" | "view">
): void {
  const bytes = descriptor.queryIndex;
  const index = Object.freeze({
    ...data,
    bytes,
    view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  });
  indices.set(descriptor, index);
  verifiedIndices.add(index);
}

export function validateGeometryQueryIndex(descriptor: GeometryProductDescriptorV1): GeometryQueryIndex {
  const bytes = descriptor.queryIndex;
  if (!(bytes instanceof Uint8Array) || bytes.length < 128 || bytes.length > 32 * 1024 ** 2) {
    throw new RangeError("Query index exceeds the admitted root capacity");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const read = (at: number) => view.getUint32(at, true);
  if (
    read(0) !== 0x3549474f ||
    read(4) !== GEOMETRY_QUERY_VERSION ||
    read(8) !== 128 ||
    read(12) !== bytes.length ||
    !bytes.subarray(16, 48).every((value, index) => value === descriptor.recipeHash[index]) ||
    read(76) !== 0 ||
    bytes.subarray(112, 128).some((value) => value !== 0)
  ) {
    throw new Error("Unsupported query index version, recipe or static revision; recook source");
  }
  const groupCount = read(48),
    clusterCount = read(52),
    pageCount = read(56),
    assetCount = read(60);
  const groups = read(64),
    clusters = read(68),
    pages = read(72);
  if (
    groups !== 128 ||
    clusters !== groups + groupCount * 64 ||
    pages !== clusters + clusterCount * 8 ||
    pages + pageCount * 48 !== bytes.length ||
    groupCount !== descriptor.groupDirectory.length / 16 ||
    pageCount !== descriptor.pageRecords.length / 32 ||
    assetCount !== descriptor.assetRecords.length / 128 ||
    groupCount < 1 ||
    clusterCount < 1
  ) {
    throw new RangeError("Query index table extents disagree with Geometry Product");
  }
  const assets = new DataView(
    descriptor.assetRecords.buffer,
    descriptor.assetRecords.byteOffset,
    descriptor.assetRecords.byteLength
  );
  const directory = new DataView(
    descriptor.groupDirectory.buffer,
    descriptor.groupDirectory.byteOffset,
    descriptor.groupDirectory.byteLength
  );
  const hierarchy = new DataView(
    descriptor.hierarchyNodes.buffer,
    descriptor.hierarchyNodes.byteOffset,
    descriptor.hierarchyNodes.byteLength
  );
  const meshletCounts = new Uint16Array(groupCount);
  for (let at = 44; at < hierarchy.byteLength; at += 48) {
    const packed = hierarchy.getUint32(at, true);
    if (hierarchyNodeIsGroupV4(packed)) {
      const group = hierarchyNodeGroupIdV4(packed);
      if (group >= groupCount) throw new Error("Query hierarchy group is invalid");
      meshletCounts[group] = hierarchyNodeMeshletCountV4(packed);
    }
  }
  const incomingOffsets = new Uint32Array(groupCount + 1);
  const pageClusters = new Uint32Array(pageCount);
  let next = 0;
  for (let group = 0; group < groupCount; group++) {
    const at = groups + group * 64;
    const page = read(at),
      owner = read(at + 4),
      begin = read(at + 8),
      count = read(at + 12),
      lod = read(at + 20);
    if (
      owner >= assetCount ||
      group < assets.getUint32(owner * 128 + 88, true) ||
      group >= assets.getUint32(owner * 128 + 88, true) + assets.getUint32(owner * 128 + 92, true) ||
      page !== directory.getUint32(group * 16, true) ||
      page >= pageCount ||
      begin !== next ||
      count < 1 ||
      count > 128 ||
      count !== meshletCounts[group] ||
      begin + count > clusterCount ||
      read(at + 16) >= descriptor.vertexFormats.length / 16 ||
      lod > 254 ||
      read(at + 24) !== directory.getUint32(group * 16 + 12, true) ||
      read(at + 56) !== 0 ||
      read(at + 60) !== 0 ||
      !Number.isFinite(view.getFloat32(at + 28, true)) ||
      view.getFloat32(at + 28, true) < 0
    ) {
      throw new Error("Query group reference, count, flags or error is invalid");
    }
    next += count;
    pageClusters[page] = pageClusters[page]! + count;
    for (let axis = 0; axis < 3; axis++) {
      const low = view.getFloat32(at + 32 + axis * 4, true),
        high = view.getFloat32(at + 44 + axis * 4, true);
      if (!Number.isFinite(low) || !Number.isFinite(high) || low > high)
        throw new Error("Invalid query graph bounds");
    }
    for (let cluster = begin; cluster < begin + count; cluster++) {
      const fine = read(clusters + cluster * 8),
        packed = read(clusters + cluster * 8 + 4);
      if ((packed & 65535) < 1 || (packed & 65535) > 128 || packed >>> 16 < 1 || packed >>> 16 > 128) {
        throw new Error("Invalid query meshlet counts");
      }
      if (fine === INVALID) {
        if (lod !== 0) throw new Error("Exact query leaf has nonzero LOD");
        continue;
      }
      if (fine >= groupCount) throw new Error("Query refinement group is invalid");
      const child = groups + fine * 64;
      if (read(child + 4) !== owner || read(child + 20) >= lod)
        throw new Error("Query refinement cycle or asset escape");
      for (let axis = 0; axis < 3; axis++) {
        if (
          view.getFloat32(at + 32 + axis * 4, true) > view.getFloat32(child + 32 + axis * 4, true) ||
          view.getFloat32(at + 44 + axis * 4, true) < view.getFloat32(child + 44 + axis * 4, true)
        ) {
          throw new Error("Query graph bounds omit a descendant");
        }
      }
      incomingOffsets[fine + 1] = incomingOffsets[fine + 1]! + 1;
    }
  }
  if (next !== clusterCount) throw new Error("Unowned query clusters");
  const roots: number[] = [];
  for (let group = 0; group < groupCount; group++) {
    const root = incomingOffsets[group + 1] === 0;
    if (((read(groups + group * 64 + 24) & 1) !== 0) !== root)
      throw new Error("Query roots disagree with bootstrap coverage");
    if (root) roots.push(group);
  }
  for (let group = 0; group < groupCount; group++)
    incomingOffsets[group + 1] = incomingOffsets[group + 1]! + incomingOffsets[group]!;
  const incomingClusters = new Uint32Array(incomingOffsets[groupCount]!);
  const cursor = incomingOffsets.slice(0, groupCount);
  for (let cluster = 0; cluster < clusterCount; cluster++) {
    const fine = read(clusters + cluster * 8);
    if (fine !== INVALID) {
      incomingClusters[cursor[fine]!] = cluster;
      cursor[fine] = cursor[fine]! + 1;
    }
  }
  for (let page = 0; page < pageCount; page++) {
    const at = pages + page * 48;
    if (
      read(at + 32) < 64 ||
      read(at + 32) > 512 * 1024 ||
      read(at + 36) < 1 ||
      read(at + 36) !== pageClusters[page] ||
      read(at + 40) ||
      read(at + 44)
    ) {
      throw new Error("Query page directory exceeds decode capacity");
    }
  }
  const result = Object.freeze({
    bytes,
    view,
    groupCount,
    clusterCount,
    pageCount,
    assetCount,
    groups,
    clusters,
    pages,
    incomingOffsets,
    incomingClusters,
    roots: Uint32Array.from(roots)
  });
  indices.set(descriptor, result);
  return result;
}

export function geometryQueryIndex(descriptor: GeometryProductDescriptorV1): GeometryQueryIndex {
  let index = indices.get(descriptor);
  if (!index) {
    index = validateGeometryQueryIndex(descriptor);
    indices.set(descriptor, index);
  }
  return index;
}

export async function verifyGeometryQueryIndexContent(index: GeometryQueryIndex): Promise<void> {
  if (verifiedIndices.has(index)) return;
  const bytes = index.bytes.slice();
  bytes.fill(0, 80, 112);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  if (!digest.every((value, i) => value === index.bytes[80 + i]))
    throw new Error("Query index content hash mismatch");
  verifiedIndices.add(index);
}

export function geometryQueryClusterGroup(index: GeometryQueryIndex, cluster: number): number {
  if (!Number.isInteger(cluster) || cluster < 0 || cluster >= index.clusterCount)
    throw new RangeError("Query cluster escapes Product");
  let low = 0,
    high = index.groupCount;
  while (low + 1 < high) {
    const middle = (low + high) >>> 1;
    if (index.view.getUint32(index.groups + middle * 64 + 8, true) <= cluster) low = middle;
    else high = middle;
  }
  return low;
}

export async function verifyGeometryQueryPage(
  descriptor: GeometryProductDescriptorV1,
  pageId: number,
  bytes: ArrayBuffer
): Promise<void> {
  const index = geometryQueryIndex(descriptor);
  if (
    !Number.isInteger(pageId) ||
    pageId < 0 ||
    pageId >= index.pageCount ||
    bytes.byteLength !== index.view.getUint32(index.pages + pageId * 48 + 32, true)
  )
    throw new Error("Query page extent mismatch");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  if (!digest.every((value, i) => value === index.bytes[index.pages + pageId * 48 + i]))
    throw new Error("Query page content hash mismatch");
}

export function decodeGeometryQueryPage(
  descriptor: GeometryProductDescriptorV1,
  pageId: number,
  buffer: ArrayBuffer
): GeometryQueryPage {
  const index = geometryQueryIndex(descriptor),
    bytes = new Uint8Array(buffer),
    view = new DataView(buffer);
  if (bytes.length < 64 || bytes.length > 512 * 1024) throw new Error("Query page decode exceeds capacity");
  const read = (at: number) => view.getUint32(at, true);
  const clusterCount = read(12),
    data = read(24);
  if (
    read(0) !== 0x3550514f ||
    read(4) !== GEOMETRY_QUERY_VERSION ||
    read(8) !== pageId ||
    read(16) !== bytes.length ||
    read(20) !== 64 ||
    data !== 64 + clusterCount * 20 ||
    data > bytes.length ||
    clusterCount !== index.view.getUint32(index.pages + pageId * 48 + 36, true) ||
    bytes.length !== index.view.getUint32(index.pages + pageId * 48 + 32, true) ||
    bytes.subarray(28, 64).some((value) => value !== 0)
  )
    throw new Error("Query page header disagrees with its index");
  let values = 0,
    previous = -1;
  const firstCluster = read(64);
  const assets = new DataView(
    descriptor.assetRecords.buffer,
    descriptor.assetRecords.byteOffset,
    descriptor.assetRecords.byteLength
  );
  for (let record = 0; record < clusterCount; record++) {
    const at = 64 + record * 20,
      cluster = read(at),
      group = geometryQueryClusterGroup(index, cluster);
    if (cluster <= previous || index.view.getUint32(index.groups + group * 64, true) !== pageId)
      throw new Error("Query page cluster coverage is invalid");
    previous = cluster;
    const packed = index.view.getUint32(index.clusters + cluster * 8 + 4, true);
    const leaf = index.view.getUint32(index.clusters + cluster * 8, true) === INVALID;
    const owner = index.view.getUint32(index.groups + group * 64 + 4, true);
    const sourceTriangles = assets.getUint32(owner * 128 + 104, true);
    for (let column = 0; column < 2; column++) {
      const count = column === 0 ? packed & 65535 : packed >>> 16;
      const mode = read(at + 4 + column * 8),
        base = read(at + 8 + column * 8);
      if (mode === 0) {
        if (base + count > INVALID) throw new Error("Query correspondence sequence overflows u32");
        if (column === 0 && leaf && base + count > sourceTriangles)
          throw new Error("Query leaf escapes source primitive domain");
      } else if (mode === 1) {
        if (base !== values || data + (base + count) * 4 > bytes.length)
          throw new Error("Query raw correspondence escapes its page");
        for (let i = 0; i < count; i++) {
          if ((column === 0 || leaf) && read(data + (base + i) * 4) === INVALID)
            throw new Error("Query source correspondence is missing");
          if (column === 0 && leaf && read(data + (base + i) * 4) >= sourceTriangles)
            throw new Error("Query leaf escapes source primitive domain");
        }
        values += count;
      } else if (mode !== 2 || column !== 1 || leaf || base !== INVALID)
        throw new Error("Invalid query default correspondence");
    }
  }
  if (data + values * 4 !== bytes.length) throw new Error("Unowned query page values");
  return Object.freeze({ bytes, view, pageId, clusterCount, data, firstCluster });
}

export function geometryQueryPageRecord(page: GeometryQueryPage, cluster: number): number {
  let low = 0,
    high = page.clusterCount;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (page.view.getUint32(64 + middle * 20, true) < cluster) low = middle + 1;
    else high = middle;
  }
  if (low >= page.clusterCount || page.view.getUint32(64 + low * 20, true) !== cluster) {
    throw new RangeError("Query page does not own this cluster");
  }
  return low;
}

export function geometryQueryPrimitiveIdentity(
  page: GeometryQueryPage,
  cluster: number,
  primitive: number
): number {
  const record = geometryQueryPageRecord(page, cluster);
  const at = 64 + record * 20;
  const mode = page.view.getUint32(at + 4, true),
    base = page.view.getUint32(at + 8, true);
  return mode === 0 ? base + primitive : page.view.getUint32(page.data + (base + primitive) * 4, true);
}

export function geometryQueryContentHash(descriptor: GeometryProductDescriptorV1): string {
  return [...descriptor.queryIndex.subarray(80, 112)]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
}
