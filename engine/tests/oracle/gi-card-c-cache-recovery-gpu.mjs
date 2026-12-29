import { GI_SURFACE_CACHE_LEGACY_LOOKUP_WGSL as GI_SURFACE_CACHE_LOOKUP_WGSL } from "./reference/gi-surface-cache-legacy-lookup.mjs";
import assert from "node:assert/strict";
import {AppearanceGraphBuilder} from "../../.test-dist/material/AppearanceGraph.js";
import {compileAppearanceGraph} from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { TextureResidency } from "../../.test-dist/gpu/TextureResidency.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_STRIDE, packGpuInstanceRecord } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { geometryQueryTransformsWgsl } from "../../.test-dist/shaders/geometry_query_instances.js";
import {
  GI_SURFACE_CACHE_CAPACITY,
  GI_SURFACE_CACHE_GEOMETRY_WORDS,
  GI_SURFACE_CACHE_IDENTITY_WORDS,
  GI_SURFACE_CACHE_INDIRECT_WORDS,
  GI_SURFACE_CACHE_KEY_CLAIMING,
  GI_SURFACE_CACHE_KEY_EMPTY,
  GI_SURFACE_CACHE_KEY_TOMBSTONE,
  GI_SURFACE_CACHE_LOCAL_WORDS,
  GI_SURFACE_CACHE_MATERIAL_WORDS,
  GI_SURFACE_CACHE_S0,
  GI_SURFACE_CACHE_STATE,
  giSurfaceCacheChecksum,
  giSurfaceCacheSeed,
} from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import { GI_SCENE_HIT_BYTES, GI_SCENE_RAY_BYTES } from "../../.test-dist/shaders/gi/gi_scene_query.js";
import { GI_CORE8_ALPHA_INDIRECT_BYTES, GI_CORE8_ALPHA_STATE_BYTES } from "../../.test-dist/shaders/gi/gi_core8_alpha.js";
import { GI_CWBVH8_SHADOW_OPTICS_BYTES, GI_CWBVH8_WORKGROUP } from "../../.test-dist/shaders/gi/gi_cwbvh8.js";
import {encodeSecondaryExteriorVacuum,prepareSecondaryExteriorVacuum} from "../../.test-dist/render/gi/SecondaryMediumExterior.js";
import {giForwardPathBytes,giForwardPathArenaBytes} from "../../.test-dist/shaders/gi/gi_forward_incident.js";
import { GiCore8AlphaTrace } from "../../.test-dist/render/gi/GiCore8AlphaTrace.js";
import { SolidGlassAlphaContinuation } from "../../.test-dist/render/lighting/SolidGlassAlphaContinuation.js";
import { GLASS_ALPHA_ARGS_BYTES } from "../../.test-dist/shaders/lighting/glass_alpha_resume.js";
import { GLASS_TRACE_RECORD_BYTES, GLASS_TRACE_TILE_BYTES } from "../../.test-dist/shaders/lighting/glass_trace_record.js";
import { SOLID_GLASS_ENV_CUBE_BYTES, SOLID_GLASS_PARAMS_BYTES } from "../../.test-dist/shaders/lighting/solid_glass_refraction.js";
import { GiSceneQuery } from "../../.test-dist/render/gi/GiSceneQuery.js";
import { GiExactTrace } from "../../.test-dist/render/gi/GiExactTrace.js";
import { GI_FORWARD_PREPARE_WGSL } from "../../.test-dist/shaders/gi/gi_forward_incident.js";
import { armCaptureOverrides,clearCaptureOverrides } from "../../.test-dist/devtools/CaptureOverrides.js";
import { GiSceneMaterials } from "../../.test-dist/render/gi/GiSceneMaterials.js";
import {
  GI_MATERIAL_UNRESOLVED_REASON,
  GI_SCENE_MATERIAL_BYTES,
  GI_SCENE_MATERIAL_WORKGROUP,
} from "../../.test-dist/shaders/gi/gi_scene_material.js";
import { giResolveHitMaterialBindings } from "../../.test-dist/render/gi/GiHitMaterial.js";
import { giBuildWorldSdfAssetDirectory } from "../../.test-dist/render/gi/GiAssetDistance.js";
import {
  giWorldSdfComposeWgsl,
  GI_WORLD_SDF_ATLAS_DEPTH,
  GI_WORLD_SDF_ATLAS_HEIGHT,
  GI_WORLD_SDF_ATLAS_WIDTH,
  GI_WORLD_SDF_COARSE_PLUS_FAR_ATLAS_DEPTH,
  GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS,
  GI_WORLD_SDF_PAGE_EMPTY,
  GI_WORLD_SDF_PAGE_PARTIAL_BIT,
  GI_WORLD_SDF_PAGE_PROXY_BIT,
  GI_WORLD_SDF_PAGE_REASON_MISSING_REP,
  GI_WORLD_SDF_PAGE_STATUS_PROVEN_EMPTY,
  GI_WORLD_SDF_PAGE_STATUS_SAMPLABLE,
  GI_WORLD_SDF_PAGE_UNKNOWN,
  GI_WORLD_SDF_REQUEST_WORDS,
  GI_WORLD_SDF_TABLE_DIM,
  GI_WORLD_SDF_TABLE_SLOTS,
} from "../../.test-dist/shaders/gi/gi_world_sdf.js";
import {
  GI_WORLD_TRACE_BATCH_WGSL,
  GI_WORLD_TRACE_KIND,
} from "./reference/gi-world-sdf-legacy-trace.mjs";
import { MESH_SDF_ASSET_FLAGS } from "../../.test-dist/assets/MeshSdfFormatV1.js";
import { meshSdfSourceFromPagesV1 } from "../../.test-dist/assets/geometry-product/GeometryMeshSdfSourceV1.js";
import { encodeEcov } from "../../.test-dist/material/AlphaCoverage.js";
import { compileCanonicalMaterial } from "../../.test-dist/material/CanonicalMaterial.js";
import { standardAppearanceParameters } from "../../.test-dist/material/AppearanceRuntimeInputs.js";
import { nativeMaterialParameters } from "../../.test-dist/shaders/native/native_material.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { TransparencyMode } from "../../.test-dist/material/enums.js";
import { Color } from "../../.test-dist/core/Color.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import {
  createDefaultWebGeometryCookerModule,
  encodeWebCanonicalGeometryV1,
  encodeWebGeometryCookRecipeV1,
  WEB_GEOMETRY_ATTRIBUTE_POSITION,
  WEB_GEOMETRY_ATTRIBUTE_UV0,
  WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS,
  WEB_GEOMETRY_MESHLET_MASK,
  WEB_GEOMETRY_MESHLET_OPAQUE,
} from "../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";
import { cookWasmGeometryProductRevisionV1 } from "../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js";
import { evaluationImageKernels, fixtureImageBatch, fixtureImageSource } from "./texture-fixture.mjs";

async function readBufferU32(device, src, bytes = src.size) {
  const staging = device.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const enc = device.createCommandEncoder();
  enc.copyBufferToBuffer(src, 0, staging, 0, bytes);
  device.queue.submit([enc.finish()]);
  await staging.mapAsync(GPUMapMode.READ);
  const copy = new Uint32Array(staging.getMappedRange().slice(0));
  staging.unmap();
  staging.destroy();
  return copy;
}

async function checkGlassNativeAlphaConsumer(device, graphics, query, materials, buf, owned, measure) {
  const uniform = GPUBufferUsage.UNIFORM;
  const storage = GPUBufferUsage.STORAGE;
  const layout = (format, usage, width = 1) => {
    const texture = device.createTexture({ format, size: [width, 1], usage });
    owned.push(texture);
    return texture;
  };
  const depth = layout("depth32float", GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING);
  const opaque = layout("depth32float", GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING);
  const gbuf = layout("rgba32uint", GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING);
  const tiles = layout("r32uint", GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING, 2);
  // The synthetic thin entrance pane is outside the geometry fixture. Give
  // it no physical ordinal so its exit ray does not exclude the first MASK panel.
  // This explicitly synthetic 1 cm analytic pane has no world-space exit.
  // Nonzero packed roughness retains the original 0.002 regularized slab path;
  // a zero-roughness singular interface must instead query real exit geometry.
  device.queue.writeTexture({ texture: gbuf }, Uint32Array.of(0x00007fff, 0x00007fff, 0x01ffffff, 0xffff0000), {}, [1, 1]);
  const singularGbuf = layout("rgba32uint", GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING);
  device.queue.writeTexture({ texture: singularGbuf }, Uint32Array.of(0x00007fff, 0x00007fff, 0x00ffffff, 0xffff0000), {}, [1, 1]);
  // Replay the same coordinates as two different work records to exercise
  // slice addressing separately from geometry and coverage.
  device.queue.writeTexture({ texture: tiles }, Uint32Array.of(0, 0), {}, [2, 1]);
  const paramsData = new ArrayBuffer(SOLID_GLASS_PARAMS_BYTES);
  const f = new Float32Array(paramsData);
  const u = new Uint32Array(paramsData);
  f.set([0, 0.001, 0, 0, 0, 0, 0.001, 0, 1, 0, 0, 0, 0, 0.25, 0.5, 1], 0);
  f.set([0, 0, 1, 0, 1000, 0, 0, 0, 0, 1000, 0, 0, -250, -500, 0, 1], 16);
  f.set([-1, 0.25, 0.5, 1], 32);
  u.set([1, 1, 0, 0], 44);
  const upload = GPUBufferUsage.COPY_DST;
  const params = buf("glass test parameters", SOLID_GLASS_PARAMS_BYTES, uniform | upload, u);
  const env = buf("glass test environment", SOLID_GLASS_ENV_CUBE_BYTES, uniform);
  const opticsData = new Float32Array(GI_CWBVH8_SHADOW_OPTICS_BYTES / 4);
  const slab = 0.01;
  opticsData[3] = 1.5;
  opticsData[4] = slab;
  opticsData[7] = 1.0;
  const optics = buf("explicit 1 cm slab", opticsData.byteLength, storage | upload | GPUBufferUsage.COPY_SRC, opticsData);
  const records = buf("glass test path records", 2 * GLASS_TRACE_TILE_BYTES, storage | GPUBufferUsage.COPY_SRC);
  const first = buf("two active tiles", 16, storage | GPUBufferUsage.INDIRECT | upload, Uint32Array.of(2, 1, 1, 0));
  const results = buf("glass native coverage results", 4 * (GLASS_TRACE_RECORD_BYTES + GLASS_ALPHA_ARGS_BYTES),
    upload | GPUBufferUsage.COPY_SRC);
  const owner = await SolidGlassAlphaContinuation.create(device, 1, 19, 64 * 1024, query.geometryAttributeResources.bankCount);
  const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
  try {
    for (const [texture, clear] of [[depth, 0.5], [opaque, 0.8]]) {
      command.gpu_encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: {
        view: texture.createView(), depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: clear,
      } }).end();
    }
    const globals = [{ buffer: params }, gbuf.createView(), depth.createView(), opaque.createView(), tiles.createView(),
      { buffer: records }, { buffer: env }].map((resource, binding) => ({ binding, resource }));
    const singularGlobals = globals.map(entry => entry.binding === 1
      ? { binding: 1, resource: singularGbuf.createView() } : entry);
    for (const [index, [rounds, tileBase]] of [[4, 0], [5, 0], [7, 1], [5, 0]].entries()) {
      const remaining = owner.encodeSlice(command, query, materials, index === 3 ? singularGlobals : globals, first, tileBase, rounds,
        { smoothNormals: false, optics, opticsEpoch: 1 });
      assert.ok(remaining, "fixture must retain Core8 geometry through the optical waves");
      const at = index * (GLASS_TRACE_RECORD_BYTES + GLASS_ALPHA_ARGS_BYTES);
      command.copyBufferToBuffer(records, tileBase * GLASS_TRACE_TILE_BYTES, results, at, GLASS_TRACE_RECORD_BYTES);
      command.copyBufferToBuffer(remaining.buffer, remaining.offset, results, at + GLASS_TRACE_RECORD_BYTES, GLASS_ALPHA_ARGS_BYTES);
    }
    command.finish();
    await command.gpuDone;
    const words = await readBufferU32(device, results);
    const floats = new Float32Array(words.buffer);
    const argsStart = GLASS_TRACE_RECORD_BYTES / 4;
    const second = (GLASS_TRACE_RECORD_BYTES + GLASS_ALPHA_ARGS_BYTES) / 4;
    assert.equal(words[argsStart + 3], 1, "four coverage waves must retain the fifth unresolved layer");
    assert.equal(words[1], 0xfffffffc, "incomplete optical path remains unresolved");
    assert.equal(words[second + argsStart + 3], 0, "five coverage waves must drain the stack");
    assert.equal(words[second + argsStart + 7], 0, "one checkpoint per admitted pixel never overflows the slice");
    assert.equal(words[second + 1], 0, "final glass path ends in a world hit");
    assert.equal(words[second + 13], 5, "glass must reach the original opaque backing instance");
    const distance = floats[second + 12];
    const expectedDistance = 3.5 - (0.5 + slab + 0.0004);
    assert.ok(Math.abs(distance - expectedDistance) < 1e-5, `glass backing distance ${distance} vs ${expectedDistance}`);
    assert.deepEqual(words.subarray(second * 2, second * 3), words.subarray(second, second * 2),
      "the second slice must write its own record and extra empty waves must preserve the result");
    const singular = second * 3;
    assert.notEqual(words[singular + 1], 0,
      "synthetic singular interface without a world exit must not publish a valid world backing hit");
    assert.notEqual(words[singular + 13], 5,
      "missing singular exit geometry must not impersonate the analytic slab's opaque backing identity");
    const timing = measure ? await checkGlassEmptyWaveCost(device, graphics, owner, query, materials,
      globals, first, optics, records, words.subarray(second, second + argsStart), buf) : undefined;
    return { rounds: 5, emptyWaves: 2, underBudgetPending: 1, remaining: 0, distance, ordinal: words[second + 13],
      tilesInSeparateSlices: 2, singularAbsentExitCode: words[singular + 1], ...(timing === undefined ? {} : { timing }) };
  } finally {
    if (!command.closed) command.abort();
    await owner.retire();
  }
}

