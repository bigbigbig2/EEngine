import assert from "node:assert/strict";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import {
  GPU_INSTANCE_FLAGS,
  GPU_INSTANCE_RECORD_STRIDE,
  packGpuInstanceRecord
} from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { geometryQueryTransformsWgsl } from "../../.test-dist/shaders/geometry_query_instances.js";
import { GI_SCENE_HIT_BYTES, GI_SCENE_RAY_BYTES } from "../../.test-dist/shaders/gi/gi_scene_query.js";
import {
  GI_CWBVH8_MASK_ALPHA_OMM,
  GI_CWBVH8_MASK_OPAQUE,
  GI_CWBVH8_MASK_TRANSPARENT_TINT,
  GI_CWBVH8_SHADOW_CLEAR,
  GI_CWBVH8_SHADOW_HIT_BYTES,
  GI_CWBVH8_SHADOW_OCCLUDED,
  GI_CWBVH8_SHADOW_OPTICS_BYTES,
  GI_CWBVH8_SHADOW_RAY_BYTES,
  GI_CWBVH8_SHADOW_TRANSMISSIVE
} from "../../.test-dist/shaders/gi/gi_cwbvh8.js";
import { GiSceneQuery } from "../../.test-dist/render/gi/GiSceneQuery.js";
import { decodeSparseOpacityMicromapN3, packInstanceSwOmmTable } from "../../.test-dist/geometry/SparseOpacityMicromap.js";
import {
  createDefaultWebGeometryCookerModule,
  encodeWebCanonicalGeometryV1,
  encodeWebGeometryCookRecipeV1,
  WEB_GEOMETRY_ATTRIBUTE_POSITION,
  WEB_GEOMETRY_ATTRIBUTE_UV0,
  WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS,
  WEB_GEOMETRY_MESHLET_OPAQUE
} from "../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";
import { cookWasmGeometryProductRevisionV1 } from "../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js";
import { cookGiB1Panel } from "./gi-b1-exact-leaf-gpu.mjs";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Texture, TextureImage } from "../../.test-dist/texture/Texture.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { inlineVbaoDiagnosticWgsl, packInlineVbaoParams } from "../../.test-dist/shaders/ao/inline_vbao.js";

function cookCorrugatedGridPanel(tilesPerSide = 4, subGrid = 6, revision = 20) {
  const module = createDefaultWebGeometryCookerModule();
  const cols = subGrid + 1;
  const surfaces = [];
  for (let ty = 0; ty < tilesPerSide; ty++) {
    for (let tx = 0; tx < tilesPerSide; tx++) {
      const vertices = new Float32Array(cols * cols * WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS);
      for (let iy = 0; iy < cols; iy++) {
        const v = (ty + iy / subGrid) / tilesPerSide;
        for (let ix = 0; ix < cols; ix++) {
          const u = (tx + ix / subGrid) / tilesPerSide;
          const idx = iy * cols + ix;
          const base = idx * WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS;
          const wave = 0.08 * Math.sin(u * Math.PI * 6) * Math.cos(v * Math.PI * 6);
          vertices.set([wave, u, v], base);
          vertices.set([u, v], base + 10);
        }
      }
      const indices = new Uint32Array(subGrid * subGrid * 6);
      let ptr = 0;
      for (let iy = 0; iy < subGrid; iy++) {
        for (let ix = 0; ix < subGrid; ix++) {
          const a = iy * cols + ix;
          const b = a + 1;
          const c = a + cols;
          const d = c + 1;
          indices[ptr++] = a;
          indices[ptr++] = b;
          indices[ptr++] = d;
          indices[ptr++] = a;
          indices[ptr++] = d;
          indices[ptr++] = c;
        }
      }
      surfaces.push({
        materialId: 10 + ((ty * tilesPerSide + tx) & 7),
        vertices,
        indices,
        generateNormals: true,
        meshletFlags: WEB_GEOMETRY_MESHLET_OPAQUE,
        attributeMask: WEB_GEOMETRY_ATTRIBUTE_POSITION | WEB_GEOMETRY_ATTRIBUTE_UV0
      });
    }
  }
  const canonical = encodeWebCanonicalGeometryV1(surfaces);
  return Promise.resolve(module).then((cooker) =>
    cookWasmGeometryProductRevisionV1(cooker, canonical, encodeWebGeometryCookRecipeV1(), {
      producerId: "card-h-m5-corrugated-grid",
      producerVersion: "1",
      revision,
      sourceIdentityKind: "content-sha256",
      sourceIdentityHash: new Uint8Array(32),
      maxDecodedProductBytes: 4 * 1024 * 1024
    })
  );
}

function medianOf(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : 0.5 * (s[m - 1] + s[m]);
}

function cookTwoFaceGlassSlab(thicknessM = 0.25, revision = 10) {
  const module = createDefaultWebGeometryCookerModule();
  // Front face at x = 0, back face at x = thicknessM, y,z in [0, 1].
  const pts = [
    [0, 0, 0],
    [0, 1, 0],
    [0, 1, 1],
    [0, 0, 1],
    [thicknessM, 0, 0],
    [thicknessM, 1, 0],
    [thicknessM, 1, 1],
    [thicknessM, 0, 1]
  ];
  const vertices = new Float32Array(pts.length * WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS);
  for (let i = 0; i < pts.length; i++) {
    const base = i * WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS;
    vertices.set(pts[i], base);
    vertices.set([pts[i][1], pts[i][2]], base + 10);
  }
  const canonical = encodeWebCanonicalGeometryV1([
    {
      materialId: 30,
      vertices,
      indices: new Uint32Array([0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7]),
      generateNormals: true,
      meshletFlags: WEB_GEOMETRY_MESHLET_OPAQUE,
      attributeMask: WEB_GEOMETRY_ATTRIBUTE_POSITION | WEB_GEOMETRY_ATTRIBUTE_UV0
    }
  ]);
  return Promise.resolve(module).then((cooker) =>
    cookWasmGeometryProductRevisionV1(cooker, canonical, encodeWebGeometryCookRecipeV1(), {
      producerId: "card-h-m5-glass-slab",
      producerVersion: "1",
      revision,
      sourceIdentityKind: "content-sha256",
      sourceIdentityHash: new Uint8Array(32),
      maxDecodedProductBytes: 4 * 262144
    })
  );
}

/**
 * Builds a sparse N=3 SW-OMM buffer for `triCount` mixed triangles where sub-triangles 0..31 are
 * Transparent (00) and 32..63 are Opaque (01), verifying O(1) POPC lookup + barycentric bijection.
 */
