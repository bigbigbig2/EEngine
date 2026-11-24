// GI P2-1c: the Web cooker (checked-in portable WASM) builds the mesh SDF section with the same
// C++ as the offline pack writer. Checked here against analytic distances, for opaque and MASK
// geometry, plus the catalog inputs (placement scale, alpha coverage) the Web stage supplies.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const abi = await import("../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js");
const { cookWasmGeometryProductRevisionV1, planWasmGeometryProductRevisionV1 } =
  await import("../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js");
const sdfFormat = await import("../../.test-dist/assets/MeshSdfFormatV1.js");
const webSdf = await import("../../.test-dist/assets/web-cook/WebCookMeshSdf.js");
const { encodeEcov: webSdfEcov } = await import("../../.test-dist/material/AlphaCoverage.js");
const Module = (await import("../../src/assets/web-cook/wasm/vendor/eengine-web-geometry-cooker.mjs"))
  .default;

function decodeEcovForTest(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    magic: new TextDecoder().decode(bytes.subarray(0, 8)),
    width: view.getUint32(8, true),
    height: view.getUint32(12, true),
    uvSet: view.getUint32(16, true),
    wrapU: view.getUint32(20, true),
    wrapV: view.getUint32(24, true),
    cutoff: view.getFloat32(28, true),
    texels: [...bytes.subarray(56)]
  };
}

async function loadArtifact() {
  const wasm = await readFile(
    new URL("../../src/assets/web-cook/wasm/vendor/eengine-web-geometry-cooker.wasm", import.meta.url)
  );
  return Module({
    instantiateWasm(info, receive) {
      WebAssembly.instantiate(wasm, info).then((result) => receive(result.instance));
      return {};
    }
  });
}

const F = abi.WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS;
function domain(positions, uvs, indices, meshletFlags, attributeMask) {
  const vertices = new Float32Array(positions.length * F);
  positions.forEach((position, index) => {
    const at = index * F;
    vertices.set(position, at);
    vertices[at + 6] = 1;
    vertices[at + 9] = 1;
    if (uvs) vertices.set(uvs[index], at + 10);
    vertices.set([1, 1, 1, 1], at + 14);
  });
  return {
    materialId: 0,
    meshletFlags,
    attributeMask,
    generateNormals: true,
    vertices,
    indices: new Uint32Array(indices)
  };
}
const OPAQUE = abi.WEB_GEOMETRY_MESHLET_OPAQUE | abi.WEB_GEOMETRY_MESHLET_CASTS_SHADOW;
const MASK =
  abi.WEB_GEOMETRY_MESHLET_MASK | abi.WEB_GEOMETRY_MESHLET_TWO_SIDED | abi.WEB_GEOMETRY_MESHLET_CASTS_SHADOW;
const cube = () =>
  domain(
    [
      [-1, -1, -1],
      [1, -1, -1],
      [1, 1, -1],
      [-1, 1, -1],
      [-1, -1, 1],
      [1, -1, 1],
      [1, 1, 1],
      [-1, 1, 1]
    ],
    null,
    [
      0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4,
      7
    ],
    OPAQUE,
    abi.WEB_GEOMETRY_ATTRIBUTE_POSITION
  );
// Unit quad in the y = 0 plane, uv = (x, z).
const quad = () =>
  domain(
    [
      [0, 0, 0],
      [1, 0, 0],
      [1, 0, 1],
      [0, 0, 1]
    ],
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1]
    ],
    [0, 2, 1, 0, 3, 2],
    MASK,
    abi.WEB_GEOMETRY_ATTRIBUTE_POSITION | abi.WEB_GEOMETRY_ATTRIBUTE_UV0
  );

const identity = (revision = 0) => ({
  producerId: "mesh-sdf-oracle",
  producerVersion: "1",
  revision,
  sourceIdentityKind: "content-sha256",
  sourceIdentityHash: new Uint8Array(32),
  maxDecodedProductBytes: 16 * 262144
});
const cook = async (module, domains) =>
  cookWasmGeometryProductRevisionV1(
    module,
    abi.encodeWebCanonicalGeometryV1(domains),
    abi.encodeWebGeometryCookRecipeV1(),
    identity()
  );