async function checkGlassEmptyWaveCost(device, graphics, owner, query, materials, globals, frameArgs,
  optics, records, expected, buf) {
  const legs = Array.from({ length: 3 }, () => [5, 19, 19, 5]).flat();
  const stampBytes = legs.length * 16;
  const queries = device.createQuerySet({ type: "timestamp", count: legs.length * 2 });
  const resolved = buf("glass empty wave timestamps", stampBytes, GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC);
  const results = buf("glass empty wave outputs", legs.length * GLASS_TRACE_RECORD_BYTES,
    GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC);
  const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
  const encodeMs = [];
  try {
    const shadow = { smoothNormals: false, optics };
    assert.ok(owner.encodeSlice(command, query, materials, globals, frameArgs, 0, 5, shadow));
    assert.ok(owner.encodeSlice(command, query, materials, globals, frameArgs, 0, 19, shadow));
    for (const [index, waves] of legs.entries()) {
      command.gpu_encoder.beginComputePass({ timestampWrites: {
        querySet: queries, beginningOfPassWriteIndex: index * 2,
      } }).end();
      const start = performance.now();
      assert.ok(owner.encodeSlice(command, query, materials, globals, frameArgs, 0, waves, shadow));
      encodeMs.push(performance.now() - start);
      command.gpu_encoder.beginComputePass({ timestampWrites: {
        querySet: queries, endOfPassWriteIndex: index * 2 + 1,
      } }).end();
      command.copyBufferToBuffer(records, 0, results, index * GLASS_TRACE_RECORD_BYTES, GLASS_TRACE_RECORD_BYTES);
    }
    command.gpu_encoder.resolveQuerySet(queries, 0, legs.length * 2, resolved, 0);
    command.finish();
    await command.gpuDone;
    const words = await readBufferU32(device, results);
    const ticks = new BigUint64Array((await readBufferU32(device, resolved)).buffer);
    const gpuMs = legs.map((_, i) => {
      const legWords = GLASS_TRACE_RECORD_BYTES / 4;
      assert.deepEqual(words.subarray(i * legWords, (i + 1) * legWords), expected, "padding must keep the optical result");
      assert.ok(ticks[i * 2 + 1] > ticks[i * 2], "each timestamp interval must be positive");
      return Number(ticks[i * 2 + 1] - ticks[i * 2]) / 1e6;
    });
    const groupedDifferences = (values) => Array.from({ length: legs.length / 4 }, (_, i) => {
      const at = i * 4;
      return (values[at + 1] + values[at + 2] - values[at] - values[at + 3]) * 0.5;
    });
    return { legs, gpuMs, encodeMs, extraEmptyWavesGpuMs: groupedDifferences(gpuMs),
      extraEmptyWavesEncodeMs: groupedDifferences(encodeMs) };
  } finally {
    if (!command.closed) command.abort();
    queries.destroy();
  }
}

function cookPanel(masked = false, revision = 0) {
  const corners = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const vertices = new Float32Array(corners.length * WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS);
  for (const [index, corner] of corners.entries()) {
    const begin = index * WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS;
    vertices.set([0, ...corner], begin);
    vertices.set(corner, begin + 10);
  }
  const canonical = encodeWebCanonicalGeometryV1([{
    materialId: 0,
    vertices,
    indices: new Uint32Array([0, 2, 1, 0, 3, 2]),
    generateNormals: true,
    meshletFlags: masked ? WEB_GEOMETRY_MESHLET_MASK : WEB_GEOMETRY_MESHLET_OPAQUE,
    attributeMask: WEB_GEOMETRY_ATTRIBUTE_POSITION | WEB_GEOMETRY_ATTRIBUTE_UV0,
  }]);
  return Promise.resolve(createDefaultWebGeometryCookerModule()).then((cooker) =>
    cookWasmGeometryProductRevisionV1(cooker, canonical, encodeWebGeometryCookRecipeV1(), {
      producerId: masked ? "card-c-mask-panel" : "card-c-opaque-panel",
      producerVersion: "1",
      revision,
      sourceIdentityKind: "content-sha256",
      sourceIdentityHash: new Uint8Array(32),
      maxDecodedProductBytes: 4 * 262144,
    })
  );
}

// ============================================================================
// C1: Real-GPU Surface Cache Hash Table Reachability, Uniqueness & Identity
// ============================================================================
async function checkC1SurfaceCacheGpu(device) {
  const plane1Stride = GI_SURFACE_CACHE_GEOMETRY_WORDS + GI_SURFACE_CACHE_IDENTITY_WORDS;
  const owned = [];
  const make = (label, size, usage) => {
    const buf = device.createBuffer({ label, size, usage });
    owned.push(buf);
    return buf;
  };
  try {
    const storageRw = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const keys = make("c1-keys", GI_SURFACE_CACHE_CAPACITY * 4, storageRw);
    const life = make("c1-life", GI_SURFACE_CACHE_CAPACITY * 4, storageRw);
    const geometry = make("c1-geom", GI_SURFACE_CACHE_CAPACITY * plane1Stride * 4, storageRw);
    const material = make("c1-mat", GI_SURFACE_CACHE_CAPACITY * GI_SURFACE_CACHE_MATERIAL_WORDS * 4, storageRw);
    const indirect = make("c1-ind", GI_SURFACE_CACHE_CAPACITY * GI_SURFACE_CACHE_INDIRECT_WORDS * 4, storageRw);
    const sun = make("c1-sun", GI_SURFACE_CACHE_CAPACITY * 4, storageRw);
    const worldUniform = make("c1-world", 64, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const local = make("c1-local", GI_SURFACE_CACHE_CAPACITY * GI_SURFACE_CACHE_LOCAL_WORDS * 4, storageRw);
    const out = make("c1-out", 64 * 4, storageRw);

    const worldData = new Float32Array(16);
    // sunDirection = [0, 1, 0, 1], sunIrradiance = [3.14159265, 3.14159265, 3.14159265, 0], referenceCamera = [0, 0, 0, 0]
    worldData.set([0, 1, 0, 1, Math.PI, Math.PI, Math.PI, 0, 0, 0, 0, 0]);
    device.queue.writeBuffer(worldUniform, 0, worldData);

    // Find 3 distinct LOD-0 +Y cells (axis = 2, dist < 11.5 m < 2*D0=12 m) with identical primary = seed % CAPACITY and distinct checksums
    const axis = 2; // +Y
    const lod = 0;
    let targetPrimary = -1;
    const colliding = [];
    const byPrimary = new Map();
    for (let iy = -20; iy <= 20 && colliding.length < 3; iy++) {
      for (let ix = -55; ix <= 55 && colliding.length < 3; ix++) {
        for (let iz = -55; iz <= 55 && colliding.length < 3; iz++) {
          const seed = giSurfaceCacheSeed([ix, iy, iz], axis, lod);
          const primary = seed % GI_SURFACE_CACHE_CAPACITY;
          const checksum = giSurfaceCacheChecksum(seed);
          let list = byPrimary.get(primary);
          if (!list) {
            list = [];
            byPrimary.set(primary, list);
          }
          if (!list.some((item) => item.checksum === checksum)) {
            list.push({ ix, iy, iz, seed, primary, checksum });
            if (list.length === 3) {
              targetPrimary = primary;
              colliding.push(...list);
            }
          }
        }
      }
    }
    assert.equal(colliding.length, 3, "must find 3 colliding cells with same primary and distinct checksums");
    const cellCenter = (c) => [
      (c.ix + 0.5) * GI_SURFACE_CACHE_S0,
      (c.iy + 0.05) * GI_SURFACE_CACHE_S0,
      (c.iz + 0.5) * GI_SURFACE_CACHE_S0,
    ];
    const [p0, p1, p2] = colliding.map(cellCenter);
    // Distinct cells for concurrent insert, uninitialized states, and checksum-collision disambiguation
    const pRace = [12.5 * GI_SURFACE_CACHE_S0, 0.05 * GI_SURFACE_CACHE_S0, -17.5 * GI_SURFACE_CACHE_S0];
    const pClaim = [-21.5 * GI_SURFACE_CACHE_S0, 0.05 * GI_SURFACE_CACHE_S0, 9.5 * GI_SURFACE_CACHE_S0];
    const pNew = [-31.5 * GI_SURFACE_CACHE_S0, 0.05 * GI_SURFACE_CACHE_S0, 9.5 * GI_SURFACE_CACHE_S0];
    const pAliasB = [43.5 * GI_SURFACE_CACHE_S0, 0.05 * GI_SURFACE_CACHE_S0, -29.5 * GI_SURFACE_CACHE_S0];

    const wgsl = /* wgsl */ `
${GI_SURFACE_CACHE_LOOKUP_WGSL}
@group(0) @binding(0) var<storage, read_write> out_words: array<atomic<u32>>;

fn write_ready_payload(slot: u32, p: vec3f, cell: vec3i, axis: u32, lod: u32, radVal: f32) {
  gi_surface_cache_write_geometry(slot, p, vec3f(0.0, 1.0, 0.0));
  gi_surface_cache_write_identity(slot, cell, axis, lod);
  gi_surface_cache_write_material(slot, vec3f(0.8), vec3f(radVal), 0u, 0u, false);
  gi_surface_cache_write_indirect(slot, vec3f(radVal * 3.14159265), 8.0);
  gi_surface_cache_sun[slot] = gi_surface_cache_pack_sun(1.0, 1u);
  atomicStore(&gi_surface_cache_life[slot], 400u | (${GI_SURFACE_CACHE_STATE.ready}u << 16u));
}

@compute @workgroup_size(1)
fn setup_and_probe() {
  let n = vec3f(0.0, 1.0, 0.0);
  let p0 = vec3f(${p0[0]}, ${p0[1]}, ${p0[2]});
  let p1 = vec3f(${p1[0]}, ${p1[1]}, ${p1[2]});
  let p2 = vec3f(${p2[0]}, ${p2[1]}, ${p2[2]});

  // 1. Insert 3 colliding keys k0, k1, k2
  let s0 = gi_surface_cache_lookup_or_create(p0, n, false);
  write_ready_payload(s0.slot, p0, vec3i(${colliding[0].ix}, ${colliding[0].iy}, ${colliding[0].iz}), 2u, 0u, 1.25);
  atomicStore(&gi_surface_cache_keys[s0.slot], gi_surface_cache_checksum(gi_surface_cache_seed(vec3i(${colliding[0].ix}, ${colliding[0].iy}, ${colliding[0].iz}), 2u, 0u)));
  let s1 = gi_surface_cache_lookup_or_create(p1, n, false);
  write_ready_payload(s1.slot, p1, vec3i(${colliding[1].ix}, ${colliding[1].iy}, ${colliding[1].iz}), 2u, 0u, 2.50);
  atomicStore(&gi_surface_cache_keys[s1.slot], gi_surface_cache_checksum(gi_surface_cache_seed(vec3i(${colliding[1].ix}, ${colliding[1].iy}, ${colliding[1].iz}), 2u, 0u)));
  let s2 = gi_surface_cache_lookup_or_create(p2, n, false);
  write_ready_payload(s2.slot, p2, vec3i(${colliding[2].ix}, ${colliding[2].iy}, ${colliding[2].iz}), 2u, 0u, 3.75);
  atomicStore(&gi_surface_cache_keys[s2.slot], gi_surface_cache_checksum(gi_surface_cache_seed(vec3i(${colliding[2].ix}, ${colliding[2].iy}, ${colliding[2].iz}), 2u, 0u)));

  // Delete middle key k1 via TOMBSTONE
  atomicStore(&gi_surface_cache_life[s1.slot], 0u);
  atomicStore(&gi_surface_cache_keys[s1.slot], GI_SURFACE_CACHE_KEY_TOMBSTONE);

  // Verify 3rd key k2 remains reachable across all 4 lookup families:
  // (a) diffuse lookup
  let diff2 = gi_world_radiance_core(p2, n, 0u, GI_SURFACE_CACHE_QUERIED_BIT);
  // (b) directional / specular cone lookup
  let spec2 = gi_world_radiance_cone_ex(p2, n, vec3f(0.0, 1.0, 0.0), 0.15, 0.05, 0u);
  // (c) neighborhood bilinear lookup
  let neigh2 = gi_world_radiance_bilinear_lookup(p2, n);
  // (d) cross-LOD / readonly irradiance lookup
  let lodSlot2 = gi_surface_cache_find_ready_at_lod(p2, 2u, 0u);
  let irr2 = gi_world_irradiance(p2, n);

  atomicStore(&out_words[0], u32(s0.created && s1.created && s2.created));
  atomicStore(&out_words[1], u32(diff2.ready && diff2.Lo.x > 3.5));
  atomicStore(&out_words[2], u32(spec2.ready && spec2.Lo.x > 1.0));
  atomicStore(&out_words[3], u32(neigh2.ready && neigh2.Lo.x > 3.5));
  atomicStore(&out_words[4], u32(lodSlot2 == i32(s2.slot) && irr2.ready && irr2.diffuse.x > 1.0));

  // Verify deleted middle k1 is NOT readable across all 4 families
  let diff1 = gi_world_radiance_core(p1, n, 0u, 0u);
  let spec1 = gi_world_radiance_cone_ex(p1, n, vec3f(0.0, 1.0, 0.0), 0.15, 0.05, 0u);
  let neigh1 = gi_world_radiance_bilinear_lookup(p1, n);
  let irr1 = gi_world_irradiance(p1, n);
  atomicStore(&out_words[5], u32(!diff1.ready && !spec1.ready && !neigh1.ready && !irr1.ready));

  // 2. Uninitialized states: CLAIMING (1u) with READY life bit, and valid checksum with STATE_NEW (0u)
  let pClaim = vec3f(${pClaim[0]}, ${pClaim[1]}, ${pClaim[2]});
  let cClaim = vec3i(floor(pClaim / GI_SURFACE_CACHE_S0));
  let slotClaim = gi_surface_cache_seed(cClaim, 2u, 0u) % GI_SURFACE_CACHE_CAPACITY;
  write_ready_payload(slotClaim, pClaim, cClaim, 2u, 0u, 5.0);
  atomicStore(&gi_surface_cache_keys[slotClaim], GI_SURFACE_CACHE_KEY_CLAIMING);
  let claimBlocked = !gi_world_radiance_core(pClaim, n, 0u, 0u).ready &&
    !gi_world_radiance_cone_ex(pClaim, n, n, 0.15, 0.05, 0u).ready &&
    !gi_world_radiance_bilinear_lookup(pClaim, n).ready &&
    !gi_world_irradiance(pClaim, n).ready;

  let pNew = vec3f(${pNew[0]}, ${pNew[1]}, ${pNew[2]});
  let sNew = gi_surface_cache_lookup_or_create(pNew, n, false);
  let newBlocked = sNew.created &&
    !gi_world_radiance_core(pNew, n, 0u, 0u).ready &&
    !gi_world_radiance_cone_ex(pNew, n, n, 0.15, 0.05, 0u).ready &&
    !gi_world_radiance_bilinear_lookup(pNew, n).ready &&
    !gi_world_irradiance(pNew, n).ready;
  atomicStore(&out_words[6], u32(claimBlocked && newBlocked));

  // 3. Same 32-bit checksum with distinct 128-bit quantized coordinates (Plane-1 identity disambiguation)
  let pB = vec3f(${pAliasB[0]}, ${pAliasB[1]}, ${pAliasB[2]});
  let cellB = vec3i(floor(pB / GI_SURFACE_CACHE_S0));
  let seedB = gi_surface_cache_seed(cellB, 2u, 0u);
  let slotB = seedB % GI_SURFACE_CACHE_CAPACITY;
  let cellFakeA = cellB + vec3i(1024, 0, -512);
  write_ready_payload(slotB, pB, cellFakeA, 2u, 0u, 9.0);
  atomicStore(&gi_surface_cache_keys[slotB], gi_surface_cache_checksum(seedB));
  let aliasRejected = !gi_surface_cache_lookup_existing(pB, n).found &&
    !gi_world_radiance_core(pB, n, 0u, 0u).ready &&
    !gi_world_radiance_cone_ex(pB, n, n, 0.15, 0.05, 0u).ready &&
    !gi_world_radiance_bilinear_lookup(pB, n).ready &&
    !gi_world_irradiance(pB, n).ready;
  atomicStore(&out_words[7], u32(aliasRejected));

  // Pre-seed a TOMBSTONE at pRace's primary slot so 64 racing threads must probe past a tombstone
  let pRace = vec3f(${pRace[0]}, ${pRace[1]}, ${pRace[2]});
  let cellRace = vec3i(floor(pRace / GI_SURFACE_CACHE_S0));
  let primaryRace = gi_surface_cache_seed(cellRace, 2u, 0u) % GI_SURFACE_CACHE_CAPACITY;
  atomicStore(&gi_surface_cache_keys[primaryRace], GI_SURFACE_CACHE_KEY_TOMBSTONE);
  atomicStore(&gi_surface_cache_keys[(primaryRace + 1u) % GI_SURFACE_CACHE_CAPACITY], GI_SURFACE_CACHE_KEY_TOMBSTONE);
}

@compute @workgroup_size(64)
fn concurrent_insert(@builtin(local_invocation_index) lid: u32) {
  let n = vec3f(0.0, 1.0, 0.0);
  let pRace = vec3f(${pRace[0]}, ${pRace[1]}, ${pRace[2]});
  let res = gi_surface_cache_lookup_or_create(pRace, n, false);
  if res.created {
    atomicAdd(&out_words[8], 1u);
  }
  if res.found {
    atomicAdd(&out_words[9], 1u);
  }
  workgroupBarrier();
  if lid == 0u {
    let cellRace = vec3i(floor(pRace / GI_SURFACE_CACHE_S0));
    let seedRace = gi_surface_cache_seed(cellRace, 2u, 0u);
    let primaryRace = seedRace % GI_SURFACE_CACHE_CAPACITY;
    let checksumRace = gi_surface_cache_checksum(seedRace);
    var liveCount = 0u;
    for (var probe = 0u; probe < 8u; probe++) {
      let slot = (primaryRace + probe) % GI_SURFACE_CACHE_CAPACITY;
      if atomicLoad(&gi_surface_cache_keys[slot]) == checksumRace &&
        gi_surface_cache_identity_matches(slot, cellRace, 2u, 0u) {
        liveCount++;
      }
    }
    atomicStore(&out_words[10], liveCount);
  }
}
`;
    const mod = device.createShaderModule({ label: "card-c-c1", code: wgsl });
    const info = await mod.getCompilationInfo();
    assert.deepEqual(info.messages.filter((m) => m.type === "error").map((m) => m.message), []);
    const pSetup = await device.createComputePipelineAsync({ layout: "auto", compute: { module: mod, entryPoint: "setup_and_probe" } });
    const pRacePipe = await device.createComputePipelineAsync({ layout: "auto", compute: { module: mod, entryPoint: "concurrent_insert" } });
    const cacheBuffers = [keys, life, geometry, material, indirect, sun, worldUniform, local];
    const g1Setup = device.createBindGroup({
      layout: pSetup.getBindGroupLayout(1),
      entries: cacheBuffers.map((buffer, binding) => ({ binding, resource: { buffer } })),
    });
    const g0Setup = device.createBindGroup({
      layout: pSetup.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: out } }],
    });
    // Race bindgroup only touches the subset statically used by concurrent_insert
    const raceEntries = [];
    for (const [binding, buffer] of cacheBuffers.entries()) {
      // keys(0), life(1), geometry(2), material(3), indirect(4), sun(5), worldUniform(6), local(7) are all touched by lookup_or_create
      raceEntries.push({ binding, resource: { buffer } });
    }
    const g1Race = device.createBindGroup({ layout: pRacePipe.getBindGroupLayout(1), entries: raceEntries });
    const g0Race = device.createBindGroup({
      layout: pRacePipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: out } }],
    });

    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pSetup);
    pass.setBindGroup(0, g0Setup);
    pass.setBindGroup(1, g1Setup);
    pass.dispatchWorkgroups(1);
    pass.setPipeline(pRacePipe);
    pass.setBindGroup(0, g0Race);
    pass.setBindGroup(1, g1Race);
    pass.dispatchWorkgroups(1);
    pass.end();
    device.queue.submit([enc.finish()]);

    const res = await readBufferU32(device, out, 16 * 4);
    assert.equal(res[0], 1, "C1: 3 colliding keys inserted");
    assert.equal(res[1], 1, "C1: 3rd key reachable via diffuse lookup after middle tombstone");
    assert.equal(res[2], 1, "C1: 3rd key reachable via specular/directional lookup after middle tombstone");
    assert.equal(res[3], 1, "C1: 3rd key reachable via neighborhood bilinear lookup after middle tombstone");
    assert.equal(res[4], 1, "C1: 3rd key reachable via cross-LOD & readonly irradiance lookup after middle tombstone");
    assert.equal(res[5], 1, "C1: tombstoned middle key unreadable across all 4 lookup families");
    assert.equal(res[6], 1, "C1: KEY_CLAIMING and STATE_NEW records unreadable across all 4 lookup families");
    assert.equal(res[7], 1, "C1: distinct coordinates with identical 32-bit checksum disambiguated via Plane-1 identity");
    assert.equal(res[8], 1, "C1: 64-thread concurrent same-key insert across tombstones created exactly 1 record");
    assert.ok(res[10] <= 1, "C1: probe chain holds at most 1 live record for concurrent same-key insert");
    return {
      primary: targetPrimary,
      checksums: colliding.map((c) => c.checksum),
      concurrentCreated: res[8],
      liveRecords: res[10],
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    for (const buf of owned) buf.destroy();
  }
}