function buildHalfSplitMixedOmmWords(triCount) {
  const chunkCount = Math.max(1, Math.ceil(triCount / 32));
  const mixedOffset = 4 + chunkCount * 3;
  const words = new Uint32Array(mixedOffset + triCount * 4);
  words[0] = triCount;
  words[1] = chunkCount;
  words[2] = triCount;
  words[3] = mixedOffset;
  for (let c = 0; c < chunkCount; c++) {
    const remaining = Math.min(32, triCount - c * 32);
    const mask = remaining === 32 ? 0xffffffff : ((1 << remaining) - 1) >>> 0;
    const base = 4 + c * 3;
    words[base] = c * 32;
    words[base + 1] = 0; // loMask = 0
    words[base + 2] = mask; // hiMask = 1 -> Mixed (10)
  }
  // Sub-triangles 0..31 -> 00 (Transparent), 32..63 -> 01 (Opaque = 0x55555555 per 16 subtris).
  for (let t = 0; t < triCount; t++) {
    const b = mixedOffset + t * 4;
    words[b] = 0x00000000;
    words[b + 1] = 0x00000000;
    words[b + 2] = 0x55555555;
    words[b + 3] = 0x55555555;
  }
  return words;
}

function packShadowRay(f32, u32, index, ray) {
  const w = (index * GI_CWBVH8_SHADOW_RAY_BYTES) / 4;
  f32[w + 0] = ray.origin[0];
  f32[w + 1] = ray.origin[1];
  f32[w + 2] = ray.origin[2];
  f32[w + 3] = ray.tMin ?? 1e-4;
  f32[w + 4] = ray.direction[0];
  f32[w + 5] = ray.direction[1];
  f32[w + 6] = ray.direction[2];
  f32[w + 7] = ray.dist;
  const ng = ray.normal ?? [0, 0, 1];
  f32[w + 8] = ng[0];
  f32[w + 9] = ng[1];
  f32[w + 10] = ng[2];
  f32[w + 11] = ray.endBias ?? 0;
  u32[w + 12] = ray.mask;
  f32[w + 13] = ray.backBiasM ?? 0;
  u32[w + 14] = 0;
  u32[w + 15] = 0;
}

