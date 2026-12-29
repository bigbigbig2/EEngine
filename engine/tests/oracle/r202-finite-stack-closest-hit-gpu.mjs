import assert from "node:assert/strict";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import {
  GPU_INSTANCE_FLAGS,
  GPU_INSTANCE_RECORD_STRIDE,
  GPU_INSTANCE_RECORD_OFFSETS,
  packGpuInstanceRecord,
} from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {
  decodeQueryHeaders,
  QUERY_HEADER_BYTES,
  verifyQueryWaveConservation,
} from "../../.test-dist/gpu/QueryQueueAbi.js";
import {
  createDefaultWebGeometryCookerModule,
  encodeWebCanonicalGeometryV1,
  encodeWebGeometryCookRecipeV1,
  WEB_GEOMETRY_ATTRIBUTE_POSITION,
  WEB_GEOMETRY_ATTRIBUTE_UV0,
  WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS,
  WEB_GEOMETRY_MESHLET_OPAQUE,
} from "../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";
import { cookWasmGeometryProductRevisionV1 } from "../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js";
import {
  geometryQueryClusterGroup,
  geometryQueryIndex,
} from "../../.test-dist/assets/geometry-product/GeometryQueryProduct.js";
import { geometryQueryTransformsWgsl } from "../../.test-dist/shaders/geometry_query_instances.js";
import { GI_SCENE_HIT_BYTES, GI_SCENE_RAY_BYTES,GI_SCENE_RAY_WGSL,giCompactFactArenaLayout,giCompactFactArenaFooter } from "../../.test-dist/shaders/gi/gi_scene_query.js";
import {
  GI_CWBVH8_SHADOW_HIT_BYTES,
  GI_CWBVH8_SHADOW_RAY_BYTES,
  GI_CWBVH8_SHADOW_UNKNOWN,
  giCwbvh8RefractTraceCore8InlineWgsl,
  giCwbvh8RefractTraceInlineWgsl,
  giCwbvh8ShadowInlineWgsl,
} from "../../.test-dist/shaders/gi/gi_cwbvh8.js";
import {giSurfaceCacheSplitCwbvh8TraceWgsl} from "../../.test-dist/shaders/gi/gi_surface_cache_cwbvh8.js";
import { GiSceneQuery } from "../../.test-dist/render/gi/GiSceneQuery.js";
import { geometryQueryPartialExactCut, geometryQueryMissingGroupPages } from "../../.test-dist/gpu/GeometryQueryCut.js";
import { giMissingLeafFeedbackWgsl } from "../../.test-dist/shaders/gi/gi_missing_leaf_feedback.js";

/**
 * R2.02 Real-GPU K08 Lab: Finite-Stack Closest-Hit & QueryHeader Wave Conservation
 *
 * Constructs an adversarial multi-cluster, multi-page cooked geometry asset whose CWBVH-8
 * BLAS exceeds stackDepth=1 and stackDepth=2 AND places a nearer surface inside a later
 * geometry page / later spilled BLAS branch behind larger overlapping decoy AABBs:
 *   - Part A (Positive control): forced narrow stack (stackDepth=1 & stackDepth=2) vs default
 *     stackDepth=16 AND exact CPU brute-force reference over all triangles. Verifies real GPU
 *     multi-wave spill + indirect resume (0 CPU round-trips, same frame), exact QueryHeader
 *     conservation on every wave, and 0 closest-hit mismatches (near surface in later page wins).
 *   - Part B (Negative control): maxWaves=1 and spillCapacity=0 on the exact same narrow stack
 *     force overflow -> verifies QueryHeader conservation + explicit GI_LEAF_UNKNOWN (never
 *     finalizes farther decoy candidate, never reports sky/clear).
 *   - Part C (Inline :3139 + Core8 + Shadow truncation): runs giCwbvh8RefractTraceInlineWgsl(stackDepth=1)
 *     and giCwbvh8RefractTraceCore8InlineWgsl(stackDepth=1) directly on GPU against the same deep BLAS
 *     -> proves candidate + truncated NEVER finalizes as hit and NEVER reports escaped/sky; and
 *     verifies gi_cwbvh8_shadow_trace sets GI_CWBVH8_SHADOW_UNKNOWN on stack/step truncation.
 */

export function buildAdversarialMultiPageGeometry() {
  // Build 18 separate spatial sheets (many clusters -> multi-level CWBVH-8 BLAS + sub-BVH,
  // and enough geometry to span multiple VirtualGeometry pages when cooked with small page target):
  // - Sheets 0..15: wide 24x24 grids (576 quads = 1,152 tris each -> 18,432 tris total -> >144 clusters,
  //   spanning multiple 256 KiB pages!) placed at x = 6.0 .. 9.5, each carrying an anchor corner at
  //   x = 0.8 (extending their cluster AABB forward to x = 0.8 so BVH visits them FIRST!), while
  //   leaving the central ray corridor y in [0.2, 0.8], z in [0.2, 0.8] only hit at x = 6.0 .. 9.5!
  // - Sheet 16 (placed LAST in the mesh so its clusters live in a LATER page!): a compact dense grid
  //   strictly inside x = 1.65, y in [0.15, 0.85], z in [0.15, 0.85] -> TRUE NEAREST HIT at t = 1.65!
  // - Sheet 17 (isolated at y in [4.0, 5.0], z in [0.1, 0.9], x = 2.5): shallow non-overflow target
  //   so we also verify positive hits in Part C!
  const positions = [];
  const uvs = [];
  const indices = [];
  const cpuTriangles = []; // { v0, v1, v2, prim }
  let vertBase = 0;

  const pushTri = (p0, p1, p2, u0, u1, u2) => {
    const prim = indices.length / 3;
    positions.push(...p0, ...p1, ...p2);
    uvs.push(...u0, ...u1, ...u2);
    indices.push(vertBase, vertBase + 1, vertBase + 2);
    vertBase += 3;
    cpuTriangles.push({ v0: p0, v1: p1, v2: p2, prim });
  };

  const addGridSheet = (xPlane, y0, y1, z0, z1, nx, ny, frontAnchorX = null) => {
    const dy = (y1 - y0) / ny;
    const dz = (z1 - z0) / nx;
    for (let iy = 0; iy < ny; iy++) {
      for (let iz = 0; iz < nx; iz++) {
        const ya = y0 + iy * dy;
        const yb = ya + dy;
        const za = z0 + iz * dz;
        const zb = za + dz;
        pushTri(
          [xPlane, ya, za],
          [xPlane, yb, zb],
          [xPlane, yb, za],
          [0, 0],
          [1, 1],
          [0, 1]
        );
        pushTri(
          [xPlane, ya, za],
          [xPlane, ya, zb],
          [xPlane, yb, zb],
          [0, 0],
          [1, 0],
          [1, 1]
        );
      }
    }
    if (frontAnchorX !== null) {
      // Tiny off-corridor sliver at y in [-2.0, -1.9] reaching forward to frontAnchorX so
      // this sheet's cluster/subtree AABB starts nearer than x = 1.65 while NOT blocking the corridor!
      pushTri(
        [frontAnchorX, -2.0, 0.0],
        [xPlane, -1.9, 0.1],
        [frontAnchorX, -1.9, 0.0],
        [0, 0],
        [1, 1],
        [0, 1]
      );
    }
  };

  // 10 low-Y multi-page padding sheets at x = 0.5 .. 2.75 (ensure >= 2 real 256 KiB pages before the near sheet!)
  for (let p = 0; p < 10; p++) {
    addGridSheet(0.5 + p * 0.25, -5.5, -2.5, -1.5, 1.8, 22, 22, null);
  }
  // 6 decoy far sheets overlapping the ray corridor at x = 3.25 .. 4.75 with off-corridor anchor
  // reaching x = 11.2 so BVH descends into them FIRST when rays shoot -X from x = 12.0, while
  // staying strictly within the 768-triangle uncached budget!
  for (let s = 0; s < 6; s++) {
    const xFar = 3.25 + s * 0.3;
    addGridSheet(xFar, -1.5, 1.8, -1.5, 1.8, 18, 18, 11.2 - s * 0.03);
  }
  // Later-page near sheet at highest Morton X (x = 10.35 -> strictly later page ID!) covering y,z in [0.1, 0.9]
  addGridSheet(10.35, 0.1, 0.9, 0.1, 0.9, 8, 8, null);
  // Extra far backing wall at x = 0.2 covering y,z in [-2, 2]
  addGridSheet(0.2, -2.0, 2.0, -2.0, 2.0, 6, 6, null);

  const vertCount = vertBase;
  const vertices = new Float32Array(vertCount * WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS);
  for (let i = 0; i < vertCount; i++) {
    const b = i * WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS;
    vertices[b] = positions[i * 3];
    vertices[b + 1] = positions[i * 3 + 1];
    vertices[b + 2] = positions[i * 3 + 2];
    vertices[b + 10] = uvs[i * 2];
    vertices[b + 11] = uvs[i * 2 + 1];
  }
  const canonical = encodeWebCanonicalGeometryV1([
    {
      materialId: 11,
      vertices,
      indices: new Uint32Array(indices),
      generateNormals: true,
      meshletFlags: WEB_GEOMETRY_MESHLET_OPAQUE,
      attributeMask: WEB_GEOMETRY_ATTRIBUTE_POSITION | WEB_GEOMETRY_ATTRIBUTE_UV0,
    },
  ]);
  return { canonical, cpuTriangles };
}

function cpuRayTri(ro, rd, tMin, tMax, tri) {
  const e1 = [tri.v1[0] - tri.v0[0], tri.v1[1] - tri.v0[1], tri.v1[2] - tri.v0[2]];
  const e2 = [tri.v2[0] - tri.v0[0], tri.v2[1] - tri.v0[1], tri.v2[2] - tri.v0[2]];
  const px = rd[1] * e2[2] - rd[2] * e2[1];
  const py = rd[2] * e2[0] - rd[0] * e2[2];
  const pz = rd[0] * e2[1] - rd[1] * e2[0];
  const det = e1[0] * px + e1[1] * py + e1[2] * pz;
  if (Math.abs(det) <= 1e-12) return null;
  const invDet = 1 / det;
  const tx = ro[0] - tri.v0[0];
  const ty = ro[1] - tri.v0[1];
  const tz = ro[2] - tri.v0[2];
  const u = (tx * px + ty * py + tz * pz) * invDet;
  if (u < -1e-6 || u > 1 + 1e-6) return null;
  const qx = ty * e1[2] - tz * e1[1];
  const qy = tz * e1[0] - tx * e1[2];
  const qz = tx * e1[1] - ty * e1[0];
  const v = (rd[0] * qx + rd[1] * qy + rd[2] * qz) * invDet;
  if (v < -1e-6 || u + v > 1 + 1e-6) return null;
  const t = (e2[0] * qx + e2[1] * qy + e2[2] * qz) * invDet;
  if (t < tMin || t > tMax) return null;
  return t;
}