// ============================================================================
// C4: Real-GPU 65,536 Overlapping AABBs (17-deep stack), Domain Zero-Dir,
// Mirror Transform & 6-Layer Stacked MASK Continuation
// ============================================================================
async function checkC4QueryStackAndMultiLayerMaskGpu(device, core8Only = false, measureGlass = false, fusedOnly = false, exteriorOnly = false) {
  const graphics = new GraphicsContext(device, undefined, {}, undefined, undefined, await evaluationImageKernels());
  const products = new GeometryProductMultiRuntimeV1(device, {
    metadataBytes: 2 * 1024 * 1024,
    residency: { configuredCapacityBytes: 8 * 1024 * 1024 },
  });
  const residency = new TextureResidency(graphics, { promoteSmallVirtualTextures: false });
  const owned = [];
  const leases = [];
  let query64k = null;
  let queryMask = null;
  let exactTrace = null;
  let alphaTrace = null;
  let materials = null;
  let maskImage = null,maskImageAlt=null;
  const buf = (label, size, usage, data) => {
    const b = device.createBuffer({ label, size, usage });
    owned.push(b);
    if (data) device.queue.writeBuffer(b, 0, data);
    return b;
  };
  try {
    const cookedOpaque = await cookPanel(false, 0);
    const cookedMask = await cookPanel(true, 1);
    const shardOpaque = await products.load({
      descriptor: cookedOpaque.product,
      readPage: cookedOpaque.readPage.bind(cookedOpaque),
      release: cookedOpaque.release.bind(cookedOpaque),
    });
    const shardMask = await products.load({
      descriptor: cookedMask.product,
      readPage: cookedMask.readPage.bind(cookedMask),
      release: cookedMask.release.bind(cookedMask),
    });
    const leaseOpaque = shardOpaque.residency.retainQueryGeometry(undefined, 8192);
    const leaseMask = shardMask.residency.retainQueryGeometry(undefined, 8192);
    leases.push(leaseOpaque, leaseMask);

    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    const strideWords = GI_SCENE_HIT_BYTES / 4;
    const transformPipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: device.createShaderModule({ code: geometryQueryTransformsWgsl() }), entryPoint: "main" },
    });
    async function checkOverlappingBounds() {
      // --- Part 4a: 65,536 overlapping AABBs + domain high-boundary zero-dir + negative-det mirror ---
      const N = 65536;
      const sourceBytes = new Uint8Array(N * GPU_INSTANCE_RECORD_STRIDE);
      const identityWords = new Uint32Array(N * 4);
      let cpuClosestT = Infinity;
      let cpuClosestOrdinal = -1;
      for (let i = 0; i < N; i++) {
        // Every instance spans y in [0, 2], z in [0, 2] and x in [xPlane, xPlane] with slightly jittered bounds
        // so all 65,536 AABBs overlap the ray [0, 1, 1] -> +X, forcing dual-child traversal down the 16-level binary LBVH (17 stack entries)!
        const mirrored = i === 0;
        const xPlane = i === 0 ? 1.75 : 2.05 + ((i * 7919) % 64) * 0.0625;
        if (xPlane < cpuClosestT) {
          cpuClosestT = xPlane;
          cpuClosestOrdinal = i;
        }
        const sx = mirrored ? -1 : 1;
        const sy = mirrored ? 2 : 2;
        const sz = 2;
        const model = new Float32Array([sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, xPlane, 0, 0, 1]);
        sourceBytes.set(packGpuInstanceRecord({
          geometryRecordIndex: leaseOpaque.assetReferenceBegin,
          geometryGeneration: leaseOpaque.productGeneration,
          productTableSlot: leaseOpaque.productTableSlot,
          instanceLifetimeGeneration: 1,
          materialHandle: 0,
          flags: GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.VirtualGeometry,
          debugId: i + 1,
          boundsSphere: [0, 0.5, 0.5, 1.5],
          boundsMin: [-0.25, 0, 0],
          boundsMax: [0.25, 1, 1],
          currentObjectToWorld: model,
          previousObjectToWorld: model,
        }), i * GPU_INSTANCE_RECORD_STRIDE);
        identityWords.set([i + 1, 1, 0, 1], i * 4);
      }
      const source64k = {
        sourceSnapshot: buf("64k-snapshot", sourceBytes.byteLength, storage, sourceBytes),
        count: N,
        records: buf("64k-records", N * 128, storage),
        bounds: buf("64k-bounds", N * 32, storage),
      };
      const id64k = buf("64k-id", identityWords.byteLength, storage, identityWords);
      const domain = { low: [-1, -1, -1], high: [10, 1.5, 1.5] };
      query64k = await GiSceneQuery.create(device, source64k, [leaseOpaque], 32 * 1024 * 1024, undefined, undefined, true, false, domain);

      // 3 rays:
      // Ray 0: center ray [0, 1.0, 1.0] -> [1, 0, 0] hitting mirrored closest panel 0 at t = 1.75
      // Ray 1: ray right on domain high boundary y = 1.5 with zero y/z direction [0, 1.5, 1.0] -> [1, 0, 0] (previously falsely treated as outside domain!)
      // Ray 2: ray outside domain [0, 1.6, 1.0] -> [1, 0, 0] -> must be GI_LEAF_UNKNOWN (status = 2)
      const rays64kData = new ArrayBuffer(3 * GI_SCENE_RAY_BYTES);
      const rf = new Float32Array(rays64kData);
      const ru = new Uint32Array(rays64kData);
      rf.set([0, 1.0, 1.0, 0, 1, 0, 0, 8], 0);
      ru[9] = 1; // rules.y & 1u: evaluate attributes (world geometric & shading normals)
      rf[10] = 0.02; // rules.z: positive ray cone angle so footprint.valid == true
      rf.set([0, 1.5, 1.0, 0, 1, 0, 0, 8], 12);
      ru[12 + 9] = 1;
      rf[12 + 10] = 0.02;
      rf.set([0, 1.6, 1.0, 0, 1, 0, 0, 8], 24);
      const rays64kBuf = buf("64k-rays", rays64kData.byteLength, storage, rays64kData);
      const hits64kBuf = buf("64k-hits", 3 * GI_SCENE_HIT_BYTES, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);

      const cmd1 = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      try {
        const p = cmd1.gpu_encoder.beginComputePass();
        p.setPipeline(transformPipe);
        p.setBindGroup(0, device.createBindGroup({
          layout: transformPipe.getBindGroupLayout(0),
          entries: [source64k.sourceSnapshot, id64k, source64k.records, source64k.bounds].map((b, binding) => ({ binding, resource: { buffer: b } })),
        }));
        p.dispatchWorkgroups(Math.ceil(N / 64));
        p.end();
        query64k.encode(cmd1, rays64kBuf, hits64kBuf, 3);
        cmd1.finish();
        await cmd1.gpuDone;
      } finally {
        if (!cmd1.closed) cmd1.abort();
      }
      const hits64kU32 = await readBufferU32(device, hits64kBuf);
      const hits64kF32 = new Float32Array(hits64kU32.buffer);
      // Ray 0: exact closest hit on mirrored instance 0 at t = 1.75 (surface.x = word 8, attributes.geometric.x = word 24, attributes.normal.x = word 28)
      assert.equal(hits64kU32[0], 1, "C4: 65,536 overlapping AABBs ray 0 must hit");
      assert.equal(hits64kU32[1], cpuClosestOrdinal, "C4: ray 0 must match CPU closest ordinal");
      assert.ok(Math.abs(hits64kF32[8] - cpuClosestT) < 1e-4, `C4: ray 0 distance ${hits64kF32[8]} != ${cpuClosestT}`);
      assert.ok(hits64kF32[24] < -0.99 && hits64kF32[28] < -0.99, `C4: mirrored transform outward normal must face -X, got geom=${hits64kF32[24]}, shading=${hits64kF32[28]}`);
      // Ray 1: zero-direction on high domain boundary y == domain.high.y must NOT falsely exit domain at t = 0
      assert.equal(hits64kU32[strideWords], 1, "C4: zero-direction ray on domain high boundary must hit, not falsely exit domain");
      assert.ok(Math.abs(hits64kF32[strideWords + 8] - cpuClosestT) < 1e-4, "C4: domain high-boundary ray hit distance matches");
      // Ray 2: genuinely outside domain -> GI_LEAF_UNKNOWN (2u), never miss (0u)
      assert.equal(hits64kU32[2 * strideWords], 2, "C4: outside-domain ray must report UNKNOWN (2u), never miss (0u)");
      return { overlappingInstances: N, closestT: hits64kF32[8], domainBoundaryHit: true };
    }
    const overlap = core8Only ? {} : await checkOverlappingBounds();
    // Six actual planes form a closed shell; one separate plane is open.
    // Deliberately no CastsShadow, so a shadow-ray filter cannot pass this.
    async function checkExteriorVacuum(){
      const x=(v)=>[1,0,0,0,0,1,0,0,0,0,1,0,v,0,0,1];
      const y=(v)=>[0,1,0,0,1,0,0,0,0,0,1,0,0,v,0,1];
      const z=(v)=>[0,0,1,0,1,0,0,0,0,1,0,0,0,0,v,1];
      const transforms=[x(0),x(1),y(0),y(1),z(0),z(1),x(3)];
      const sourceBytes=new Uint8Array(transforms.length*GPU_INSTANCE_RECORD_STRIDE);
      const ids=new Uint32Array(transforms.length*4);
      for(const [i,m] of transforms.entries()){
        const matrix=new Float32Array(m);
        sourceBytes.set(packGpuInstanceRecord({geometryRecordIndex:leaseOpaque.assetReferenceBegin,
          geometryGeneration:leaseOpaque.productGeneration,productTableSlot:leaseOpaque.productTableSlot,
          instanceLifetimeGeneration:1,materialHandle:0,flags:GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.VirtualGeometry|GPU_INSTANCE_FLAGS.Transparent,
          debugId:i+1,boundsSphere:[0,.5,.5,1],boundsMin:[0,0,0],boundsMax:[0,1,1],
          currentObjectToWorld:matrix,previousObjectToWorld:matrix}),i*GPU_INSTANCE_RECORD_STRIDE);
        ids.set([i+1,1,0,1],i*4);
      }
      const source={sourceSnapshot:buf("exterior source",sourceBytes.byteLength,storage|GPUBufferUsage.COPY_SRC,sourceBytes),
        count:transforms.length,records:buf("exterior transform rows",transforms.length*128,storage|GPUBufferUsage.COPY_SRC),
        bounds:buf("exterior world bounds",transforms.length*32,storage)};
      const identity=buf("exterior identity",ids.byteLength,storage,ids);
      const q=await GiSceneQuery.create(device,source,[leaseOpaque],4*1024*1024);
      try{
        const stride=giForwardPathBytes(true,false);
        const origins=buf("actual initial origins",80,storage,new Float32Array([-.1,.37,.41,1,.4,.37,.41,1,3,.37,.41,1,2.9,.37,.41,1,-.1,.37,.41,0]));
        const words=new Float32Array([0,0,0,0,-.2,-.2,-.2,0,1.2,1.2,1.2,0,2.8,-.2,-.2,0,3.2,1.2,1.2,0]);
        new Uint32Array(words.buffer).set([2,1,7,0]);const bounds=buf("current complete solid bounds",80,storage,words);
        const bad=new Float32Array(words);new Uint32Array(bad.buffer)[1]=0;
        const incomplete=buf("incomplete solid bounds",80,storage,bad);
        const args=buf("exterior actual args",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.INDIRECT|GPUBufferUsage.COPY_DST,Uint32Array.of(1,1,1,5));
        const wave=buf("exterior actual lease",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,Uint32Array.of(0,5,7,0));
        const paths=buf("ambiguous paths",giForwardPathArenaBytes(5,true,false),storage|GPUBufferUsage.COPY_SRC,Uint32Array.of(5,2,0,66));
        const badPaths=buf("unqualified paths",giForwardPathArenaBytes(5,true,false),storage|GPUBufferUsage.COPY_SRC,Uint32Array.of(5,2,0,66));
        await prepareSecondaryExteriorVacuum(device,false,q.hasWindGeometry).promise;
        const command=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
        try{
          const p=command.gpu_encoder.beginComputePass();p.setPipeline(transformPipe);
          p.setBindGroup(0,device.createBindGroup({layout:transformPipe.getBindGroupLayout(0),
            entries:[source.sourceSnapshot,identity,source.records,source.bounds].map((b,binding)=>({binding,resource:{buffer:b}}))}));
          p.dispatchWorkgroups(1);p.end();
          assert.ok(encodeSecondaryExteriorVacuum(command,q,false,paths,origins,bounds,bounds.size,args,wave));
          assert.ok(encodeSecondaryExteriorVacuum(command,q,false,badPaths,origins,incomplete,incomplete.size,args,wave));
          command.finish();await command.gpuDone;
        }finally{if(!command.closed)command.abort();}
        const result=await readBufferU32(device,paths);const badResult=await readBufferU32(device,badPaths);
        const valid=Array.from({length:5},(_,i)=>result[4+16*5+4*i+2]);
        assert.deepEqual(valid,[1,0,0,1,0],"actual outside witnesses, closed interior, open boundary and invalid origin");
        assert.ok(badResult.subarray(4).every(x=>x===0),"incomplete source cannot certify vacuum");
        for(const i of [0,3]){assert.equal(result[4+16*5+4*i],0);assert.equal(result[4+16*5+4*i+1],7);}
        return {valid,unqualifiedSourceRejected:true,nonShadowCasting:true};
      }finally{await q.retire();}
    }
    if(exteriorOnly)return {exteriorVacuum:await checkExteriorVacuum()};


    // --- Part 4b: Multi-layer (5 cutout MASK + 1 opaque, and 7 cutout MASK > 6 steps) via GiExactTrace ---
    await residency.prepare();
    const maskMips = [0, 1, 2].map((lvl) => {
      const ext = 4 >> lvl;
      const rgba = new Uint8Array(ext * ext * 4);
      for (let y = 0; y < ext; y++) {
        for (let x = 0; x < ext; x++) {
          const opaque = x >= Math.ceil(ext / 2);
          rgba.set([220, 40, 40, opaque ? 255 : 0], (y * ext + x) * 4);
        }
      }
      return { width: ext, height: ext, rgba };
    });
    maskImage = await fixtureImageSource("color-rgba", maskMips, { exactAlpha: true, virtual: false });
    const matOpaque = new StandardMaterial();
    matOpaque.diffuse_color = new Color(0.2, 0.8, 0.3, 1);
    const matMask = new StandardMaterial();
    matMask.texture_albedo = Texture.fromImageSource(maskImage.source);
    matMask.transparency_mode = TransparencyMode.AlphaTested;
    matMask.alpha_cutoff = 0.5;

    // A genuinely different source binding: virtual color texture with
    // exact separately resident alpha, opposite solid/cutout pattern.
    const altMips=Array.from({length:9},(_,level)=>{
      const ext=256>>level,rgba=new Uint8Array(ext*ext*4);
      for(let y=0;y<ext;y++)for(let x=0;x<ext;x++)rgba.set([40,220,40,x<ext/2?255:0],(y*ext+x)*4);
      return {width:ext,height:ext,rgba};
    });
    maskImageAlt=await fixtureImageSource("color-rgba",altMips,{exactAlpha:true,virtual:true});
    const altMask=new StandardMaterial();altMask.texture_albedo=Texture.fromImageSource(maskImageAlt.source);
    altMask.transparency_mode=TransparencyMode.AlphaTested;altMask.alpha_cutoff=.5;
    const pub = GPUCommandContext.create(graphics, "Renderer/GpuRenderWorld/residency-transaction");
    const stage = residency.stage([matOpaque, matMask,altMask], pub);
    try {
      await residency.uploadImages(stage.materials, pub, (rec) => fixtureImageBatch(graphics, rec));
      pub.finish();
      await pub.gpuDone;
    } catch (e) {
      if (!pub.closed) pub.abort(e);
      throw e;
    }
    const buildSource = (mat, slot, masked, stageForMaterial=stage) => {
      const graph = compileCanonicalMaterial(mat).appearance;
      const bSet = stageForMaterial.bindings.bindingSets.find((entry) => entry.id === stageForMaterial.materialBindingSetIds.get(mat));
      const resolved = giResolveHitMaterialBindings({
        graph,
        bindingSet: bSet,
        textureRoutingRefs: stageForMaterial.materialTextureRoutingRefs.get(mat),
        textureMipRanges: stageForMaterial.textureMipRanges,
        texturePublications: stageForMaterial.surfacePublications,
        obtainSampler: (d) => device.createSampler(d),
        group: 1,
      }, masked);
      assert.equal(resolved.ok, true);
      const params = standardAppearanceParameters(mat);
      const vals = (prog, extra) => {
        const base = nativeMaterialParameters(prog, Object.fromEntries(
          Object.keys(prog.parameterSlots).filter((n) => params.has(n)).map((n) => [n, [params.get(n)]])
        ));
        return Float32Array.from([...base, ...extra]);
      };
      return {
        slot,
        bindingSet: bSet.id,
        material: resolved.material,
        materialConstants: vals(resolved.material.program, [0, 0]),
        coverage: resolved.coverage,
        coverageConstants: resolved.coverage ? vals(resolved.coverage.program, [0.5, 0]) : null,
        emissionBound: 0,
      };
    };
    const altSource=buildSource(altMask,2,true);
    assert.ok(stage.surfacePublications.get(altMask.texture_albedo)?.virtual,"actual second material authored VT source");
    assert.ok(altSource.material.program.virtualTextures&&!altSource.coverage.program.virtualTextures,"exact MASK must use resident coverage plane, not VT color fallback");
    const matSources = [buildSource(matOpaque, 0, false), buildSource(matMask, 1, true),altSource,
      {slot:3,bindingSet:0,material:null,materialConstants:null,coverage:null,coverageConstants:null,emissionBound:0}];
    materials = await GiSceneMaterials.create(
      device,
      { publication: { materialSlotCount: 4 }, valid: true, release() {}, releaseAfter: () => Promise.resolve() },
      matSources,
      core8Only ? 64 : 16,
      4 * 1024 * 1024
    );
    assert.equal(materials.routeCounts[1],2,"actual distinct resident and VT-source MASK routes");
    exactTrace = await GiExactTrace.create(device, 16);

    // Stack A (y in [0, 1]): 5 MASK layers at x = 1.0, 1.5, 2.0, 2.5, 3.0 + 1 opaque backing at x = 3.5
    // Stack B (y in [2, 3]): 7 MASK layers at x = 1.0, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0 + 1 opaque at x = 4.5
    const layers = [
      ...[1.0, 1.5, 2.0, 2.5, 3.0].map((x) => ({ x, y: 0, masked: true })),
      { x: 3.5, y: 0, masked: false },
      ...[1.0, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0].map((x) => ({ x, y: 2, masked: true })),
      { x: 4.5, y: 2, masked: false },
      {x:1,y:8,masked:true,slot:2},{x:1,y:10,masked:true,slot:3},{x:1,y:12,masked:true,slot:4},{x:1,y:16,masked:true,slot:5},{x:1,y:18,masked:true,slot:6},
      ...(core8Only ? [
        { x: 1, y: 4, masked: true, transform: [1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 1, 5, 0, 1] },
        { x: 3.5, y: 4, masked: false },
        { x: 1, y: 6, masked: true, transform: [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 1, 7, 0, 1] },
        { x: 3.5, y: 6, masked: false }
      ] : []),
    ];
    const maskInstBytes = new Uint8Array(layers.length * GPU_INSTANCE_RECORD_STRIDE);
    const maskIdWords = new Uint32Array(layers.length * 4);
    for (const [idx, layer] of layers.entries()) {
      const lease = layer.masked ? leaseMask : leaseOpaque;
      const m = new Float32Array(layer.transform ?? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, layer.x, layer.y, 0, 1]);
      maskInstBytes.set(packGpuInstanceRecord({
        geometryRecordIndex: lease.assetReferenceBegin,
        geometryGeneration: lease.productGeneration,
        productTableSlot: lease.productTableSlot,
        instanceLifetimeGeneration: 1,
        materialHandle: layer.slot??(layer.masked ? 1 : 0),
        flags: GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.VirtualGeometry | (layer.masked ? GPU_INSTANCE_FLAGS.AlphaTested : 0),
        debugId: idx + 1,
        boundsSphere: [0, 0.5, 0.5, 1],
        boundsMin: [0, 0, 0],
        boundsMax: [0, 1, 1],
        currentObjectToWorld: m,
        previousObjectToWorld: m,
      }), idx * GPU_INSTANCE_RECORD_STRIDE);
      maskIdWords.set([idx + 1, 1, 0, 1], idx * 4);
    }
    const maskSource = {
      sourceSnapshot: buf("mask-snap", maskInstBytes.byteLength, storage | GPUBufferUsage.COPY_SRC, maskInstBytes),
      count: layers.length,
      records: buf("mask-rec", layers.length * 128, storage | GPUBufferUsage.COPY_SRC),
      bounds: buf("mask-bnds", layers.length * 32, storage),
    };
    const maskIdBuf = buf("mask-id", maskIdWords.byteLength, storage, maskIdWords);
    queryMask = await GiSceneQuery.create(device, maskSource, [leaseOpaque, leaseMask], 4 * 1024 * 1024);

    // In cookPanel, local Position = [0, u, v] with UV0 = [u, v].
    // Ray A0: y = 0.75 (u = 0.75 >= 0.5 -> opaque texel) -> stops at first MASK layer x = 1.0!
    // Ray A1: y = 0.25 (u = 0.25 < 0.5 -> transparent texel) -> skips all 5 MASK layers and hits opaque backing at x = 3.5!
    // Ray B0: y = 2.25 (u = 0.25 < 0.5 -> transparent texel across 7 MASK layers > 6 max steps) -> marks UNKNOWN (2u), never miss (0u)!
    const maskRaysData = new ArrayBuffer(3 * GI_SCENE_RAY_BYTES);
    const mrf = new Float32Array(maskRaysData);
    mrf.set([0, 0.75, 0.5, 0, 1, 0, 0, 10], 0);
    mrf.set([0, 0.25, 0.5, 0, 1, 0, 0, 10], 12);
    mrf.set([0, 2.25, 0.5, 0, 1, 0, 0, 10], 24);
    const maskRaysBuf = buf("mask-rays", maskRaysData.byteLength, storage, maskRaysData);
    const maskHitsBuf = buf("mask-hits", 3 * GI_SCENE_HIT_BYTES, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);

    const cmd2 = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    try {
      const p = cmd2.gpu_encoder.beginComputePass();
      p.setPipeline(transformPipe);
      p.setBindGroup(0, device.createBindGroup({
        layout: transformPipe.getBindGroupLayout(0),
        entries: [maskSource.sourceSnapshot, maskIdBuf, maskSource.records, maskSource.bounds].map((b, binding) => ({ binding, resource: { buffer: b } })),
      }));
      p.dispatchWorkgroups(1);
      p.end();
      exactTrace.trace(cmd2, queryMask, materials, maskRaysBuf, maskHitsBuf, 3);
      cmd2.finish();
      await cmd2.gpuDone;
    } finally {
      if (!cmd2.closed) cmd2.abort();
    }
    const mhU32 = await readBufferU32(device, maskHitsBuf);
    const mhF32 = new Float32Array(mhU32.buffer);
    assert.equal(mhU32[0], 1, "C4: opaque half of MASK hits first layer");
    assert.ok(Math.abs(mhF32[8] - 1.0) < 1e-4, `C4: opaque half distance ${mhF32[8]} != 1.0`);
    assert.equal(mhU32[strideWords], 1, "C4: cutout half of 5-layer MASK stack reaches opaque backing");
    assert.ok(Math.abs(mhF32[strideWords + 8] - 3.5) < 1e-4, `C4: 5-layer MASK continuation distance ${mhF32[strideWords + 8]} != 3.5`);
    assert.equal(mhU32[2 * strideWords], 2, "C4: >6 rejected MASK layers must report GI_LEAF_UNKNOWN (2u), never miss (0u)");

    // The same actual MASK rays through the old split and new fused indirect
    // route. Real production count producer supplies both 32/64 dispatches
    // and the 0/1 gate. A zero wave after positive must not replay old work.
    const fusedArgs=buf("actual fused MASK args",48,storage|GPUBufferUsage.INDIRECT);
    const demand=buf("actual fused MASK demand",32,storage,Uint32Array.of(3,0,0,0,3,0,0,0));
    const positive=buf("actual positive MASK wave",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,Uint32Array.of(0,3,0,0));
    const zero=buf("actual zero MASK wave",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,Uint32Array.of(3,3,0,0));
    const prep=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:GI_FORWARD_PREPARE_WGSL}),entryPoint:"main"}});
    const prepGroups=[positive,zero].map(wave=>device.createBindGroup({layout:prep.getBindGroupLayout(0),entries:[demand,fusedArgs,wave].map((buffer,binding)=>({binding,resource:{buffer}}))}));
    const makeMaskHit=name=>buf(name,3*GI_SCENE_HIT_BYTES,storage|GPUBufferUsage.COPY_SRC);
    const splitHit=makeMaskHit("split exact indirect source"),fusedFullHit=makeMaskHit("fused full old waves"),fusedHit=makeMaskHit("fused certified one wave"),zeroHit=makeMaskHit("fused exact zero sentinel");
    const waveRows=[],waveNames=["split full","fused full","fused certified","fused certified empty"];
    const waveFields=["queries","certifiedRequests","fullEnvelopeRequests","singlePipelineRequests","wave0Dispatches","continuationDispatches"];
    const sentinel=new Uint32Array(3*GI_SCENE_HIT_BYTES/4).fill(0x3eaaaaab);device.queue.writeBuffer(zeroHit,0,sentinel);
    const commandFused=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
    try{
      for(let i=0;i<4;i++){
        const pass=commandFused.gpu_encoder.beginComputePass();pass.setPipeline(prep);pass.setBindGroup(0,prepGroups[i===3?1:0]);pass.dispatchWorkgroups(1);pass.end();
        if(i===0)armCaptureOverrides(["revert.transport-shared-exact-pass","revert.transport-certified-query-wave","revert.transport-coverage-fanout"]);
        else if(i===1)armCaptureOverrides(["revert.transport-certified-query-wave"]);else clearCaptureOverrides();
        const before=queryMask.lastQueryWaveRouteEvidence?.commandId===commandFused.id?{...queryMask.lastQueryWaveRouteEvidence}:{};
        exactTrace.trace(commandFused,queryMask,materials,maskRaysBuf,[splitHit,fusedFullHit,fusedHit,zeroHit][i],3,undefined,"actual MASK pass fusion",fusedArgs,0,16,false,undefined,true,{buffer:fusedArgs,offset:32});
        const after=queryMask.lastQueryWaveRouteEvidence;
        assert.ok(after?.commandId===commandFused.id,"actual per-command query-wave receipt");
        waveRows.push({name:waveNames[i],bound:after.bound,stack:after.stack,eligible:after.eligible,...Object.fromEntries(waveFields.map(k=>[k,after[k]-(before[k]??0)]))});
      }
      commandFused.finish();await commandFused.gpuDone;
    }finally{clearCaptureOverrides();if(!commandFused.closed)commandFused.abort();}
    const splitWords=await readBufferU32(device,splitHit),fusedFullWords=await readBufferU32(device,fusedFullHit),fusedWords=await readBufferU32(device,fusedHit);
    assert.deepEqual(splitWords,fusedFullWords,"actual fused full-envelope MASK matches split");
    assert.deepEqual(fusedFullWords,fusedWords,"same fused MASK route certified one wave matches full physical hit/unknown bitwise");
    const cert=queryMask.queryStackTopologyCertificate;
    assert.ok(cert&&cert.maxEntries<=waveRows[2].stack&&waveRows.every(r=>r.bound===cert.maxEntries&&r.eligible),"actual retained topology certificate absent");
    for(const r of waveRows.slice(0,2))assert.ok(r.queries>0&&r.fullEnvelopeRequests===r.queries&&r.certifiedRequests===0&&r.continuationDispatches>0,"forced full old waves did not execute: "+JSON.stringify(r));
    for(const r of waveRows.slice(2))assert.ok(r.queries>0&&r.certifiedRequests===r.queries&&r.wave0Dispatches===r.queries&&r.fullEnvelopeRequests===0&&r.continuationDispatches===0,"certified one-wave route not actual: "+JSON.stringify(r));
    assert.deepEqual(await readBufferU32(device,zeroHit),sentinel,"actual zero after positive has no stale MASK work");
    const fusedReceipt=queryMask.lastSharedPassReceipt;
    assert.ok(fusedReceipt?.commandId===commandFused.id&&fusedReceipt.queries>=2,"actual fused query route must be used");
    // Actual real source hit rows: resident solid/cutout, VT-source exact
    // solid/cutout, absent coverage, out-of-range source slot, actual miss.
    const mixN=7,mixRayData=new Float32Array(mixN*GI_SCENE_RAY_BYTES/4);
    [.75,.25,8.25,8.75,10.25,12.25,14.25].forEach((y,i)=>mixRayData.set([0,y,.5,0,1,0,0,10],i*GI_SCENE_RAY_BYTES/4));
    const mixRay=buf("actual mixed MASK rays",mixRayData.byteLength,storage,mixRayData),mixHit=buf("actual mixed MASK hits",mixN*GI_SCENE_HIT_BYTES,storage|GPUBufferUsage.COPY_SRC);
    const mixArgs=buf("actual mixed coverage queue args",48,storage|GPUBufferUsage.INDIRECT);
    const mixDemand=buf("actual mixed coverage demand",32,storage,Uint32Array.of(mixN,0,0,0,mixN,0,0,0));
    const mixPositive=buf("mixed positive",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,Uint32Array.of(0,mixN,0,0));
    const mixZero=buf("mixed zero",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,Uint32Array.of(mixN,mixN,0,0));
    const mixGroups=[mixPositive,mixZero].map(wave=>device.createBindGroup({layout:prep.getBindGroupLayout(0),entries:[mixDemand,mixArgs,wave].map((buffer,binding)=>({binding,resource:{buffer}}))}));
    const mixBytes=mixN*GI_SCENE_MATERIAL_BYTES;
    const init=new Uint32Array(mixBytes/4).fill(0x3eaaaaab);
    const oldCoverage=buf("old queued mixed coverage",mixBytes,storage|GPUBufferUsage.COPY_SRC,init);
    const newCoverage=buf("new direct mixed coverage",mixBytes,storage|GPUBufferUsage.COPY_SRC,init);
    const mixReads=[0,1,2].map(i=>buf("mixed direct snapshot "+i,mixBytes,GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC));
    const mixCmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
    try{
      queryMask.encode(mixCmd,mixRay,mixHit,mixN);
      for(let i=0;i<4;i++){
        const pass=mixCmd.gpu_encoder.beginComputePass();pass.setPipeline(prep);pass.setBindGroup(0,mixGroups[i===1||i===3?1:0]);pass.dispatchWorkgroups(1);pass.end();
        if(i===0)armCaptureOverrides(["revert.transport-coverage-fanout"]);else clearCaptureOverrides();
        materials.encode(mixCmd,mixHit,i===0?oldCoverage:newCoverage,true,undefined,mixN,undefined,mixArgs,0,324,"actual mixed coverage",undefined,0,0,mixArgs,32);
        if(i>0)mixCmd.copyBufferToBuffer(newCoverage,0,mixReads[i-1],0,mixBytes);
      }
      mixCmd.finish();await mixCmd.gpuDone;
    }finally{clearCaptureOverrides();if(!mixCmd.closed)mixCmd.abort();}
    const oldResult=await readBufferU32(device,oldCoverage),positiveResult=await readBufferU32(device,mixReads[1]);
    assert.deepEqual(await readBufferU32(device,mixReads[0]),init,"actual zero after queued mode does not replay stale membership");
    assert.deepEqual(positiveResult,oldResult,"actual direct mixed coverage is bit-exact with queued Native route");
    assert.deepEqual(await readBufferU32(device,mixReads[2]),positiveResult,"actual zero preserves qualified direct output");
    const mixedF32=new Float32Array(positiveResult.buffer),matStride=GI_SCENE_MATERIAL_BYTES/4;
    const coverageStatuses=Array.from({length:mixN},(_,i)=>mixedF32[i*matStride+7]);
    assert.deepEqual(coverageStatuses.slice(0,6),[2,1,2,1,-GI_MATERIAL_UNRESOLVED_REASON.missingCoverage,-GI_MATERIAL_UNRESOLVED_REASON.missingSlot],"real resident/VT Alpha and true missing source reasons");
    assert.equal(positiveResult[6*matStride+7],init[6*matStride+7],"actual miss has no coverage write");
    const fanoutReceipt=materials.lastBindGroupReceipt.primary;
    assert.equal(fanoutReceipt.coverageFanoutCalls,3);assert.equal(fanoutReceipt.coverageFanoutDispatches,6);assert.equal(fanoutReceipt.coverageFanoutAvoidedDispatches,12);
    assert.equal(fanoutReceipt.gatedFinalizeDispatches,1);assert.equal(fanoutReceipt.gatedFinalResets,1);
    // Two distinct original no-texture MASK graphs with identical actual
    // resource profile, alongside the real resident/VT routes. Actual cooked
    // slot3/4 geometry and UVs choose each graph's independent coverage.
    const constantCoverage=(slot,inverse)=>{
      const g=new AppearanceGraphBuilder(),uv=g.input("uv0",2,"surface",undefined,"uv0"),x=g.swizzle(uv,[0]);
      g.output("alpha",inverse?g.operation("subtract",g.constant(1),x):x);g.output("baseColor",g.constant([.5,.5,.5]));
      const graph=compileAppearanceGraph(g.build());
      const r=giResolveHitMaterialBindings({graph,bindingSet:{id:99,generation:1,bankDescriptors:[],textureBanks:[]},textureRoutingRefs:new Map(),textureMipRanges:new Map(),texturePublications:new Map(),obtainSampler:()=>{throw Error("no texture");},group:1},true);
      assert.ok(r.ok&&r.coverage&&r.coverage.entries.length===0);
      return {slot,bindingSet:99,material:r.material,materialConstants:Float32Array.from([...r.material.program.constants,0,0]),coverage:r.coverage,coverageConstants:Float32Array.from([...r.coverage.program.constants,.5,0]),emissionBound:0};
    };
    const linkedSources=[...matSources.filter(s=>s.slot!==3),constantCoverage(3,false),constantCoverage(4,true),{slot:5,bindingSet:0,material:null,materialConstants:null,coverage:null,coverageConstants:null,emissionBound:0}];
    const lease6=()=>({publication:{materialSlotCount:6},valid:true,release(){},releaseAfter:()=>Promise.resolve()});
    let linkedCoverageOld,linkedCoverageNew,linkedCoverageProof;
    try{
      armCaptureOverrides(["revert.transport-linked-coverage-routes"]);
      try{linkedCoverageOld=await GiSceneMaterials.create(device,lease6(),linkedSources,16,4*1024*1024,undefined,true);}finally{clearCaptureOverrides();}
      linkedCoverageNew=await GiSceneMaterials.create(device,lease6(),linkedSources,16,4*1024*1024,undefined,true);
      assert.equal(linkedCoverageOld.routeCounts[1],4);
      assert.equal(linkedCoverageNew.routeCounts[1],3,"actual two analytic source graphs link, resident/VT independently retained");
      const linkedYs=[.75,8.75,10.25,10.75,12.25,12.75,16.25,18.25,14.25],ln=linkedYs.length,ld=new Float32Array(ln*GI_SCENE_RAY_BYTES/4);
      linkedYs.forEach((y,i)=>ld.set([0,y,.5,0,1,0,0,10],i*GI_SCENE_RAY_BYTES/4));
      const lr=buf("linked coverage actual rays",ld.byteLength,storage,ld),lh=buf("linked coverage actual hit identities",ln*GI_SCENE_HIT_BYTES,storage|GPUBufferUsage.COPY_SRC);
      const la=buf("linked coverage actual args",48,storage|GPUBufferUsage.INDIRECT),lDemand=buf("linked coverage actual demand",32,storage,Uint32Array.of(ln,0,0,0,ln,0,0,0));
      const lw=[buf("linked positive",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,Uint32Array.of(0,ln,0,0)),buf("linked zero",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,Uint32Array.of(ln,ln,0,0))];
      const lg=lw.map(w=>device.createBindGroup({layout:prep.getBindGroupLayout(0),entries:[lDemand,la,w].map((buffer,binding)=>({binding,resource:{buffer}}))}));
      const lb=ln*GI_SCENE_MATERIAL_BYTES,li=new Uint32Array(lb/4).fill(0x3eaaaaab),lo=buf("old linked probe baseline",lb,storage|GPUBufferUsage.COPY_SRC,li),lnout=buf("new linked probe",lb,storage|GPUBufferUsage.COPY_SRC,li);
      const snapshots=Array.from({length:4},(_,i)=>buf("linked coverage actual snapshot "+i,lb,GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC));
      const lc=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
      try{
        queryMask.encode(lc,lr,lh,ln);
        for(let i=0;i<5;i++){
          const pass=lc.gpu_encoder.beginComputePass();pass.setPipeline(prep);pass.setBindGroup(0,lg[i===2||i===4?1:0]);pass.dispatchWorkgroups(1);pass.end();
          if(i===0||i>=3)armCaptureOverrides(["revert.transport-coverage-fanout"]);else clearCaptureOverrides();
          (i===0?linkedCoverageOld:linkedCoverageNew).encode(lc,lh,i===0?lo:lnout,true,undefined,ln,undefined,la,0,324,"actual linked MASK route",undefined,0,0,la,32);
          if(i>0)lc.copyBufferToBuffer(lnout,0,snapshots[i-1],0,lb);
        }
        lc.finish();await lc.gpuDone;
      }finally{clearCaptureOverrides();if(!lc.closed)lc.abort();}
      const expected=await readBufferU32(device,lo),actual=await readBufferU32(device,snapshots[0]);
      assert.deepEqual(actual,expected,"linked actual GPU fanout matches independent queued MASK bitwise");
      for(const b of snapshots.slice(1))assert.deepEqual(await readBufferU32(device,b),expected,"actual linked zero/queued/fanout replay invariant");
      const f=new Float32Array(actual.buffer),statuses=Array.from({length:ln},(_,i)=>f[i*matStride+7]);
      assert.deepEqual(statuses.slice(2,8),[1,2,2,1,-GI_MATERIAL_UNRESOLVED_REASON.missingCoverage,-GI_MATERIAL_UNRESOLVED_REASON.missingSlot],"actual independent UV graphs accept/reject and true missing negative");
      assert.equal(actual[8*matStride+7],li[8*matStride+7],"actual miss untouched");
      linkedCoverageProof={before:4,after:3,bitwise:true,statuses,actualFanout:linkedCoverageNew.lastBindGroupReceipt?.primary?.coverageFanoutDispatches};
    }finally{clearCaptureOverrides();linkedCoverageNew?.destroy();linkedCoverageOld?.destroy();}
    // Real current native coverage status writer replaces stale accepted
    // and rejected values before the actual MASK consumer ever reads them.
    const staleAccept=new Float32Array(mixBytes/4).fill(2),staleReject=new Float32Array(mixBytes/4).fill(1);
    const staleBuffers=[staleAccept,staleReject].map((a,i)=>buf("stale coverage "+i,mixBytes,GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC,a));
    const oldClearHits=buf("mixed original clear hits",mixN*GI_SCENE_HIT_BYTES,storage|GPUBufferUsage.COPY_SRC);
    const noClearHits=buf("mixed exclusive no clear hits",mixN*GI_SCENE_HIT_BYTES,storage|GPUBufferUsage.COPY_SRC);
    const clearRows=[];const clearCmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
    try{
      for(let i=0;i<2;i++){
        const pass=clearCmd.gpu_encoder.beginComputePass();pass.setPipeline(prep);pass.setBindGroup(0,mixGroups[0]);pass.dispatchWorkgroups(1);pass.end();
        clearCmd.copyBufferToBuffer(staleBuffers[i],0,exactTrace.coverage,0,mixBytes);
        if(i===0)armCaptureOverrides(["revert.transport-coverage-clear"]);else clearCaptureOverrides();
        const before=queryMask.lastExactAlphaRouteEvidence.commandId===clearCmd.id?{...queryMask.lastExactAlphaRouteEvidence}:{};
        exactTrace.trace(clearCmd,queryMask,materials,mixRay,i===0?oldClearHits:noClearHits,mixN,undefined,"stale actual coverage",mixArgs,0,16,false,undefined,true,{buffer:mixArgs,offset:32});
        const after=queryMask.lastExactAlphaRouteEvidence;
        clearRows.push({clear:after.coverageClearDispatches-(before.coverageClearDispatches??0),skip:after.coverageClearSkips-(before.coverageClearSkips??0)});
      }
      clearCmd.finish();await clearCmd.gpuDone;
    }finally{clearCaptureOverrides();if(!clearCmd.closed)clearCmd.abort();}
    const cleared=await readBufferU32(device,oldClearHits),uncleared=await readBufferU32(device,noClearHits);
    assert.deepEqual(uncleared,cleared,"actual exclusive coverage overwrites stale positive/negative values without clear");
    assert.deepEqual(clearRows,[{clear:7,skip:0},{clear:0,skip:7}]);
    assert.equal(uncleared[4*strideWords],2,"real absent coverage remains Unknown");assert.equal(uncleared[5*strideWords],2,"out-of-range source remains Unknown");
    let localAlphaFrontierProof=null;
    if(fusedOnly){
      // Real independent geometry: 10 unknown MASK panels. The last three
      // after the original seven are genuine cutouts, or one truly opaque
      // alpha texel. Third stack contains actual opaque geometry behind all.
      const layers=[];for(const y of [20,22,24])for(let i=0;i<10;i++)layers.push({x:1+i*.25,y,slot:y===22&&i===9?2:1});
      layers.push({x:4,y:24,slot:0});
      const bytes=new Uint8Array(layers.length*GPU_INSTANCE_RECORD_STRIDE),ids=new Uint32Array(layers.length*4);
      layers.forEach((l,i)=>{const lease=l.slot===0?leaseOpaque:leaseMask,m=Float32Array.of(1,0,0,0,0,1,0,0,0,0,1,0,l.x,l.y,0,1);
        bytes.set(packGpuInstanceRecord({geometryRecordIndex:lease.assetReferenceBegin,geometryGeneration:lease.productGeneration,productTableSlot:lease.productTableSlot,
          instanceLifetimeGeneration:1,materialHandle:l.slot,flags:GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.VirtualGeometry|(l.slot===0?0:GPU_INSTANCE_FLAGS.AlphaTested),
          debugId:i+1,boundsSphere:[0,.5,.5,1],boundsMin:[0,0,0],boundsMax:[0,1,1],currentObjectToWorld:m,previousObjectToWorld:m}),i*GPU_INSTANCE_RECORD_STRIDE);ids.set([i+1,1,0,1],i*4);});
      const source={sourceSnapshot:buf("actual Alpha frontier instances",bytes.byteLength,storage|GPUBufferUsage.COPY_SRC,bytes),count:layers.length,
        records:buf("actual Alpha frontier transforms",layers.length*128,storage|GPUBufferUsage.COPY_SRC),bounds:buf("actual Alpha frontier bounds",layers.length*32,storage)};
      const identity=buf("actual Alpha frontier lineage",ids.byteLength,storage,ids);
      let fq=null;const traces=[];
      try{
        fq=await GiSceneQuery.create(device,source,[leaseOpaque,leaseMask],4*1024*1024);
        const init=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
        try{const p=init.gpu_encoder.beginComputePass();p.setPipeline(transformPipe);p.setBindGroup(0,device.createBindGroup({layout:transformPipe.getBindGroupLayout(0),entries:[source.sourceSnapshot,identity,source.records,source.bounds].map((buffer,binding)=>({binding,resource:{buffer}}))}));p.dispatchWorkgroups(1);p.end();init.finish();await init.gpuDone;}finally{if(!init.closed)init.abort();}
        const runFrontier=async(capacity,ys,enable)=>{
          const trace=await GiCore8AlphaTrace.create(device,capacity);traces.push(trace);
          const rayData=new ArrayBuffer(capacity*GI_SCENE_RAY_BYTES),rf=new Float32Array(rayData),ru=new Uint32Array(rayData);
          ys.forEach((y,i)=>{rf.set([0,y+.25,.5,0,1,0,0,10],i*12);ru[i*12+8]=3|16;ru[i*12+9]=0xffffffff;rf[i*12+10]=-1;});
          const ray=buf("true point any-hit frontier rays",rayData.byteLength,storage,rayData),state=buf("actual any-hit frontier outcomes",capacity*GI_CORE8_ALPHA_STATE_BYTES,storage|GPUBufferUsage.COPY_SRC);
          const args=buf("actual known current frontier admission",32,storage|GPUBufferUsage.INDIRECT|GPUBufferUsage.UNIFORM,Uint32Array.of(1,1,1,ys.length,1,1,1,0));
          const cmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
          try{
            if(enable){if(!trace.prepareAnyHitFrontier(cmd,fq))await trace.frontierTask;assert.equal(trace.prepareAnyHitFrontier(cmd,fq),true,"actual optional structural frontier ready");}
            assert.equal(trace.encode(cmd,fq,materials,ray,state,capacity,args,undefined,undefined,{anyHitFrontier:enable}),true);
            cmd.finish();await cmd.gpuDone;
          }finally{if(!cmd.closed)cmd.abort();}
          const words=await readBufferU32(device,state),receipt=enable?Array.from(await readBufferU32(device,trace.diagnosticFrontierReceipt)):null;
          return {outcomes:ys.map((_,i)=>Array.from(words.slice(i*8,i*8+8))),receipt};
        };
        const legacy=await runFrontier(16,[20,22,24],false);
        const complete=await runFrontier(16,[20,22,24],true);
        const overflow=await runFrontier(2,[20],true);
        assert.deepEqual(legacy.outcomes.slice(0,2).map(x=>x[5]),[0xfffffffe,0xfffffffe],"old fixed-wave path genuinely exhausted");
        assert.equal(complete.outcomes[0][5],0xffffffff,"all remaining actual cutouts resolved clear");
        assert.equal(complete.outcomes[1][5],19,"actual final opaque alpha material, not arbitrary blocker");
        assert.equal(complete.outcomes[2][5],30,"actual opaque backing dominates unresolved MASK layers");
        assert.deepEqual(complete.receipt,[2,6,0,2],"two real debt rays and six real candidate intersections");
        assert.equal(overflow.outcomes[0][5],0xfffffffe,"real cap+1 cannot falsely certify clear");
        assert.equal(overflow.outcomes[0][0],4,"actual frontier scratch overflow provenance");
        assert.deepEqual(overflow.receipt,[1,2,1,1],"real three candidate demand into two slots preserves explicit pending");
        localAlphaFrontierProof={legacy,complete,overflow};
      }finally{for(const t of traces)await t.retire();await fq?.retire();}
    }
    let truePointCoverageProof=null;
    if(fusedOnly){
      // Actual independent mip chain: mip0 right half opaque, all higher
      // authored mips transparent. This intentionally distinct data makes an
      // incorrect finite-footprint/point route observable, not merely a tag.
      const pointMips=Array.from({length:6},(_,level)=>{
        const ext=32>>level,rgba=new Uint8Array(ext*ext*4);
        for(let y=0;y<ext;y++)for(let x=0;x<ext;x++)rgba.set([255,255,255,level===0&&x>=ext/2?255:0],(y*ext+x)*4);
        return {width:ext,height:ext,rgba};
      });
      const pointImage=await fixtureImageSource("color-rgba",pointMips,{exactAlpha:true,virtual:false});
      let pointMaterials=null;
      try{
        const pointMat=new StandardMaterial();pointMat.texture_albedo=Texture.fromImageSource(pointImage.source);
        pointMat.transparency_mode=TransparencyMode.AlphaTested;pointMat.alpha_cutoff=.5;
        const pointPub=GPUCommandContext.create(graphics,"Renderer/GpuRenderWorld/residency-transaction");
        let pointStage;
        try{pointStage=residency.stage([pointMat],pointPub);await residency.uploadImages(pointStage.materials,pointPub,rec=>fixtureImageBatch(graphics,rec));pointPub.finish();await pointPub.gpuDone;}
        finally{if(!pointPub.closed)pointPub.abort();}
        pointMaterials=await GiSceneMaterials.create(device,{publication:{materialSlotCount:2},valid:true,release(){},releaseAfter:()=>Promise.resolve()},
          [buildSource(pointMat,1,true,pointStage)],3,4*1024*1024,undefined,true);
        const data=new Float32Array(3*GI_SCENE_RAY_BYTES/4);
        [[.75,-1],[.75,.25],[.25,-1]].forEach(([y,cone],i)=>{data.set([0,y,.5,0,1,0,0,10],i*12);data[i*12+10]=cone;});
        const pr=buf("true point and finite MASK rays",data.byteLength,storage,data),ph=buf("actual point finite MASK hit",3*GI_SCENE_HIT_BYTES,storage|GPUBufferUsage.COPY_SRC),pc=buf("actual point finite MASK coverage",3*GI_SCENE_MATERIAL_BYTES,storage|GPUBufferUsage.COPY_SRC);
        const pointCommand=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
        try{queryMask.encode(pointCommand,pr,ph,3);pointMaterials.encode(pointCommand,ph,pc,true,undefined,3);pointCommand.finish();await pointCommand.gpuDone;}
        finally{if(!pointCommand.closed)pointCommand.abort();}
        const rawH=await readBufferU32(device,ph),hf=new Float32Array(rawH.buffer),rawC=await readBufferU32(device,pc),cf=new Float32Array(rawC.buffer);
        assert.deepEqual([rawH[0],rawH[48],rawH[96]],[1,1,1],"actual identical source geometry reached");
        assert.deepEqual([hf[27],hf[75],hf[123]],[2,1,2],"actual point/finite geometry qualifier");
        const statuses=[cf[7],cf[matStride+7],cf[2*matStride+7]];
        assert.deepEqual(statuses,[2,1,1],"point uses true mip0 opaque/cutout, actual finite footprint uses authored transparent coarser mip");
        truePointCoverageProof={statuses,markers:[hf[27],hf[75],hf[123]],actualMaterialSlot:[rawH[2],rawH[50],rawH[98]]};
      }finally{await pointMaterials?.retire();pointImage.source.close();pointImage.preparation.dispose();}
    }
    if(fusedOnly)return {status:"PASS",truePointCoverageProof,localAlphaFrontierProof,coverageStatuses,fanoutReceipt,clearRows,linkedCoverageProof,actualVirtualSource:true,scope:"actual old/new exact MASK geometry and zero after positive; legacy synthetic Glass slab test remains independent",receipt:fusedReceipt,queryStackCertificate:cert,queryWaveRoutes:waveRows,opaqueT:mhF32[8],fiveLayerT:mhF32[strideWords+8],sevenLayerStatus:mhU32[2*strideWords],exactBitwise:true,zeroPreservesSentinel:true};
    if (core8Only) {
      const coreCount = 7;
      const capacity = coreCount + 1;
      alphaTrace = await GiCore8AlphaTrace.create(device, capacity);
      const data = new ArrayBuffer(capacity * GI_SCENE_RAY_BYTES);
      const rayWords = GI_SCENE_RAY_BYTES / 4;
      const raysF32 = new Float32Array(data);
      raysF32.set(mrf);
      raysF32.set([0, 4.25, 0.5, 0, 1, 0, 0, 10], 3 * rayWords);
      raysF32.set([0, 4.75, 0.5, 0, 1, 0, 0, 10], 4 * rayWords);
      raysF32.set([0, 6.5, 0.75, 0, 1, 0, 0, 10], 5 * rayWords);
      raysF32.set([0, 6.5, 0.25, 0, 1, 0, 0, 10], 6 * rayWords);
      const rules = new Uint32Array(data);
      raysF32.set(mrf.subarray(0, rayWords), coreCount * rayWords);
      for (let lane = 0; lane < capacity; lane++) {
        rules[lane * rayWords + 8] = 3;
        rules[lane * rayWords + 9] = 0xffffffff;
        raysF32[lane * rayWords + 10] = 0.0002;
      }
      const coreRays = buf("Core8 rays with missing opacity micromaps", data.byteLength, storage, data);
      const state = buf("Core8 query outcomes", coreCount * GI_CORE8_ALPHA_STATE_BYTES, storage | GPUBufferUsage.COPY_SRC);
      const indirectState = buf("Core8 indirect query outcomes", capacity * GI_CORE8_ALPHA_STATE_BYTES,
        storage | GPUBufferUsage.COPY_SRC);
      const firstDispatch = buf("Core8 work admitted by GPU", GI_CORE8_ALPHA_INDIRECT_BYTES,
        storage | GPUBufferUsage.INDIRECT | GPUBufferUsage.UNIFORM);
      const admit = await device.createComputePipelineAsync({ layout: "auto", compute: {
        module: device.createShaderModule({ code: `
          @group(0) @binding(0) var<storage, read_write> args: array<vec4u>;
          @compute @workgroup_size(1) fn main() {
            args[0] = vec4u(${Math.ceil(coreCount / GI_CWBVH8_WORKGROUP)}u, 1u, 1u, ${coreCount}u);
            args[1] = vec4u(${Math.ceil(coreCount / GI_SCENE_MATERIAL_WORKGROUP)}u, 1u, 1u, 0u);
          }
        ` }), entryPoint: "main"
      } });
      const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      try {
        assert.equal(alphaTrace.encode(cmd, queryMask, materials, coreRays, state, coreCount), true);
        const admitPass = cmd.gpu_encoder.beginComputePass();
        admitPass.setPipeline(admit);
        admitPass.setBindGroup(0, device.createBindGroup({ layout: admit.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: { buffer: firstDispatch } }] }));
        admitPass.dispatchWorkgroups(1);
        admitPass.end();
        assert.equal(alphaTrace.encode(cmd, queryMask, materials, coreRays, indirectState, capacity, firstDispatch), true);
        cmd.finish();
        await cmd.gpuDone;
      } finally {
        if (!cmd.closed) cmd.abort();
      }
      const words = await readBufferU32(device, state);
      const indirectWords = await readBufferU32(device, indirectState);
      assert.deepEqual(indirectWords.subarray(0, words.length), words, "GPU admission and direct selection must agree");
      assert.ok(indirectWords.subarray(words.length).every(word => word === 0), "GPU admission must not consume the record beyond its logical count");
      const floats = new Float32Array(words.buffer);
      const stride = GI_CORE8_ALPHA_STATE_BYTES / 4;
      assert.equal(words[5], mhU32[1], "Core8 exact coverage must accept the same first layer as GI");
      assert.ok(Math.abs(floats[4] - mhF32[8]) < 1e-4, "Core8 first-layer distance differs from exact GI");
      assert.equal(words[stride + 5], mhU32[strideWords + 1], "Core8 must reach the opaque backing through five holes");
      assert.ok(Math.abs(floats[stride + 4] - mhF32[strideWords + 8]) < 1e-4, "Core8 backing distance differs from exact GI");
      assert.equal(words[2 * stride + 5], 0xfffffffe, "Core8 continuation exhaustion must stay unresolved");
      const transformedT = [3, 4, 5, 6].map(lane => floats[lane * stride + 4]);
      assert.deepEqual(transformedT, [1, 3.5, 1, 3.5], "mirror and rotation must preserve texture-space alpha");
      const glass = await checkGlassNativeAlphaConsumer(device, graphics, queryMask, materials, buf, owned, measureGlass);
      return { opaqueT: floats[4], throughFiveHolesT: floats[stride + 4], exhausted: words[2 * stride + 5], transformedT,
        gpuAdmittedRays: coreCount, rejectedTailRecords: capacity - coreCount, glass };
    }

    return {
      ...overlap,
      fiveLayerMaskResolvedT: mhF32[strideWords + 8],
      sevenLayerMaskExhaustedStatus: mhU32[2 * strideWords],
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    await alphaTrace?.retire();
    await exactTrace?.retire();
    await materials?.retire();
    await queryMask?.retire();
    await query64k?.retire();
    for (const l of leases) l.release();
    residency.destroy();
    maskImage?.source.close();
    maskImage?.preparation.dispose();
    maskImageAlt?.source.close();maskImageAlt?.preparation.dispose();
    for (const b of owned) b.destroy();
    products.destroy();
    graphics.destroy();
  }
}