async function runPartACwbvh8AndPartBShadow(device) {
  const graphics = new GraphicsContext(device);
  const products = new GeometryProductMultiRuntimeV1(device, {
    metadataBytes: 2 * 1024 * 1024,
    residency: { configuredCapacityBytes: 8 * 1024 * 1024 }
  });
  const allocations = [];
  const leases = [];
  let query = null;
  const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
  const mkBuf = (label, size, usage, data) => {
    const b = device.createBuffer({ label, size: Math.max(size, 16), usage });
    allocations.push(b);
    if (data) device.queue.writeBuffer(b, 0, data);
    return b;
  };
  const hasTimestamp = device.features.has("timestamp-query");
  assert.ok(hasTimestamp, "card-h-m5-cwbvh8-vbao requires WebGPU timestamp-query for honest GPU kRays/ms");
  const tsSet = device.createQuerySet({ type: "timestamp", count: 4 });
  const tsResolve = mkBuf("ts resolve", 32, GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC);
  const tsRead = mkBuf("ts read", 32, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);

  try {
    // Product 0: opaque panel, Product 1: alpha-OMM panel, Product 2: 0.25 m thick two-face glass slab.
    const cookedList = [await cookGiB1Panel(0), await cookGiB1Panel(1), await cookTwoFaceGlassSlab(0.25, 2)];
    for (const cooked of cookedList) {
      const prod = await products.load({
        descriptor: cooked.product,
        readPage: cooked.readPage.bind(cooked),
        release: cooked.release.bind(cooked)
      });
      leases.push(prod.residency.retainQueryGeometry(undefined, 4096));
    }

    // 3 instances placed at x = 2 (opaque), x = 4 (alpha-OMM), x = 6..6.25 (colored glass slab).
    // Scaled 2x in Y and 2x in Z so [0,2] x [0,2].
    const instanceSpecs = [
      { lease: leases[0], x: 2.0, mat: 1, flags: GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.VirtualGeometry },
      {
        lease: leases[1],
        x: 4.0,
        mat: 2,
        flags: GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.VirtualGeometry | GPU_INSTANCE_FLAGS.AlphaTested
      },
      {
        lease: leases[2],
        x: 6.0,
        mat: 3,
        flags: GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.VirtualGeometry | GPU_INSTANCE_FLAGS.Transparent
      }
    ];
    const sourceBytes = new Uint8Array(instanceSpecs.length * GPU_INSTANCE_RECORD_STRIDE);
    for (let i = 0; i < instanceSpecs.length; i++) {
      const s = instanceSpecs[i];
      const model = new Float32Array([1, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, s.x, 0, 0, 1]);
      sourceBytes.set(
        packGpuInstanceRecord({
          geometryRecordIndex: s.lease.assetReferenceBegin,
          geometryGeneration: s.lease.productGeneration,
          productTableSlot: s.lease.productTableSlot,
          instanceLifetimeGeneration: 1,
          materialHandle: s.mat,
          flags: s.flags,
          debugId: i + 1,
          boundsSphere: [0.125, 0.5, 0.5, 1.0],
          boundsMin: [0, 0, 0],
          boundsMax: [i === 2 ? 0.25 : 0, 1, 1],
          currentObjectToWorld: model,
          previousObjectToWorld: model
        }),
        i * GPU_INSTANCE_RECORD_STRIDE
      );
    }
    const source = {
      sourceSnapshot: mkBuf("src snap", sourceBytes.byteLength, storage, sourceBytes),
      count: instanceSpecs.length,
      records: mkBuf("affines", instanceSpecs.length * 128, storage),
      bounds: mkBuf("bounds", instanceSpecs.length * 32, storage)
    };
    const identity = mkBuf(
      "lineage",
      instanceSpecs.length * 16,
      storage,
      Uint32Array.of(1, 1, 0, 1, 2, 1, 0, 1, 3, 1, 0, 1)
    );
    const transformPipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code: geometryQueryTransformsWgsl() }),
        entryPoint: "main"
      }
    });
    const transformBg = device.createBindGroup({
      layout: transformPipe.getBindGroupLayout(0),
      entries: [source.sourceSnapshot, identity, source.records, source.bounds].map((buf, binding) => ({
        binding,
        resource: { buffer: buf }
      }))
    });

    // This correctness fixture requires the actual cache; the query estimate already reserves
    // 4096 bytes for base bookkeeping alone. Keep the benchmark's budget/thresholds unchanged.
    query = await GiSceneQuery.create(device, source, leases, 64 * 1024, undefined, undefined, true, true);
    assert.ok(query.hasTriangleCache, "Part A/B must exercise real compact triangle and shadow caches");
    await query.prepareShadow();

    // --- Part A: 32,768 coherent + 32,768 incoherent rays with 64-Bin ray sort ---
    const RAY_COUNT = 32768;
    const cohData = new Float32Array((RAY_COUNT * GI_SCENE_RAY_BYTES) / 4);
    const incData = new Float32Array((RAY_COUNT * GI_SCENE_RAY_BYTES) / 4);
    let seed = 0x12345678;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    for (let i = 0; i < RAY_COUNT; i++) {
      const u = ((i & 255) + 0.5) / 256;
      const v = ((i >> 8) + 0.5) / 128;
      // Coherent rays sweep across opaque panel at x=2 (y in [0.1, 1.9], z in [0.1, 1.9]).
      cohData.set([0.0, 0.1 + 1.8 * u, 0.1 + 1.8 * v, 0.0, 1.0, 0.0, 0.0, 10.0], (i * GI_SCENE_RAY_BYTES) / 4);
      // Incoherent pseudo-random hemisphere rays from x in [0.2, 7.5], y,z in [0.1, 1.9].
      const rx = 0.2 + rand() * 7.3;
      const ry = 0.1 + rand() * 1.8;
      const rz = 0.1 + rand() * 1.8;
      const theta = rand() * Math.PI * 2;
      const zDir = rand() * 2 - 1;
      const rSin = Math.sqrt(Math.max(0, 1 - zDir * zDir));
      incData.set(
        [rx, ry, rz, 0.0, rSin * Math.cos(theta), rSin * Math.sin(theta), zDir, 10.0],
        (i * GI_SCENE_RAY_BYTES) / 4
      );
    }
    const cohBuf = mkBuf("coh rays", cohData.byteLength, storage, cohData);
    const incBuf = mkBuf("inc rays", incData.byteLength, storage, incData);
    const hitBytes = RAY_COUNT * GI_SCENE_HIT_BYTES;
    const cohHits = mkBuf("coh hits", hitBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const incHits = mkBuf("inc hits", hitBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const sampleRead = mkBuf("sample read", 256 * GI_SCENE_HIT_BYTES * 2, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);

    // Warmup + build TLAS/CWBVH-8 first so benchmark measures pure query execution.
    {
      const warm = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      const tp = warm.gpu_encoder.beginComputePass();
      tp.setPipeline(transformPipe);
      tp.setBindGroup(0, transformBg);
      tp.dispatchWorkgroups(1);
      tp.end();
      query.encode(warm, cohBuf, cohHits, 256);
      warm.finish();
      await warm.gpuDone;
    }

    // Measure coherent + incoherent 32,768-ray batches.
    const t0 = performance.now();
    const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    query.encode(
      cmd,
      cohBuf,
      cohHits,
      RAY_COUNT,
      0,
      0,
      hasTimestamp ? { querySet: tsSet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } : undefined
    );
    query.encode(
      cmd,
      incBuf,
      incHits,
      RAY_COUNT,
      0,
      0,
      hasTimestamp ? { querySet: tsSet, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 } : undefined
    );
    cmd.copyBufferToBuffer(cohHits, 0, sampleRead, 0, 256 * GI_SCENE_HIT_BYTES);
    cmd.copyBufferToBuffer(incHits, 0, sampleRead, 256 * GI_SCENE_HIT_BYTES, 256 * GI_SCENE_HIT_BYTES);
    if (hasTimestamp) {
      cmd.gpu_encoder.resolveQuerySet(tsSet, 0, 4, tsResolve, 0);
      cmd.copyBufferToBuffer(tsResolve, 0, tsRead, 0, 32);
    }
    cmd.finish();
    await cmd.gpuDone;
    const wallMs = performance.now() - t0;

    await tsRead.mapAsync(GPUMapMode.READ);
    const ts = new BigInt64Array(tsRead.getMappedRange());
    const cohGpuMs = Number(ts[1] - ts[0]) / 1e6;
    const incGpuMs = Number(ts[3] - ts[2]) / 1e6;
    tsRead.unmap();
    assert.ok(cohGpuMs > 0 && incGpuMs > 0, `GPU timestamps must be positive (coh=${cohGpuMs}, inc=${incGpuMs})`);
    const cohKRaysPerMs = RAY_COUNT / 1000 / cohGpuMs;
    const incKRaysPerMs = RAY_COUNT / 1000 / incGpuMs;

    await sampleRead.mapAsync(GPUMapMode.READ);
    const sView = sampleRead.getMappedRange();
    const sU32 = new Uint32Array(sView);
    const sF32 = new Float32Array(sView);
    const wordsPerHit = GI_SCENE_HIT_BYTES / 4;
    let cohExact = 0;
    for (let i = 0; i < 256; i++) {
      const at = i * wordsPerHit;
      assert.equal(sU32[at], 1, `Coherent ray ${i} must hit opaque panel`);
      assert.equal(sU32[at + 1], 0, `Coherent ray ${i} must hit instance 0`);
      assert.ok(Math.abs(sF32[at + 8] - 2.0) < 1e-4, `Coherent ray ${i} dist ${sF32[at + 8]} != 2.0`);
      assert.ok(Number.isFinite(sF32[at + 9]) && Number.isFinite(sF32[at + 10]), `Decoupled normal finite`);
      cohExact++;
    }
    let incHitsCount = 0;
    for (let i = 0; i < 256; i++) {
      const at = (256 + i) * wordsPerHit;
      assert.ok(sU32[at] <= 2, `Incoherent ray ${i} valid status`);
      assert.ok(Number.isFinite(sF32[at + 8]), `Incoherent ray ${i} finite distance`);
      if (sU32[at] === 1) incHitsCount++;
    }
    sampleRead.unmap();
    assert.ok(cohExact === 256 && incHitsCount > 0, `Expected coherent hits (256) and incoherent hits (>0), got ${incHitsCount}`);

    // --- Part B: H2 dual-mode short-range shadow entry (OPAQUE, interval clip, mask, SW-OMM, Fresnel+Beer glass) ---
    // Determine triangle base index for instance 1 (alpha-OMM panel) by reading CWBVH-8 leaf table or running a quick probe:
    // Actually each cooked panel has 2 triangles (product 0: tris 0..1, product 1: tris 2..3, product 2: tris 4..7).
    // Probe one ray into instance 1 (`tMin=2.5`) to confirm its exact primitive index in the packed triangle buffer.
    const probeRayF32 = new Float32Array(GI_SCENE_RAY_BYTES / 4);
    probeRayF32.set([2.5, 1.0, 1.0, 0.0, 1.0, 0.0, 0.0, 3.0]);
    const probeRayBuf = mkBuf("probe ray", probeRayF32.byteLength, storage, probeRayF32);
    const probeHitBuf = mkBuf("probe hit", GI_SCENE_HIT_BYTES, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const probeRead = mkBuf("probe read", GI_SCENE_HIT_BYTES, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    {
      const pCmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      query.encode(pCmd, probeRayBuf, probeHitBuf, 1);
      pCmd.copyBufferToBuffer(probeHitBuf, 0, probeRead, 0, GI_SCENE_HIT_BYTES);
      pCmd.finish();
      await pCmd.gpuDone;
    }
    await probeRead.mapAsync(GPUMapMode.READ);
    const probeWords = new Uint32Array(probeRead.getMappedRange());
    assert.equal(probeWords[0], 1, "Probe must hit alpha-OMM panel");
    assert.equal(probeWords[1], 1, "Probe must hit instance 1");
    probeRead.unmap();

    // Build sparse N=3 SW-OMM buffer covering up to 16 triangles (every triangle uses half-split 32 transparent / 32 opaque subtris)
    // so ommTriBase = 0 works cleanly regardless of exact cluster packing offset!
    // The exact OMM is tied to instance ordinal 1, not to a shared material slot.
    const ommWordsData = packInstanceSwOmmTable(new Map([[1, decodeSparseOpacityMicromapN3(buildHalfSplitMixedOmmWords(16))]]));
    assert.ok(ommWordsData !== null);
    const ommBuf = mkBuf("sw-omm words", ommWordsData.byteLength, storage, ommWordsData);

    // Per-material optics table (4 slots: 0 unused, 1 opaque, 2 alpha-OMM, 3 cyan colored glass).
    const sigmaA = [2.4, 0.35, 0.08];
    const glassIor = 1.5;
    const opticsRaw = new ArrayBuffer(4 * GI_CWBVH8_SHADOW_OPTICS_BYTES);
    const optF32 = new Float32Array(opticsRaw);
    const optU32 = new Uint32Array(opticsRaw);
    // Slot 1: opaque (no OMM)
    optU32[1 * 12 + 5] = 0xffffffff;
    // Slot 2: optics only; coverage lives in the instance table.
    optU32[2 * 12 + 5] = 0xffffffff;
    optU32[2 * 12 + 6] = 0;
    // Slot 3: colored glass (sigma_a, ior=1.5, minSlab=0.01 m)
    optF32[3 * 12 + 0] = sigmaA[0];
    optF32[3 * 12 + 1] = sigmaA[1];
    optF32[3 * 12 + 2] = sigmaA[2];
    optF32[3 * 12 + 3] = glassIor;
    optF32[3 * 12 + 4] = 0.01;
    optU32[3 * 12 + 5] = 0xffffffff;
    const opticsBuf = mkBuf("shadow optics", opticsRaw.byteLength, storage, opticsRaw);

    // 6 analytical test rays + 64 OMM grid rays = 70 shadow rays.
    const GRID_N = 8;
    const SHADOW_COUNT = 6 + GRID_N * GRID_N;
    const shRayRaw = new ArrayBuffer(SHADOW_COUNT * GI_CWBVH8_SHADOW_RAY_BYTES);
    const shF32 = new Float32Array(shRayRaw);
    const shU32 = new Uint32Array(shRayRaw);
    const ALL_MASK = GI_CWBVH8_MASK_OPAQUE | GI_CWBVH8_MASK_ALPHA_OMM | GI_CWBVH8_MASK_TRANSPARENT_TINT;

    // 0: OPAQUE hit at x = 2 (origin x=0 -> dist 5).
    packShadowRay(shF32, shU32, 0, { origin: [0, 1, 1], direction: [1, 0, 0], dist: 5, mask: ALL_MASK });
    // 1: Interval clip [tMin, dist - endBias] = [0.001, 2.2 - 0.3 = 1.9] stops BEFORE opaque panel at x=2!
    packShadowRay(shF32, shU32, 1, { origin: [0, 1, 1], direction: [1, 0, 0], dist: 2.2, endBias: 0.3, mask: ALL_MASK });
    // 2: Mask filter — only TRANSPARENT_TINT enabled ignores opaque at x=2 and hits glass at x=6..6.25!
    packShadowRay(shF32, shU32, 2, {
      origin: [0, 1, 1],
      direction: [1, 0, 0],
      dist: 3.5,
      mask: GI_CWBVH8_MASK_TRANSPARENT_TINT
    });
    // 3: Colored glass slab (x=6.0 to x=6.25, exact 0.25 m geometric thickness at normal incidence cos=1.0).
    packShadowRay(shF32, shU32, 3, {
      origin: [5.0, 1.0, 1.0],
      direction: [1, 0, 0],
      dist: 3.0,
      mask: GI_CWBVH8_MASK_TRANSPARENT_TINT
    });
    // 4: Backface -N_g bias: receiver at x=2.01 with normal N_g=(+1,0,0), ray going (-1,0,0) -> dot(dir,N_g)<0 -> shifts -N_g*0.03 to x=1.98 (skips panel at x=2!).
    packShadowRay(shF32, shU32, 4, {
      origin: [2.01, 1.0, 1.0],
      direction: [-1, 0, 0],
      dist: 2.0,
      normal: [1, 0, 0],
      backBiasM: 0.03,
      mask: GI_CWBVH8_MASK_OPAQUE
    });
    // 5: Same ray with backBiasM = 0 -> MUST hit panel at x=2.0!
    packShadowRay(shF32, shU32, 5, {
      origin: [2.01, 1.0, 1.0],
      direction: [-1, 0, 0],
      dist: 2.0,
      normal: [1, 0, 0],
      backBiasM: 0.0,
      mask: GI_CWBVH8_MASK_OPAQUE
    });
    // 6..69: 8x8 grid across ALPHA_OMM panel at x=4 (y in [0.1, 1.9], z in [0.1, 1.9]).
    let gi = 6;
    for (let gy = 0; gy < GRID_N; gy++) {
      for (let gz = 0; gz < GRID_N; gz++) {
        packShadowRay(shF32, shU32, gi++, {
          origin: [3.0, 0.1 + (1.8 * (gy + 0.5)) / GRID_N, 0.1 + (1.8 * (gz + 0.5)) / GRID_N],
          direction: [1, 0, 0],
          dist: 2.0,
          mask: GI_CWBVH8_MASK_ALPHA_OMM
        });
      }
    }

    const shRayBuf = mkBuf("shadow rays", shRayRaw.byteLength, storage, shRayRaw);
    const shHitBytes = SHADOW_COUNT * GI_CWBVH8_SHADOW_HIT_BYTES;
    const shHitBuf = mkBuf("shadow hits", shHitBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const shReadBuf = mkBuf("shadow read", shHitBytes, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    {
      const shCmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      query.encodeShadow(shCmd, shRayBuf, shHitBuf, SHADOW_COUNT, { ommWords: ommBuf, optics: opticsBuf });
      shCmd.copyBufferToBuffer(shHitBuf, 0, shReadBuf, 0, shHitBytes);
      shCmd.finish();
      await shCmd.gpuDone;
    }

    await shReadBuf.mapAsync(GPUMapMode.READ);
    const shOut = shReadBuf.getMappedRange();
    const shOutF32 = new Float32Array(shOut);
    const shOutU32 = new Uint32Array(shOut);
    const shAt = (idx) => idx * (GI_CWBVH8_SHADOW_HIT_BYTES / 4);

    // Verify ray 0 (OPAQUE occluded at t=2.0)
    assert.equal(shOutU32[shAt(0) + 4] & GI_CWBVH8_SHADOW_OCCLUDED, GI_CWBVH8_SHADOW_OCCLUDED, "Ray 0 opaque occluded");
    assert.equal(shOutF32[shAt(0) + 0], 0, "Ray 0 transmittance R=0");
    assert.ok(Math.abs(shOutF32[shAt(0) + 3] - 2.0) < 1e-3, `Ray 0 blockerDist ${shOutF32[shAt(0) + 3]} != 2.0`);

    // Verify ray 1 (interval clipped before x=2)
    assert.equal(shOutU32[shAt(1) + 4], GI_CWBVH8_SHADOW_CLEAR, "Ray 1 clipped clear");
    assert.equal(shOutF32[shAt(1) + 0], 1, "Ray 1 transmittance=1");

    // Verify ray 2 (mask filtered out opaque)
    assert.equal(shOutU32[shAt(2) + 4], GI_CWBVH8_SHADOW_CLEAR, "Ray 2 mask clear");
    assert.equal(shOutF32[shAt(2) + 0], 1, "Ray 2 transmittance=1");

    // Verify ray 3 (colored glass dual-interface Fresnel + Beer-Lambert RGB transmittance!)
    const f0 = ((glassIor - 1) / (glassIor + 1)) ** 2; // 0.04
    const tF2 = (1 - f0) ** 2; // 0.9216
    const expectedGlassRgb = sigmaA.map((s) => tF2 * Math.exp(-s * 0.25));
    const gotGlassRgb = [shOutF32[shAt(3) + 0], shOutF32[shAt(3) + 1], shOutF32[shAt(3) + 2]];
    assert.equal(
      shOutU32[shAt(3) + 4] & GI_CWBVH8_SHADOW_TRANSMISSIVE,
      GI_CWBVH8_SHADOW_TRANSMISSIVE,
      "Ray 3 transmissive glass flag"
    );
    let maxGlassRelErr = 0;
    for (let c = 0; c < 3; c++) {
      const rel = Math.abs(gotGlassRgb[c] - expectedGlassRgb[c]) / expectedGlassRgb[c];
      maxGlassRelErr = Math.max(maxGlassRelErr, rel);
      assert.ok(
        rel < 0.01,
        `Ray 3 glass RGB[${c}] got ${gotGlassRgb[c].toFixed(5)} vs analytical ${expectedGlassRgb[c].toFixed(5)} (rel ${(rel * 100).toFixed(3)}%)`
      );
    }
    assert.ok(gotGlassRgb[0] < gotGlassRgb[1] && gotGlassRgb[1] < gotGlassRgb[2], "Cyan glass tint R < G < B");

    // Verify ray 4 vs ray 5 (backface -N_g bias)
    assert.equal(shOutU32[shAt(4) + 4], GI_CWBVH8_SHADOW_CLEAR, "Ray 4 backface -N_g bias avoids self-occlusion");
    assert.equal(
      shOutU32[shAt(5) + 4] & GI_CWBVH8_SHADOW_OCCLUDED,
      GI_CWBVH8_SHADOW_OCCLUDED,
      "Ray 5 without bias hits panel"
    );

    // Verify 8x8 SW-OMM grid: both transparent pass-through and opaque hits with 0 unknown fallbacks!
    let ommClear = 0;
    let ommOccluded = 0;
    let ommFallback = 0;
    for (let i = 6; i < SHADOW_COUNT; i++) {
      const st = shOutU32[shAt(i) + 4];
      if (st === GI_CWBVH8_SHADOW_CLEAR) ommClear++;
      else if ((st & GI_CWBVH8_SHADOW_OCCLUDED) !== 0) ommOccluded++;
      else ommFallback++;
    }
    assert.ok(ommClear >= 16 && ommOccluded >= 16 && ommFallback === 0, `SW-OMM 8x8 split: clear=${ommClear}, occ=${ommOccluded}, fb=${ommFallback}`);
    shReadBuf.unmap();

    return {
      coherentRays: RAY_COUNT,
      incoherentRays: RAY_COUNT,
      coherentGpuMs: cohGpuMs,
      incoherentGpuMs: incGpuMs,
      coherentKRaysPerMs: Number(cohKRaysPerMs.toFixed(2)),
      incoherentKRaysPerMs: Number(incKRaysPerMs.toFixed(2)),
      wallMs: Number(wallMs.toFixed(2)),
      shadowGlassExpectedRgb: expectedGlassRgb.map((v) => Number(v.toFixed(5))),
      shadowGlassGotRgb: gotGlassRgb.map((v) => Number(v.toFixed(5))),
      shadowGlassMaxRelErr: Number(maxGlassRelErr.toFixed(6)),
      swOmmGrid: { clear: ommClear, occluded: ommOccluded, fallback: ommFallback }
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    if (query) await query.retire();
    for (const l of leases) l.release();
    tsSet?.destroy();
    for (const b of allocations) b.destroy();
    products.destroy();
    graphics.destroy();
  }
}

async function runPartCInlineVbaoRenderer() {
  const adapter = await navigator.gpu.requestAdapter({
    powerPreference: "high-performance",
    featureLevel: "core"
  });
  assert.ok(adapter, "Hardware adapter required for inline VBAO oracle");
  const features = ["core-features-and-limits", "indirect-first-instance", "texture-formats-tier1", "texture-compression-bc"];
  for (const opt of ["primitive-index", "subgroups", "timestamp-query"]) {
    if (adapter.features.has(opt)) features.push(opt);
  }
  const device = await adapter.requestDevice({
    requiredFeatures: features,
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
  });
  const renderer = new Renderer({ autoExposure: false, fixedExposure: 1, enablePhysicalEnvironment: false });
  const width = 320;
  const height = 192;
  const context = new OffscreenCanvas(width, height).getContext("webgpu");
  const gpuErrors = [];
  device.addEventListener("uncapturederror", (e) => gpuErrors.push(e.error.message));

  try {
    await renderer.initialize({ adapter, device, context });
    renderer.pixel_ratio = 1;
    renderer.resize(width, height);
    renderer.temporal_jitter_enabled = false;
    renderer.bloom_enabled = false;
    renderer.setAmbientOcclusionSettings({ enabled: true, strength: 1.0, radiusMeters: 0.35, finalValuePower: 1.0 });

    // Scene: wide floor (y=0), back wall at z=-1.2 forming a 90 deg crevice at (y=0, z=-1.2),
    // and a thin 0.05 m floating bar hovering 0.22 m above the right-side floor (x in [0.4, 1.4], z=0.2).
    const scene = new Scene();
    const box = new BoxGeometry();
    const matte = new StandardMaterial();
    matte.roughness_factor = 0.85;
    const glossy = new StandardMaterial();
    glossy.roughness_factor = 0.18;
    glossy.metallic_factor = 0.85;

    const addBox = (mat, sx, sy, sz, px, py, pz) => {
      const m = Mesh.from(box, mat, [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, px, py, pz, 1]);
      scene.add(m);
      return m;
    };
    addBox(matte, 6, 0.2, 6, 0, -0.1, 0); // Floor top at y = 0
    addBox(matte, 6, 3.0, 0.2, 0, 1.5, -1.3); // Back wall front at z = -1.2 (90 deg crevice along z=-1.2, y=0)
    addBox(matte, 1.4, 0.05, 0.06, 0.7, 0.25, 0.25); // Thin < 10 cm floating bar (5 cm x 6 cm) above floor
    addBox(glossy, 1.6, 0.04, 1.2, -0.8, 0.02, -0.6); // Smooth glossy slab abutting the back wall

    const envImg = new TextureImage();
    envImg.width = envImg.height = 8;
    envImg.depth = 1;
    envImg.data_type = "float32";
    envImg.color_space = 2;
    envImg.source = new Float32Array(8 * 8 * 4).fill(0.5).buffer;
    scene.lights.environment = Texture.from(envImg);
    scene.physical_environment.setSource("authored");

    const camera = new PerspectiveCamera();
    camera.aspect = width / height;
    camera.near = 0.1;
    camera.far = 50;
    camera.position.set(0.0, 1.35, 2.2);
    camera.lookAt({ x: 0.0, y: 0.05, z: -0.5 });
    camera.update();

    await renderer.prepare(scene);
    const renderOne = async () => {
      const start = renderer.frame_count;
      const deadline = performance.now() + 60_000;
      while (renderer.frame_count === start && performance.now() < deadline) {
        renderer.render(scene, camera);
        await device.queue.onSubmittedWorkDone();
        if (renderer.frame_count === start) await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(renderer.frame_count, start + 1, `Renderer deferred: ${renderer._lastFrameDeferral}`);
      assert.equal(gpuErrors.length, 0, gpuErrors.join("\n"));
    };

    for (let f = 0; f < 4; f++) await renderOne();

    // 1. Verify ZERO standalone AO stage/pass!
    const compiledOn = renderer._lastFrameGraph.compiled.dump();
    const stagesOn = renderer._lastFrameGraph.program.stages;
    assert.ok(!stagesOn.includes("contact-ao"), `Standalone contact-ao stage must not exist: ${stagesOn.join(",")}`);
    assert.ok(
      !compiledOn.passes.some((p) => !p.culled && /contact.?ao|xegtao/i.test(p.name)),
      "No ContactAO / XeGTAO pass may execute"
    );
    const onTransientBytes = renderer.memoryEvidence().transientPoolBytes;

    // 2. Run cold inlineVbaoDiagnosticWgsl() readback on live depth + HZB + GBuffer RT2.
    const audit = renderer.inspectAuditProducts();
    assert.ok(audit && audit.surface.depth && audit.surface.depthPyramid && audit.surface.deferredGbuf, "Audit products ready");
    const diagPipe = device.createComputePipeline({
      label: "H/M5-vbao-diag",
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code: inlineVbaoDiagnosticWgsl() }),
        entryPoint: "inline_vbao_diagnostic"
      }
    });
    const outTex = device.createTexture({
      size: [width, height],
      format: "rgba16float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC
    });
    const ubo = device.createBuffer({ size: 128, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const packed = packInlineVbaoParams({
      width,
      height,
      projection: audit.jitteredProjectionMatrix ?? camera.projectionMatrix,
      radiusMeters: 0.35,
      metersPerWorldUnit: 1.0,
      strength: 1.0,
      finalValuePower: 1.0,
      noiseIndex: 0,
      giActive: true
    });
    const rawUbo = new ArrayBuffer(128);
    const uF32 = new Float32Array(rawUbo);
    const uU32 = new Uint32Array(rawUbo);
    for (let i = 0; i < 16; i++) uF32[i] = Number(camera.viewMatrix[i] ?? 0);
    uF32.set(packed, 16);
    uU32[28] = width;
    uU32[29] = height;
    uU32[30] = 1;
    uF32[31] = 0.2;
    device.queue.writeBuffer(ubo, 0, rawUbo);

    const bpr = Math.ceil((width * 8) / 256) * 256;
    const readBuf = device.createBuffer({
      size: bpr * height,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(diagPipe);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: diagPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: audit.surface.depth.createView() },
          { binding: 1, resource: audit.surface.depthPyramid.createView() },
          { binding: 2, resource: audit.surface.deferredGbuf.rt2.createView() },
          { binding: 3, resource: { buffer: ubo } },
          { binding: 4, resource: outTex.createView() }
        ]
      })
    );
    pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
    pass.end();
    enc.copyTextureToBuffer({ texture: outTex }, { buffer: readBuf, bytesPerRow: bpr }, [width, height]);
    device.queue.submit([enc.finish()]);
    await device.queue.onSubmittedWorkDone();

    await readBuf.mapAsync(GPUMapMode.READ);
    const u16 = new Uint16Array(readBuf.getMappedRange());
    const px = (x, y) => {
      const off = (y * bpr) / 2 + x * 4;
      return [decodeFloat16(u16[off]), decodeFloat16(u16[off + 1]), decodeFloat16(u16[off + 2])];
    };
    const project = (wx, wy, wz) => {
      const vp = camera.viewProjectionMatrix;
      const cx = vp[0] * wx + vp[4] * wy + vp[8] * wz + vp[12];
      const cy = vp[1] * wx + vp[5] * wy + vp[9] * wz + vp[13];
      const cw = vp[3] * wx + vp[7] * wy + vp[11] * wz + vp[15];
      const sx = Math.round(((cx / cw) * 0.5 + 0.5) * width);
      const sy = Math.round((0.5 - (cy / cw) * 0.5) * height);
      return [Math.max(2, Math.min(width - 3, sx)), Math.max(2, Math.min(height - 3, sy))];
    };
    const meanPatch = (cx, cy, r = 2) => {
      let s0 = 0;
      let s1 = 0;
      let n = 0;
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          const [v, so] = px(cx + dx, cy + dy);
          assert.ok(Number.isFinite(v) && Number.isFinite(so), "VBAO output must be finite");
          s0 += v;
          s1 += so;
          n++;
        }
      }
      return { vis: s0 / n, specOcc: s1 / n };
    };

    // Sample 3 key physical locations projected analytically from world space:
    const openPt = project(-1.4, 0.0, 0.5);
    const crevicePt = project(0.0, 0.0, -1.14);
    const thinBarFloorPt = project(0.7, 0.0, 0.12);
    const openSample = meanPatch(openPt[0], openPt[1], 3);
    const creviceSample = meanPatch(crevicePt[0], crevicePt[1], 2);
    const thinBarSample = meanPatch(thinBarFloorPt[0], thinBarFloorPt[1], 2);

    readBuf.unmap();
    readBuf.destroy();
    ubo.destroy();
    outTex.destroy();

    assert.ok(openSample.vis >= 0.94, `Open grazing floor must avoid self-occlusion (>=0.94), got ${openSample.vis.toFixed(4)}`);
    assert.ok(
      creviceSample.vis < openSample.vis - 0.12,
      `90 deg wall-floor micro-crevice must darken cleanly: crevice=${creviceSample.vis.toFixed(4)} vs open=${openSample.vis.toFixed(4)}`
    );
    assert.ok(
      thinBarSample.vis >= 0.72,
      `Thin < 10 cm floating bar must NOT cast black halo (>=0.72), got ${thinBarSample.vis.toFixed(4)}`
    );
    assert.ok(
      openSample.specOcc - creviceSample.specOcc > 0.15,
      `Bitmask-GGX directional specular occlusion must darken crevice vs open: open=${openSample.specOcc.toFixed(4)}, crevice=${creviceSample.specOcc.toFixed(4)}`
    );

    // 3. Turn AO off -> verify 0 AO passes & 0 B VBAO active VRAM (including work-cache)!
    renderer.setAmbientOcclusionSettings({ enabled: false });
    await renderOne();
    await device.queue.onSubmittedWorkDone();
    const compiledOff = renderer._lastFrameGraph.compiled.dump();
    assert.ok(
      !compiledOff.passes.some((p) => !p.culled && /contact.?ao|xegtao|vbao/i.test(p.name)),
      "Disabled AO must have 0 AO/VBAO passes"
    );
    const memOff = renderer.memoryEvidence();
    const offTransientBytes = memOff.transientPoolBytes;
    const offVbaoBytes = memOff.byOwner?.VBAO?.activeBytes ?? 0;
    assert.equal(onTransientBytes, offTransientBytes, `VBAO must use 0 B FrameGraph transient VRAM (on=${onTransientBytes}, off=${offTransientBytes})`);
    assert.equal(offVbaoBytes, 0, `Disabled AO must release VBAO half-res resources to 0 B (got ${offVbaoBytes})`);

    return {
      openFloor: { vis: Number(openSample.vis.toFixed(4)), specOcc: Number(openSample.specOcc.toFixed(4)) },
      microCrevice90Deg: { vis: Number(creviceSample.vis.toFixed(4)), specOcc: Number(creviceSample.specOcc.toFixed(4)) },
      thinBarNoBlackHalo: { vis: Number(thinBarSample.vis.toFixed(4)), specOcc: Number(thinBarSample.specOcc.toFixed(4)) },
      retiredContactAoPasses: 0,
      offVbaoActiveBytes: offVbaoBytes,
      offTransientDeltaBytes: onTransientBytes - offTransientBytes
    };
  } finally {
    renderer.destroy();
    device.destroy();
  }
}

