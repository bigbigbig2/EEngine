import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import { negotiateShadowCapabilities } from "../../.test-dist/render/shadows/ShadowCapabilities.js";
import {
  CORE8_MAX_STORAGE_BUFFERS_PER_STAGE,
  TRANSPORT_STATUS,
  WORLD_INSTANCE_FLAGS,
  WORLD_LIGHT_FLAGS,
  WORLD_LIGHT_TYPE,
  WORLD_MATERIAL_FLAGS
} from "../../.test-dist/world/Core8WorldAbi.js";
import { GpuWorld } from "../../.test-dist/world/GpuWorld.js";
import { SharedTraversalWorkspace } from "../../.test-dist/world/SharedTraversalWorkspace.js";
import {
  DEFORM_BASE_VERTEX_STRIDE_BYTES,
  DEFORM_BOUNDS_STRIDE_BYTES,
  DEFORM_OUT_VERTEX_STRIDE_BYTES,
  DEFORM_SKIN_STRIDE_BYTES,
  DeformationComputePass,
  orderedU32ToFloat
} from "../../.test-dist/world/DeformationComputePass.js";
import {
  PRIMARY_DEPTH_FORMAT,
  PRIMARY_VISIBILITY_FORMAT,
  PrimaryVisibilityPassV2,
  VISIBILITY_PROXY_KIND,
  packVisibilityKey
} from "../../.test-dist/primitives/PrimaryVisibilityAndFeedback.js";
import {
  SPATIAL_HIT_RESULT_STRIDE_BYTES,
  SPATIAL_OCCLUSION_RESULT_STRIDE_BYTES,
  SPATIAL_RAY_STRIDE_BYTES,
  SpatialQueryPrimitives,
  packCore8GeometryArena
} from "../../.test-dist/primitives/SpatialQueryPrimitives.js";
import { LIGHT_AND_MEDIUM_PRIMITIVES_WGSL } from "../../.test-dist/primitives/LightAndMediumPrimitives.js";

