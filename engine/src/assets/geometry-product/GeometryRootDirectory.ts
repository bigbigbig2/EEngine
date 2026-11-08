import type { GeometryProductDescriptorV1 } from "./GeometryProductV1.js";

export interface GeometryRootDirectory {
  readonly assets: Uint8Array<ArrayBuffer>;
  /** Spatial forest roots followed by each asset's terminal LOD group roots. */
  readonly ids: Uint32Array<ArrayBuffer>;
}

const directories = new WeakMap<GeometryProductDescriptorV1, GeometryRootDirectory>();

/** Device-independent derived directory. Product bytes and hashes stay intact;
 * GPU-only asset lanes 120/124 address complete terminal cuts independently of
 * the spatial traversal queues. Derived once per immutable descriptor. */
export function geometryRootDirectory(descriptor: GeometryProductDescriptorV1): GeometryRootDirectory {
  let directory = directories.get(descriptor);
  if (directory) return directory;
  const assets = new Uint8Array(descriptor.assetRecords);
  const assetView = new DataView(assets.buffer);
  const groups = new DataView(
    descriptor.groupDirectory.buffer,
    descriptor.groupDirectory.byteOffset,
    descriptor.groupDirectory.byteLength
  );
  const ids = Array.from(descriptor.rootNodeIds);
  for (let asset = 0; asset < assets.length / 128; asset++) {
    const at = asset * 128;
    const begin = assetView.getUint32(at + 88, true);
    const count = assetView.getUint32(at + 92, true);
    const rootBegin = ids.length;
    for (let group = begin; group < begin + count; group++) {
      if ((groups.getUint32(group * 16 + 12, true) & 1) !== 0) ids.push(group);
    }
    if (ids.length === rootBegin) throw new Error("Geometry asset has no complete terminal root cut");
    assetView.setUint32(at + 120, rootBegin, true);
    assetView.setUint32(at + 124, ids.length - rootBegin, true);
  }
  directory = { assets, ids: Uint32Array.from(ids) };
  directories.set(descriptor, directory);
  return directory;
}

export function importGeometryRootDirectory(
  descriptor: GeometryProductDescriptorV1,
  directory: GeometryRootDirectory
): void {
  directories.set(descriptor, directory);
}