function bruteForceReference(rays, instanceTriangles) {
  return rays.map((ray) => {
    if (ray.invalid) {
      return { status: 2, distance: 0, ordinal: 0xffffffff, prim: 0xffffffff };
    }
    let bestT = ray.tMax;
    let bestOrd = 0xffffffff;
    let bestPrim = 0xffffffff;
    for (const inst of instanceTriangles) {
      for (const tri of inst.triangles) {
        const t = cpuRayTri(ray.origin, ray.dir, ray.tMin, bestT, tri);
        if (
          t !== null &&
          (bestOrd === 0xffffffff ||
            t < bestT - 1e-6 ||
            (Math.abs(t - bestT) <= 1e-6 &&
              (inst.ordinal < bestOrd || (inst.ordinal === bestOrd && tri.prim < bestPrim))))
        ) {
          bestT = t;
          bestOrd = inst.ordinal;
          bestPrim = tri.prim;
        }
      }
    }
    return bestOrd === 0xffffffff
      ? { status: 0, distance: ray.tMax, ordinal: 0xffffffff, prim: 0xffffffff }
      : { status: 1, distance: bestT, ordinal: bestOrd, prim: bestPrim };
  });
}

function buildTestRays() {
  const rays = [];
  // 1) 48 rays shooting -X from x = 12.0 through the corridor hitting the near later-page sheet at x = 10.35 (t = 1.65)
  //    while 16 decoy far sheets at x = 1.0..4.75 have overlapping AABBs reaching x = 11.2!
  for (let iy = 0; iy < 6; iy++) {
    for (let iz = 0; iz < 8; iz++) {
      const y = 0.18 + iy * 0.11;
      const z = 0.18 + iz * 0.085;
      rays.push({ origin: [12.0, y, z], dir: [-1, 0, 0], tMin: 0.01, tMax: 20.0, kind: "near-later-page" });
    }
  }
  // 2) 16 rays just outside the near sheet (y in [1.05, 1.55]) hitting the decoy sheets at x = 4.75 (t = 7.25)!
  for (let iy = 0; iy < 4; iy++) {
    for (let iz = 0; iz < 4; iz++) {
      const y = 1.05 + iy * 0.15;
      const z = 0.15 + iz * 0.2;
      rays.push({ origin: [12.0, y, z], dir: [-1, 0, 0], tMin: 0.01, tMax: 20.0, kind: "far-sheet" });
    }
  }
  // 3) 8 reverse rays from x = -1.0 shooting +X: hit backing wall at x = 0.2 (t = 1.2).
  for (let i = 0; i < 8; i++) {
    rays.push({
      origin: [-1.0, 0.2 + i * 0.07, 0.5],
      dir: [1, 0, 0],
      tMin: 0.01,
      tMax: 20.0,
      kind: "reverse-backing",
    });
  }
  // 4) 8 rays starting AFTER the near sheet (tMin = 2.0 from x = 12.0 -> x <= 10.0) -> must hit decoy sheet at x = 4.75!
  for (let i = 0; i < 8; i++) {
    rays.push({
      origin: [12.0, 0.2 + i * 0.08, 0.5],
      dir: [-1, 0, 0],
      tMin: 2.0,
      tMax: 20.0,
      kind: "behind-near-tMin",
    });
  }
  // 5) 8 sky/miss rays shooting away from all geometry.
  for (let i = 0; i < 8; i++) {
    rays.push({
      origin: [14.0, 0.5 + i * 0.1, 0.5],
      dir: [1, 0, 0],
      tMin: 0.01,
      tMax: 20.0,
      kind: "sky",
    });
  }
  // 6) 4 invalid rays (zero direction / inverted interval) -> explicit unresolved!
  rays.push({ origin: [12, 0.5, 0.5], dir: [0, 0, 0], tMin: 0.01, tMax: 20.0, kind: "invalid", invalid: true });
  rays.push({ origin: [12, 0.5, 0.5], dir: [-1, 0, 0], tMin: 10.0, tMax: 5.0, kind: "invalid", invalid: true });
  rays.push({ origin: [12, 0.5, 0.5], dir: [-1, 0, 0], tMin: -1.0, tMax: 5.0, kind: "invalid", invalid: true });
  rays.push({ origin: [12, 0.5, 0.5], dir: [0, 0, 0], tMin: 0.01, tMax: 1.0, kind: "invalid", invalid: true });
  return rays;
}