function check(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function approx(actual, expected, eps, label) {
  if (!Number.isFinite(actual) || Math.abs(actual - expected) > eps) {
    throw new Error(`${label}: expected ${expected} +- ${eps}, got ${actual}`);
  }
}

async function readBufferTyped(device, srcBuffer, byteLength, TypedArrayCtor) {
  const alignedSize = Math.max(16, (byteLength + 15) & ~15);
  const staging = device.createBuffer({
    label: "stage2-oracle/readback",
    size: alignedSize,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const encoder = device.createCommandEncoder({ label: "stage2-oracle/copy-readback" });
    encoder.copyBufferToBuffer(srcBuffer, 0, staging, 0, byteLength);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const raw = staging.getMappedRange(0, byteLength).slice(0);
    staging.unmap();
    return TypedArrayCtor === ArrayBuffer ? raw : new TypedArrayCtor(raw);
  } finally {
    staging.destroy();
  }
}

function defaultMaterial(overrides) {
  return {
    baseColor: [0.5, 0.5, 0.5],
    opacity: 1.0,
    metallic: 0.0,
    roughness: 0.5,
    ior: 1.5,
    specularWeight: 1.0,
    specularColor: [1, 1, 1],
    alphaCutoff: 0.5,
    coatWeight: 0.0,
    coatRoughness: 0.1,
    coatIor: 1.5,
    coatTint: [1, 1, 1],
    transmissionWeight: 0.0,
    transmissionDepth: 0.0,
    transmissionColor: [1, 1, 1],
    subsurfaceWeight: 0.0,
    subsurfaceRadius: 0.0,
    subsurfaceColor: [1, 1, 1],
    thinFilmWeight: 0.0,
    thinFilmThicknessNm: 0.0,
    thinFilmIor: 1.3,
    sheenWeight: 0.0,
    sheenRoughness: 0.5,
    sheenColor: [0, 0, 0],
    emissive: [0, 0, 0],
    anisotropy: 0.0,
    flags: 0,
    ...overrides
  };
}

const IDENTITY_MAT4 = new Float32Array([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1
]);

export async function runStage2S1S2Core8Gpu(device) {
  const accounting = new ResourceAccounting();
  const extraBuffers = [];
  const extraTextures = [];
  const trackCleanup = (buf) => {
    extraBuffers.push(buf);
    return buf;
  };

  let world = null;
  let workspace = null;
  let deformPass = null;
  let primaryVisPass = null;
  let spatialQueries = null;

  device.pushErrorScope("validation");
  device.pushErrorScope("internal");

  try {
    // ── 0. Strict Core-8 Device Limits & ShadowCapabilities ──────────────────
    const maxStorage = device.limits.maxStorageBuffersPerShaderStage;
    check(
      maxStorage === CORE8_MAX_STORAGE_BUFFERS_PER_STAGE,
      `expected strict Core-8 device maxStorageBuffersPerShaderStage=8, got ${maxStorage}`
    );
    const shadowCaps = negotiateShadowCapabilities(device);
    check(
      shadowCaps.profile === "vsm-directional-high" && shadowCaps.atlasDimension === 4096,
      `ShadowCapabilities failed on strict Core-8 device: ${JSON.stringify(shadowCaps)}`
    );

    // ── 1. Authoritative GpuWorld + Single Zero-Copy Core-8 Geometry Arena ───
    const materials = [
      // Slot 0: Opaque matte wall
      defaultMaterial({
        baseColor: [0.6, 0.55, 0.5],
        opacity: 1.0,
        metallic: 0.0,
        roughness: 0.7,
        ior: 1.5,
        flags: 0
      }),
      // Slot 1: Alpha-masked foliage cutout (opacity 0.2 < cutoff 0.5 => hole!)
      defaultMaterial({
        baseColor: [0.1, 0.7, 0.1],
        opacity: 0.2,
        alphaCutoff: 0.5,
        flags: WORLD_MATERIAL_FLAGS.AlphaMasked
      }),
      // Slot 2: Alpha-blended tinted veil (opacity 0.5)
      defaultMaterial({
        baseColor: [0.2, 0.8, 0.9],
        opacity: 0.5,
        flags: WORLD_MATERIAL_FLAGS.AlphaBlended
      }),
      // Slot 3: High-IOR transmissive dielectric crystal (ior=2.0, metallic=0, trans=0.85)
      defaultMaterial({
        baseColor: [0.9, 0.92, 0.95],
        opacity: 1.0,
        metallic: 0.0,
        roughness: 0.08,
        ior: 2.0,
        transmissionWeight: 0.85,
        transmissionDepth: 1.0,
        transmissionColor: [0.4, 0.9, 0.7],
        flags: WORLD_MATERIAL_FLAGS.HasTransmission
      }),
      // Slot 4: Pure gold conductor (metallic=1.0, diffuse must be exact 0)
      defaultMaterial({
        baseColor: [1.0, 0.78, 0.34],
        opacity: 1.0,
        metallic: 1.0,
        roughness: 0.25,
        ior: 1.5,
        flags: 0
      })
    ];

    const triangles = [
      // Tri 0: Opaque back wall at z = -4 covering [-3, 3] x [-3, 3] (CCW facing +Z)
      {
        v0: [-3, -3, -4],
        v1: [3, -3, -4],
        v2: [0, 5, -4],
        instanceId: 10,
        triId: 100,
        materialSlot: 0,
        flags: 0
      },
      // Tri 1: Alpha-masked hole in front of wall at z = -2 covering [-3, 3] x [-3, 3]
      {
        v0: [-3, -3, -2],
        v1: [3, -3, -2],
        v2: [0, 5, -2],
        instanceId: 11,
        triId: 101,
        materialSlot: 1,
        flags: 0
      },
      // Tri 2: Alpha-blended tinted veil at z = -3 covering right half x in [0.4, 2.8]
      {
        v0: [0.4, -2, -3],
        v1: [2.8, -2, -3],
        v2: [1.4, 3, -3],
        instanceId: 12,
        triId: 102,
        materialSlot: 2,
        flags: 0
      },
      // Tri 3: Transmissive dielectric crystal at z = -2.5 covering left half x in [-2.8, -0.4]
      {
        v0: [-2.8, -2, -2.5],
        v1: [-0.4, -2, -2.5],
        v2: [-1.4, 3, -2.5],
        instanceId: 13,
        triId: 103,
        materialSlot: 3,
        flags: 0
      },
      // Tri 4: Alpha-blended veil BEHIND opaque wall at z = -6 (must NOT leak transmittance!)
      {
        v0: [-0.5, -0.5, -6],
        v1: [0.5, -0.5, -6],
        v2: [0.0, 0.8, -6],
        instanceId: 14,
        triId: 104,
        materialSlot: 2,
        flags: 0
      }
    ];

    const packedArena = packCore8GeometryArena(triangles);
    check(packedArena.triangleCount === 5, `expected 5 packed triangles, got ${packedArena.triangleCount}`);
    check(packedArena.bvhNodeCount >= 3, `expected >= 3 BVH nodes, got ${packedArena.bvhNodeCount}`);

    const instances = [10, 11, 12, 13, 14].map((id, idx) => ({
      currentMatrix: IDENTITY_MAT4,
      previousMatrix: IDENTITY_MAT4,
      worldBoundsSphere: [0, 0, -4, 5],
      geometryIndex: idx,
      materialSlot: idx === 4 ? 2 : idx,
      flags: WORLD_INSTANCE_FLAGS.Active | WORLD_INSTANCE_FLAGS.CastsShadow,
      stableEntityId: id
    }));

    const lights = [
      // Light 0: Directional sun coming from +Y (dir = (0, -1, 0))
      {
        type: WORLD_LIGHT_TYPE.Directional,
        flags: WORLD_LIGHT_FLAGS.Enabled | WORLD_LIGHT_FLAGS.CastsShadow,
        shadowTileIndex: 0,
        positionOrDirection: [0, 0, 0],
        range: 1000,
        radiance: [5.0, 4.8, 4.5],
        radiusOrCosOuter: 0.01,
        directionOrAxisU: [0, -1, 0],
        cosInnerOrHalfWidth: 0,
        axisV: [0, 0, 0],
        halfHeight: 0
      },
      // Light 1: Point light at (0, 2, 0), range 20
      {
        type: WORLD_LIGHT_TYPE.Point,
        flags: WORLD_LIGHT_FLAGS.Enabled,
        shadowTileIndex: 0xffffffff,
        positionOrDirection: [0, 2, 0],
        range: 20,
        radiance: [12.0, 10.0, 8.0],
        radiusOrCosOuter: 0.05,
        directionOrAxisU: [0, -1, 0],
        cosInnerOrHalfWidth: 0,
        axisV: [0, 0, 0],
        halfHeight: 0
      },
      // Light 2: RectArea light at (0, 3, 0), facing -Y (cross(axisU, axisV) = (0, -1, 0))
      {
        type: WORLD_LIGHT_TYPE.RectArea,
        flags: WORLD_LIGHT_FLAGS.Enabled,
        shadowTileIndex: 0xffffffff,
        positionOrDirection: [0, 3, 0],
        range: 30,
        radiance: [4.0, 4.0, 4.0],
        radiusOrCosOuter: 0,
        directionOrAxisU: [1, 0, 0],
        cosInnerOrHalfWidth: 1.0,
        axisV: [0, 0, 1],
        halfHeight: 1.0
      }
    ];

    world = new GpuWorld(device, accounting);
    const worldSnap = world.publishDirect({
      instances,
      materials,
      lights,
      geometryArenaWords: packedArena.words,
      bvhRootNode: packedArena.bvhRootNode,
      bvhNodeCount: packedArena.bvhNodeCount,
      triangleCount: packedArena.triangleCount,
      domainMin: [-5, -5, -8],
      domainMax: [5, 5, 2]
    });
    check(worldSnap.bindings.storageBufferCount === 4, "GpuWorld must use exactly 4 storage buffers");
    check(worldSnap.publicationEpoch === 1, "GpuWorld initial publicationEpoch must be 1");

    // ── 2. SharedTraversalWorkspace Serial Reuse (Main + 4 Sun CSM = 5 views) ─
    workspace = new SharedTraversalWorkspace(device, accounting, {
      initialClusterCapacity: 2048,
      maxViewsPerFrame: 8
    });
    workspace.beginFrame();
    const wsEnc = device.createCommandEncoder({ label: "stage2-oracle/shared-workspace" });
    const dummyPlanes = Array.from({ length: 6 }, () => [0, 0, -1, 100]);
    const acquiredOffsets = [];
    for (let v = 0; v < 5; v++) {
      const slot = workspace.acquireForView(wsEnc, {
        viewProj: IDENTITY_MAT4,
        cameraPosition: [0, 0, 0],
        sseScale: 1.0,
        viewportWidth: 1920,
        viewportHeight: 1080,
        instanceCount: instances.length,
        viewKind: v === 0 ? "main" : "sun-csm",
        frustumPlanes: dummyPlanes
      });
      check(slot.storageBufferCount <= 5, "SharedTraversalWorkspace exceeded storage budget");
      acquiredOffsets.push(slot.viewUniformByteOffset);
    }
    device.queue.submit([wsEnc.finish()]);
    const wsEv = workspace.evidence();
    check(wsEv.viewsAcquiredThisFrame === 5, `expected 5 acquired views, got ${wsEv.viewsAcquiredThisFrame}`);
    check(wsEv.swQueueAllocated === false, "SW micro-tri queue must stay unallocated (0 B) when unused");
    check(
      acquiredOffsets.join(",") === "0,256,512,768,1024",
      `unexpected viewUniformByteOffsets: ${acquiredOffsets.join(",")}`
    );

    // ── 3. DeformationComputePass (Skinning + Morph + Wind + Ping-Pong + AABB) ─
    deformPass = new DeformationComputePass(device, accounting);
    await deformPass.prepare();

    const vertCount = 4;
    const baseVertData = new Float32Array([
      // pos.xyz, pad, normal.xyz, windWeight
      -1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0,
       1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.5,
       0.0, 2.0, 0.0, 0.0, 0.0, 1.0, 0.0, 1.0,
       0.0, -1.0, 0.5, 0.0, 0.0, 1.0, 0.0, 0.25
    ]);
    const skinBufData = new ArrayBuffer(vertCount * DEFORM_SKIN_STRIDE_BYTES);
    const skinView = new DataView(skinBufData);
    for (let i = 0; i < vertCount; i++) {
      const off = i * DEFORM_SKIN_STRIDE_BYTES;
      skinView.setUint32(off + 0, 0, true);
      skinView.setUint32(off + 4, 0, true);
      skinView.setUint32(off + 8, 0, true);
      skinView.setUint32(off + 12, 0, true);
      skinView.setFloat32(off + 16, 1.0, true);
      skinView.setFloat32(off + 20, 0.0, true);
      skinView.setFloat32(off + 24, 0.0, true);
      skinView.setFloat32(off + 28, 0.0, true);
    }
    // Bone 0: translation (+1.5, 0, 0) in column-major mat4x4f
    const boneData = new Float32Array([
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      1.5, 0, 0, 1
    ]);
    // Morph target 0: +0.8 in Y on every vertex
    const morphData = new Float32Array([
      0, 0.8, 0, 0,
      0, 0.8, 0, 0,
      0, 0.8, 0, 0,
      0, 0.8, 0, 0
    ]);

    const baseVertBuf = trackCleanup(device.createBuffer({
      label: "stage2-oracle/deform-base",
      size: baseVertData.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    }));
    const skinBuf = trackCleanup(device.createBuffer({
      label: "stage2-oracle/deform-skin",
      size: skinBufData.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    }));
    const boneBuf = trackCleanup(device.createBuffer({
      label: "stage2-oracle/deform-bones",
      size: boneData.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    }));
    const morphBuf = trackCleanup(device.createBuffer({
      label: "stage2-oracle/deform-morph",
      size: morphData.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    }));
    device.queue.writeBuffer(baseVertBuf, 0, baseVertData);
    device.queue.writeBuffer(skinBuf, 0, skinBufData);
    device.queue.writeBuffer(boneBuf, 0, boneData);
    device.queue.writeBuffer(morphBuf, 0, morphData);

    const encDef1 = device.createCommandEncoder({ label: "stage2-oracle/deform-f1" });
    const prod1 = deformPass.encode(encDef1, {
      vertexCount: vertCount,
      baseVertices: baseVertBuf,
      skinData: skinBuf,
      boneMatrices: boneBuf,
      morphDeltas: morphBuf,
      morphWeights: [0.5],
      windDirectionAndStrength: [0, 0, 1, 0.4],
      timeSeconds: 0.0,
      enableSkinning: true,
      enableMorph: true,
      enableWind: true
    });
    device.queue.submit([encDef1.finish()]);
    check(prod1.previousValid === false && prod1.frameRevision === 1, "Deformation Frame 1 revision mismatch");

    const encDef2 = device.createCommandEncoder({ label: "stage2-oracle/deform-f2" });
    const prod2 = deformPass.encode(encDef2, {
      vertexCount: vertCount,
      baseVertices: baseVertBuf,
      skinData: skinBuf,
      boneMatrices: boneBuf,
      morphDeltas: morphBuf,
      morphWeights: [0.5],
      windDirectionAndStrength: [0, 0, 1, 0.4],
      timeSeconds: 0.5,
      enableSkinning: true,
      enableMorph: true,
      enableWind: true
    });
    device.queue.submit([encDef2.finish()]);
    check(prod2.previousValid === true && prod2.frameRevision === 2, "Deformation Frame 2 revision mismatch");
    check(prod2.currentVertices !== prod2.previousVertices, "Deformation ping-pong must swap vertex buffers");

    const curVerts = await readBufferTyped(device, prod2.currentVertices, vertCount * DEFORM_OUT_VERTEX_STRIDE_BYTES, Float32Array);
    const prevVerts = await readBufferTyped(device, prod2.previousVertices, vertCount * DEFORM_OUT_VERTEX_STRIDE_BYTES, Float32Array);
    const boundsWords = await readBufferTyped(device, prod2.dirtyBoundsBuffer, DEFORM_BOUNDS_STRIDE_BYTES, Uint32Array);

    const cpuDeform = (idx, timeSec) => {
      const bx = baseVertData[idx * 8 + 0];
      const by = baseVertData[idx * 8 + 1] + 0.8 * 0.5;
      const bz = baseVertData[idx * 8 + 2];
      const windW = baseVertData[idx * 8 + 7];
      const sx = bx + 1.5;
      const sy = by;
      const phase = timeSec * 2.3 + (sx * 0.7 + sy * 0.3 + bz * 0.5);
      const sz = bz + Math.sin(phase) * 0.4 * windW;
      return [sx, sy, sz];
    };

    let expMinX = Infinity, expMinY = Infinity, expMinZ = Infinity;
    let expMaxX = -Infinity, expMaxY = -Infinity, expMaxZ = -Infinity;
    for (let i = 0; i < vertCount; i++) {
      const c2 = cpuDeform(i, 0.5);
      const c1 = cpuDeform(i, 0.0);
      approx(curVerts[i * 8 + 0], c2[0], 1e-4, `deform f2 v${i}.x`);
      approx(curVerts[i * 8 + 1], c2[1], 1e-4, `deform f2 v${i}.y`);
      approx(curVerts[i * 8 + 2], c2[2], 1e-4, `deform f2 v${i}.z`);
      approx(prevVerts[i * 8 + 0], c1[0], 1e-4, `deform f1 v${i}.x`);
      approx(prevVerts[i * 8 + 1], c1[1], 1e-4, `deform f1 v${i}.y`);
      approx(prevVerts[i * 8 + 2], c1[2], 1e-4, `deform f1 v${i}.z`);
      expMinX = Math.min(expMinX, c2[0]);
      expMinY = Math.min(expMinY, c2[1]);
      expMinZ = Math.min(expMinZ, c2[2]);
      expMaxX = Math.max(expMaxX, c2[0]);
      expMaxY = Math.max(expMaxY, c2[1]);
      expMaxZ = Math.max(expMaxZ, c2[2]);
    }
    const gpuBounds = [
      orderedU32ToFloat(boundsWords[0]),
      orderedU32ToFloat(boundsWords[1]),
      orderedU32ToFloat(boundsWords[2]),
      orderedU32ToFloat(boundsWords[4]),
      orderedU32ToFloat(boundsWords[5]),
      orderedU32ToFloat(boundsWords[6])
    ];
    approx(gpuBounds[0], expMinX, 1e-4, "dirtyBounds.minX");
    approx(gpuBounds[1], expMinY, 1e-4, "dirtyBounds.minY");
    approx(gpuBounds[2], expMinZ, 1e-4, "dirtyBounds.minZ");
    approx(gpuBounds[3], expMaxX, 1e-4, "dirtyBounds.maxX");
    approx(gpuBounds[4], expMaxY, 1e-4, "dirtyBounds.maxY");
    approx(gpuBounds[5], expMaxZ, 1e-4, "dirtyBounds.maxZ");

    // ── 4. PrimaryVisibilityPassV2 (Single-Pass VisBuffer + Alpha-Test + VT) ─
    primaryVisPass = new PrimaryVisibilityPassV2(device, accounting);
    await primaryVisPass.prepare();
    check(primaryVisPass.storageBufferCount === 4, "PrimaryVisibilityPassV2 must use <= 4 storage buffers");

    const visW = 64;
    const visH = 64;
    const visTex = device.createTexture({
      label: "stage2-oracle/visbuffer",
      size: [visW, visH, 1],
      format: PRIMARY_VISIBILITY_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
    });
    const depthTex = device.createTexture({
      label: "stage2-oracle/depth",
      size: [visW, visH, 1],
      format: PRIMARY_DEPTH_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT
    });
    extraTextures.push(visTex, depthTex);

    // Reverse-Z ortho: x,y in [-3, 3] -> [-1, 1]; z in [-8, 0] -> [0, 1] (closer = larger z_ndc)
    const revZOrtho = new Float32Array([
      1 / 3, 0, 0, 0,
      0, 1 / 3, 0, 0,
      0, 0, 0.125, 0,
      0, 0, 1.0, 1.0
    ]);
    const visEnc = device.createCommandEncoder({ label: "stage2-oracle/primary-vis" });
    primaryVisPass.encode(
      visEnc,
      worldSnap.bindings,
      visTex.createView(),
      depthTex.createView(),
      {
        viewProj: revZOrtho,
        viewportWidth: visW,
        viewportHeight: visH,
        frameIndex: 0,
        proxyKind: VISIBILITY_PROXY_KIND.Mesh,
        drawTriangleCount: triangles.length
      },
      true
    );
    const bytesPerRow = 512; // 64 * 8 bytes (rg32uint = 8 B/px), 256-byte aligned
    const visReadBuf = trackCleanup(device.createBuffer({
      label: "stage2-oracle/vis-readback",
      size: bytesPerRow * visH,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    }));
    visEnc.copyTextureToBuffer(
      { texture: visTex },
      { buffer: visReadBuf, bytesPerRow, rowsPerImage: visH },
      [visW, visH, 1]
    );
    device.queue.submit([visEnc.finish()]);

    await visReadBuf.mapAsync(GPUMapMode.READ);
    const visData = new Uint32Array(visReadBuf.getMappedRange().slice(0));
    visReadBuf.unmap();

    // Center pixel (32, 32) corresponds to world (0, 0): Tri 1 (alpha-masked hole at z=-2) MUST discard,
    // exposing Tri 0 (inst=10, tri=100, mat=0 at z=-4), while Tri 4 (z=-6) loses reverse-Z depth test!
    const centerIdx = (32 * visW + 32) * 2;
    const [expVisR, expVisG] = packVisibilityKey(10, 100, VISIBILITY_PROXY_KIND.Mesh, 1);
    check(
      visData[centerIdx] === expVisR && visData[centerIdx + 1] === expVisG,
      `PrimaryVisibility center pixel mismatch: got (${visData[centerIdx]}, ${visData[centerIdx + 1]}), expected (${expVisR}, ${expVisG})`
    );

    const vtMarks = await readBufferTyped(device, primaryVisPass.feedbackMarksBuffer, 16, Uint32Array);
    check((vtMarks[0] & (1 << 0)) !== 0, "VT feedback must mark surviving opaque material 0");
    check((vtMarks[0] & (1 << 1)) === 0, "VT feedback must NOT mark discarded alpha-masked material 1");

    // ── 5. SpatialQueryPrimitives (ClosestHit & AnyHitOcclusion, Core-8 <= 5) ─
    spatialQueries = new SpatialQueryPrimitives(device, accounting);
    await spatialQueries.prepare();
    check(spatialQueries.storageBufferCount === 5, "SpatialQueryPrimitives must use exactly 5 storage buffers");

    // 5 ClosestHit diagnostic rays
    const chRays = new Float32Array([
      // Ray 0: center through alpha-masked hole -> hits opaque wall at t=4.0 (ignores behind-wall veil at z=-6!)
      0.0, 0.0, 0.0, 0.001, 0.0, 0.0, -1.0, 10.0,
      // Ray 1: right (1.0, 0, 0) through alpha-masked hole + tinted veil (z=-3) -> hits opaque wall (z=-4)
      1.0, 0.0, 0.0, 0.001, 0.0, 0.0, -1.0, 10.0,
      // Ray 2: left (-1.0, 0, 0) -> hits refractive dielectric crystal at t=2.5
      -1.0, 0.0, 0.0, 0.001, 0.0, 0.0, -1.0, 10.0,
      // Ray 3: inside domain missing all geometry -> RESOLVED miss (clean sky escape)
      0.0, 0.0, -3.5, 0.001, 0.0, 1.0, 0.0, 1.0,
      // Ray 4: outside domain (enforceDomainCheck=true) -> UNRESOLVED (never treated as sky!)
      50.0, 50.0, 50.0, 0.001, 1.0, 0.0, 0.0, 10.0
    ]);
    const chRayBuf = trackCleanup(device.createBuffer({
      label: "stage2-oracle/ch-rays",
      size: chRays.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    }));
    const chOutBuf = trackCleanup(device.createBuffer({
      label: "stage2-oracle/ch-out",
      size: 5 * SPATIAL_HIT_RESULT_STRIDE_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    }));
    device.queue.writeBuffer(chRayBuf, 0, chRays);

    // 4 AnyHitOcclusion diagnostic shadow rays
    const ahRays = new Float32Array([
      // Ray 0: center to t=10 -> blocked by opaque wall at t=4.0
      0.0, 0.0, 0.0, 0.001, 0.0, 0.0, -1.0, 10.0,
      // Ray 1: center to t=3.0 -> only crosses alpha-masked hole -> unoccluded visibility=1
      0.0, 0.0, 0.0, 0.001, 0.0, 0.0, -1.0, 3.0,
      // Ray 2: left (-1.0, 0, 0) to t=3.5 -> crosses transmissive glass at t=2.5 -> colored TRANSPARENT visibility!
      -1.0, 0.0, 0.0, 0.001, 0.0, 0.0, -1.0, 3.5,
      // Ray 3: right (1.0, 0, 0) to t=3.5 -> crosses alpha-blended veil at t=3.0 -> 0.5 TRANSPARENT visibility!
      1.0, 0.0, 0.0, 0.001, 0.0, 0.0, -1.0, 3.5
    ]);
    const ahRayBuf = trackCleanup(device.createBuffer({
      label: "stage2-oracle/ah-rays",
      size: ahRays.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    }));
    const ahOutBuf = trackCleanup(device.createBuffer({
      label: "stage2-oracle/ah-out",
      size: 4 * SPATIAL_OCCLUSION_RESULT_STRIDE_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    }));
    device.queue.writeBuffer(ahRayBuf, 0, ahRays);

    const sqEnc = device.createCommandEncoder({ label: "stage2-oracle/spatial-queries" });
    spatialQueries.encodeClosestHit(sqEnc, worldSnap.bindings, chRayBuf, chOutBuf, 5, true);
    spatialQueries.encodeAnyHitOcclusion(sqEnc, worldSnap.bindings, ahRayBuf, ahOutBuf, 4);
    device.queue.submit([sqEnc.finish()]);

    const chRaw = await readBufferTyped(device, chOutBuf, 5 * SPATIAL_HIT_RESULT_STRIDE_BYTES, ArrayBuffer);
    const chU32 = new Uint32Array(chRaw);
    const chF32 = new Float32Array(chRaw);
    const hitAt = (i) => ({
      status: chU32[i * 16 + 0],
      hitFound: chU32[i * 16 + 1],
      instanceId: chU32[i * 16 + 2],
      triId: chU32[i * 16 + 3],
      t: chF32[i * 16 + 4],
      transHits: chF32[i * 16 + 7],
      transmittance: [chF32[i * 16 + 8], chF32[i * 16 + 9], chF32[i * 16 + 10]],
      normal: [chF32[i * 16 + 12], chF32[i * 16 + 13], chF32[i * 16 + 14]]
    });

    const h0 = hitAt(0);
    check(h0.status === TRANSPORT_STATUS.Resolved && h0.hitFound === 1, `Ray 0 status/hit mismatch: ${JSON.stringify(h0)}`);
    check(h0.instanceId === 10 && h0.triId === 100, `Ray 0 identity mismatch: ${JSON.stringify(h0)}`);
    approx(h0.t, 4.0, 1e-4, "Ray 0 hit_t");
    approx(h0.transmittance[0], 1.0, 1e-4, "Ray 0 must not leak behind-wall veil transmittance");

    const h1 = hitAt(1);
    check(h1.status === TRANSPORT_STATUS.Transparent && h1.hitFound === 1, `Ray 1 status/hit mismatch: ${JSON.stringify(h1)}`);
    check(h1.instanceId === 10 && h1.transHits === 1, `Ray 1 transparent hit mismatch: ${JSON.stringify(h1)}`);
    approx(h1.t, 4.0, 1e-4, "Ray 1 hit_t");
    // tint = mix(1, [0.2, 0.8, 0.9], 0.5) = [0.6, 0.9, 0.95], * (1 - 0.5) = [0.3, 0.45, 0.475]
    approx(h1.transmittance[0], 0.3, 1e-3, "Ray 1 transmittance.r");
    approx(h1.transmittance[1], 0.45, 1e-3, "Ray 1 transmittance.g");
    approx(h1.transmittance[2], 0.475, 1e-3, "Ray 1 transmittance.b");

    const h2 = hitAt(2);
    check(h2.status === TRANSPORT_STATUS.Resolved && h2.hitFound === 1, `Ray 2 crystal hit mismatch: ${JSON.stringify(h2)}`);
    check(h2.instanceId === 13 && h2.triId === 103, `Ray 2 identity mismatch: ${JSON.stringify(h2)}`);
    approx(h2.t, 2.5, 1e-4, "Ray 2 hit_t");

    const h3 = hitAt(3);
    check(h3.status === TRANSPORT_STATUS.Resolved && h3.hitFound === 0, `Ray 3 clean sky escape mismatch: ${JSON.stringify(h3)}`);

    const h4 = hitAt(4);
    check(
      h4.status === TRANSPORT_STATUS.Unresolved && h4.hitFound === 0,
      `Ray 4 out-of-domain MUST be UNRESOLVED (never sky!): ${JSON.stringify(h4)}`
    );

    const ahRaw = await readBufferTyped(device, ahOutBuf, 4 * SPATIAL_OCCLUSION_RESULT_STRIDE_BYTES, ArrayBuffer);
    const ahU32 = new Uint32Array(ahRaw);
    const ahF32 = new Float32Array(ahRaw);
    const occAt = (i) => ({
      status: ahU32[i * 8 + 0],
      occluded: ahU32[i * 8 + 1],
      transHits: ahU32[i * 8 + 2],
      vis: [ahF32[i * 8 + 4], ahF32[i * 8 + 5], ahF32[i * 8 + 6]],
      blockingT: ahF32[i * 8 + 7]
    });

    const o0 = occAt(0);
    check(o0.status === TRANSPORT_STATUS.Resolved && o0.occluded === 1, `AnyHit 0 opaque block mismatch: ${JSON.stringify(o0)}`);
    approx(o0.vis[0], 0.0, 1e-5, "AnyHit 0 vis.r");

    const o1 = occAt(1);
    check(o1.status === TRANSPORT_STATUS.Resolved && o1.occluded === 0, `AnyHit 1 cutout hole mismatch: ${JSON.stringify(o1)}`);
    approx(o1.vis[0], 1.0, 1e-5, "AnyHit 1 vis.r");

    const o2 = occAt(2);
    check(o2.status === TRANSPORT_STATUS.Transparent && o2.occluded === 0, `AnyHit 2 glass shadow mismatch: ${JSON.stringify(o2)}`);
    approx(o2.vis[0], 0.34, 1e-3, "AnyHit 2 colored glass vis.r");
    approx(o2.vis[1], 0.765, 1e-3, "AnyHit 2 colored glass vis.g");
    approx(o2.vis[2], 0.595, 1e-3, "AnyHit 2 colored glass vis.b");

    const o3 = occAt(3);
    check(o3.status === TRANSPORT_STATUS.Transparent && o3.occluded === 0, `AnyHit 3 veil shadow mismatch: ${JSON.stringify(o3)}`);
    approx(o3.vis[0], 0.5, 1e-3, "AnyHit 3 veil vis.r");

    // ── 6. SurfaceInteraction + OpenPBR 1.1 + Light Sampling + Medium Kernel ──
    const evalWgsl = /* wgsl */ `
${LIGHT_AND_MEDIUM_PRIMITIVES_WGSL}

@group(0) @binding(0) var<storage, read> world_materials: array<WorldMaterialRecord>;
@group(0) @binding(1) var<storage, read> world_lights: array<WorldLightRecord>;
@group(0) @binding(2) var<storage, read_write> out_vec4: array<vec4f>;

@compute @workgroup_size(1)
fn main() {
  // 6a. Oct16 roundtrip with real 16-bit rg16unorm quantization across +Z and -Z hemispheres
  let n_ref = normalize(vec3f(-0.37, 0.42, -0.828));
  let enc = encode_oct16_normal(n_ref);
  let q = round(clamp(enc, vec2f(0.0), vec2f(1.0)) * 65535.0) / 65535.0;
  let dec = decode_oct16_normal(q);
  let oct_dot = clamp(dot(n_ref, dec), -1.0, 1.0);
  out_vec4[0] = vec4f(dec, oct_dot);

  // 6b. OpenPBR 1.1: high-IOR dielectric (slot 3, ior=2.0, metallic=0) vs pure metal (slot 4, metallic=1)
  let wo = vec3f(0.0, 1.0, 0.0);
  let wi = vec3f(0.0, 1.0, 0.0);
  let si_diel = reconstruct_surface_interaction(
    vec3f(0.0), vec3f(0.0, 1.0, 0.0), vec3f(0.0, 1.0, 0.0),
    vec2f(0.0), vec2f(0.0), wo, world_materials[3], 13u, 103u
  );
  let si_metal = reconstruct_surface_interaction(
    vec3f(0.0), vec3f(0.0, 1.0, 0.0), vec3f(0.0, 1.0, 0.0),
    vec2f(0.0), vec2f(0.0), wo, world_materials[4], 14u, 104u
  );
  let eval_diel = evaluate_openpbr_bsdf(si_diel, wo, wi);
  let eval_metal = evaluate_openpbr_bsdf(si_metal, wo, wi);
  let f0_diel = openpbr_dielectric_f0(si_diel.ior, si_diel.specular_weight, si_diel.specular_color);
  out_vec4[1] = vec4f(eval_diel.diffuse.r, eval_diel.specular.r, f0_diel.r, eval_metal.diffuse.r);
  out_vec4[2] = vec4f(eval_metal.specular, project_diffuse_albedo(si_metal).r);

  // 6c. Unified Light Sampling + Direct evaluation across Directional (0), Point (1), RectArea (2)
  let si_matte = reconstruct_surface_interaction(
    vec3f(0.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), vec3f(0.0, 1.0, 0.0),
    vec2f(0.0), vec2f(0.0), wo, world_materials[0], 10u, 100u
  );
  let s_dir = sample_world_light(si_matte, world_lights[0], vec2f(0.5, 0.5));
  let s_pt = sample_world_light(si_matte, world_lights[1], vec2f(0.5, 0.5));
  let s_rect = sample_world_light(si_matte, world_lights[2], vec2f(0.5, 0.5));
  let d_dir = evaluate_direct_light(si_matte, wo, s_dir, vec3f(1.0));
  let d_pt = evaluate_direct_light(si_matte, wo, s_pt, vec3f(1.0));
  let d_rect = evaluate_direct_light(si_matte, wo, s_rect, vec3f(1.0));
  out_vec4[3] = vec4f(d_dir.total.r, d_pt.total.r, d_rect.total.r, f32(s_dir.valid + s_pt.valid + s_rect.valid));

  // 6d. Unified Participating Medium Segment Kernel (10m horizontal fog, sigma_t=0.05/m)
  let med_params = MediumSegmentParams(
    vec4f(0.05, 0.04, 0.03, 1.0),
    vec4f(0.8, 0.85, 0.9, 0.4),
    vec4f(0.0, 0.0, 500.0, 1.0),
    vec4f(0.0, 1.0, 0.0, 4.0),
    vec4f(1.0, 0.95, 0.9, 0.5),
    vec4f(0.2, 0.3, 0.4, 0.0)
  );
  let med = evaluate_medium_segment(med_params, vec3f(0.0), vec3f(0.0, 0.0, -1.0), 0.0, 10.0, 1.0);
  out_vec4[4] = vec4f(med.transmittance, f32(med.status));
  out_vec4[5] = vec4f(med.inscatter, med.optical_depth_avg);
}
`;
    const evalOutBuf = trackCleanup(device.createBuffer({
      label: "stage2-oracle/eval-out",
      size: 6 * 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    }));
    const evalPipe = await device.createComputePipelineAsync({
      label: "stage2-oracle/eval-pipeline",
      layout: "auto",
      compute: {
        module: device.createShaderModule({ label: "stage2-oracle/eval-wgsl", code: evalWgsl }),
        entryPoint: "main"
      }
    });
    const evalBg = device.createBindGroup({
      layout: evalPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: worldSnap.bindings.materialBuffer } },
        { binding: 1, resource: { buffer: worldSnap.bindings.lightBuffer } },
        { binding: 2, resource: { buffer: evalOutBuf } }
      ]
    });
    const evalEnc = device.createCommandEncoder({ label: "stage2-oracle/eval" });
    const evalPass = evalEnc.beginComputePass();
    evalPass.setPipeline(evalPipe);
    evalPass.setBindGroup(0, evalBg);
    evalPass.dispatchWorkgroups(1);
    evalPass.end();
    device.queue.submit([evalEnc.finish()]);

    const evalVals = await readBufferTyped(device, evalOutBuf, 6 * 16, Float32Array);
    // Measure exact angular error via FP64 chord distance (avoids FP32 acos(1 - 1 ULP) = 0.0198 deg floor).
    const refLen = Math.hypot(-0.37, 0.42, -0.828);
    const refN = [-0.37 / refLen, 0.42 / refLen, -0.828 / refLen];
    const chord = Math.hypot(evalVals[0] - refN[0], evalVals[1] - refN[1], evalVals[2] - refN[2]);
    const octAngleDeg = (2 * Math.asin(Math.min(1, chord * 0.5)) * 180) / Math.PI;
    check(octAngleDeg < 0.01, `oct16 rg16unorm error too large: ${octAngleDeg} deg`);

    // Dielectric F0 for ior=2.0: ((2-1)/(2+1))^2 = 1/9 = 0.11111
    approx(evalVals[6], 1 / 9, 1e-4, "OpenPBR dielectric F0(ior=2.0)");
    check(evalVals[4] > 0 && evalVals[5] > 0, "OpenPBR dielectric must have positive diffuse and specular");
    // Pure metal must have exact 0 diffuse & 0 projected diffuse albedo (no F0 metallic heuristic!)
    approx(evalVals[7], 0.0, 1e-7, "OpenPBR pure metal diffuse must be exact 0");
    approx(evalVals[11], 0.0, 1e-7, "OpenPBR pure metal projected diffuse albedo must be exact 0");
    check(evalVals[8] > 0.5 && evalVals[9] > 0.3, "OpenPBR gold metal specular must be positive & tinted");

    // All 3 light types valid & positive direct radiance
    approx(evalVals[15], 3.0, 1e-5, "All 3 light types (Directional, Point, RectArea) must be valid");
    check(evalVals[12] > 0 && evalVals[13] > 0 && evalVals[14] > 0, "All 3 direct light evaluations must be positive");

    // Participating medium exact Beer-Lambert exp(-sigma * 10)
    approx(evalVals[16], Math.exp(-0.5), 1e-4, "Medium transmittance.r");
    approx(evalVals[17], Math.exp(-0.4), 1e-4, "Medium transmittance.g");
    approx(evalVals[18], Math.exp(-0.3), 1e-4, "Medium transmittance.b");
    approx(evalVals[19], TRANSPORT_STATUS.Transparent, 1e-5, "Medium status must be TRANSPARENT");
    check(evalVals[20] > 0 && evalVals[21] > 0 && evalVals[22] > 0, "Medium inscatter must be positive");

    const validationErr = await device.popErrorScope();
    const internalErr = await device.popErrorScope();
    check(validationErr === null, `WebGPU validation error: ${validationErr?.message}`);
    check(internalErr === null, `WebGPU internal error: ${internalErr?.message}`);

    // Snapshot VRAM stats before destroy
    const worldAllocatedBytes = worldSnap.allocatedBytes;
    const workspaceAllocatedBytes = wsEv.allocatedBytes;

    // ── 7. Clean Lifecycle & Zero Leak Verification ──────────────────────────
    primaryVisPass.destroy();
    primaryVisPass = null;
    spatialQueries.destroy();
    spatialQueries = null;
    deformPass.destroy();
    deformPass = null;
    workspace.destroy();
    workspace = null;
    world.destroy();
    world = null;

    const postDestroyLiveBytes = accounting.liveBytes;
    const postDestroyTotalBytes = accounting.totalBytes;
    check(
      postDestroyLiveBytes === 0 && postDestroyTotalBytes === 0,
      `ResourceAccounting leaked live=${postDestroyLiveBytes}, total=${postDestroyTotalBytes} bytes after S1/S2 destroy`
    );

    return {
      ok: true,
      core8Limits: {
        deviceMaxStorageBuffersPerShaderStage: maxStorage,
        worldStorageBuffers: 4,
        primaryVisibilityStorageBuffers: 4,
        spatialQueryStorageBuffers: 5,
        deformationStorageBuffers: 6,
        sharedWorkspaceStorageBuffers: 4
      },
      memory: {
        worldAllocatedBytes,
        workspaceAllocatedBytes,
        swQueueAllocated: wsEv.swQueueAllocated,
        postDestroyLiveBytes,
        postDestroyTotalBytes,
        peakTotalBytes: accounting.peakTotalBytes
      },
      checks: {
        shadowCapsCore8Profile: shadowCaps.profile,
        shadowCapsAtlasDimension: shadowCaps.atlasDimension,
        sharedWorkspaceSerialViews: wsEv.viewsAcquiredThisFrame,
        deformationDirtyBounds: gpuBounds,
        primaryVisCenterHit: [visData[centerIdx], visData[centerIdx + 1]],
        vtFeedbackWord0: vtMarks[0],
        spatialClosestHitStatuses: [h0.status, h1.status, h2.status, h3.status, h4.status],
        spatialAnyHitStatuses: [o0.status, o1.status, o2.status, o3.status],
        oct16AngleErrorDeg: octAngleDeg,
        openPbrDielectricF0: evalVals[6],
        openPbrMetalDiffuse: evalVals[7],
        directLightsR: [evalVals[12], evalVals[13], evalVals[14]],
        mediumTransmittance: [evalVals[16], evalVals[17], evalVals[18]]
      }
    };
  } finally {
    primaryVisPass?.destroy();
    spatialQueries?.destroy();
    deformPass?.destroy();
    workspace?.destroy();
    world?.destroy();
    for (const buf of extraBuffers) {
      buf.destroy();
    }
    for (const tex of extraTextures) {
      tex.destroy();
    }
  }
}