/** Every stored sample of mip `mip` of asset `asset`: world point and decoded distance. */
function* samples(result, asset, mip) {
  const { section, pages } = result;
  const record = section.assets[asset];
  const h = sdfFormat.meshSdfMipBrixelMetresV1(record.brixelSize, mip);
  const band = h * sdfFormat.MESH_SDF_BAND_BRIXELS_V1;
  for (let local = 0; local < record.brickCount[mip]; local++) {
    const brick = record.firstBrick[mip] + local;
    const page = new Uint8Array(pages[Math.floor(brick / 128)]);
    const base = (brick % 128) * sdfFormat.MESH_SDF_BRICK_BYTES_V1;
    const [bx, by, bz] = section.brickCoords.subarray(brick * 3, brick * 3 + 3);
    for (let k = 0; k < 8; k++)
      for (let j = 0; j < 8; j++)
        for (let i = 0; i < 8; i++)
          yield {
            p: [
              record.origin[0] + (bx * 7 + i) * h,
              record.origin[1] + (by * 7 + j) * h,
              record.origin[2] + (bz * 7 + k) * h
            ],
            value: page[base + (k * 8 + j) * 8 + i],
            band
          };
  }
}
const quantize = (d, band) => (d >= band ? 255 : Math.min(254, Math.floor((d / band) * 255)));
const boxDistance = ([x, y, z]) => {
  const q = [Math.abs(x) - 1, Math.abs(y) - 1, Math.abs(z) - 1];
  return Math.abs(Math.hypot(...q.map((v) => Math.max(v, 0))) + Math.min(Math.max(...q), 0));
};
/** Distance to the rectangle [0, xMax] x [0, 1] in the y = 0 plane. */
const rectDistance = ([x, y, z], xMax) =>
  Math.hypot(Math.max(0 - x, 0, x - xMax), y, Math.max(0 - z, 0, z - 1));

test("Web mesh SDF of an opaque cube matches the analytic distance, for plan and monolithic handles", async () => {
  const module = await loadArtifact();
  const canonical = abi.encodeWebCanonicalGeometryV1([cube()]);
  const monolithic = await cook(module, [cube()]);
  const plan = await planWasmGeometryProductRevisionV1(
    module,
    canonical,
    abi.encodeWebGeometryCookRecipeV1(),
    identity()
  );
  try {
    await assert.rejects(monolithic.buildMeshSdf({ maxInstanceScales: [1, 1] }), /instance scales/);
    await assert.rejects(monolithic.buildMeshSdf({ maxInstanceScales: [0] }), /finite positive/);
    const a = await monolithic.buildMeshSdf({ maxInstanceScales: [1] });
    const b = await plan.buildMeshSdf({ maxInstanceScales: [1] });
    assert.ok(plan.hasPendingPages, "the SDF stage produced no geometry page payload");
    assert.deepEqual(a.sectionBytes, b.sectionBytes);
    assert.deepEqual(
      a.pages.map((page) => [...new Uint8Array(page)]),
      b.pages.map((page) => [...new Uint8Array(page)])
    );
    await assert.rejects(monolithic.buildMeshSdf({ maxInstanceScales: [1] }), /already ran/);
    const record = a.section.assets[0];
    assert.equal(record.flags, 0);
    assert.equal(record.brixelSize, sdfFormat.MESH_SDF_BRIXEL_METRES_V1);
    assert.equal(a.evidence.bricks, a.section.brickCount);
    let checked = 0;
    for (let mip = 0; mip < sdfFormat.MESH_SDF_MIP_COUNT_V1; mip++)
      for (const sample of samples(a, 0, mip)) {
        assert.ok(
          Math.abs(sample.value - quantize(boxDistance(sample.p), sample.band)) <= 1,
          `mip ${mip} at ${sample.p}`
        );
        checked++;
      }
    assert.equal(checked, a.section.brickCount * 512);
  } finally {
    plan.release();
    monolithic.release();
  }
  const scaled = await cook(module, [cube()]);
  try {
    const coarse = await scaled.buildMeshSdf({ maxInstanceScales: [2] });
    assert.equal(coarse.section.assets[0].brixelSize, Math.fround(0.05));
  } finally {
    scaled.release();
  }
});

