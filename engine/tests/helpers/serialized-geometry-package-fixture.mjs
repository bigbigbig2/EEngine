import { createHash } from "node:crypto";
import * as geometry from "../../.test-dist/assets/GeometryAssetPackage.js";
import { writeRuntimeAssetPackageV2 } from "../../.test-dist/assets/RuntimeAssetManifestV2.js";

/** Fixed serialized triangle for package/store contracts. This is not a cooker:
 * it does no clustering, simplification, attribute generation or source import.
 * Numeric geometry production is tested against the shared C++/WASM producer. */
export async function serializedGeometryPackageFixture() {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const indices = new Uint32Array([0, 1, 2]);
  const boundsBox = new Float32Array([0, 0, 0, 1, 1, 0]);
  const boundsSphere = new Float32Array([0.5, 0.5, 0, 1]);
  const sourceHash = digest(new Uint8Array(positions.buffer));
  const recipeHash = digest("fixture://serialized-triangle-f32-v1");
  const vertexData = new Uint8Array(48);
  vertexData.set(new Uint8Array(positions.buffer));
  const descriptor = {
    semantic: "position",
    dataByteOffset: 0,
    dataByteLength: 36,
    elementStride: 12,
    vertexCount: 3,
    componentCount: 3,
    dataType: "float32",
    normalized: false,
    flags: 0,
    decodeScale: new Float32Array([1, 1, 1, 1]),
    decodeBias: new Float32Array(4),
    componentMinimum: new Float32Array(4),
    componentMaximum: new Float32Array([1, 1, 0, 0])
  };
  const directory = {
    schemaVersion: geometry.GEOMETRY_ASSET_SCHEMA_VERSION,
    flags:
      geometry.GEOMETRY_DIRECTORY_FLAGS.SingleLevel |
      geometry.GEOMETRY_DIRECTORY_FLAGS.NoHierarchy |
      geometry.GEOMETRY_DIRECTORY_FLAGS.NoBvh |
      geometry.GEOMETRY_DIRECTORY_FLAGS.ExplicitFloat32Fallback |
      geometry.GEOMETRY_DIRECTORY_FLAGS.VisibilityFlat,
    vertexCount: 3,
    sourceTriangleCount: 1,
    vertexStreamDescriptorBegin: 0,
    vertexStreamDescriptorCount: 1,
    vertexDataByteBegin: 0,
    vertexDataByteLength: vertexData.length,
    indexBegin: 0,
    indexCount: 3,
    meshletBegin: 0,
    meshletCount: 1,
    clusterRoot: 0xffffffff,
    clusterCount: 0,
    bvhRoot: 0xffffffff,
    bvhCount: 0,
    materialRangeBegin: 0,
    materialRangeCount: 1,
    maxMeshletVertices: 64,
    maxMeshletTriangles: 128,
    vertexProfileId: geometry.GEOMETRY_VERTEX_PROFILE.ExplicitFloat32FallbackV2,
    boundsBox,
    boundsSphere,
    sourceHash,
    recipeHash
  };
  const meshlet = {
    vertexOffset: 0,
    vertexCount: 3,
    triangleOffset: 0,
    triangleCount: 1,
    materialRangeIndex: 0,
    materialId: 0,
    flags: 0,
    alphaMode: "opaque",
    doubleSided: false,
    coneValid: false,
    boundsBox,
    bounds: { centerX: 0.5, centerY: 0.5, centerZ: 0, radius: 1 },
    cone: { apexX: 0, apexY: 0, apexZ: 0, axisX: 0, axisY: 0, axisZ: 0, cutoff: 1 }
  };
  const section = geometry.GEOMETRY_SECTION_TYPES;
  const definitions = [
    [section.GeometryDirectory, geometry.encodeGeometryDirectoryRecord(directory), 192, 1],
    [section.MeshletRecords, geometry.encodeGeometryMeshletRecords([meshlet]), 112, 1],
    [section.MeshletVertexIndices, indices, 4, 3],
    [section.MeshletTriangleIndices, new Uint8Array([0, 1, 2]), 1, 3],
    [section.SurfacePrimitiveIds, new Uint32Array([0]), 4, 1],
    [section.VertexStreamDescriptors, geometry.encodeGeometryVertexStreamDescriptors([descriptor]), 128, 1],
    [section.VertexStreamData, vertexData, 1, 48],
    [section.IndexData, indices, 4, 3],
    [
      section.MaterialRanges,
      geometry.encodeGeometryMaterialRanges([
        {
          firstTriangle: 0,
          triangleCount: 1,
          materialId: 0,
          flags: 0,
          alphaMode: "opaque",
          doubleSided: false
        }
      ]),
      32,
      1
    ]
  ];
  const chunks = definitions.map(([sectionType, data, elementStride, elementCount]) => ({
    id: `fixture-${sectionType}`,
    sectionType,
    semantic: `fixture-${sectionType}`,
    compression: "none",
    alignment: 16,
    elementStride,
    elementCount,
    decodedBytes: data.byteLength,
    expectedResidentBytes: data.byteLength,
    data
  }));
  const maximum = Math.max(...chunks.map((chunk) => chunk.decodedBytes));
  const bytes = await writeRuntimeAssetPackageV2({
    manifest: {
      assetSchemaVersion: geometry.GEOMETRY_ASSET_SCHEMA_VERSION,
      assetId: hex(digest(Buffer.concat([sourceHash, recipeHash]))),
      assetType: "geometry-static-pbr",
      cookerVersion: geometry.GEOMETRY_COOKER_VERSION,
      recipeHash: hex(recipeHash),
      sourceProvenance: { uri: "fixture://serialized-triangle", contentHash: hex(sourceHash) },
      dependencies: [],
      variants: [
        {
          id: "explicit-float32-fallback-v2",
          profile: "explicit-float32-fallback-v2",
          requiredFeatures: [],
          requiredLimits: [
            { name: "maxBufferSize", min: maximum },
            { name: "maxStorageBufferBindingSize", min: maximum }
          ],
          chunkIds: chunks.map((chunk) => chunk.id)
        }
      ]
    },
    chunks
  });
  return { bytes, asset: await geometry.openGeometryAssetPackage(bytes) };
}

function digest(value) {
  return new Uint8Array(createHash("sha256").update(value).digest());
}
function hex(value) {
  return Buffer.from(value).toString("hex");
}