export async function runR202CanonicalInlineSourceGpu(device){return runR202FiniteStackClosestHitGpu(device,{canonicalOnly:true});}
export async function runR202AddressedTriangleGpu(device){return runR202FiniteStackClosestHitGpu(device,{canonicalOnly:true,addressedOnly:true});}
export async function runR202FiniteStackClosestHitGpu(device,options={}) {
  const graphics = new GraphicsContext(device);
  const products = new GeometryProductMultiRuntimeV1(device, {
    metadataBytes: 4 * 1024 * 1024,
    residency: { configuredCapacityBytes: 16 * 1024 * 1024 },
  });
  const allocations = [];
  const queries = [];
  let lease = null;
  let partialLease=null;
  const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
  const mkBuf = (label, size, usage, data) => {
    const b = device.createBuffer({ label, size: Math.max(16, Math.ceil(size / 4) * 4), usage });
    allocations.push(b);
    if (data) device.queue.writeBuffer(b, 0, data);
    return b;
  };

  try {
    const cooker = await createDefaultWebGeometryCookerModule();
    const { canonical, cpuTriangles } = buildAdversarialMultiPageGeometry();
    const cooked = await cookWasmGeometryProductRevisionV1(
      cooker,
      canonical,
      encodeWebGeometryCookRecipeV1(),
      {
        producerId: "r202-finite-stack-k08",
        producerVersion: "1",
        revision: 1,
        sourceIdentityKind: "content-sha256",
        sourceIdentityHash: new Uint8Array(32).fill(0x22),
        maxDecodedProductBytes: 16 * 1024 * 1024,
      }
    );
    const loaded = await products.load({
      descriptor: cooked.product,
      readPage: cooked.readPage.bind(cooked),
      release: cooked.release.bind(cooked),
    });
    lease = loaded.residency.retainQueryGeometry(undefined, 8 * 1024 * 1024);

    // Instance 0: identity transform at origin (uses the multi-cluster, multi-page adversarial mesh).
    const identityMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const sourceBytes = new Uint8Array(GPU_INSTANCE_RECORD_STRIDE);
    sourceBytes.set(
      packGpuInstanceRecord({
        geometryRecordIndex: lease.assetReferenceBegin,
        geometryGeneration: lease.productGeneration,
        productTableSlot: lease.productTableSlot,
        instanceLifetimeGeneration: 1,
        materialHandle: 11,
        flags:
          GPU_INSTANCE_FLAGS.Active |
          GPU_INSTANCE_FLAGS.VirtualGeometry |
          GPU_INSTANCE_FLAGS.CastsShadow |
          GPU_INSTANCE_FLAGS.DoubleSided,
        debugId: 1,
        boundsSphere: [5.5, -1.5, 0, 10],
        boundsMin: [0.1, -5.6, -2.1],
        boundsMax: [11.3, 2.1, 2.1],
        currentObjectToWorld: identityMat,
        previousObjectToWorld: identityMat,
      }),
      0
    );

    const source = {
      sourceSnapshot: mkBuf("R202 source", sourceBytes.byteLength, storage, sourceBytes),
      count: 1,
      records: mkBuf("R202 affines", 256, storage),
      bounds: mkBuf("R202 bounds", 64, storage),
    };
    const lineage = mkBuf("R202 lineage", 16, storage, Uint32Array.of(1, 1, 0, 1));
    const trPipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code: geometryQueryTransformsWgsl() }),
        entryPoint: "main",
      },
    });
    const trGroup = device.createBindGroup({
      layout: trPipe.getBindGroupLayout(0),
      entries: [source.sourceSnapshot, lineage, source.records, source.bounds].map((buffer, binding) => ({
        binding,
        resource: { buffer },
      })),
    });

    const rays = buildTestRays();
    if(options.canonicalOnly){for(const y of [.25,.5,.75])rays.push({origin:[12,y,y],dir:[-1,0,0],tMin:.004,tMax:20,kind:"canonical-source-edge"});rays.push({origin:[12,.5,.5],dir:[-1,0,0],tMin:.004,tMax:1.65,kind:"canonical-source-finite-far"});}
    const refHits = bruteForceReference(rays, [{ ordinal: 0, triangles: cpuTriangles }]);
    const rayData = new Float32Array((rays.length * GI_SCENE_RAY_BYTES) / 4);
    for (let i = 0; i < rays.length; i++) {
      const r = rays[i];
      const base = (i * GI_SCENE_RAY_BYTES) / 4;
      rayData.set([...r.origin, r.tMin, ...r.dir, r.tMax], base);
    }
    const rayBuf = mkBuf("R202 rays", rayData.byteLength, storage, rayData);
    const hitBytes = rays.length * GI_SCENE_HIT_BYTES;

    const runQueryConfig = async (label, stackOptions, cacheTriangles = true) => {
      const q = await GiSceneQuery.create(
        device,
        source,
        [lease],
        12 * 1024 * 1024,
        undefined,
        undefined,
        cacheTriangles,
        true,
        undefined,
        "WorldSceneQuery",
        true,
        stackOptions
      );
      queries.push(q);
      const outBuf = mkBuf(`R202 hits ${label}`, hitBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
      const readHits = mkBuf(`R202 readHits ${label}`, hitBytes, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
      const maxWaves = stackOptions.maxWaves ?? 8;
      const hdrBytes = maxWaves * QUERY_HEADER_BYTES;
      const readHdr = mkBuf(`R202 readHdr ${label}`, hdrBytes, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);

      const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      try {
        const tp = cmd.gpu_encoder.beginComputePass({ label: "R202 transforms" });
        tp.setPipeline(trPipe);
        tp.setBindGroup(0, trGroup);
        tp.dispatchWorkgroups(1);
        tp.end();
        q.encode(cmd, rayBuf, outBuf, rays.length);
        cmd.copyBufferToBuffer(outBuf, 0, readHits, 0, hitBytes);
        assert.ok(q.queryHeadersBuffer !== null, `${label}: multi-wave QueryHeader buffer must be active`);
        cmd.copyBufferToBuffer(q.queryHeadersBuffer, 0, readHdr, 0, hdrBytes);
        cmd.finish();
        await cmd.gpuDone;
      } finally {
        if (!cmd.closed) cmd.abort();
      }

      await Promise.all([readHits.mapAsync(GPUMapMode.READ), readHdr.mapAsync(GPUMapMode.READ)]);
      const hitWords = new Uint32Array(readHits.getMappedRange().slice(0));
      const hitFloats = new Float32Array(hitWords.buffer);
      const hdrWords = new Uint32Array(readHdr.getMappedRange().slice(0));
      readHits.unmap();
      readHdr.unmap();

      const headers = decodeQueryHeaders(hdrWords, maxWaves);
      const conservation = verifyQueryWaveConservation(headers);
      const parsed = rays.map((_, i) => {
        const at = (i * GI_SCENE_HIT_BYTES) / 4;
        return {
          status: hitWords[at],
          ordinal: hitWords[at + 1],
          prim: hitWords[at + 6],
          cluster: hitWords[at + 7],
          distance: hitFloats[at + 8],
          bary:[hitFloats[at+9],hitFloats[at+10]],front:hitFloats[at+11],material:hitWords[at+2],product:hitWords[at+4],generation:hitWords[at+5],
          reason: hitWords[at + 19],
        };
      });
      return { query: q, parsed, headers, conservation, stackCertificate:q.queryStackTopologyCertificate, stackRoute:q.lastQueryWaveRouteEvidence };
    };

    // --- PART A: Positive Controls (Forced Narrow Stack stackDepth=1 & 2 vs stackDepth=16 & CPU Brute Force) ---
    const res16 = await runQueryConfig("stack16", { stackDepth: 16, maxWaves: 8 }, true);
    if(options.canonicalOnly){
      const code=GI_SCENE_RAY_WGSL+giCwbvh8RefractTraceCore8InlineWgsl(64,1,6,true,false,false,false,1,true)+`
@group(0) @binding(0) var<storage,read> test_rays:array<vec4f>;
@group(0) @binding(1) var<storage,read_write> raw:array<GiSceneHitFact>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) lid:u32){
 if id.x>=arrayLength(&raw){return;}
 let ro=test_rays[id.x*2u];let rd=test_rays[id.x*2u+1u];
 let q=rfr_trace_with_alpha_candidate(ro.xyz,rd.xyz,ro.w,rd.w,7u,0xffffffffu,false,false,false,lid,vec3u(0));
 raw[id.x]=gi_rfr_canonical_fact(q);
}`;
      const pipe=await device.createComputePipelineAsync({label:"current raw source comparison",layout:"auto",compute:{module:device.createShaderModule({code}),entryPoint:"main"}});
      const rd=Float32Array.from(rays.flatMap(r=>[...r.origin,r.tMin,...r.dir,r.tMax]));
      const ray=mkBuf("canonical raw reference rays",rd.byteLength,storage,rd),out=mkBuf("current canonical raw",rays.length*80,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC),read=mkBuf("current raw comparison",rays.length*80,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
      const cmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
      try{
        const g1=res16.query.encodeInlineCore8ShadowGroup(cmd,pipe.getBindGroupLayout(1));assert.ok(g1,"actual current complete source");
        const pass=cmd.gpu_encoder.beginComputePass({label:"canonical raw source compare"});pass.setPipeline(pipe);pass.setBindGroup(0,device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:ray}},{binding:1,resource:{buffer:out}}]}));pass.setBindGroup(1,g1);pass.dispatchWorkgroups(Math.ceil(rays.length/64));pass.end();
        cmd.copyBufferToBuffer(out,0,read,0,out.size);cmd.finish();await cmd.gpuDone;
      }finally{if(!cmd.closed)cmd.abort();}
      await read.mapAsync(GPUMapMode.READ);const rawW=new Uint32Array(read.getMappedRange().slice(0)),rawF=new Float32Array(rawW.buffer);read.unmap();
      let actualMatches=0,canonicalMaxBaryError=0,canonicalMaxDistanceError=0,miss=0,unknown=0;
      for(let i=0;i<rays.length;i++){
        const at=i*20,exp=res16.parsed[i];assert.equal(rawW[at],exp.status,"canonical inline physical status "+i+" "+rays[i].kind);
        if(exp.status===0){miss++;continue;}if(exp.status===2){unknown++;continue;}
        assert.deepEqual([...rawW.slice(at+1,at+3)],[exp.ordinal,exp.material],"canonical raw source identity "+i);
        assert.deepEqual([...rawW.slice(at+4,at+8)],[exp.product,exp.generation,exp.prim,exp.cluster],"canonical raw original primitive/cluster "+i);
        assert.equal(rawF[at+11],exp.front,"true source winding "+i);
        for(let k=0;k<2;k++){const err=Math.abs(rawF[at+9+k]-exp.bary[k]);canonicalMaxBaryError=Math.max(canonicalMaxBaryError,err);assert.ok(err<2e-6,"raw F32 bary "+i+" "+err);}
        const err=Math.abs(rawF[at+8]-exp.distance);canonicalMaxDistanceError=Math.max(canonicalMaxDistanceError,err);assert.ok(err<2e-4,"raw physical t "+i);
        actualMatches++;
      }
      assert.ok(actualMatches>0&&miss>0&&unknown===4);
      if(options.addressedOnly){
        // The independent full actual query identified the true cache leaf and
        // packed original triangle. The addressed shader has no BVH call site.
        const addressCode=GI_SCENE_RAY_WGSL+giCwbvh8RefractTraceCore8InlineWgsl(64,1,6,true,false,false,false,1,true)+`
@group(0) @binding(0) var<storage,read> test_rays:array<vec4f>;
@group(0) @binding(1) var<storage,read_write> raw:array<GiSceneHitFact>;
@group(0) @binding(2) var<storage,read> actualAddress:array<vec2u>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 if id.x>=arrayLength(&raw){return;}
 let ro=test_rays[id.x*2u];let rd=test_rays[id.x*2u+1u];let a=actualAddress[id.x];
 raw[id.x]=gi_rfr_canonical_fact(gi_rfr_addressed_triangle(ro.xyz,rd.xyz,ro.w,rd.w,a.x,a.y));
}`;
        const addresses=new Uint32Array(rays.length*2);addresses.fill(0xffffffff);
        for(let i=0;i<rays.length;i++){const a=i*20;if(rawW[a]===1){addresses[i*2]=rawW[a+1];addresses[i*2+1]=((rawW[a+17]&0x7fffffff)*128+(rawW[a+15]&127))>>>0;}}
        const address=mkBuf("independent actual leaf address",addresses.byteLength,storage,addresses);
        const ap=await device.createComputePipelineAsync({label:"addressed exact true triangle",layout:"auto",compute:{module:device.createShaderModule({code:addressCode}),entryPoint:"main"}});
        const ac=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
        try{
          // Identical explicit bind layout from actual Core8 owner, no
          // placeholder geometry/barycentrics or synthetic source identity.
          const g= res16.query.encodeInlineCore8ShadowGroup(ac,ap.getBindGroupLayout(1));assert.ok(g);
          const pass=ac.gpu_encoder.beginComputePass();pass.setPipeline(ap);pass.setBindGroup(0,device.createBindGroup({layout:ap.getBindGroupLayout(0),entries:[[0,ray],[1,out],[2,address]].map(([binding,buffer])=>({binding,resource:{buffer}}))}));pass.setBindGroup(1,g);pass.dispatchWorkgroups(Math.ceil(rays.length/64));pass.end();ac.copyBufferToBuffer(out,0,read,0,out.size);ac.finish();await ac.gpuDone;
        }finally{if(!ac.closed)ac.abort();}
        await read.mapAsync(GPUMapMode.READ);const direct=new Uint32Array(read.getMappedRange().slice(0));read.unmap();
        let exact=0,rejected=0;
        for(let i=0;i<rays.length;i++){
          const a=i*20;if(rawW[a]===1){assert.deepEqual([...direct.slice(a,a+20)],[...rawW.slice(a,a+20)],"watertight real unique addressed fact "+i);exact++;}
          else{assert.equal(direct[a],2,"absent/ineligible address remains unresolved "+i);rejected++;}
        }
        assert.equal(exact,actualMatches);assert.equal(rejected,miss+unknown);
        return {ok:true,actualAddressedBitwiseFacts:exact,unknownAddresses:rejected,independentFullQuery:actualMatches,canonicalMaxBaryError,canonicalMaxDistanceError};
      }
      const liveCount=rays.length,fl=giCompactFactArenaLayout(liveCount,device.limits.minStorageBufferOffsetAlignment);
      const wi=new Float32Array(liveCount*8),di=new Float32Array(liveCount*8);
      for(let i=0;i<liveCount;i++){const r=rays[i];wi.set([...r.origin,0,...r.dir,r.tMax],i*8);di.set([...r.origin,.004,...r.dir,r.tMax],i*8);}
      const worldRay=mkBuf("actual fused world demand",wi.byteLength,storage,wi),actualRay=mkBuf("same comparison ray",di.byteLength,storage,di),sorted=mkBuf("actual sorted original lane",liveCount*4,storage,Uint32Array.from({length:liveCount},(_,i)=>liveCount-1-i)),count=mkBuf("actual source count",16,storage,Uint32Array.of(liveCount,0,0,0));
      const splitHits=mkBuf("actual world follow status",liveCount*32,storage),dynamicMask=mkBuf("static actual geometry",4,storage),world=mkBuf("world source params",64,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,Uint32Array.of(0,0,0,1,0,0,0,0,0,0,0,0,0,0,0,0));
      const initWords=new Uint32Array(fl.bytes/4);initWords.set(giCompactFactArenaFooter(fl),fl.footerOffset/4);
      const fusedFacts=mkBuf("single actual raw source arena",fl.bytes,storage|GPUBufferUsage.COPY_SRC,initWords),fusedRays=mkBuf("actual original physical source rays",liveCount*48,storage|GPUBufferUsage.COPY_SRC);
      const comparison=mkBuf("canonical raw comparator",liveCount*80,storage|GPUBufferUsage.COPY_SRC),readCmp=mkBuf("raw comparator read",liveCount*80,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST),readFused=mkBuf("fused raw read",liveCount*80,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST),readRays=mkBuf("fused actual rays read",liveCount*48,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
      const fused=await device.createComputePipelineAsync({label:"actual production fused canonical world query",layout:"auto",compute:{module:device.createShaderModule({code:giSurfaceCacheSplitCwbvh8TraceWgsl(null,false,true)}),entryPoint:"gi_sc_split_cwbvh8_trace"}});
      const fc=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
      try{
        const fg=res16.query.encodeInlineCore8ShadowGroup(fc,fused.getBindGroupLayout(1)),cg=res16.query.encodeInlineCore8ShadowGroup(fc,pipe.getBindGroupLayout(1));assert.ok(fg&&cg);
        const p=fc.gpu_encoder.beginComputePass();p.setPipeline(fused);p.setBindGroup(0,device.createBindGroup({layout:fused.getBindGroupLayout(0),entries:[[0,worldRay],[1,sorted],[2,count],[3,splitHits],[4,dynamicMask],[5,world],[6,fusedFacts],[8,fusedRays]].map(([binding,buffer])=>({binding,resource:{buffer}}))}));p.setBindGroup(1,fg);p.dispatchWorkgroups(Math.ceil(liveCount/64));
        p.setPipeline(pipe);p.setBindGroup(0,device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:actualRay}},{binding:1,resource:{buffer:comparison}}]}));p.setBindGroup(1,cg);p.dispatchWorkgroups(Math.ceil(liveCount/64));p.end();
        fc.copyBufferToBuffer(comparison,0,readCmp,0,readCmp.size);fc.copyBufferToBuffer(fusedFacts,0,readFused,0,readFused.size);fc.copyBufferToBuffer(fusedRays,0,readRays,0,readRays.size);fc.finish();await fc.gpuDone;
      }finally{if(!fc.closed)fc.abort();}
      await Promise.all([readCmp,readFused,readRays].map(b=>b.mapAsync(GPUMapMode.READ)));
      const cmp=new Uint32Array(readCmp.getMappedRange()),facts=new Uint32Array(readFused.getMappedRange()),fr=new Float32Array(readRays.getMappedRange());
      for(let i=0;i<liveCount;i++){assert.deepEqual([...facts.slice(i*20,i*20+20)],[...cmp.slice(i*20,i*20+20)],"actual fused source raw identity/input "+i);assert.deepEqual([...fr.slice(i*12,i*12+8)],[...di.slice(i*8,i*8+8)],"actual original world ray "+i);}
      for(const b of [readCmp,readFused,readRays])b.unmap();
      return {ok:true,rays:rays.length,actualMatches,miss,unknown,canonicalMaxBaryError,canonicalMaxDistanceError,fullOriginalSource:true,physicalFront:true,currentRawNotPackedReplay:true,actualFusedRawMatches:liveCount,originalLaneAndRay:true};
    }
    const res2 = await runQueryConfig("stack2", { stackDepth: 2, maxWaves: 12 }, true);
    const res1 = await runQueryConfig("stack1", { stackDepth: 1, maxWaves: 16 }, true);
    const res1Uncached = await runQueryConfig("stack1-uncached", { stackDepth: 1, maxWaves: 16 }, false);

    // Actual narrow-stack topology cannot obtain the no-overflow certificate.
    // This positive continuation control below still has to resume real rays.
    for(const r of [res1,res1Uncached]){
      assert.ok(r.stackCertificate&&r.stackRoute&&r.stackCertificate.maxEntries>r.stackRoute.stack&&
        !r.stackRoute.eligible&&r.stackRoute.certifiedRequests===0&&r.stackRoute.fullEnvelopeRequests>0&&r.stackRoute.continuationDispatches>0,
        "actual narrow stack incorrectly certified single wave "+JSON.stringify({certificate:r.stackCertificate,route:r.stackRoute}));
    }

    // Verify genuine multi-page layout AND that near-surface hits reside on a later page than the earliest decoy page!
    assert.ok(lease.retainedPageCount >= 2, `Expected multi-page product (>= 2 pages), got ${lease.retainedPageCount}`);
    const qIdx = geometryQueryIndex(cooked.product);
    const pageOfCluster = (clusterId) => {
      const grp = geometryQueryClusterGroup(qIdx, clusterId);
      return qIdx.view.getUint32(qIdx.groups + grp * 64, true);
    };
    const allCutPages = lease.cut.clusters.map(pageOfCluster);
    const minCutPage = Math.min(...allCutPages);
    const maxCutPage = Math.max(...allCutPages);
    assert.ok(maxCutPage > minCutPage, `Cut clusters must span distinct page IDs (${minCutPage}..${maxCutPage})`);

    for (const [name, res] of [
      ["stack16", res16],
      ["stack2", res2],
      ["stack1", res1],
      ["stack1-uncached", res1Uncached],
    ]) {
      assert.equal(res.conservation.valid, true, `${name} wave conservation failed: ${res.conservation.violations.join("; ")}`);
      assert.equal(res.conservation.totalReceivedWave0, rays.length, `${name} wave0 count mismatch`);
      assert.equal(res.conservation.totalOverflow, 0, `${name} unexpected overflow`);
      let maxDistErr = 0;
      for (let i = 0; i < rays.length; i++) {
        const got = res.parsed[i];
        const exp = refHits[i];
        assert.equal(got.status, exp.status, `${name} ray ${i} (${rays[i].kind}) status ${got.status} !== ${exp.status}`);
        if (exp.status === 1) {
          const err = Math.abs(got.distance - exp.distance);
          if (err > maxDistErr) maxDistErr = err;
          assert.ok(err < 2e-4, `${name} ray ${i} (${rays[i].kind}) dist ${got.distance} !== ${exp.distance}`);
          assert.equal(got.ordinal, exp.ordinal, `${name} ray ${i} ordinal`);
        }
      }
      assert.ok(maxDistErr < 2e-4, `${name} maxDistErr=${maxDistErr}`);
    }

    // Verify forced narrow stack genuinely triggered multi-wave continuation & spill!
    assert.ok(
      res1.headers[0].continued > 0 && res1.conservation.maxWaveReached >= 1 && res1.conservation.spillUsed > 0,
      `stack1 must trigger multi-wave continuation (continued=${res1.headers[0].continued}, maxWave=${res1.conservation.maxWaveReached}, spill=${res1.conservation.spillUsed})`
    );
    assert.ok(
      res2.headers[0].continued > 0 && res2.conservation.maxWaveReached >= 1,
      `stack2 must trigger multi-wave continuation (continued=${res2.headers[0].continued}, maxWave=${res2.conservation.maxWaveReached})`
    );
    assert.ok(
      res1Uncached.headers[0].continued > 0 && res1Uncached.conservation.maxWaveReached >= 1,
      `stack1-uncached must trigger multi-wave continuation (continued=${res1Uncached.headers[0].continued}, maxWave=${res1Uncached.conservation.maxWaveReached})`
    );
    // Check near-hit cluster page IDs directly from GPU hit output (clusterId = hitWords[at + 7])
    const nearHitPages = new Set();
    const farHitPages = new Set();
    for (let i = 0; i < rays.length; i++) {
      if (rays[i].kind === "near-later-page") {
        nearHitPages.add(pageOfCluster(res1.parsed[i].cluster));
      } else if (rays[i].kind === "far-sheet") {
        farHitPages.add(pageOfCluster(res1.parsed[i].cluster));
      }
    }
    const maxNearPage = Math.max(...nearHitPages);
    const minCutPageAll = minCutPage;
    assert.ok(
      maxNearPage > minCutPageAll,
      `Near surface hit must reside in a later page than earliest retained page (nearPages=${[...nearHitPages]}, cutPages=${minCutPage}..${maxCutPage}, farPages=${[...farHitPages]})`
    );

    // --- PART B: Negative Controls (maxWaves=1 and spillCapacity=0 on stackDepth=1) ---
    const negWaveCap = await runQueryConfig("neg-maxWaves1", { stackDepth: 1, maxWaves: 1 }, true);
    const negNoSpill = await runQueryConfig(
      "neg-noSpill",
      { stackDepth: 1, maxWaves: 8, maxSpillCapacity: 0 },
      true
    );
    for (const [name, neg] of [
      ["neg-maxWaves1", negWaveCap],
      ["neg-noSpill", negNoSpill],
    ]) {
      assert.equal(neg.conservation.valid, true, `${name} conservation failed: ${neg.conservation.violations.join("; ")}`);
      assert.ok(
        neg.conservation.totalExplicitUnresolved > 4,
        `${name} must mark overflowing rays explicitUnresolved (got ${neg.conservation.totalExplicitUnresolved})`
      );
      let falseFarHits = 0;
      let falseSky = 0;
      for (let i = 0; i < rays.length; i++) {
        const got = neg.parsed[i];
        const exp = refHits[i];
        if (rays[i].kind === "near-later-page") {
          if (got.status === 0) falseSky++;
          // NEVER finalize a farther decoy hit (t > 2.0)! Either exact near hit (1.65) or explicit UNKNOWN (2).
          if (got.status === 1 && Math.abs(got.distance - exp.distance) > 2e-4) {
            falseFarHits++;
          }
        }
      }
      assert.equal(falseFarHits, 0, `${name} finalized farther decoy candidate under truncation!`);
      assert.equal(falseSky, 0, `${name} reported truncated ray as CLEAR/SKY!`);
    }
    assert.ok(negNoSpill.conservation.totalOverflow > 0, "neg-noSpill must record overflow > 0 in QueryHeader");

    // Select a genuine omitted group from the independently verified full
    // query. The adversarial cooker may put the backing and near sheets in
    // one conservative group, so a fixed backing-wall winner is insufficient.
    const boundsFor=cut=>cut.missingGroups.map(group=>{
      const at=qIdx.groups+64*group;
      return {group,low:[0,1,2].map(axis=>qIdx.view.getFloat32(at+32+axis*4,true)),high:[0,1,2].map(axis=>qIdx.view.getFloat32(at+44+axis*4,true))};
    });
    const intersectMissing=(ray,boxes)=>boxes.flatMap(box=>{
      let lo=ray.tMin,hi=ray.tMax;
      for(let axis=0;axis<3;axis++){
        const pad=Math.max(1,Math.abs(box.low[axis]),Math.abs(box.high[axis]))*1e-5+1e-4;
        const a=box.low[axis]-pad,b=box.high[axis]+pad,o=ray.origin[axis],d=ray.dir[axis];
        if(d===0){if(o<a||o>b)return [];continue;}
        lo=Math.max(lo,Math.min((a-o)/d,(b-o)/d));hi=Math.min(hi,Math.max((a-o)/d,(b-o)/d));
      }
      return lo<=hi?[{group:box.group,near:lo,far:hi}]:[];
    });
    const validHitIndices=rays.map((_,i)=>i).filter(i=>refHits[i].status===1);
    const candidateGroups=[...new Set(validHitIndices.map(i=>geometryQueryClusterGroup(qIdx,res16.parsed[i].cluster)))];
    // Include terminal groups not hit by the original rays too: the missing
    // bound is still actual geometry and can precede a retained known hit.
    for(const cluster of lease.cut.clusters){
      const g=geometryQueryClusterGroup(qIdx,cluster);
      if(!candidateGroups.includes(g))candidateGroups.push(g);
    }
    const clear={origin:[11.25,0.5,0.5],dir:[1,0,0],tMin:0.001,tMax:2,kind:"nonintersecting-clear"};
    let chosen=null;
    for(const backingGroup of candidateGroups){
      const selected=new Set(lease.cut.clusters.filter(cluster=>geometryQueryClusterGroup(qIdx,cluster)!==backingGroup));
      const partialCut=geometryQueryPartialExactCut(lease.cut,selected);
      if(!partialCut.clusters.length||!partialCut.missingGroups.length)continue;
      const groupBounds=boundsFor(partialCut);
      if(intersectMissing(clear,groupBounds).length)continue;
      const behindIndex=validHitIndices.find(i=>{const spans=intersectMissing(rays[i],groupBounds);
        return spans.length>0&&spans.every(span=>span.near>refHits[i].distance+0.01);});
      if(behindIndex===undefined)continue;
      for(const backingIndex of validHitIndices){
        const before={...rays[backingIndex],kind:"missing-before-known"};
        const spans=intersectMissing(before,groupBounds);
        if(!spans.some(span=>span.near<=refHits[backingIndex].distance+2e-4))continue;
        const after={...before,tMin:Math.max(...spans.map(span=>span.far))+0.01,kind:"after-missing-interval"};
        if(after.tMin>=after.tMax||intersectMissing(after,groupBounds).length)continue;
        const controls=[before,{...rays[behindIndex],kind:"known-before-missing"},after,clear];
        const expected=bruteForceReference(controls,[{ordinal:0,triangles:cpuTriangles}]);
        if(expected[2].status!==1||expected[3].status!==0)continue;
        chosen={backingGroup,partialCut,groupBounds,controls,expected};break;
      }
      if(chosen)break;
    }
    assert.ok(chosen,"actual cooked group must give a separated missing-before, known-before-missing and retained-after interval");
    const {backingGroup,partialCut,groupBounds,controls,expected}=chosen;
    partialLease=loaded.residency.retainQueryGeometry(undefined,8*1024*1024,partialCut);
    const missingRequests=[];
    const partialSource={...source,onMissingFeedback:requests=>missingRequests.push(...requests)};
    const makePartial=async cache=>{
      const q=await GiSceneQuery.create(device,partialSource,[partialLease],12*1024*1024,
        undefined,undefined,cache,true,undefined,"WorldSceneQuery",true,{stackDepth:16,maxWaves:8});
      queries.push(q);assert.equal(q.hasMissingSubtrees,true);
      if(cache)assert.equal(q.shadowInlineReady,true,"cached partial control must use actual inline resources");
      return q;
    };
    const partialQuery=await makePartial(true);
    const partialUncached=await makePartial(false);
    const controlsData=new Float32Array(controls.length*GI_SCENE_RAY_BYTES/4);
    const controlsSimple=new Float32Array(controls.length*8);
    controls.forEach((ray,i)=>{
      controlsData.set([...ray.origin,ray.tMin,...ray.dir,ray.tMax],i*GI_SCENE_RAY_BYTES/4);
      controlsSimple.set([...ray.origin,ray.tMin,...ray.dir,ray.tMax],i*8);
    });
    const controlRayBuffer=mkBuf("GV partial actual rays",controlsData.byteLength,storage,controlsData);
    const controlSimpleBuffer=mkBuf("GV partial inline rays",controlsSimple.byteLength,storage,controlsSimple);
    const clearData=Float32Array.of(...clear.origin,clear.tMin,...clear.dir,clear.tMax,0,0,0,0);
    const clearBuffer=mkBuf("GV partial miss-only ray",clearData.byteLength,storage,clearData);
    const readActual=async buffer=>{
      await buffer.mapAsync(GPUMapMode.READ);
      const words=new Uint32Array(buffer.getMappedRange().slice(0));buffer.unmap();
      return words;
    };
    const checkRows=(label,rows,partial=true)=>{
      const wanted=partial?[2,1,1,0]:[1,1,1,0];
      assert.deepEqual(rows.map(r=>r.status),wanted,label+" actual status");
      for(let i=0;i<rows.length;i++)if(wanted[i]===1){
        assert.ok(Math.abs(rows[i].distance-expected[i].distance)<2e-4,label+" exact retained nearest "+controls[i].kind);
        assert.equal(rows[i].ordinal,0,label+" actual instance identity");
      }
    };
    const runStandalone=async(query,partial,label,onlyClear=false)=>{
      const count=onlyClear?1:controls.length, bytes=count*GI_SCENE_HIT_BYTES;
      const out=mkBuf(label+" hits",bytes,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC);
      const read=mkBuf(label+" read",bytes,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
      const start=missingRequests.length;
      const cmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
      let qualification;
      try{
        query.encode(cmd,onlyClear?clearBuffer:controlRayBuffer,out,count);
        qualification=query.missingGeometryQualification(cmd);
        cmd.copyBufferToBuffer(out,0,read,0,bytes);cmd.finish();await cmd.gpuDone;
      }finally{if(!cmd.closed)cmd.abort();}
      const qualified=await qualification;
      const words=await readActual(read),floats=new Float32Array(words.buffer);
      const rows=Array.from({length:count},(_,i)=>{
        const at=i*GI_SCENE_HIT_BYTES/4;
        return {status:words[at],distance:floats[at+8],ordinal:words[at+1],reason:words[at+19]};
      });
      assert.equal(qualified,!partial||onlyClear,label+" exact command feedback qualification");
      const actualRequests=missingRequests.slice(start);
      if(partial&&!onlyClear){
        assert.equal(rows[0].reason,1,label+" genuine geometry missing reason");
        assert.ok(actualRequests.length>0,label+" actual immutable leaf feedback must arrive");
        for(const request of actualRequests){
          assert.equal(request.productGeneration,partialLease.productGeneration);
          assert.equal(request.productTableSlot,partialLease.productTableSlot);
          assert.ok(partialCut.missingGroups.includes(request.groupId));
          assert.ok(geometryQueryMissingGroupPages(partialCut,request.groupId).length>0);
        }
      }else assert.equal(actualRequests.length,0,label+" no missing feedback");
      if(onlyClear)assert.equal(rows[0].status,0,label+" clear");else checkRows(label,rows,partial);
      return {rows,qualified,actualRequests};
    };
    const fullControl=await runStandalone(res16.query,false,"GV full exact");
    const cachedControl=await runStandalone(partialQuery,true,"GV partial cached");
    const uncachedControl=await runStandalone(partialUncached,true,"GV partial uncached");
    const clearControl=await runStandalone(partialQuery,true,"GV partial next-frame clear",true);
    const runInlinePartial=async(mode)=>{
      const isCore8=mode==="core8";
      const isShadow=mode==="shadow-nearest"||mode==="shadow-any";
      const generated=isCore8?giCwbvh8RefractTraceCore8InlineWgsl(64,1,16):
        isShadow?giCwbvh8ShadowInlineWgsl(true,64,1,true,mode==="shadow-nearest",false,true,false,16):
        giCwbvh8RefractTraceInlineWgsl(64,1,true,16);
      const body=isCore8?
        "let h=rfr_trace_with_alpha_candidate(ro.xyz,rd.xyz,ro.w,rd.w,7u,0xffffffffu,false,false,false,lid,vec3u(0u)); output[id.x]=vec4u(h.status,h.key.x,h.key.y,h.key.z);":
        isShadow?"output[id.x]=bitcast<vec4u>(sh_trace_shadow_ray(ro.xyz,rd.xyz,ro.w,rd.w,7u,lid));":
        "let h=rfr_trace_ray(ro.xyz,rd.xyz,ro.w,rd.w,7u,0xffffffffu,false,false,false,lid); output[id.x]=vec4u(select(select(2u,0u,h.escaped),1u,h.hit),bitcast<u32>(h.hitT),h.ordinal,0u);";
      const code=giMissingLeafFeedbackWgsl(generated+`
@group(0) @binding(0) var<storage,read> input:array<vec4f>;
@group(0) @binding(1) var<storage,read_write> output:array<vec4u>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) lid:u32){
 if(id.x>=arrayLength(&output)){return;}
 let ro=input[id.x*2u];let rd=input[id.x*2u+1u];
 ${body}
}
`,true);
      const pipeline=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code}),entryPoint:"main"}});
      const out=mkBuf("GV partial "+mode,controls.length*16,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC);
      const read=mkBuf("GV partial "+mode+" read",controls.length*16,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
      const requestStart=missingRequests.length;
      const cmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
      let qualification;
      try{
        const group=isCore8?partialQuery.encodeInlineCore8ShadowGroup(cmd,pipeline.getBindGroupLayout(1)):
          partialQuery.encodeInlineShadowGroup(cmd,pipeline.getBindGroupLayout(1));
        assert.ok(group,"actual partial inline group "+mode);
        const pass=cmd.gpu_encoder.beginComputePass({label:"GV partial "+mode});
        pass.setPipeline(pipeline);
        pass.setBindGroup(0,device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[
          {binding:0,resource:{buffer:controlSimpleBuffer}},{binding:1,resource:{buffer:out}}]}));
        pass.setBindGroup(1,group);pass.dispatchWorkgroups(1);pass.end();
        qualification=partialQuery.missingGeometryQualification(cmd);
        cmd.copyBufferToBuffer(out,0,read,0,controls.length*16);cmd.finish();await cmd.gpuDone;
      }finally{if(!cmd.closed)cmd.abort();}
      const qualified=await qualification;
      const words=await readActual(read),floats=new Float32Array(words.buffer);
      if(isShadow){
        const rows=controls.map((_,i)=>({rgb:[...floats.subarray(i*4,i*4+3)],distance:floats[i*4+3]}));
        if(mode==="shadow-nearest")assert.ok(rows[0].distance<0,"missing before known must not finalize nearest shadow");
        // Any-hit may settle with a true exact blocker even if a missing leaf
        // lies before it. Never interpret unknown as clear or fake black.
        if(mode==="shadow-any"&&rows[0].distance>=0)assert.ok(Math.max(...rows[0].rgb)<=1e-5,"valid any-hit must be true black");
        for(const i of [1,2]){
          assert.ok(rows[i].distance>=0&&Math.max(...rows[i].rgb)<=1e-5,"actual retained opaque blocker "+mode);
          if(mode==="shadow-nearest")assert.ok(Math.abs(rows[i].distance-expected[i].distance)<2e-4,"exact nearest shadow "+controls[i].kind);
        }
        assert.ok(rows[3].distance>=0&&Math.min(...rows[3].rgb)>=.99999,"nonintersecting clear "+mode);
        if(mode==="shadow-nearest"){assert.equal(qualified,false);assert.ok(missingRequests.length>requestStart,"actual shadow missing bit");}
        return {rows,qualified,actualRequests:missingRequests.slice(requestStart)};
      }
      const rows=controls.map((_,i)=>({status:isCore8?({0:1,2:2,3:0}[words[i*4]]??-1):words[i*4],
        distance:floats[i*4+1],ordinal:words[i*4+2]}));
      checkRows(mode,rows);
      assert.equal(qualified,false,mode+" missing qualification");assert.ok(missingRequests.length>requestStart,mode+" actual missing bit");
      return {rows,qualified,actualRequests:missingRequests.slice(requestStart)};
    };
    const gvPartialExact={backingGroup,missingGroups:partialCut.missingGroups,retainedPages:partialCut.pages,
      requestedMissingPages:partialCut.missingGroups.flatMap(group=>geometryQueryMissingGroupPages(partialCut,group)),
      groupBounds,controls,expected,full:fullControl,cached:cachedControl,uncached:uncachedControl,clear:clearControl,
      legacy:await runInlinePartial("legacy"),core8:await runInlinePartial("core8"),
      shadowNearest:await runInlinePartial("shadow-nearest"),shadowAny:await runInlinePartial("shadow-any"),
      feedbackEvidence:partialQuery.missingFeedbackEvidence};

    // --- PART C: Inline :3139 rfr_trace_ray(stackDepth=1) + Core8(stackDepth=1) + Shadow truncation ---
    const baseQuery = res16.query;

    // R2.13 uses the actual inline SHADOW generator, not the closest-hit or standalone oracle.
    // Restrict the near-later-page rays before all decoy geometry. The only real blocker
    // lies behind misleading overlapping boxes and in a potentially discarded sibling.
    const shadowRays = rays.map(r=>r.kind==="near-later-page" ? {...r,tMax:2.0} : {...r});
    const shadowReference = bruteForceReference(shadowRays,[{ordinal:0,triangles:cpuTriangles}]);
    assert.ok(shadowReference.slice(0,48).every(r=>r.status===1 && Math.abs(r.distance-1.65)<2e-4),
      "R2.13 requires 48 rays with the sole near blocker before decoys");
    const shadowDirectData = new Float32Array(shadowRays.length*8);
    shadowRays.forEach((r,i)=>shadowDirectData.set([...r.origin,r.tMin,...r.dir,r.tMax],i*8));
    const shadowDirectRays = mkBuf("R213 actual inline rays",shadowDirectData.byteLength,storage,shadowDirectData);
    const runActualInlineShadow = async (depth,wantDistance=true,custom={})=>{
      const activeRays=custom.rays??shadowRays, activeReference=custom.reference??shadowReference;
      const activeQuery=custom.query??baseQuery, activeBuffer=custom.buffer??shadowDirectRays;
      const code = `
${giCwbvh8ShadowInlineWgsl(!custom.lean,64,1,true,wantDistance,false,true,true,depth,false,false,false,custom.lean===true)}
@group(0) @binding(0) var<storage,read> input:array<vec4f>;
@group(0) @binding(1) var<storage,read_write> output:array<vec4u>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) lid:u32){
 if(id.x>=arrayLength(&output)/2u){return;}
 let ro=input[id.x*2u];let rd=input[id.x*2u+1u];
 let tr=sh_trace_shadow_ray(ro.xyz,rd.xyz,ro.w,rd.w,7u,lid);
 output[id.x*2u]=bitcast<vec4u>(tr);
 output[id.x*2u+1u]=vec4u(shi_audit_tlas,shi_audit_blas,shi_audit_tris,shi_audit_replays);
}
`;
      // Real production shadow layout deliberately binds optional optics even for the nontransmissive variant.
      const groupLayouts=custom.lean?[device.createBindGroupLayout({entries:[{binding:0,visibility:GPUShaderStage.COMPUTE,buffer:{type:"read-only-storage"}},{binding:1,visibility:GPUShaderStage.COMPUTE,buffer:{type:"storage"}}]}),device.createBindGroupLayout({entries:Array.from({length:11},(_,binding)=>({binding,visibility:GPUShaderStage.COMPUTE,buffer:{type:binding===9?"uniform":"read-only-storage"}}))})]:null;
      const pipeline=await device.createComputePipelineAsync({layout:groupLayouts?device.createPipelineLayout({bindGroupLayouts:groupLayouts}):"auto",compute:{module:device.createShaderModule({code}),entryPoint:"main"}});
      const output=mkBuf("R213 actual inline result "+depth,activeRays.length*32,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC);
      const read=mkBuf("R213 actual inline read "+depth,activeRays.length*32,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
      const cmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
      const group=activeQuery.encodeInlineShadowGroup(cmd,pipeline.getBindGroupLayout(1),custom.optics ? {optics:custom.optics} : undefined);
      assert.ok(group,"Actual inline shadow resources must be available");
      const pass=cmd.gpu_encoder.beginComputePass({label:"R213 original inline shadow narrow stack"});
      pass.setPipeline(pipeline);
      pass.setBindGroup(0,device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[
        {binding:0,resource:{buffer:activeBuffer}},{binding:1,resource:{buffer:output}}]}));
      pass.setBindGroup(1,group);pass.dispatchWorkgroups(Math.ceil(activeRays.length/64));pass.end();
      cmd.copyBufferToBuffer(output,0,read,0,activeRays.length*32);cmd.finish();await cmd.gpuDone;
      await read.mapAsync(GPUMapMode.READ);
      const words=new Uint32Array(read.getMappedRange().slice(0));read.unmap();
      const floats=new Float32Array(words.buffer);
      return activeRays.map((r,i)=>({kind:r.kind,ref:activeReference[i],vis:Array.from(floats.slice(i*8,i*8+3)),
        distance:floats[i*8+3],tlas:words[i*8+4],blas:words[i*8+5],tris:words[i*8+6],replays:words[i*8+7]}));
    };
    const shadowNormal=await runActualInlineShadow(6);
    const shadowNarrow=await runActualInlineShadow(1);
    const shadowAnyHit=await runActualInlineShadow(1,false);
    const leanDefault=await runActualInlineShadow(6,true,{lean:true});
    const leanNarrow=await runActualInlineShadow(1,true,{lean:true});
    const summarizeActual = (rows,wantDistance=true)=>({rays:rows.length,
      falseClear:rows.filter(r=>r.ref.status===1&&r.distance>=0&&Math.max(...r.vis)>1e-5).length,
      falseOcclusion:rows.filter(r=>r.ref.status===0&&r.distance>=0&&Math.min(...r.vis)<0.99999).length,
      wrongNearest:wantDistance?rows.filter(r=>r.ref.status===1&&r.distance>=0&&Math.max(...r.vis)<=1e-5&&Math.abs(r.distance-r.ref.distance)>2e-4).length:0,
      soleBlockerFalseClear:rows.filter(r=>r.kind==="near-later-page"&&r.distance>=0&&Math.max(...r.vis)>1e-5).length,
      unresolvedValid:rows.filter(r=>r.ref.status!==2&&r.distance<0).length,
      invalidResolved:rows.filter(r=>r.ref.status===2&&r.distance>=0).length,
      replayed:rows.filter(r=>r.replays>0).length, replayCount:rows.reduce((n,r)=>n+r.replays,0),
      sample:rows.filter(r=>(r.ref.status!==2&&r.distance<0)||r.ref.status===1&&r.distance>=0&&
       (Math.max(...r.vis)>1e-5||(wantDistance&&Math.abs(r.distance-r.ref.distance)>2e-4))).slice(0,8)});
    const r213ActualInline={defaultStack:summarizeActual(shadowNormal),narrowStack:summarizeActual(shadowNarrow),
      narrowAnyHit:summarizeActual(shadowAnyHit,false),leanDefault:summarizeActual(leanDefault),leanNarrow:summarizeActual(leanNarrow)};
    const checkR213=(name,s)=>assert.ok(s.falseClear===0&&s.falseOcclusion===0&&s.wrongNearest===0&&s.unresolvedValid===0&&s.invalidResolved===0,
      "R2.13 actual inline shadow fails finite traversal "+name+" "+JSON.stringify(s));
    for(const [name,summary] of Object.entries(r213ActualInline))checkR213(name,summary);
    assert.ok(r213ActualInline.narrowStack.replayed>0,"Narrow stack must really invoke finite continuation");
    assert.ok(r213ActualInline.leanNarrow.replayed>0,"Lean exact cold cursor must really invoke finite continuation");
    for(let i=0;i<leanDefault.length;i++){assert.deepEqual(leanDefault[i].vis,shadowNormal[i].vis);assert.equal(leanDefault[i].distance,shadowNormal[i].distance);assert.deepEqual(leanNarrow[i].vis,shadowNarrow[i].vis);assert.equal(leanNarrow[i].distance,shadowNarrow[i].distance);}
    const inlineCode = /* wgsl */ `
${giCwbvh8RefractTraceInlineWgsl(64, 1, true, 1)}
@group(0) @binding(0) var<storage, read> test_rays: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> test_out: array<vec4u>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lid: u32) {
  let n = arrayLength(&test_out);
  if (id.x >= n) { return; }
  let ro = test_rays[id.x * 2u];
  let rd = test_rays[id.x * 2u + 1u];
  let h = rfr_trace_ray(ro.xyz, rd.xyz, ro.w, rd.w, 7u, 0xffffffffu, false, false, false, lid);
  test_out[id.x] = vec4u(select(0u, 1u, h.hit), select(0u, 1u, h.escaped), bitcast<u32>(h.hitT), h.ordinal);
}
`;
    const core8Code = /* wgsl */ `
${giCwbvh8RefractTraceCore8InlineWgsl(64, 1, 1)}
@group(0) @binding(0) var<storage, read> test_rays: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> test_out: array<vec4u>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lid: u32) {
  let n = arrayLength(&test_out);
  if (id.x >= n) { return; }
  let ro = test_rays[id.x * 2u];
  let rd = test_rays[id.x * 2u + 1u];
  let r = rfr_trace_with_alpha_candidate(ro.xyz, rd.xyz, ro.w, rd.w, 7u, 0xffffffffu, false, false, false, lid, vec3u(0u));
  test_out[id.x] = vec4u(r.status, r.key.x, r.key.y, r.key.z);
}
`;
    const [inlinePipe, core8Pipe] = await Promise.all([
      device.createComputePipelineAsync({
        layout: "auto",
        compute: { module: device.createShaderModule({ code: inlineCode }), entryPoint: "main" },
      }),
      device.createComputePipelineAsync({
        layout: "auto",
        compute: { module: device.createShaderModule({ code: core8Code }), entryPoint: "main" },
      }),
    ]);

    const simpleRayData = new Float32Array(rays.length * 8);
    for (let i = 0; i < rays.length; i++) {
      const r = rays[i];
      simpleRayData.set([...r.origin, r.tMin, ...r.dir, r.tMax], i * 8);
    }
    const simpleRayBuf = mkBuf("R202 inline rays", simpleRayData.byteLength, storage, simpleRayData);
    const outInline = mkBuf("R202 outInline", rays.length * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const outCore8 = mkBuf("R202 outCore8", rays.length * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const readInline = mkBuf("R202 readInline", rays.length * 16, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const readCore8 = mkBuf("R202 readCore8", rays.length * 16, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);

    // Shadow truncation test (shadow rays through the same deep mesh with sh_limits.y untouched vs stack)
    await baseQuery.prepareShadow();
    const shRayData = new ArrayBuffer(rays.length * GI_CWBVH8_SHADOW_RAY_BYTES);
    const shF32 = new Float32Array(shRayData);
    const shU32 = new Uint32Array(shRayData);
    for (let i = 0; i < rays.length; i++) {
      const r = rays[i];
      const b = i * 16;
      shF32.set([...r.origin, r.tMin, ...r.dir, r.tMax, 0, 1, 0, 0], b);
      shU32.set([7, 0, 0, 0], b + 12);
    }
    const shRaysBuf = mkBuf("R202 shRays", shRayData.byteLength, storage, shRayData);
    const shHitsBuf = mkBuf("R202 shHits", rays.length * GI_CWBVH8_SHADOW_HIT_BYTES, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const shRead = mkBuf("R202 shRead", rays.length * GI_CWBVH8_SHADOW_HIT_BYTES, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);

    const cmdC = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    try {
      const inlineG1 = baseQuery.encodeInlineShadowGroup(cmdC, inlinePipe.getBindGroupLayout(1));
      const core8G1 = baseQuery.encodeInlineCore8ShadowGroup(cmdC, core8Pipe.getBindGroupLayout(1));
      assert.ok(inlineG1 !== null && core8G1 !== null, "Inline / Core8 bind groups must be ready");

      const p = cmdC.gpu_encoder.beginComputePass({ label: "R202 inline + core8 narrow stack" });
      p.setPipeline(inlinePipe);
      p.setBindGroup(
        0,
        device.createBindGroup({
          layout: inlinePipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: simpleRayBuf } },
            { binding: 1, resource: { buffer: outInline } },
          ],
        })
      );
      p.setBindGroup(1, inlineG1);
      p.dispatchWorkgroups(Math.ceil(rays.length / 64));

      p.setPipeline(core8Pipe);
      p.setBindGroup(
        0,
        device.createBindGroup({
          layout: core8Pipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: simpleRayBuf } },
            { binding: 1, resource: { buffer: outCore8 } },
          ],
        })
      );
      p.setBindGroup(1, core8G1);
      p.dispatchWorkgroups(Math.ceil(rays.length / 64));
      p.end();

      // Also test shadow trace with valid budget & forced tiny BLAS step limit (1 step -> must mark UNKNOWN!)
      device.queue.writeBuffer(baseQuery.topLevelCandidates.limits, 0, Uint32Array.of(1, 1, 768, 1));
      baseQuery.encodeShadow(cmdC, shRaysBuf, shHitsBuf, rays.length, false);

      cmdC.copyBufferToBuffer(outInline, 0, readInline, 0, rays.length * 16);
      cmdC.copyBufferToBuffer(outCore8, 0, readCore8, 0, rays.length * 16);
      cmdC.copyBufferToBuffer(shHitsBuf, 0, shRead, 0, rays.length * GI_CWBVH8_SHADOW_HIT_BYTES);
      cmdC.finish();
      await cmdC.gpuDone;
    } finally {
      if (!cmdC.closed) cmdC.abort();
    }

    await Promise.all([
      readInline.mapAsync(GPUMapMode.READ),
      readCore8.mapAsync(GPUMapMode.READ),
      shRead.mapAsync(GPUMapMode.READ),
    ]);
    const inW = new Uint32Array(readInline.getMappedRange().slice(0));
    const inF = new Float32Array(inW.buffer);
    const c8W = new Uint32Array(readCore8.getMappedRange().slice(0));
    const c8F = new Float32Array(c8W.buffer);
    const shW = new Uint32Array(shRead.getMappedRange().slice(0));
    readInline.unmap();
    readCore8.unmap();
    shRead.unmap();

    let inlineUnresolved = 0;
    let inlineFalseFarHits = 0;
    let inlineFalseSky = 0;
    let core8Unresolved = 0;
    let core8FalseFarHits = 0;
    let core8FalseSky = 0;
    let shadowUnknownCount = 0;

    for (let i = 0; i < rays.length; i++) {
      const r = rays[i];
      const exp = refHits[i];
      const iHit = inW[i * 4] === 1;
      const iEsc = inW[i * 4 + 1] === 1;
      const iT = inF[i * 4 + 2];
      const cStatus = c8W[i * 4]; // 0=HIT, 1=ALPHA, 2=UNRESOLVED, 3=MISS
      const cT = c8F[i * 4 + 1];
      const shStatus = shW[i * 8 + 4];

      if (r.kind === "near-later-page") {
        if (!iHit && !iEsc) inlineUnresolved++;
        if (iEsc) inlineFalseSky++;
        if (iHit && Math.abs(iT - exp.distance) > 2e-4) inlineFalseFarHits++;

        if (cStatus === 2) core8Unresolved++;
        if (cStatus === 3) core8FalseSky++;
        if (cStatus === 0 && Math.abs(cT - exp.distance) > 2e-4) core8FalseFarHits++;

        if ((shStatus & GI_CWBVH8_SHADOW_UNKNOWN) !== 0) shadowUnknownCount++;
      } else if (r.kind === "sky") {
        assert.equal(iHit, false, `inline sky ray ${i} hit`);
        assert.equal(iEsc, true, `inline sky ray ${i} must escape`);
        assert.equal(cStatus, 3, `core8 sky ray ${i} must be RFR_QUERY_MISS`);
      }
    }

    assert.equal(inlineFalseFarHits, 0, "Inline :3139 finalized farther candidate under stackDepth=1 truncation!");
    assert.equal(inlineFalseSky, 0, "Inline :3139 reported truncated ray as escaped sky!");
    assert.ok(inlineUnresolved > 0, "Inline :3139 narrow-stack positive trigger expected unresolved > 0");
    assert.equal(core8FalseFarHits, 0, "Core8 finalized farther candidate under stackDepth=1 truncation!");
    assert.equal(core8FalseSky, 0, "Core8 reported truncated ray as MISS!");
    assert.ok(core8Unresolved > 0, "Core8 narrow-stack positive trigger expected unresolved > 0");
    assert.ok(shadowUnknownCount > 0, "Shadow trace with blasSteps limit=1 must set GI_CWBVH8_SHADOW_UNKNOWN!");

    // Existing Part C deliberately set BLAS fast-work limit=1. This actual inline variant
    // must finish the real rays by replay, not reset the request to transparent or black.
    const shadowStepLimit=await runActualInlineShadow(6);
    r213ActualInline.fastStepLimitOne=summarizeActual(shadowStepLimit);
    checkR213("fast step limit 1",r213ActualInline.fastStepLimitOne);
    assert.ok(r213ActualInline.fastStepLimitOne.replayed>0,"Forced finite work limit must actually continue");
    const leanStep=await runActualInlineShadow(6,true,{lean:true});
    r213ActualInline.leanFastStepLimit=summarizeActual(leanStep);
    checkR213("lean fast step limit 1",r213ActualInline.leanFastStepLimit);
    assert.ok(r213ActualInline.leanFastStepLimit.replayed>0,"Lean step limit actually invoked finite continuation");
    r213ActualInline.rawRows={defaultStack:shadowNormal,narrowStack:shadowNarrow,narrowAnyHit:shadowAnyHit,fastStepLimitOne:shadowStepLimit,leanDefault,leanNarrow,leanStep};

    // The same real multi-page BLAS, now a tinted transmissive instance. Exact CPU
    // entry/exit distances and the published two-interface Fresnel+Beer model provide
    // a reference; a replay must not multiply a tentative per-instance slab twice.
    const beforeFlags=new DataView(sourceBytes.buffer).getUint32(GPU_INSTANCE_RECORD_OFFSETS.flags,true);
    device.queue.writeBuffer(source.sourceSnapshot,GPU_INSTANCE_RECORD_OFFSETS.flags,Uint32Array.of(beforeFlags|GPU_INSTANCE_FLAGS.Transparent));
    baseQuery.invalidateTopLevel();
    const sigmaA=[0.15,0.55,0.8];
    const glassBytes=new ArrayBuffer(12*48);const gf=new Float32Array(glassBytes),gu=new Uint32Array(glassBytes);
    gf.set([...sigmaA,1.5,0.01],11*12);gu[11*12+5]=0xffffffff;
    const glassOptics=mkBuf("R213 actual colored optics",glassBytes.byteLength,storage,new Uint8Array(glassBytes));
    const colorRef=shadowRays.map((ray,i)=>{
      if(ray.invalid)return {status:2,distance:0,vis:null};
      let near=Infinity,far=-Infinity;
      for(const tri of cpuTriangles){const v=cpuRayTri(ray.origin,ray.dir,ray.tMin,ray.tMax,tri);if(v!==null){near=Math.min(near,v);far=Math.max(far,v);}}
      if(!Number.isFinite(near))return {status:0,distance:ray.tMax,vis:[1,1,1]};
      assert.ok(Math.abs(near-shadowReference[i].distance)<2e-4,"Independent closest trace must agree");
      return {status:1,distance:near,exit:far,vis:sigmaA.map(sig=>Math.exp(-sig*Math.max(0.01,far-near))*0.96*0.96)};
    });
    device.queue.writeBuffer(baseQuery.topLevelCandidates.limits,0,Uint32Array.of(1,256,768,1));
    const colorDefault=await runActualInlineShadow(6,true,{reference:colorRef,optics:glassOptics});
    const colorNarrow=await runActualInlineShadow(1,true,{reference:colorRef,optics:glassOptics});
    device.queue.writeBuffer(baseQuery.topLevelCandidates.limits,0,Uint32Array.of(1,1,768,1));
    const colorStep=await runActualInlineShadow(6,true,{reference:colorRef,optics:glassOptics});
    const colorSummary=rows=>{let maxRgbError=0,maxNearError=0,incorrect=0;for(const sample of rows){
      if(sample.ref.status===2){if(sample.distance>=0)incorrect++;continue;}
      if(sample.distance<0){incorrect++;continue;}
      maxRgbError=Math.max(maxRgbError,...sample.vis.map((v,i)=>Math.abs(v-sample.ref.vis[i])));
      if(sample.ref.status===1)maxNearError=Math.max(maxNearError,Math.abs(sample.distance-sample.ref.distance));
    }return {rays:rows.length,incorrect,maxRgbError,maxNearError,replayed:rows.filter(r=>r.replays>0).length};};
    r213ActualInline.colored={defaultStack:colorSummary(colorDefault),narrowStack:colorSummary(colorNarrow),fastStepLimitOne:colorSummary(colorStep)};
    for(const [name,summary] of Object.entries(r213ActualInline.colored))
      assert.ok(summary.incorrect===0&&summary.maxRgbError<=5e-4&&summary.maxNearError<=2e-4,"R2.13 replay tint mismatch "+name+JSON.stringify(summary));
    assert.ok(r213ActualInline.colored.narrowStack.replayed>0&&r213ActualInline.colored.fastStepLimitOne.replayed>0,"Color control must exercise actual continuation");
    r213ActualInline.coloredRows={defaultStack:colorDefault,narrowStack:colorNarrow,fastStepLimitOne:colorStep};
    device.queue.writeBuffer(source.sourceSnapshot,GPU_INSTANCE_RECORD_OFFSETS.flags,Uint32Array.of(beforeFlags));

    // A real >1024-node TLAS search, with 1300 instances sharing exactly the same BLAS.
    // All broad conservative AABBs intersect. Decoys are rigidly displaced +100m;
    // only the final real instance can intersect the 2m segment (no geometry replication).
    const manyCount=1300, manyBytes=new Uint8Array(manyCount*GPU_INSTANCE_RECORD_STRIDE), lineageData=new Uint32Array(manyCount*4);
    for(let i=0;i<manyCount;i++){
      const dx=i===manyCount-1?0:100;const mat=new Float32Array(identityMat);mat[12]=dx;
      manyBytes.set(packGpuInstanceRecord({geometryRecordIndex:lease.assetReferenceBegin,geometryGeneration:lease.productGeneration,
        productTableSlot:lease.productTableSlot,instanceLifetimeGeneration:1,materialHandle:11,flags:beforeFlags,debugId:i+1,
        boundsSphere:[55.7-dx,-1.5,0,60],boundsMin:[0.1-dx,-5.6,-2.1],boundsMax:[111.3-dx,2.1,2.1],
        currentObjectToWorld:mat,previousObjectToWorld:mat}),i*GPU_INSTANCE_RECORD_STRIDE);
      lineageData.set([i+1,1,0,1],i*4);
    }
    const manySource={sourceSnapshot:mkBuf("R213 TLAS source",manyBytes.byteLength,storage,manyBytes),count:manyCount,
      records:mkBuf("R213 TLAS affine",manyCount*128,storage),bounds:mkBuf("R213 TLAS bounds",manyCount*32,storage)};
    const manyLineage=mkBuf("R213 TLAS lineage",lineageData.byteLength,storage,lineageData);
    const manyGroup=device.createBindGroup({layout:trPipe.getBindGroupLayout(0),entries:[manySource.sourceSnapshot,manyLineage,manySource.records,manySource.bounds].map((buffer,binding)=>({binding,resource:{buffer}}))});
    const manyCmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
    const manyPass=manyCmd.gpu_encoder.beginComputePass({label:"R213 TLAS transforms"});manyPass.setPipeline(trPipe);manyPass.setBindGroup(0,manyGroup);
    manyPass.dispatchWorkgroups(Math.ceil(manyCount/128));manyPass.end();manyCmd.finish();await manyCmd.gpuDone;
    const manyQuery=await GiSceneQuery.create(device,manySource,[lease],12*1024*1024,undefined,undefined,true,true,undefined,"WorldSceneQuery",true,{stackDepth:16,maxWaves:8});
    queries.push(manyQuery);
    const manyRay={origin:[12,0.5,0.5],dir:[-1,0,0],tMin:0.01,tMax:2,kind:"TLAS >1024 unique blocker"};
    const manyRef=bruteForceReference([manyRay],[{ordinal:manyCount-1,triangles:cpuTriangles}]);
    assert.equal(manyRef[0].status,1,"Large TLAS control needs real unique blocker");
    const manyRaysBuf=mkBuf("R213 TLAS sole ray",32,storage,Float32Array.of(...manyRay.origin,manyRay.tMin,...manyRay.dir,manyRay.tMax));
    const largeTlas=await runActualInlineShadow(6,true,{query:manyQuery,rays:[manyRay],reference:manyRef,buffer:manyRaysBuf});
    r213ActualInline.largeTlas={instanceCount:manyCount,actual:largeTlas[0]};
    assert.ok(largeTlas[0].tlas>1024&&largeTlas[0].distance>=0&&Math.max(...largeTlas[0].vis)<=1e-5&&
      Math.abs(largeTlas[0].distance-manyRef[0].distance)<=2e-4,"R2.13 large TLAS not complete: "+JSON.stringify(r213ActualInline.largeTlas));

    // GV-004 actual changed-leaf/ancestor route. Reuse the 1300-instance
    // production TLAS and change only its real unique blocker by a local
    // rigid translation. The CPU triangle reference follows the true motion.
    assert.equal(await manyQuery.prepareSparseTopRefit(),true);
    const leafCount=2**Math.ceil(Math.log2(manyCount));
    const readTop=async()=>{
      const src=manyQuery.topLevelCandidates.top;
      const read=mkBuf("GV sparse TLAS metadata read",src.size,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
      const cmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
      cmd.copyBufferToBuffer(src,0,read,0,src.size);cmd.finish();await cmd.gpuDone;
      return readActual(read);
    };
    const movedOrdinal=manyCount-1;
    let previousTop=await readTop(),previousX=0;
    const sparseFrames=[];
    for(const dx of [.25,.5]){
      const current=new Float32Array(identityMat),previous=new Float32Array(identityMat);
      current[12]=dx;previous[12]=previousX;
      const changed=packGpuInstanceRecord({geometryRecordIndex:lease.assetReferenceBegin,geometryGeneration:lease.productGeneration,
        productTableSlot:lease.productTableSlot,instanceLifetimeGeneration:1,materialHandle:11,flags:beforeFlags,debugId:movedOrdinal+1,
        boundsSphere:[55.7,-1.5,0,60],boundsMin:[.1,-5.6,-2.1],boundsMax:[111.3,2.1,2.1],
        currentObjectToWorld:current,previousObjectToWorld:previous});
      const move=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
      move.writeBuffer(manySource.sourceSnapshot,movedOrdinal*GPU_INSTANCE_RECORD_STRIDE,changed.buffer,changed.byteOffset,changed.byteLength);
      const tp=move.gpu_encoder.beginComputePass({label:"GV exact current transforms"});
      tp.setPipeline(trPipe);tp.setBindGroup(0,manyGroup);tp.dispatchWorkgroups(Math.ceil(manyCount/128));tp.end();
      manyQuery.refreshInstanceSource({ordinals:[movedOrdinal],transformOrdinals:[movedOrdinal],refitEligible:true,wpoMembershipChanged:false},move);
      move.finish();await move.gpuDone;
      const shifted=cpuTriangles.map(t=>({...t,v0:[t.v0[0]+dx,t.v0[1],t.v0[2]],v1:[t.v1[0]+dx,t.v1[1],t.v1[2]],v2:[t.v2[0]+dx,t.v2[1],t.v2[2]]}));
      const ref=bruteForceReference([manyRay],[{ordinal:movedOrdinal,triangles:shifted}]);
      const [actual]=await runActualInlineShadow(6,true,{query:manyQuery,rays:[manyRay],reference:ref,buffer:manyRaysBuf});
      assert.ok(Math.abs(actual.distance-ref[0].distance)<=2e-4&&Math.max(...actual.vis)<=1e-5,"actual sparse moved blocker");
      const route=manyQuery.sparseTopRefitEvidence;
      assert.deepEqual(route,{dirtyLeaves:1,ancestorUpperBound:Math.log2(leafCount),inverseBuilt:dx===.25});
      const after=await readTop(),floats=new Float32Array(after.buffer),beforeFloats=new Float32Array(previousTop.buffer);
      let leaf=-1;
      for(let i=leafCount;i<2*leafCount;i++)if(previousTop[i*8+3]===movedOrdinal){leaf=i;break;}
      assert.ok(leaf>=leafCount);
      const path=new Set();
      for(let i=leaf;i>0;i=Math.floor(i/2))path.add(i);
      let changedNodes=0;
      for(let i=1;i<2*leafCount;i++){
        const off=i*8;
        if(after.subarray(off,off+8).some((v,j)=>v!==previousTop[off+j])){
          changedNodes++;
          assert.ok(path.has(i),"unrelated TLAS record changed");
        }
        if(i<leafCount){
          const l=i*16,r=l+8;
          for(let axis=0;axis<3;axis++){
            assert.equal(floats[off+axis],Math.min(floats[l+axis],floats[r+axis]));
            assert.equal(floats[off+4+axis],Math.max(floats[l+4+axis],floats[r+4+axis]));
          }
          assert.equal(after[off+7],after[l+7]|after[r+7]);
        }
      }
      assert.ok(changedNodes>=1&&changedNodes<=path.size);
      assert.ok(Math.abs(floats[leaf*8]-beforeFloats[leaf*8]-(dx-previousX))<2e-5);
      assert.equal(after[leaf*8+3],movedOrdinal);
      assert.equal(after[leaf*8+7],previousTop[leaf*8+7],"source classification preserved");
      sparseFrames.push({dx,route,changedNodes,leaf,actual});
      previousTop=after;previousX=dx;
    }
    manyQuery.invalidateTopLevel();
    const [rebuilt]=await runActualInlineShadow(6,true,{query:manyQuery,rays:[manyRay],reference:[sparseFrames.at(-1).actual.ref],buffer:manyRaysBuf});
    assert.equal(manyQuery.sparseTopRefitEvidence,null,"forced full fallback must not claim sparse route");
    assert.ok(Math.abs(rebuilt.distance-sparseFrames.at(-1).actual.distance)<=2e-4&&Math.max(...rebuilt.vis)<=1e-5);
    r213ActualInline.largeTlas.sparse={frames:sparseFrames,rebuilt};
    return {
      passed: true,
      triangleCount: cpuTriangles.length,
      retainedPages: lease.retainedPageCount,
      pageIdSpan: [minCutPage, maxCutPage],
      nearHitPages: [...nearHitPages].sort((a, b) => a - b),
      farHitPages: [...farHitPages].sort((a, b) => a - b),
      clusters: lease.cut.clusters.length,
      rayCount: rays.length,
      stack16: {
        waves: res16.conservation.maxWaveReached + 1,
        wave0Continued: res16.headers[0].continued,
        resolved: res16.conservation.totalResolved,
        explicitUnresolved: res16.conservation.totalExplicitUnresolved,
        conservationValid: res16.conservation.valid,
      },
      stack2: {
        waves: res2.conservation.maxWaveReached + 1,
        wave0Continued: res2.headers[0].continued,
        spillUsed: res2.conservation.spillUsed,
        resolved: res2.conservation.totalResolved,
        explicitUnresolved: res2.conservation.totalExplicitUnresolved,
        conservationValid: res2.conservation.valid,
      },
      stack1: {
        waves: res1.conservation.maxWaveReached + 1,
        wave0Continued: res1.headers[0].continued,
        topologyCertificate:res1.stackCertificate,queryWaveRoute:res1.stackRoute,
        spillUsed: res1.conservation.spillUsed,
        resolved: res1.conservation.totalResolved,
        explicitUnresolved: res1.conservation.totalExplicitUnresolved,
        conservationValid: res1.conservation.valid,
      },
      stack1Uncached: {
        waves: res1Uncached.conservation.maxWaveReached + 1,
        wave0Continued: res1Uncached.headers[0].continued,
        topologyCertificate:res1Uncached.stackCertificate,queryWaveRoute:res1Uncached.stackRoute,
        spillUsed: res1Uncached.conservation.spillUsed,
        conservationValid: res1Uncached.conservation.valid,
      },
      negativeControls: {
        maxWaves1ExplicitUnresolved: negWaveCap.conservation.totalExplicitUnresolved,
        noSpillOverflow: negNoSpill.conservation.totalOverflow,
        noSpillExplicitUnresolved: negNoSpill.conservation.totalExplicitUnresolved,
      },
      r213ActualInline,
      gvPartialExact,
      inlinePartC: {
        inlineUnresolved,
        inlineFalseFarHits,
        inlineFalseSky,
        core8Unresolved,
        core8FalseFarHits,
        core8FalseSky,
        shadowUnknownCount,
      },
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    await Promise.all(queries.map((q) => q.retire()));
    partialLease?.release();
    lease?.release();
    for (const b of allocations) b.destroy();
    products.destroy();
    graphics.destroy();
  }
}
