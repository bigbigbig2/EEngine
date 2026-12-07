import type { GeometryProductDescriptorV1 } from "../assets/geometry-product/GeometryProductV1.js";
import {
  geometryQueryIndex,
  geometryQueryClusterGroup,
  decodeGeometryQueryPage,
  geometryQueryPageRecord,
  geometryQueryPrimitiveIdentity
} from "../assets/geometry-product/GeometryQueryProduct.js";
import type { ProductResidentPage } from "../assets/geometry-product/GeometryProductResidentAttributes.js";
import type { GeometryQueryPageLease } from "./VirtualGeometryResidency.js";
import { geometryQueryCut, type GeometryQueryCut } from "./GeometryQueryCut.js";

/** Immutable query address index; payload remains in retained Product banks.
 * Header: magic/version/count/total, generation/asset-count/remap-word/count.
 * One record is 112B: original 80B cluster, 16B location, 16B vertex format.
 * Refinement slots +60/+64 are repurposed as original cluster/primitive prefix;
 * the source Product section, including its full remaps, stays authoritative.
 * A terminal prefix and source-primitive remaps follow the records. All offsets
 * are segment-local. Traversal addresses are never persistent surface IDs. */
export const GEOMETRY_QUERY_DIRECTORY_MAGIC = 0x31445147;
export const GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES = 32;
export const GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES = 112;

export interface GeometryQueryDirectorySegment {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly prefixWordOffset: number;
  readonly primitiveCount: number;
  readonly assets: readonly {
    readonly cutBegin: number;
    readonly cutCount: number;
    readonly primitiveBegin: number;
    readonly primitiveCount: number;
  }[];
}

/** Cold publication preparation, never a frame visibility walk. Splitting is
 * driven by the negotiated whole-binding limit, without omitting any cluster.
 * Global primitive addresses survive segmentation and still select hit data. */
