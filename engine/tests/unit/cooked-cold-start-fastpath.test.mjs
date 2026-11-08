import { rawOegPackV6Fixture } from "../helpers/oegpack-v5-fixture.mjs";
import { webCookTransferFixture } from "../helpers/web-cook-transfer-fixture.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { attachTriangleQuerySection } from "../helpers/geometry-query-fixture.mjs";
import { MemoryRangeReadablePackV6, openOegPackV6 } from "../../.test-dist/assets/OegPackV6.js";
import {
  descriptorFromOegPack,
  OegPackProductRevisionSource,
} from "../../.test-dist/assets/geometry-product/OegPackProductProvider.js";
import { VirtualGeometryResidency } from "../../.test-dist/gpu/VirtualGeometryResidency.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { compileCanonicalMaterial } from "../../.test-dist/material/CanonicalMaterial.js";
import {
  writeTriangleProductPage,
  TRIANGLE_PRODUCT_PAYLOAD_BYTES,
} from "../helpers/geometry-product-fixture.mjs";

globalThis.GPUBufferUsage ??= Object.freeze({ COPY_DST: 8, STORAGE: 128 });

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

/** Synthesizes a valid 2-bootstrap-page raw OEGPACK V4 archive in memory. */
async function buildTwoPageOegPackV6() {
  const fixture=webCookTransferFixture(2,0);
  return rawOegPackV6Fixture(fixture.descriptor,fixture.pages);
}

test("OegPackV6 coalesced readPages merges contiguous bootstrap page reads and catches CRC32 corruption", async () => {
  const packBytes = await buildTwoPageOegPackV6();
  const rangeCalls = [];
  const inner = new MemoryRangeReadablePackV6(packBytes);
  const countingSource = {
    async read(byteOffset, byteLength) {
      rangeCalls.push({ byteOffset: Number(byteOffset), byteLength });
      return inner.read(byteOffset, byteLength);
    },
  };

  const opened = await openOegPackV6(countingSource, { verifyPageSha256: false });
  const readsBeforeActivation = rangeCalls.length;

  const deviceWrites = [];
  const device = {
    limits: { maxBufferSize: 256 * 1024 * 1024, maxStorageBufferBindingSize: 128 * 1024 * 1024 },
    createBuffer(d) {
      return { d, destroy() {} };
    },
    queue: {
      writeBuffer(buffer, offset, data) {
        deviceWrites.push({ buffer, offset, bytes: data.byteLength });
      },
    },
  };

  const revisionSource = new OegPackProductRevisionSource(opened, descriptorFromOegPack(opened));
  const residency = await VirtualGeometryResidency.create(device, revisionSource, 1);

  // Two contiguous 256 KiB bootstrap pages must be fetched in ONE coalesced range read, not two!
  const activationRangeReads = rangeCalls.length - readsBeforeActivation;
  assert.equal(activationRangeReads, 1, "two contiguous bootstrap pages must coalesce into 1 range read");
  assert.equal(rangeCalls.at(-1).byteLength, 520);
  assert.equal(residency.evidence().residentPages, 2);
  residency.destroy();

  // Corrupting a byte inside page 1 still fails CRC32 even when verifyPageSha256 is false
  const corrupted = packBytes.slice();
  corrupted[corrupted.byteLength - 64] ^= 0xff;
  const openedCorrupted = await openOegPackV6(new MemoryRangeReadablePackV6(corrupted), {
    verifyPageSha256: false,
  });
  await assert.rejects(openedCorrupted.readPages([0, 1]), /identity mismatch/i);
});

test("compileCanonicalMaterial caches unchanged materials and invalidates on mutation", () => {
  const material = new StandardMaterial();
  material.roughness_factor = 0.42;
  const first = compileCanonicalMaterial(material);
  const second = compileCanonicalMaterial(material);
  assert.equal(first, second, "unchanged StandardMaterial must return cached CanonicalMaterial");

  material.clearcoat_factor = 0.5;
  const third = compileCanonicalMaterial(material);
  assert.notEqual(third, first, "mutated StandardMaterial must invalidate cache");
  assert.equal(third.coatFactor, 0.5);
});

test("canonical cache distinguishes legal hash collisions and validates nonfinite edits", () => {
  const material = new StandardMaterial();
  material.roughness_factor = 0;
  material.metallic_factor = 0;
  const hash = material.hash();
  const first = compileCanonicalMaterial(material);
  material.roughness_factor = 1;
  material.metallic_factor = (4294967295 - 30) / 4294967295;
  assert.equal(material.hash(), hash, "regression requires an actual legal-value hash collision");
  assert.notEqual(compileCanonicalMaterial(material), first);
  material.roughness_factor = 0;
  compileCanonicalMaterial(material);
  material.roughness_factor = NaN;
  assert.throws(() => compileCanonicalMaterial(material), /finite/);
});