test("Web mesh SDF cuts MASK triangles along their alpha coverage, and excludes them without one", async () => {
  const module = await loadArtifact();
  // 16 x 16 coverage, clamp; with the left half covered the contour is the line x = 0.5 of the quad.
  const ecov = (left, right) =>
    webSdfEcov({
      width: 16,
      height: 16,
      uvSet: 0,
      wrapU: 1,
      wrapV: 1,
      cutoff: 0.5,
      affine: [1, 0, 0, 1, 0, 0],
      texels: Uint8Array.from({ length: 256 }, (_, i) => (i % 16 < 8 ? left : right))
    });
  const run = async (coverage) => {
    const revision = await cook(module, [quad()]);
    try {
      return await revision.buildMeshSdf({ maxInstanceScales: [1], maskCoverages: [coverage] });
    } finally {
      revision.release();
    }
  };
  const excluded = await run(null);
  assert.equal(excluded.section.assets[0].flags, sdfFormat.MESH_SDF_ASSET_FLAGS.maskExcluded);
  assert.equal(excluded.section.brickCount, 0);
  assert.equal(excluded.evidence.maskTrianglesExcluded, 2);

  const half = await run(ecov(255, 0));
  assert.equal(half.section.assets[0].flags, sdfFormat.MESH_SDF_ASSET_FLAGS.maskCoverage);
  assert.equal(half.evidence.maskTrianglesResolved, 2);
  // Contour error: simplification tolerance h / 4 in world space (MeshSdfMask.cpp) plus the
  // marching-squares lattice, which runs through texel centres (half a texel diagonal here).
  const contourMetres = 0.025 + Math.SQRT2 * (0.5 / 16);
  const tolerance = Math.ceil(contourMetres / (0.4 / 255)) + 1;
  let far = 0,
    worst = 0;
  for (const sample of samples(half, 0, 0)) {
    const error = Math.abs(sample.value - quantize(rectDistance(sample.p, 0.5), sample.band));
    worst = Math.max(worst, error);
    assert.ok(
      error <= tolerance,
      `at ${sample.p}: ${sample.value} vs ${quantize(rectDistance(sample.p, 0.5), sample.band)}`
    );
    if (sample.p[0] > 0.8 && Math.abs(sample.p[1]) < 0.05 && sample.p[2] > 0.2 && sample.p[2] < 0.8) {
      assert.ok(sample.value > 160, `transparent half at ${sample.p} is ${sample.value}`);
      far++;
    }
  }
  assert.ok(far > 0, "samples over the transparent half were checked");

  const full = await run(ecov(255, 255));
  assert.ok(full.section.brickCount > half.section.brickCount);
  const empty = await run(ecov(0, 0));
  assert.equal(empty.section.brickCount, 0);
  assert.equal(empty.section.assets[0].flags, sdfFormat.MESH_SDF_ASSET_FLAGS.maskCoverage);
});