// ============================================================================
// C5: Real-GPU MASK SDF Admission, 257-Candidate Compose Streaming & Flags
// ============================================================================
async function checkC5MaskSdfAnd257CandidatesGpu(device) {
  const graphics = new GraphicsContext(device);
  const products = new GeometryProductMultiRuntimeV1(device, {
    metadataBytes: 1024 * 1024,
    residency: { configuredCapacityBytes: 4 * 1024 * 1024 },
  });
  const owned = [];
  const ownedTextures = [];
  const leases = [];
  let query = null;
  let directory = null;
  const buf = (label, size, usage, data) => {
    const b = device.createBuffer({ label, size, usage });
    owned.push(b);
    if (data) device.queue.writeBuffer(b, 0, data);
    return b;
  };
  try {
    // Cook a solid box-like MASK asset with explicit ecov (MESH_SDF_ASSET_FLAGS.maskCoverage) + an asset with NO SDF
    const corners = [
      [-0.1, -0.1, -0.1], [0.1, -0.1, -0.1], [0.1, 0.1, -0.1], [-0.1, 0.1, -0.1],
      [-0.1, -0.1, 0.1], [0.1, -0.1, 0.1], [0.1, 0.1, 0.1], [-0.1, 0.1, 0.1],
    ];
    const boxIdx = [
      0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7,
      0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6,
      0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5,
    ];
    const verts = new Float32Array(8 * WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS);
    for (let i = 0; i < 8; i++) {
      verts.set(corners[i], i * WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS);
      verts.set([0.5, 0.5], i * WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS + 10);
    }
    const cooker = await createDefaultWebGeometryCookerModule();
    const cookedMask = await cookWasmGeometryProductRevisionV1(
      cooker,
      encodeWebCanonicalGeometryV1([{
        materialId: 0,
        vertices: verts,
        indices: new Uint32Array(boxIdx),
        generateNormals: true,
        meshletFlags: WEB_GEOMETRY_MESHLET_MASK,
        attributeMask: WEB_GEOMETRY_ATTRIBUTE_POSITION | WEB_GEOMETRY_ATTRIBUTE_UV0,
      }]),
      encodeWebGeometryCookRecipeV1(),
      {
        producerId: "card-c-c5-mask",
        producerVersion: "1",
        revision: 0,
        sourceIdentityKind: "content-sha256",
        sourceIdentityHash: new Uint8Array(32),
        maxDecodedProductBytes: 4 * 262144,
      }
    );
    const ecov = encodeEcov({
      width: 2, height: 2, uvSet: 0, wrapU: 1, wrapV: 1, cutoff: 0.5,
      affine: [1, 0, 0, 1, 0, 0], texels: Uint8Array.of(255, 255, 255, 255),
    });
    const sdf = await cookedMask.buildMeshSdf({ maxInstanceScales: [2], maskCoverages: [ecov] });
    const sdfSource = meshSdfSourceFromPagesV1(sdf.sectionBytes.slice(), 1, sdf.pages.map((p) => p.slice(0)));
    assert.ok((sdfSource.section.assets[0].flags & MESH_SDF_ASSET_FLAGS.maskCoverage) !== 0, "C5: cooked asset has maskCoverage flag");

    const cookedNoSdf = await cookPanel(false, 2);
    const shardMask = await products.load({
      descriptor: cookedMask.product,
      readPage: cookedMask.readPage.bind(cookedMask),
      release: cookedMask.release.bind(cookedMask),
    });
    const shardNoSdf = await products.load({
      descriptor: cookedNoSdf.product,
      readPage: cookedNoSdf.readPage.bind(cookedNoSdf),
      release: cookedNoSdf.release.bind(cookedNoSdf),
    });
    // Attach openMeshSdf to shardMask.residency and null to shardNoSdf.residency
    shardMask.residency.openMeshSdf = async () => sdfSource;
    shardNoSdf.residency.openMeshSdf = async () => null;

    const leaseMask = shardMask.residency.retainQueryGeometry(undefined, 4096);
    const leaseNoSdf = shardNoSdf.residency.retainQueryGeometry(undefined, 4096);
    leases.push(leaseMask, leaseNoSdf);

    // Verify giBuildWorldSdfAssetDirectory admits MASK SDF (repStatus = 0) and flags missing SDF (repStatus = 1)
    directory = await giBuildWorldSdfAssetDirectory(
      device,
      [
        { product: shardMask.residency, lease: leaseMask },
        { product: shardNoSdf.residency, lease: leaseNoSdf },
      ],
      16 * 1024 * 1024
    );
    assert.equal(directory.rows, 1, "C5: admitted MASK SDF row recorded (missing-SDF product falls through to absent-key MISSING_REP)");

    // Place 257 candidates overlapping fine brick (0, 0, 0) ([0..0.7]^3):
    // - 256 larger instances (scale 1.2) placed at [0.80, 0.80, 0.80] (local [-0.12..+0.12] + compose margin overlaps [0..0.7]^3 corner, far from ray y=0.35, z=0.35)
    // - 257th smallest instance (scale 0.5, index 256) right at [0.35, 0.35, 0.35] blocking ray [0.05, 0.35, 0.35] -> +X!
    // - Plus 1 missing-SDF instance (index 257) inside coarse brick (4, 0, 0) ([14.0..17.5] x [0..3.5]^2) at [15.5, 1.5, 1.5]!
    const totalInst = 258;
    const snapBytes = new Uint8Array(totalInst * GPU_INSTANCE_RECORD_STRIDE);
    const idWords = new Uint32Array(totalInst * 4);
    for (let i = 0; i < totalInst; i++) {
      const isTarget257 = i === 256;
      const isMissingRep = i === 257;
      const lease = isMissingRep ? leaseNoSdf : leaseMask;
      const s = isMissingRep ? 1.0 : isTarget257 ? 0.5 : 1.2 + (i % 7) * 0.02;
      const tx = isMissingRep ? 15.5 : isTarget257 ? 0.35 : 0.78;
      const ty = isMissingRep ? 1.0 : isTarget257 ? 0.35 : 0.78;
      const tz = isMissingRep ? 1.0 : isTarget257 ? 0.35 : 0.78;
      const m = new Float32Array([s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0, tx, ty, tz, 1]);
      snapBytes.set(packGpuInstanceRecord({
        geometryRecordIndex: lease.assetReferenceBegin,
        geometryGeneration: lease.productGeneration,
        productTableSlot: lease.productTableSlot,
        instanceLifetimeGeneration: 1,
        materialHandle: 0,
        flags: GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.VirtualGeometry,
        debugId: i + 1,
        boundsSphere: [0, 0, 0, 0.3],
        boundsMin: isMissingRep ? [0, 0, 0] : [-0.1, -0.1, -0.1],
        boundsMax: isMissingRep ? [0.1, 1, 1] : [0.1, 0.1, 0.1],
        currentObjectToWorld: m,
        previousObjectToWorld: m,
      }), i * GPU_INSTANCE_RECORD_STRIDE);
      idWords.set([i + 1, 1, 0, 1], i * 4);
    }
    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    const src = {
      sourceSnapshot: buf("c5-snap", snapBytes.byteLength, storage, snapBytes),
      count: totalInst,
      records: buf("c5-rec", totalInst * 128, storage),
      bounds: buf("c5-bnds", totalInst * 32, storage),
    };
    const idBuf = buf("c5-id", idWords.byteLength, storage, idWords);
    const transformPipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: device.createShaderModule({ code: geometryQueryTransformsWgsl() }), entryPoint: "main" },
    });
    query = await GiSceneQuery.create(device, src, [leaseMask, leaseNoSdf], 4 * 1024 * 1024);

    // Compile real giWorldSdfComposeWgsl() and GI_WORLD_TRACE_BATCH_WGSL on Dawn WebGPU
    const composeMod = device.createShaderModule({ label: "card-c-c5-compose", code: giWorldSdfComposeWgsl() });
    const composeInfo = await composeMod.getCompilationInfo();
    assert.deepEqual(composeInfo.messages.filter((m) => m.type === "error").map((m) => m.message), []);
    const composePipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: composeMod, entryPoint: "gi_world_sdf_compose" },
    });
    const tracePipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: device.createShaderModule({ code: GI_WORLD_TRACE_BATCH_WGSL }), entryPoint: "gi_world_trace_batch" },
    });

    const mkAtlas = (label, depth) => {
      const t = device.createTexture({
        label,
        dimension: "3d",
        size: [GI_WORLD_SDF_ATLAS_WIDTH, GI_WORLD_SDF_ATLAS_HEIGHT, depth],
        format: "r8unorm",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      });
      ownedTextures.push(t);
      return t;
    };
    const fineAtlas = mkAtlas("c5-fine-atlas", GI_WORLD_SDF_ATLAS_DEPTH);
    const coarseAtlas = mkAtlas("c5-coarse-atlas", GI_WORLD_SDF_COARSE_PLUS_FAR_ATLAS_DEPTH);
    const initTable = new Uint32Array(GI_WORLD_SDF_TABLE_SLOTS * 2);
    initTable.fill(GI_WORLD_SDF_PAGE_UNKNOWN, 0, GI_WORLD_SDF_TABLE_SLOTS);
    // Request 0: fine brick (0, 0, 0) at slot 0 (257 overlapping candidates, 257th smallest at center)
    // Request 1: fine brick (3, 0, 0) at slot 3 (empty -> must write PAGE_EMPTY)
    // Request 2: coarse brick (4, 0, 0) at slot 4 (missing-SDF instance -> must write PAGE_PARTIAL_BIT)
    initTable[0] = 0;
    initTable[3] = 3;
    const coarseInit = new Uint32Array(GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS * 2);
    coarseInit.fill(GI_WORLD_SDF_PAGE_UNKNOWN, 0, GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS);
    coarseInit[4] = (1 << 30) | 4;
    const fineTable = buf("c5-fine-tbl", initTable.byteLength, storage | GPUBufferUsage.COPY_SRC, initTable);
    const coarseTable = buf("c5-coarse-tbl", coarseInit.byteLength, storage | GPUBufferUsage.COPY_SRC, coarseInit);
    const reqWords = new Int32Array(3 * GI_WORLD_SDF_REQUEST_WORDS);
    reqWords.set([0, 0, 0, 0, 0, 0, 0, 0], 0);
    reqWords.set([3, 0, 0, 0, 3, 0, 0, 0], 8);
    reqWords.set([4, 0, 0, 1, 4, 0, 0, 0], 16);
    const reqBuf = buf("c5-reqs", reqWords.byteLength, storage, reqWords);
    const dynMask = buf("c5-dyn", 2048 * 4, storage);

    const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    try {
      const p0 = cmd.gpu_encoder.beginComputePass();
      p0.setPipeline(transformPipe);
      p0.setBindGroup(0, device.createBindGroup({
        layout: transformPipe.getBindGroupLayout(0),
        entries: [src.sourceSnapshot, idBuf, src.records, src.bounds].map((b, binding) => ({ binding, resource: { buffer: b } })),
      }));
      p0.dispatchWorkgroups(Math.ceil(totalInst / 64));
      p0.end();
      query.ensureTopLevelBuilt(cmd);
      const cands = query.topLevelCandidates;
      const p1 = cmd.gpu_encoder.beginComputePass();
      p1.setPipeline(composePipe);
      p1.setBindGroup(0, device.createBindGroup({
        layout: composePipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: reqBuf } },
          { binding: 1, resource: { buffer: directory.directory } },
          { binding: 2, resource: { buffer: directory.blob } },
          { binding: 4, resource: { buffer: cands.top } },
          { binding: 5, resource: { buffer: cands.limits } },
          { binding: 6, resource: { buffer: cands.instances } },
          { binding: 7, resource: { buffer: cands.transforms } },
          { binding: 8, resource: fineAtlas.createView() },
          { binding: 9, resource: coarseAtlas.createView() },
          { binding: 10, resource: { buffer: dynMask } },
          { binding: 11, resource: { buffer: fineTable } },
          { binding: 12, resource: { buffer: coarseTable } },
        ],
      }));
      p1.dispatchWorkgroups(3);
      p1.end();
      cmd.finish();
      await cmd.gpuDone;
    } finally {
      if (!cmd.closed) cmd.abort();
    }

    const fineTblOut = await readBufferU32(device, fineTable, (GI_WORLD_SDF_TABLE_SLOTS + 16) * 4);
    const coarseTblOut = await readBufferU32(device, coarseTable, (GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS + 16) * 4);
    assert.equal(fineTblOut[0], 0, "C5: 257-candidate brick composed as occupied exact slot 0");
    assert.equal(fineTblOut[GI_WORLD_SDF_TABLE_SLOTS + 0] & 0xf, GI_WORLD_SDF_PAGE_STATUS_SAMPLABLE, "C5: Plane-1 status marks 257-candidate brick SAMPLABLE");
    assert.equal(fineTblOut[3], GI_WORLD_SDF_PAGE_EMPTY, "C5: proven-empty brick marked PAGE_EMPTY");
    assert.equal(fineTblOut[GI_WORLD_SDF_TABLE_SLOTS + 3] & 0xf, GI_WORLD_SDF_PAGE_STATUS_PROVEN_EMPTY, "C5: Plane-1 status marks empty brick PROVEN_EMPTY");
    assert.equal(
      (coarseTblOut[4] & GI_WORLD_SDF_PAGE_PARTIAL_BIT) !== 0,
      true,
      `C5: missing-SDF brick must carry PAGE_PARTIAL_BIT (got 0x${coarseTblOut[4].toString(16)})`
    );
    assert.equal(
      (coarseTblOut[GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS + 4] & GI_WORLD_SDF_PAGE_REASON_MISSING_REP) !== 0,
      true,
      "C5: Plane-1 status records MISSING_REP reason bit"
    );

    // Trace 2 rays through GI_WORLD_TRACE_BATCH_WGSL:
    // Ray 0: [0.05, 0.35, 0.35] -> [1, 0, 0] inside fine brick (0, 0, 0) -> must HIT 257th smallest occluder at x ~ 0.30!
    // Ray 1: [14.2, 1.0, 1.0] -> [1, 0, 0] traversing partial coarse brick (4, 0, 0) where SDF is empty due to missing rep -> must return UNKNOWN (never ESCAPE)!
    const half = Math.floor(GI_WORLD_SDF_TABLE_DIM / 2);
    // Align ring slots: for origin = [half, half, half], coord (cx, 0, 0) maps to slot ((0)*23 + 0)*23 + cx = cx!
    const winUniform = buf("c5-win", 32, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, Int32Array.of(half, half, half, 1, half, half, half, 1));
    const traceRays = buf("c5-trays", 2 * 32, storage, Float32Array.of(
      0.05, 0.35, 0.35, 0.65, 1, 0, 0, 0,
      14.2, 1.0, 1.0, 50.0, 1, 0, 0, 0
    ));
    const traceHits = buf("c5-thits", 2 * 48, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    const enc = device.createCommandEncoder();
    const tp = enc.beginComputePass();
    tp.setPipeline(tracePipe);
    tp.setBindGroup(0, device.createBindGroup({
      layout: tracePipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: fineTable } },
        { binding: 1, resource: { buffer: coarseTable } },
        { binding: 2, resource: fineAtlas.createView() },
        { binding: 3, resource: coarseAtlas.createView() },
        { binding: 4, resource: { buffer: winUniform } },
        { binding: 5, resource: { buffer: traceRays } },
        { binding: 6, resource: { buffer: traceHits } },
        { binding: 7, resource: sampler },
        { binding: 8, resource: { buffer: directory.blob } },
      ],
    }));
    tp.dispatchWorkgroups(1);
    tp.end();
    device.queue.submit([enc.finish()]);

    const thU32 = await readBufferU32(device, traceHits);
    const thF32 = new Float32Array(thU32.buffer);
    assert.equal(thU32[0], GI_WORLD_TRACE_KIND.hit, "C5: 257th smallest sole occluder must produce a World SDF HIT");
    assert.ok(thF32[1] > 0.15 && thF32[1] < 0.36, `C5: 257th occluder hit distance in expected range: ${thF32[1]}`);
    assert.equal(thU32[12], GI_WORLD_TRACE_KIND.unknown, "C5: exiting a PAGE_PARTIAL_BIT coarse brick must classify as UNKNOWN, never ESCAPE");

    return {
      maskCoverageAdmitted: true,
      occluder257HitT: thF32[1],
      emptyBrickSentinel: fineTblOut[3] === GI_WORLD_SDF_PAGE_EMPTY,
      partialBrickUnknown: thU32[12] === GI_WORLD_TRACE_KIND.unknown,
      proxyBitDefined: GI_WORLD_SDF_PAGE_PROXY_BIT === 0x20000000,
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    directory?.destroy();
    await query?.retire();
    for (const l of leases) l.release();
    for (const t of ownedTextures) t.destroy();
    for (const b of owned) b.destroy();
    products.destroy();
    graphics.destroy();
  }
}