async function runPartDMultiLevelThroughput(device) {
  const graphics = new GraphicsContext(device);
  const products = new GeometryProductMultiRuntimeV1(device, {
    metadataBytes: 4 * 1024 * 1024,
    residency: { configuredCapacityBytes: 16 * 1024 * 1024 }
  });
  const allocations = [];
  const leases = [];
  let query = null;
  const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
  const mkBuf = (label, size, usage, data) => {
    const b = device.createBuffer({ label, size: Math.max(size, 16), usage });
    allocations.push(b);
    if (data) device.queue.writeBuffer(b, 0, data);
    return b;
  };
  const BENCH_RAYS = 262144;
  const TRIALS = 8;
  // 14 timestamps per trial:
  // 0..1 coh.sort, 2..3 coh.trace, 4..5 coh.resolve, 6..7 inc.sort, 8..9 inc.trace, 10..11 inc.resolve, 12..13 shadow
  const TS_COUNT = 14;
  const tsSet = device.createQuerySet({ type: "timestamp", count: TS_COUNT });
  const tsResolve = mkBuf("bench ts resolve", TS_COUNT * 8, GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC);
  const tsRead = mkBuf("bench ts read", TS_COUNT * 8, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);

  try {
    // 4 unique cooked multi-cluster panels (16 root clusters x 72 tris = 1,152 tris each -> 4,608 unique tris)
    // placed across 64 spatial 4x4x4 room/baffle instances (73,728 instanced tris, TLAS depth=6 + multi-level CWBVH-8 BLAS).
    for (let p = 0; p < 4; p++) {
      const cooked = await cookCorrugatedGridPanel(4, 6, 20 + p);
      const prod = await products.load({
        descriptor: cooked.product,
        readPage: cooked.readPage.bind(cooked),
        release: cooked.release.bind(cooked)
      });
      leases.push(prod.residency.retainQueryGeometry(undefined, 16384));
    }

    const INST_COUNT = 64;
    const sourceBytes = new Uint8Array(INST_COUNT * GPU_INSTANCE_RECORD_STRIDE);
    const lineageWords = new Uint32Array(INST_COUNT * 4);
    for (let i = 0; i < INST_COUNT; i++) {
      const lease = leases[i & 3];
      const gx = i & 3;
      const gy = (i >> 2) & 3;
      const gz = i >> 4;
      const x = 1.5 + gx * 2.2;
      const y = gy * 2.2;
      const z = gz * 2.2;
      const model = new Float32Array([1, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, x, y, z, 1]);
      sourceBytes.set(
        packGpuInstanceRecord({
          geometryRecordIndex: lease.assetReferenceBegin,
          geometryGeneration: lease.productGeneration,
          productTableSlot: lease.productTableSlot,
          instanceLifetimeGeneration: 1,
          materialHandle: 1,
          flags: GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.VirtualGeometry,
          debugId: i + 1,
          boundsSphere: [0.0, 0.5, 0.5, 1.0],
          boundsMin: [-0.09, 0, 0],
          boundsMax: [0.09, 1, 1],
          currentObjectToWorld: model,
          previousObjectToWorld: model
        }),
        i * GPU_INSTANCE_RECORD_STRIDE
      );
      lineageWords.set([i + 1, 1, 0, 1], i * 4);
    }
    const source = {
      sourceSnapshot: mkBuf("bench src snap", sourceBytes.byteLength, storage, sourceBytes),
      count: INST_COUNT,
      records: mkBuf("bench affines", INST_COUNT * 128, storage),
      bounds: mkBuf("bench bounds", INST_COUNT * 32, storage)
    };
    const identity = mkBuf("bench lineage", lineageWords.byteLength, storage, lineageWords);
    const transformPipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code: geometryQueryTransformsWgsl() }),
        entryPoint: "main"
      }
    });
    const transformBg = device.createBindGroup({
      layout: transformPipe.getBindGroupLayout(0),
      entries: [source.sourceSnapshot, identity, source.records, source.bounds].map((buf, binding) => ({
        binding,
        resource: { buffer: buf }
      }))
    });

    query = await GiSceneQuery.create(device, source, leases, 64 * 1024 * 1024, undefined, undefined, true, true);
    await query.prepareShadow();

    const cohData = new Float32Array((BENCH_RAYS * GI_SCENE_RAY_BYTES) / 4);
    const incData = new Float32Array((BENCH_RAYS * GI_SCENE_RAY_BYTES) / 4);
    const shRaw = new ArrayBuffer(BENCH_RAYS * GI_CWBVH8_SHADOW_RAY_BYTES);
    const shF32 = new Float32Array(shRaw);
    const shU32 = new Uint32Array(shRaw);
    let seed = 0x9e3779b9;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    for (let i = 0; i < BENCH_RAYS; i++) {
      const u = ((i & 511) + 0.5) / 512;
      const v = ((i >> 9) + 0.5) / 512;
      // Coherent primary-style ray sheet sweeping the 4x4x4 grid of corrugated 14x14 baffles.
      const oy = 0.05 + 8.5 * u;
      const oz = 0.05 + 8.5 * v;
      cohData.set([0.0, oy, oz, 0.0, 1.0, 0.0, 0.0, 12.0], (i * GI_SCENE_RAY_BYTES) / 4);
      // Incoherent 3D hemisphere GI bounce rays scattered across the 64-instance volume.
      const rx = 0.3 + rand() * 8.5;
      const ry = 0.1 + rand() * 8.4;
      const rz = 0.1 + rand() * 8.4;
      const theta = rand() * Math.PI * 2;
      const zDir = rand() * 2 - 1;
      const rSin = Math.sqrt(Math.max(0, 1 - zDir * zDir));
      incData.set(
        [rx, ry, rz, 0.0, rSin * Math.cos(theta), rSin * Math.sin(theta), zDir, 12.0],
        (i * GI_SCENE_RAY_BYTES) / 4
      );
      packShadowRay(shF32, shU32, i, {
        origin: [0.0, oy, oz],
        direction: [1.0, 0.0, 0.0],
        dist: 12.0,
        mask: GI_CWBVH8_MASK_OPAQUE
      });
    }
    const cohBuf = mkBuf("bench coh rays", cohData.byteLength, storage, cohData);
    const incBuf = mkBuf("bench inc rays", incData.byteLength, storage, incData);
    const shBuf = mkBuf("bench sh rays", shRaw.byteLength, storage, new Uint8Array(shRaw));
    const hitBuf = mkBuf("bench hits", BENCH_RAYS * GI_SCENE_HIT_BYTES, GPUBufferUsage.STORAGE);
    const shHitBuf = mkBuf("bench sh hits", BENCH_RAYS * GI_CWBVH8_SHADOW_HIT_BYTES, GPUBufferUsage.STORAGE);
    const dummyOmm = mkBuf("bench omm", 16, storage, new Uint32Array(4));
    const dummyOpt = mkBuf("bench opt", GI_CWBVH8_SHADOW_OPTICS_BYTES, storage, new Uint32Array(12));

    // Warmup + build TLAS/CWBVH-8 (sustained ~80 ms GPU load ramps P0 clock from idle base to normal Boost)
    {
      const warm = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      const tp = warm.gpu_encoder.beginComputePass();
      tp.setPipeline(transformPipe);
      tp.setBindGroup(0, transformBg);
      tp.dispatchWorkgroups(1);
      tp.end();
      for (let w = 0; w < 160; w++) {
        query.encode(warm, incBuf, hitBuf, BENCH_RAYS);
      }
      query.encode(warm, cohBuf, hitBuf, BENCH_RAYS);
      query.encodeShadow(warm, shBuf, shHitBuf, BENCH_RAYS, {
        mode: "opaque-omm",
        ommWords: dummyOmm,
        optics: dummyOpt
      });
      warm.finish();
      await warm.gpuDone;
    }

    const samples = {
      cohSort: [], cohTrace: [], cohResolve: [], cohTotal: [],
      incSort: [], incTrace: [], incResolve: [], incTotal: [],
      shadowTrace: []
    };

    for (let t = 0; t < TRIALS; t++) {
      // Encode each batch in its own command submission so sortUniform never races between coherent & incoherent!
      const cmdC = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      query.encode(cmdC, cohBuf, hitBuf, BENCH_RAYS, 0, 0, undefined, undefined, 0, 0, {
        sort: { querySet: tsSet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
        trace: { querySet: tsSet, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 },
        resolve: { querySet: tsSet, beginningOfPassWriteIndex: 4, endOfPassWriteIndex: 5 }
      });
      cmdC.finish();
      await cmdC.gpuDone;

      const cmdI = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      query.encode(cmdI, incBuf, hitBuf, BENCH_RAYS, 0, 0, undefined, undefined, 0, 0, {
        sort: { querySet: tsSet, beginningOfPassWriteIndex: 6, endOfPassWriteIndex: 7 },
        trace: { querySet: tsSet, beginningOfPassWriteIndex: 8, endOfPassWriteIndex: 9 },
        resolve: { querySet: tsSet, beginningOfPassWriteIndex: 10, endOfPassWriteIndex: 11 }
      });
      query.encodeShadow(cmdI, shBuf, shHitBuf, BENCH_RAYS, {
        mode: "opaque-omm",
        ommWords: dummyOmm,
        optics: dummyOpt,
        timestampWrites: { querySet: tsSet, beginningOfPassWriteIndex: 12, endOfPassWriteIndex: 13 }
      });
      cmdI.gpu_encoder.resolveQuerySet(tsSet, 0, TS_COUNT, tsResolve, 0);
      cmdI.copyBufferToBuffer(tsResolve, 0, tsRead, 0, TS_COUNT * 8);
      cmdI.finish();
      await cmdI.gpuDone;

      await tsRead.mapAsync(GPUMapMode.READ);
      const ts = new BigInt64Array(tsRead.getMappedRange());
      const ms = (a, b) => Number(ts[b] - ts[a]) / 1e6;
      const cs = ms(0, 1), ct = ms(2, 3), cr = ms(4, 5);
      const is = ms(6, 7), it = ms(8, 9), ir = ms(10, 11);
      const sh = ms(12, 13);
      tsRead.unmap();
      samples.cohSort.push(cs);
      samples.cohTrace.push(ct);
      samples.cohResolve.push(cr);
      samples.cohTotal.push(cs + ct + cr);
      samples.incSort.push(is);
      samples.incTrace.push(it);
      samples.incResolve.push(ir);
      samples.incTotal.push(is + it + ir);
      samples.shadowTrace.push(sh);
    }

    const r4 = (v) => Number(v.toFixed(4));
    const kr = (msVal) => Number((BENCH_RAYS / 1000 / Math.max(msVal, 1e-6)).toFixed(1));
    const cohSortP50 = medianOf(samples.cohSort);
    const cohTraceP50 = medianOf(samples.cohTrace);
    const cohResolveP50 = medianOf(samples.cohResolve);
    const cohTotalP50 = medianOf(samples.cohTotal);
    const incSortP50 = medianOf(samples.incSort);
    const incTraceP50 = medianOf(samples.incTrace);
    const incResolveP50 = medianOf(samples.incResolve);
    const incTotalP50 = medianOf(samples.incTotal);
    const shadowP50 = medianOf(samples.shadowTrace);

    return {
      rayCount: BENCH_RAYS,
      trials: TRIALS,
      uniqueTriangles: 4608,
      instances: INST_COUNT,
      instancedTriangles: 73728,
      coherent: {
        sortMs: r4(cohSortP50),
        pureTraceMs: r4(cohTraceP50),
        resolveMs: r4(cohResolveP50),
        totalMs: r4(cohTotalP50),
        pureTraceKRaysPerMs: kr(cohTraceP50),
        totalKRaysPerMs: kr(cohTotalP50)
      },
      incoherent: {
        sortMs: r4(incSortP50),
        pureTraceMs: r4(incTraceP50),
        resolveMs: r4(incResolveP50),
        totalMs: r4(incTotalP50),
        pureTraceKRaysPerMs: kr(incTraceP50),
        totalKRaysPerMs: kr(incTotalP50)
      },
      shadowOpaque: {
        traceMs: r4(shadowP50),
        kRaysPerMs: kr(shadowP50)
      }
    };
  } finally {
    tsSet.destroy();
    query?.destroy();
    for (const l of leases) l.release();
    products.destroy();
    for (const b of allocations) b.destroy();
  }
}

export async function runCardHM5Cwbvh8VbaoGpuOracle(device) {
  const trackAAndB = await runPartACwbvh8AndPartBShadow(device);
  const trackDThroughput = await runPartDMultiLevelThroughput(device);
  const trackCInlineVbao = await runPartCInlineVbaoRenderer();
  return {
    mergedCwbvh8: trackAAndB,
    multiLevelThroughput: trackDThroughput,
    inlineVbao: trackCInlineVbao
  };
}