test("canonical cache observes every sampler field captured by the appearance compiler", () => {
  const material = new StandardMaterial();
  const texture = new Texture();
  material.texture_albedo = texture;
  const fields = [
    "flags",
    "minFilter",
    "magFilter",
    "mipmapFilter",
    "wrapS",
    "wrapT",
    "wrapR",
    "dimensions",
    "mipmapGenerationFilter",
  ];
  for (const [index, field] of fields.entries()) {
    const before = compileCanonicalMaterial(material);
    texture[field]++;
    const after = compileCanonicalMaterial(material);
    assert.notEqual(after, before, `${field} must invalidate the snapshot`);
    assert.equal(after.appearance.samples[0].binding.sampler[index], texture[field]);
    assert.equal(compileCanonicalMaterial(material), after);
  }
});

test("CRC-only pages declare their verification policy without inventing a decoded digest", async () => {
  const bytes = await buildTwoPageOegPackV6();
  const pack = await openOegPackV6(new MemoryRangeReadablePackV6(bytes), { verifyPageSha256: false });
  const decoded = await pack.readPage(0);
  assert.equal(decoded.integrity, "encoded-crc32");
  assert.equal(decoded.decodedPageHash128, undefined);
  const source = new OegPackProductRevisionSource(
    { ...pack, readPage: async () => decoded },
    descriptorFromOegPack(pack),
  );
  const page = await source.readPage(0);
  assert.equal(page.integrity, "encoded-crc32");
  assert.equal(page.decodedPageHash128, undefined);
  decoded.bytes.fill(255);
  assert.notEqual(new Uint8Array(page.bytes)[0], 255, "published page must not alias public pack views");
});