// ============================================================================
// C6: Real-GPU 127 / 128 / 129 Distinct Routes (incl. VT & Coverage) +
// Unsupported Graph Input Negative Reason Stamping & Zero Retire Residue
// ============================================================================
async function checkC6Materials129RoutesGpu(device) {
  const graphics = new GraphicsContext(device, undefined, {}, undefined, undefined, await evaluationImageKernels());
  const residency = new TextureResidency(graphics, { promoteSmallVirtualTextures: false });
  const owned = [];
  let vtImage = null;
  let maskImage = null;
  let releaseDemand = null;
  try {
    await residency.prepare();
    // 1. Virtual Texture (10 mips, 512->1, non-constant checkerboard so constant-plane folding does not collapse VT)
    const vtMips = Array.from({ length: 10 }, (_, lvl) => {
      const ext = 512 >> lvl;
      const rgba = new Uint8Array(ext * ext * 4);
      for (let y = 0; y < ext; y++) {
        for (let x = 0; x < ext; x++) {
          rgba.set(((x ^ y) & 1) !== 0 ? [40, 200, 120, 255] : [80, 160, 220, 255], (y * ext + x) * 4);
        }
      }
      return { width: ext, height: ext, rgba };
    });
    vtImage = await fixtureImageSource("color-rgb", vtMips, { exactAlpha: false, virtual: true });
    // 2. MASK Texture (non-constant RGB with solid alpha = 255 at uv=(0.5,0.5))
    const maskMips = [0, 1, 2].map((lvl) => {
      const ext = 4 >> lvl;
      const rgba = new Uint8Array(ext * ext * 4);
      for (let y = 0; y < ext; y++) {
        for (let x = 0; x < ext; x++) {
          rgba.set([x < Math.floor(ext / 2) ? 160 : 200, 80, 40, 255], (y * ext + x) * 4);
        }
      }
      return { width: ext, height: ext, rgba };
    });
    maskImage = await fixtureImageSource("color-rgba", maskMips, { exactAlpha: true, virtual: false });

    const matFlat = new StandardMaterial();
    matFlat.diffuse_color = new Color(0.5, 0.25, 0.75, 1);
    const matVt = new StandardMaterial();
    matVt.texture_albedo = Texture.fromImageSource(vtImage.source);
    const matMask = new StandardMaterial();
    matMask.texture_albedo = Texture.fromImageSource(maskImage.source);
    matMask.transparency_mode = TransparencyMode.AlphaTested;
    matMask.alpha_cutoff = 0.5;

    const pub = GPUCommandContext.create(graphics, "Renderer/GpuRenderWorld/residency-transaction");
    const stage = residency.stage([matFlat, matVt, matMask], pub);
    try {
      await residency.uploadImages(stage.materials, pub, (rec) => fixtureImageBatch(graphics, rec));
      pub.finish();
      await pub.gpuDone;
    } catch (e) {
      if (!pub.closed) pub.abort(e);
      throw e;
    }

    const resolveMat = (mat, masked) => {
      const graph = compileCanonicalMaterial(mat).appearance;
      const bSet = stage.bindings.bindingSets.find((entry) => entry.id === stage.materialBindingSetIds.get(mat));
      const res = giResolveHitMaterialBindings({
        graph,
        bindingSet: bSet,
        textureRoutingRefs: stage.materialTextureRoutingRefs.get(mat),
        textureMipRanges: stage.textureMipRanges,
        texturePublications: stage.surfacePublications,
        obtainSampler: (d) => device.createSampler(d),
        group: 1,
      }, masked);
      assert.equal(res.ok, true);
      return { bindings: res, bSetId: bSet.id };
    };
    const flatBase = resolveMat(matFlat, false);
    const vtBase = resolveMat(matVt, false);
    const maskBase = resolveMat(matMask, true);
    assert.equal(vtBase.bindings.material.program.virtualTextures, true, "C6: VT route uses virtualTextures");
    assert.ok(maskBase.bindings.coverage !== null, "C6: MASK route has coverage bindings");

    const vt = residency.virtualTextures;
    await vt.enableQueryFeedback();
    releaseDemand = vt.retainQueryDemand();

    const makeFlatConstants = (prog, rgb) => {
      const m = new StandardMaterial();
      m.diffuse_color = new Color(rgb[0], rgb[1], rgb[2], 1);
      const params = standardAppearanceParameters(m);
      const base = nativeMaterialParameters(prog, Object.fromEntries(
        Object.keys(prog.parameterSlots).filter((n) => params.has(n)).map((n) => [n, [params.get(n)]])
      ));
      return Float32Array.from([...base, 0, 0]);
    };
    const vtParams = standardAppearanceParameters(matVt);
    const vtConsts = Float32Array.from([
      ...nativeMaterialParameters(vtBase.bindings.material.program, Object.fromEntries(
        Object.keys(vtBase.bindings.material.program.parameterSlots).filter((n) => vtParams.has(n)).map((n) => [n, [vtParams.get(n)]])
      )),
      0, 0,
    ]);
    const maskParams = standardAppearanceParameters(matMask);
    const maskMatConsts = Float32Array.from([
      ...nativeMaterialParameters(maskBase.bindings.material.program, Object.fromEntries(
        Object.keys(maskBase.bindings.material.program.parameterSlots).filter((n) => maskParams.has(n)).map((n) => [n, [maskParams.get(n)]])
      )),
      0, 0,
    ]);
    const maskCovConsts = Float32Array.from([
      ...nativeMaterialParameters(maskBase.bindings.coverage.program, Object.fromEntries(
        Object.keys(maskBase.bindings.coverage.program.parameterSlots).filter((n) => maskParams.has(n)).map((n) => [n, [maskParams.get(n)]])
      )),
      0.5, 0,
    ]);

    const verifiedCounts = [];
    for (const routeTarget of [127, 128, 129]) {
      const accounting = new ResourceAccounting();
      const totalSlots = routeTarget + 1; // +1 unsupported graph input slot at the end
      const sources = [];
      // Slot 0: VT route
      sources.push({
        slot: 0,
        bindingSet: 1000,
        material: vtBase.bindings.material,
        materialConstants: vtConsts,
        coverage: null,
        coverageConstants: null,
        emissionBound: 0,
      });
      // Slot 1: MASK route (with coverage)
      sources.push({
        slot: 1,
        bindingSet: 1001,
        material: maskBase.bindings.material,
        materialConstants: maskMatConsts,
        coverage: maskBase.bindings.coverage,
        coverageConstants: maskCovConsts,
        emissionBound: 0,
      });
      // Slots 2 .. routeTarget - 1: genuinely distinct routes (distinct bindingSet IDs force distinct routes in GiSceneMaterials!)
      for (let s = 2; s < routeTarget; s++) {
        const r = ((s * 37) % 100) / 120 + 0.1;
        const g = ((s * 73) % 100) / 120 + 0.1;
        const b = ((s * 19) % 100) / 120 + 0.1;
        sources.push({
          slot: s,
          bindingSet: 2000 + s,
          material: flatBase.bindings.material,
          materialConstants: makeFlatConstants(flatBase.bindings.material.program, [r, g, b]),
          coverage: null,
          coverageConstants: null,
          emissionBound: 0,
        });
      }
      // Slot `routeTarget`: explicit unsupported graph input material
      sources.push({
        slot: routeTarget,
        bindingSet: 9999,
        material: null,
        materialConstants: null,
        coverage: null,
        coverageConstants: null,
        emissionBound: 0,
        unresolvedReason: GI_MATERIAL_UNRESOLVED_REASON.unsupportedInput,
        unsupportedInputs: ["worldPosition"],
      });

      const mats = await GiSceneMaterials.create(
        device,
        { publication: { materialSlotCount: totalSlots }, valid: true, release() {}, releaseAfter: () => Promise.resolve() },
        sources,
        totalSlots,
        16 * 1024 * 1024,
        accounting
      );
      assert.equal(mats.routeCounts[0], routeTarget, `C6: must admit all ${routeTarget} shading routes`);
      assert.equal(mats.routeCounts[1], 1, "C6: must admit MASK coverage route");

      // Build totalSlots synthetic GiSceneHit records (1 hit per slot)
      const hitsBufData = new ArrayBuffer(totalSlots * GI_SCENE_HIT_BYTES);
      const hu = new Uint32Array(hitsBufData);
      const hf = new Float32Array(hitsBufData);
      const hitWords = GI_SCENE_HIT_BYTES / 4;
      for (let s = 0; s < totalSlots; s++) {
        const base = s * hitWords;
        const flags = s === 1 ? GPU_INSTANCE_FLAGS.AlphaTested : 0;
        hu.set([1, s, s, flags], base); // status=1, ordinal=s, materialHandle=s, flags
        hf.set([0.5, 0.5, 0, 0], base + 12); // uv0 = (0.5, 0.5)
        hf.set([1, 1, 1, 1], base + 20); // color
        hf.set([1, 0, 0, 1], base + 24); // geometric.w = 1 (valid footprint)
        hf.set([1, 0, 0, 1], base + 28); // normal
        hf.set([0, 1, 0, 1], base + 32); // tangent
        hf.set([0.01, 0, 0, 0.01], base + 36); // uv0Footprint
      }
      const hitsGpu = device.createBuffer({
        size: hitsBufData.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      const outGpu = device.createBuffer({
        size: totalSlots * GI_SCENE_MATERIAL_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
      });
      const coverageGpu = device.createBuffer({
        size: totalSlots * GI_SCENE_MATERIAL_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(hitsGpu, 0, hitsBufData);

      const cmd = GPUCommandContext.create(graphics, "Renderer/GpuRenderWorld/residency-transaction");
      try {
        vt.prepareFrame(cmd, routeTarget, "card-c-c6");
        vt.encodeUploads(cmd);
        const feedback = vt.beginQueryFeedback(cmd);
        cmd.clearBuffer(coverageGpu);
        mats.encode(cmd, hitsGpu, coverageGpu, true, undefined, totalSlots);
        cmd.clearBuffer(outGpu);
        mats.encode(cmd, hitsGpu, outGpu, false, feedback, totalSlots);
        vt.finishFeedback(cmd);
        cmd.finish();
        await cmd.gpuDone;
      } finally {
        if (!cmd.closed) cmd.abort();
      }

      const outU32 = await readBufferU32(device, outGpu);
      const coverageU32 = await readBufferU32(device, coverageGpu);
      const outF32 = new Float32Array(outU32.buffer);
      const coverageF32 = new Float32Array(coverageU32.buffer);
      const matWords = GI_SCENE_MATERIAL_BYTES / 4; // 12 floats
      for (let s = 0; s < routeTarget; s++) {
        const b = s * matWords;
        assert.equal(outF32[b + 3], 1.0, `C6 (${routeTarget} routes): route ${s} must resolve diffuse.w == 1.0 (got ${outF32[b + 3]})`);
        if (s >= 2) {
          const expR = ((s * 37) % 100) / 120 + 0.1;
          assert.ok(Math.abs(outF32[b] - expR) < 1e-3, `C6 (${routeTarget} routes): route ${s} albedo R=${outF32[b]} != ${expR}`);
        }
      }
      // Slot 1 coverage must be evaluated (1 + 1 = 2.0 for opaque alpha)
      assert.equal(coverageF32[1 * matWords + 7], 2.0, "C6: MASK coverage route evaluated emission.w == 2.0");
      // Slot `routeTarget` (unsupported input) must carry explicit negative reason -1.0, NOT 0.0
      assert.equal(
        outF32[routeTarget * matWords + 3],
        -GI_MATERIAL_UNRESOLVED_REASON.unsupportedInput,
        `C6 (${routeTarget} routes): unsupported input must stamp negative reason -1, got ${outF32[routeTarget * matWords + 3]}`
      );

      hitsGpu.destroy();
      outGpu.destroy();
      coverageGpu.destroy();
      await mats.retire();
      await device.queue.onSubmittedWorkDone();
      const snap = accounting.snapshot();
      assert.equal(snap.totalBytes, 0, `C6 (${routeTarget} routes): zero owner byte residue after retire`);
      assert.equal(snap.retiredBytes, 0, `C6 (${routeTarget} routes): zero retired byte residue after retire`);
      verifiedCounts.push(routeTarget);
    }
    return { verifiedRouteCounts: verifiedCounts, unsupportedReasonCode: -GI_MATERIAL_UNRESOLVED_REASON.unsupportedInput };
  } finally {
    await device.queue.onSubmittedWorkDone();
    releaseDemand?.();
    residency.destroy();
    vtImage?.source.close();
    vtImage?.preparation.dispose();
    maskImage?.source.close();
    maskImage?.preparation.dispose();
    for (const b of owned) b.destroy();
    graphics.destroy();
  }
}

export async function runSecondaryExteriorVacuumGpu(device) {
  return checkC4QueryStackAndMultiLayerMaskGpu(device,true,false,false,true);
}

export async function runCore8AlphaTraceGpu(device) {
  return checkC4QueryStackAndMultiLayerMaskGpu(device, true);
}

export async function runGlassAlphaWaveCostGpu(device) {
  return checkC4QueryStackAndMultiLayerMaskGpu(device, true, true);
}

export async function runGiCardCCacheRecoveryGpu(device) {
  const c1 = await checkC1SurfaceCacheGpu(device);
  const c4 = await checkC4QueryStackAndMultiLayerMaskGpu(device);
  const c5 = await checkC5MaskSdfAnd257CandidatesGpu(device);
  const c6 = await checkC6Materials129RoutesGpu(device);
  return {
    passed: true,
    c1,
    c4,
    c5,
    c6,
  };
}

export async function runTransportFusedExactGpu(device){return checkC4QueryStackAndMultiLayerMaskGpu(device,false,false,true);}