export function geometryQueryDirectorySegments(
  descriptor: GeometryProductDescriptorV1,
  pages: GeometryQueryPageLease["pages"],
  generation: number,
  maximumBytes: number,
  cut: GeometryQueryCut = geometryQueryCut(descriptor),
  prepared: ReadonlyMap<number, ProductResidentPage>
): readonly GeometryQueryDirectorySegment[] {
  const section = geometryQueryIndex(descriptor);
  if (cut.descriptor !== descriptor) {
    throw new Error("Query cut belongs to a different immutable Product");
  }
  if (
    !Number.isSafeInteger(maximumBytes) ||
    maximumBytes < 160 ||
    !Number.isInteger(generation) ||
    generation < 1 ||
    generation >= 0xffffffff
  ) {
    throw new RangeError("Query directory cannot represent one complete cluster in its binding limit");
  }
  const locations = new Map(pages.map((page) => [page.pageId, page.location]));
  const queryPages = new Map<number, ReturnType<typeof decodeGeometryQueryPage>>();
  const cutCount = cut.clusters.length;
  const groups = new DataView(
    descriptor.groupDirectory.buffer,
    descriptor.groupDirectory.byteOffset,
    descriptor.groupDirectory.byteLength
  );
  const segments: GeometryQueryDirectorySegment[] = [];
  let globalPrimitive = 0;
  for (let begin = 0; begin < Math.max(1, cutCount); ) {
    let count = 0;
    let segmentPrimitives = 0;
    while (begin + count < cutCount) {
      const cluster = cut.clusters[begin + count]!;
      const triangles = section.view.getUint32(section.clusters + cluster * 8 + 4, true) & 65535;
      const nextBytes = Math.ceil((36 + 116 * (count + 1) + 4 * (segmentPrimitives + triangles)) / 16) * 16;
      if (nextBytes > maximumBytes) {
        if (count === 0) {
          throw new RangeError("Query binding limit cannot hold one complete cluster and source remap");
        }
        break;
      }
      count++;
      segmentPrimitives += triangles;
    }
    const prefixByte = GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES + count * GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES;
    const remapByte = prefixByte + (count + 1) * 4;
    const bytes = new Uint8Array(Math.ceil((remapByte + segmentPrimitives * 4) / 16) * 16);
    const view = new DataView(bytes.buffer);
    const put = (at: number, value: number) => view.setUint32(at, value, true);
    put(0, GEOMETRY_QUERY_DIRECTORY_MAGIC);
    put(4, 2);
    put(8, count);
    put(12, bytes.byteLength);
    put(16, generation);
    put(20, section.assetCount);
    put(24, remapByte / 4);
    put(28, segmentPrimitives);
    const assets = Array.from({ length: section.assetCount }, () => ({
      cutBegin: 0,
      cutCount: 0,
      primitiveBegin: 0,
      primitiveCount: 0
    }));
    const firstPrimitive = globalPrimitive;
    for (let local = 0; local < count; local++) {
      const cluster = cut.clusters[begin + local]!;
      const groupId = geometryQueryClusterGroup(section, cluster);
      const graphAt = section.groups + groupId * 64;
      const at = GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES + local * GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES;
      const pageId = section.view.getUint32(graphAt, true);
      const triangles = section.view.getUint32(section.clusters + cluster * 8 + 4, true) & 65535;
      const asset = assets[section.view.getUint32(graphAt + 4, true)]!;
      const resident = prepared.get(pageId);
      if (!resident?.queryBytes || !resident.queryGeometry)
        throw new Error("Query page has no validated resident identity payload");
      let identity = queryPages.get(pageId);
      if (!identity) {
        identity = decodeGeometryQueryPage(descriptor, pageId, resident.queryBytes);
        queryPages.set(pageId, identity);
      }
      const record = geometryQueryPageRecord(identity, cluster);
      const geometry = new DataView(
        resident.queryGeometry.buffer,
        resident.queryGeometry.byteOffset,
        resident.queryGeometry.byteLength
      );
      put(at, pageId);
      put(at + 4, groupId);
      put(at + 8, cluster - section.view.getUint32(graphAt + 8, true));
      put(at + 12, triangles);
      put(at + 16, geometry.getUint32(record * 32, true));
      put(at + 20, section.view.getUint32(graphAt + 16, true));
      const leaf = section.view.getUint32(section.clusters + cluster * 8, true) === 0xffffffff;
      put(at + 24, leaf ? 5 : 6);
      put(at + 28, section.view.getUint32(graphAt + 4, true));
      for (let axis = 0; axis < 3; axis++) {
        put(at + 32 + axis * 4, geometry.getUint32(record * 32 + 4 + axis * 4, true));
        put(at + 44 + axis * 4, geometry.getUint32(record * 32 + 16 + axis * 4, true));
      }
      put(at + 56, leaf ? 0 : section.view.getUint32(graphAt + 28, true));
      put(at + 68, section.view.getUint32(graphAt + 20, true));
      const location = locations.get(pageId);
      if (location === undefined || location.productGeneration !== generation) {
        throw new Error("Query segment lacks a retained page in its exact Product generation");
      }
      if (asset.cutCount === 0) {
        asset.cutBegin = local;
        asset.primitiveBegin = globalPrimitive;
      }
      asset.cutCount++;
      asset.primitiveCount += triangles;
      put(at + 60, cluster);
      put(at + 64, globalPrimitive);
      put(at + 72, remapByte / 4 + globalPrimitive - firstPrimitive);
      for (let triangle = 0; triangle < triangles; triangle++) {
        put(
          remapByte + (globalPrimitive - firstPrimitive + triangle) * 4,
          geometryQueryPrimitiveIdentity(identity, cluster, triangle)
        );
      }
      put(at + 80, location.bankIndex);
      const pageFirstGroup = new DataView(
        descriptor.pageRecords.buffer,
        descriptor.pageRecords.byteOffset + pageId * 32,
        32
      ).getUint32(16, true);
      const localGroup = groupId - pageFirstGroup;
      const groupOffset =
        location.repackedGroupOffsets !== undefined && localGroup >= 0 && localGroup < location.repackedGroupOffsets.length
          ? location.repackedGroupOffsets[localGroup]!
          : groups.getUint32(groupId * 16 + 4, true);
      const payloadBytes =
        location.repackedGroupBytes !== undefined && localGroup >= 0 && localGroup < location.repackedGroupBytes.length
          ? location.repackedGroupBytes[localGroup]!
          : groups.getUint32(groupId * 16 + 8, true);
      if (
        groupOffset + payloadBytes > location.payloadBytes ||
        location.bankIndex >= 4 ||
        location.byteOffset + groupOffset >= 0x40000000
      ) {
        throw new RangeError("Query segment group escapes its retained physical page");
      }
      put(at + 84, location.byteOffset + groupOffset);
      put(at + 88, payloadBytes);
      put(at + 92, location.productGeneration);
      const format = section.view.getUint32(graphAt + 16, true) * 16;
      bytes.set(descriptor.vertexFormats.subarray(format, format + 16), at + 96);
      put(prefixByte + local * 4, globalPrimitive);
      globalPrimitive += triangles;
      if (!Number.isSafeInteger(globalPrimitive) || globalPrimitive >= 0xffffffff) {
        throw new RangeError("Complete query triangle identity exceeds u32 capacity");
      }
    }
    put(prefixByte + count * 4, globalPrimitive);
    segments.push(
      Object.freeze({
        bytes,
        prefixWordOffset: prefixByte / 4,
        primitiveCount: globalPrimitive - firstPrimitive,
        assets: Object.freeze(assets.map((asset) => Object.freeze(asset)))
      })
    );
    if (count === 0) {
      break;
    }
    begin += count;
  }
  return Object.freeze(segments);
}