function maskCatalog({ texCoord = 0, alpha = 1, scale = 2, wrap = 33071 } = {}) {
  const material = {
    materialIndex: 3,
    alphaMode: "MASK",
    alphaCutoff: 0.5,
    doubleSided: true,
    baseColorFactor: [1, 1, 1, alpha],
    metallicFactor: 0,
    roughnessFactor: 1,
    emissiveFactor: [0, 0, 0],
    unlit: false,
    baseColorTexture: { textureIndex: 0, texCoord, offset: [0, 0], scale: [1, 1], rotation: 0 }
  };
  const worldMatrix = new Float32Array([scale, 0, 0, 0, 0, scale, 0, 0, 0, 0, scale, 0, 5, 0, 0, 1]);
  return {
    schemaVersion: 1,
    sourceIdentityHash: new Uint8Array(32),
    scenes: [0],
    primitives: [
      {
        nodeIndex: 0,
        instanceNodeIndices: [0, 1],
        meshIndex: 0,
        primitiveIndex: 0,
        materialIndex: 3,
        material
      }
    ],
    instances: [
      {
        nodeIndex: 0,
        meshIndex: 0,
        worldMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
      },
      { nodeIndex: 1, meshIndex: 0, worldMatrix }
    ],
    sourceBytes: 0,
    textures: [{ textureIndex: 0, sourceIndex: 0, sampler: { wrapS: wrap, wrapT: wrap } }],
    images: [{ imageIndex: 0, mimeType: "image/png" }]
  };
}
// 2 x 1 RGBA image: opaque left texel, transparent right texel.
const decodeImage = async () => ({
  width: 2,
  height: 1,
  rgba: Uint8Array.of(255, 255, 255, 255, 255, 255, 255, 0)
});

test("Web MASK coverage comes from the material's own appearance program", async () => {
  const catalog = maskCatalog();
  const coverage = await webSdf.webCookMaskCoverageV1(catalog, catalog.primitives[0], decodeImage);
  assert.equal(coverage.reducible, true, coverage.reason);
  const image = decodeEcovForTest(coverage.ecov);
  assert.deepEqual(
    {
      magic: image.magic,
      width: image.width,
      height: image.height,
      uvSet: image.uvSet,
      wrap: [image.wrapU, image.wrapV],
      texels: image.texels
    },
    { magic: "ECOV0001", width: 2, height: 1, uvSet: 0, wrap: [1, 1], texels: [255, 0] }
  );
  assert.equal(image.cutoff, 0.5);

  const secondSet = maskCatalog({ texCoord: 1 });
  const uv1 = await webSdf.webCookMaskCoverageV1(secondSet, secondSet.primitives[0], decodeImage);
  assert.equal(decodeEcovForTest(uv1.ecov).uvSet, 1);
  const faded = maskCatalog({ alpha: 0.5 });
  const half = await webSdf.webCookMaskCoverageV1(faded, faded.primitives[0], decodeImage);
  assert.deepEqual(decodeEcovForTest(half.ecov).texels, [128, 0]);
  assert.deepEqual(await webSdf.webCookMaskCoverageV1(catalog, catalog.primitives[0], undefined), {
    reducible: false,
    reason: "no image decoder"
  });
});

test("Web mesh SDF stage takes the largest placement scale and the MASK coverage from the catalog", async () => {
  const catalog = maskCatalog({ scale: 2 });
  assert.deepEqual(webSdf.webCookMaxInstanceScalesV1(catalog, 1, [0]), { scales: [2], unplaced: 0 });
  assert.equal(webSdf.maxLinearScaleV1([0, 3, 0, 0, -2, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), 3);
  const unplaced = { ...catalog, instances: [] };
  assert.deepEqual(webSdf.webCookMaxInstanceScalesV1(unplaced, 1), { scales: [1], unplaced: 1 });

  const module = await loadArtifact();
  const revision = await cookWasmGeometryProductRevisionV1(
    module,
    abi.encodeWebCanonicalGeometryV1([quad()]),
    abi.encodeWebGeometryCookRecipeV1(),
    { ...identity(), sceneAssetIndices: [0] }
  );
  try {
    const cache = new Map();
    const result = await webSdf.buildWebCookMeshSdfV1(revision, catalog, {
      decodeImage,
      coverageCache: cache
    });
    assert.deepEqual(result.maxInstanceScales, [2]);
    assert.equal(result.unplacedAssets, 0);
    assert.equal(result.maskMaterials.get(3).reducible, true);
    assert.equal(cache.size, 1);
    const record = result.sdf.section.assets[0];
    assert.equal(record.brixelSize, Math.fround(0.05), "h is 0.1 m at the largest placement scale");
    assert.equal(record.flags, sdfFormat.MESH_SDF_ASSET_FLAGS.maskCoverage);
    assert.ok(result.sdf.section.brickCount > 0);
  } finally {
    revision.release();
  }
});
