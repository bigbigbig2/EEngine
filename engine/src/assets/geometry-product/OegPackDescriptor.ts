import { OEGPACK_V4_PAGE_BYTES } from "../GeometryAbiV4.js";
import type { OegPackV6 } from "../OegPackV6.js";
import {
  cloneGeometryProductDescriptorV1,
  encodeAssetRecordsV4,
  encodeGeometryProductPageRecordsV1,
  encodeGroupDirectoryV4,
  encodeVertexFormatsV4,
  GEOMETRY_PRODUCT_RUNTIME_PROFILE,
  type GeometryProductDescriptorV1
} from "./GeometryProductV1.js";

const packDescriptors = new WeakMap<OegPackV6, GeometryProductDescriptorV1>();

export function descriptorFromOegPack(pack: OegPackV6): GeometryProductDescriptorV1 {
  const cached = packDescriptors.get(pack);
  if (cached) return cached;
  const productId = fromHex(pack.header.productId);
  const pageRecords = encodeGeometryProductPageRecordsV1(
    pack.pages.map((page) => ({
      decodedHash128: fromHexBytes(page.decodedContentHash128, 16),
      firstGroup: page.firstGroup,
      groupCount: page.groupCount,
      decodedBytes: page.decodedBytes,
      flags: page.flags
    }))
  );
  const descriptor: GeometryProductDescriptorV1 = Object.freeze({
    schemaVersion: 5,
    productId,
    revision: 0,
    producerKind: "offline-native",
    producerId: "eengine-oegpack-v6",
    producerVersion: "6.0-control5-query5",
    sourceIdentityKind: "content-sha256",
    sourceIdentityHash: productId.slice(),
    recipeHash: fromHex(pack.header.recipeHash),
    runtimeProfile: GEOMETRY_PRODUCT_RUNTIME_PROFILE,
    decodedPageBytes: OEGPACK_V4_PAGE_BYTES,
    assetRecords: encodeAssetRecordsV4(pack.assets),
    rootNodeIds: pack.rootNodeIndices.slice(),
    hierarchyNodes: pack.hierarchyBytes,
    groupDirectory: encodeGroupDirectoryV4(pack.groups),
    pageRecords,
    bootstrapPageIds: pack.bootstrapPageIds.slice(),
    vertexFormats: encodeVertexFormatsV4(pack.vertexFormats),
    activationPageIds: Uint32Array.from([...new Set(pack.bootstrapPageIds)].sort((a, b) => a - b)),
    queryIndex: pack.queryIndex,
    controlIndex: pack.controlIndex
  });
  const captured = cloneGeometryProductDescriptorV1(descriptor);
  packDescriptors.set(pack, captured);
  return captured;
}

function fromHex(value: string): Uint8Array {
  return fromHexBytes(value, 32);
}
function fromHexBytes(value: string, byteLength: number): Uint8Array {
  if (!new RegExp(`^[0-9a-f]{${byteLength * 2}}$`, "u").test(value))
    throw new Error(`expected ${byteLength}-byte lowercase hex`);
  return Uint8Array.from({ length: byteLength }, (_, index) =>
    Number.parseInt(value.slice(index * 2, index * 2 + 2), 16)
  );
}