test("dense multi-meshlet page uses compact shared payload without CPU attribute expansion", async () => {
  const { frameGeometrySourceWgsl } = await import("../../.test-dist/shaders/geometry_source_decode.js");
  const { frameGeometryVerticesWgsl } = await import("../../.test-dist/shaders/frame_geometry_vertices.js");
  const { surfaceGeometryCompletionWgsl } =
    await import("../../.test-dist/shaders/surface_geometry_completion.js");

  const decodeWgsl = frameGeometrySourceWgsl(true);
  assert.match(
    decodeWgsl,
    /frame_vertex_load_resident\(location, group, local_meshlet,/u,
  );
  assert.match(decodeWgsl, /fn frame_vertex_u32\(bank: u32, byte: u32\) -> u32/u);
  assert.doesNotMatch(decodeWgsl, /frame_vertex_resident\(/u);

  const verticesWgsl = frameGeometryVerticesWgsl(true);
  assert.match(verticesWgsl, /vertex_indices = product_source_format_word;/u);

  const surfaceWgsl = surfaceGeometryCompletionWgsl(true, true);
  assert.match(surfaceWgsl, /product_frame_vertex_load_format\(cached\.vertex_indices\)/u);

  // Build a dense 64-meshlet page (64 meshlets * 64 vertices = 4,096 vertices).
  // Previously, 4,096 * 96B = 393,216 bytes of expanded CPU attributes required 3 physical bank slots!
  // Now it occupies strictly 1 physical slot (256 KiB) with 1 bank writeBuffer call.
  const meshletCount = 64;
  const vertexCount = 64;
  const triangleCount = 32;
  const strideBytes = 16;
  const headerBytes = 64;
  const meshletHeadersBytes = meshletCount * 44;
  const triangleBytesPerMeshlet = triangleCount * 3;
  const vertexBytesPerMeshlet = vertexCount * strideBytes;
  const totalTriangleBytes = (meshletCount * triangleBytesPerMeshlet + 3) & ~3;
  const triangleDataOffset = headerBytes + meshletHeadersBytes;
  const vertexDataOffset = triangleDataOffset + totalTriangleBytes;
  const payloadBytes = (vertexDataOffset + meshletCount * vertexBytesPerMeshlet + 15) & ~15;

  const pageBytes = new Uint8Array(262144);
  const pv = new DataView(pageBytes.buffer);
  // Group header
  pv.setFloat32(12, 10, true); // sphere radius
  pv.setFloat32(40, 0, true); // parentError
  pv.setUint16(44, meshletCount, true);
  pv.setUint8(46, 0); // lodLevel
  pv.setUint8(47, 0); // vertexFormatId
  pv.setUint32(48, headerBytes, true);
  pv.setUint32(52, triangleDataOffset, true);
  pv.setUint32(56, vertexDataOffset, true);
  pv.setUint32(60, payloadBytes, true);

  for (let m = 0; m < meshletCount; m++) {
    const mh = headerBytes + m * 44;
    pv.setUint8(mh, vertexCount);
    pv.setUint8(mh + 1, triangleCount);
    const vOff = vertexDataOffset + m * vertexBytesPerMeshlet;
    const tOff = triangleDataOffset + m * triangleBytesPerMeshlet;
    pv.setUint32(mh + 4, vOff, true);
    pv.setUint32(mh + 8, tOff, true);
    pv.setUint32(mh + 12, 0xffffffff, true); // refineGroupId
    pv.setFloat32(mh + 32, (vertexCount - 1) * 0.25, true); // boundsMax.x
    pv.setFloat32(mh + 36, m * 0.5, true); // boundsMax.y
    pv.setFloat32(mh + 40, 1, true); // boundsMax.z
    for (let t = 0; t < triangleCount; t++) {
      pageBytes[tOff + t * 3] = 0;
      pageBytes[tOff + t * 3 + 1] = 1;
      pageBytes[tOff + t * 3 + 2] = 2;
    }
    for (let v = 0; v < vertexCount; v++) {
      const va = vOff + v * 4;
      pv.setFloat32(va, v * 0.25, true);
      pv.setFloat32(va + vertexCount * 4, m * 0.5, true);
      pv.setFloat32(va + vertexCount * 8, 1.0, true);
      pv.setInt16(va + vertexCount * 12, 0, true);
      pv.setInt16(va + vertexCount * 12 + 2, 0, true);
    }
  }

  pv.setFloat32(28, (vertexCount - 1) * 0.25, true);
  pv.setFloat32(32, (meshletCount - 1) * 0.5, true);
  pv.setFloat32(36, 1, true);
  const hash = createHash("sha256").update(pageBytes.subarray(0,payloadBytes)).digest();
  const assetRecords = new Uint8Array(128);
  const av = new DataView(assetRecords.buffer);
  assetRecords.fill(1, 0, 32);
  av.setFloat32(44, 10, true);
  av.setUint32(76, 1, true);
  av.setUint32(84, 1, true);
  av.setUint32(92, 1, true);
  av.setUint32(100, 1, true);
  av.setUint32(104, meshletCount * triangleCount, true);
  av.setUint32(108, meshletCount, true);
  av.setUint32(112, meshletCount, true);

  const hierarchyNodes = new Uint8Array(48);
  const hv = new DataView(hierarchyNodes.buffer);
  hv.setFloat32(12, 10, true);
  hv.setUint32(44, ((meshletCount - 1) << 25) | 1, true);

  const groupDirectory = new Uint8Array(16);
  const gv = new DataView(groupDirectory.buffer);
  gv.setUint32(0, 0, true);
  gv.setUint32(4, 0, true);
  gv.setUint32(8, payloadBytes, true);
  gv.setUint32(12, 1, true);

  const pageRecords = new Uint8Array(32);
  pageRecords.set(hash.subarray(0, 16), 0);
  new DataView(pageRecords.buffer).setUint32(20, 1, true);
  new DataView(pageRecords.buffer).setUint32(24, payloadBytes, true);
  new DataView(pageRecords.buffer).setUint32(28, 1, true);

  const vertexFormats = new Uint8Array(16);
  const fv = new DataView(vertexFormats.buffer);
  fv.setUint16(0, strideBytes, true);
  fv.setUint16(2, 3, true);
  fv.setUint8(4, 0);
  fv.setUint8(5, 12);
  fv.setUint8(10, 2);
  vertexFormats.fill(255, 6, 10);

  const descriptor = {
    schemaVersion: 2,
    productId: new Uint8Array(32).fill(9),
    revision: 0,
    producerKind: "offline-native",
    producerId: "dir-a-test",
    producerVersion: "1",
    sourceIdentityKind: "session",
    sourceIdentityHash: new Uint8Array(32).fill(3),
    recipeHash: new Uint8Array(32).fill(4),
    runtimeProfile: "eengine-vg-v2-v3-decoded-query3",
    decodedPageBytes: 262144,
    assetRecords,
    rootNodeIds: new Uint32Array([0]),
    hierarchyNodes,
    groupDirectory,
    pageRecords,
    bootstrapPageIds: new Uint32Array([0]),
    vertexFormats,
    activationPageIds: new Uint32Array([0]),
  };

  attachTriangleQuerySection(descriptor, pageBytes);
  const bankWrites = [];
  const device = {
    limits: { maxBufferSize: 256 * 1024 * 1024, maxStorageBufferBindingSize: 128 * 1024 * 1024 },
    createBuffer(d) {
      return { d, label: d.label, destroy() {} };
    },
    queue: {
      writeBuffer(buffer, offset, data) {
        if (String(buffer.label).includes(" bank ")) {
          bankWrites.push({ offset, bytes: data.byteLength });
        }
      },
    },
  };

  const source = {
    descriptor,
    async readPage(pageId) {
      return {
        productId: descriptor.productId.slice(),
        revision: 0,
        pageId,
        decodedHash128: hash.subarray(0, 16),
        decodedPageHash128: hash.subarray(0, 16),
        bytes: pageBytes.slice(0,payloadBytes).buffer,
        queryBytes: descriptor.queryPages[pageId].slice().buffer,
      };
    },
    release() {},
  };

  const residency = await VirtualGeometryResidency.create(device, source, 1);
  assert.equal(residency.evidence().residentPages, 1);
  assert.equal(
    residency.evidence().residentBytes,
    Math.ceil(payloadBytes / 16) * 16,
    "compact byte-pool allocation retains the complete payload with 16-byte alignment",
  );
  assert.equal(residency.evidence().uploadedBytes, payloadBytes, "only raw page payload bytes are uploaded");
  assert.equal(bankWrites.length, 1, "exactly 1 writeBuffer call per page");
  residency.destroy();
});
