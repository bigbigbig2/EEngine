import { importGeometryControlIndex, type GeometryControlIndex } from "./GeometryControlIndex.js";
import { importGeometryProductWorkload, type GeometryProductWorkload } from "./GeometryProductWorkload.js";
import type { GeometryProductDescriptorV1 } from "./GeometryProductV1.js";

/**
 * Whole-Product indices the metadata Worker derived for one descriptor and the
 * UI thread imported from its authenticated receipt. Forwarded with a geometry
 * registration so a decode Worker does not rescan the Product per registration.
 */
export interface GeometryForwardedIndices {
  readonly control: Omit<GeometryControlIndex, "bytes" | "view">;
  readonly workload: GeometryProductWorkload;
}

/**
 * Installs forwarded indices for `descriptor` after checking their domain
 * against it. Trust boundary: the values come from the engine's own metadata
 * Worker for the same immutable descriptor bytes; this check rejects a
 * mismatched or malformed forward, it does not recompute the indices.
 */
export function importForwardedGeometryIndices(
  descriptor: GeometryProductDescriptorV1,
  derived: GeometryForwardedIndices
): void {
  const groups = descriptor.groupDirectory.byteLength / 16;
  const assets = descriptor.assetRecords.byteLength / 128;
  const control = derived.control;
  const workload = derived.workload;
  if (
    control.groupCount !== groups ||
    control.groups !== 64 ||
    control.clusters !== 64 + groups * 80 ||
    control.clusters + control.clusterCount * 16 !== descriptor.controlIndex.byteLength ||
    !(control.incomingOffsets instanceof Uint32Array) ||
    control.incomingOffsets.length !== groups + 1 ||
    !(control.incomingClusters instanceof Uint32Array) ||
    control.incomingOffsets[groups] !== control.incomingClusters.length ||
    !(control.roots instanceof Uint32Array) ||
    !(workload.groupMeshletCounts instanceof Uint16Array) ||
    workload.groupMeshletCounts.length !== groups ||
    workload.assets.length !== assets
  ) {
    throw new Error("Forwarded geometry indices do not match their descriptor");
  }
  importGeometryControlIndex(descriptor, control);
  importGeometryProductWorkload(descriptor, workload);
}
