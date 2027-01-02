import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import { VIRTUAL_GEOMETRY_PRODUCT_REQUIRED_STORAGE_BUFFERS_PER_SHADER_STAGE } from "../../.test-dist/gpu/VirtualGeometryResidency.js";
import { negotiateShadowCapabilities } from "../../.test-dist/render/shadows/ShadowCapabilities.js";
import {
  CORE8_MAX_STORAGE_BUFFERS_PER_STAGE,
  TRANSPORT_STATUS,
  WORLD_LIGHT_FLAGS,
  WORLD_LIGHT_TYPE,
  WORLD_MATERIAL_FLAGS
} from "../../.test-dist/world/Core8WorldAbi.js";
import { GpuWorld } from "../../.test-dist/world/GpuWorld.js";
import { SharedTraversalWorkspace } from "../../.test-dist/world/SharedTraversalWorkspace.js";
import {
  DEFORM_BOUNDS_STRIDE_BYTES,
  DEFORM_OUT_VERTEX_STRIDE_BYTES,
  DEFORM_SKIN_STRIDE_BYTES,
  DeformationComputePass,
  orderedU32ToFloat
} from "../../.test-dist/world/DeformationComputePass.js";
import { assertFragmentShaderEarlyZCompliant } from "../../.test-dist/primitives/PrimaryVisibilityAndFeedback.js";
import {
  CWBVH8_THREE_STATE_WGSL,
  REAL_CWBVH8_CORE8_WORLD_STORAGE_BUFFERS,
  mapCwbvhShadowStatusToTransport
} from "../../.test-dist/primitives/SpatialQueryPrimitives.js";
import { LIGHT_AND_MEDIUM_PRIMITIVES_WGSL } from "../../.test-dist/primitives/LightAndMediumPrimitives.js";
import {
  GI_CWBVH8_SHADOW_ALPHA_FALLBACK,
  GI_CWBVH8_SHADOW_CLEAR,
  GI_CWBVH8_SHADOW_OCCLUDED,
  GI_CWBVH8_SHADOW_TRANSMISSIVE,
  GI_CWBVH8_SHADOW_UNKNOWN
} from "../../.test-dist/shaders/gi/gi_cwbvh8.js";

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
  const trackCleanup = (buf) => {
    extraBuffers.push(buf);
    return buf;
  };

  let world = null;
  let workspace = null;
  let deformPass = null;

  device.pushErrorScope("validation");
  device.pushErrorScope("internal");

  try {
    // ── 0. Strict Core-8 Device Limits, VG Residency & ShadowCapabilities ────
    const maxStorage = device.limits.maxStorageBuffersPerShaderStage;
    check(
      maxStorage === CORE8_MAX_STORAGE_BUFFERS_PER_STAGE,
      `expected strict Core-8 device maxStorageBuffersPerShaderStage=8, got ${maxStorage}`
    );
    check(
      VIRTUAL_GEOMETRY_PRODUCT_REQUIRED_STORAGE_BUFFERS_PER_SHADER_STAGE === 8,
      `VG residency must require 8 storage buffers/stage, got ${VIRTUAL_GEOMETRY_PRODUCT_REQUIRED_STORAGE_BUFFERS_PER_SHADER_STAGE}`
    );
    const shadowCaps = negotiateShadowCapabilities(device);
    check(
      shadowCaps.profile === "vsm-directional-high" && shadowCaps.atlasDimension === 4096,
      `ShadowCapabilities failed on strict Core-8 device: ${JSON.stringify(shadowCaps)}`
    );

    // ── 1. Authoritative GpuWorld Material + Light Tables (Core-8 <= 4) ──────
    const materials = [
      defaultMaterial({ baseColor: [0.6, 0.55, 0.5], roughness: 0.7, ior: 1.5 }),
      defaultMaterial({
        baseColor: [0.9, 0.92, 0.95],
        metallic: 0.0,
        roughness: 0.08,
        ior: 2.0,
        transmissionWeight: 0.85,
        transmissionDepth: 1.0,
        transmissionColor: [0.4, 0.9, 0.7],
        flags: WORLD_MATERIAL_FLAGS.HasTransmission
      }),
      defaultMaterial({ baseColor: [1.0, 0.78, 0.34], metallic: 1.0, roughness: 0.25, ior: 1.5 })
    ];

    const lights = [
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
    const tables = world.publishMaterialAndLightTables(materials, lights);
    const worldSnap = world.productionSnapshot();
    check(worldSnap.core8StorageBuffersPerStage === 4, "GpuWorld must stay <= 4 storage buffers");
    check(worldSnap.publicationEpoch === 1, "GpuWorld initial publicationEpoch must be 1");

    // ── 2. SharedTraversalWorkspace Serial Reuse (Main + 4 Sun CSM = 5 views) ─
    workspace = new SharedTraversalWorkspace(device, accounting);
    workspace.beginFrame();
    const serialShadowBuffers = [];
    for (let v = 0; v < 4; v++) {
      workspace.noteViewAcquired();
      const buf = workspace.acquirePooledBuffer(
        "serial-nonraster",
        "visibleSlots",
        1024 * 16,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        `sun-csm-${v}`
      );
      serialShadowBuffers.push(buf);
    }
    workspace.noteViewAcquired();
    const mainBuf = workspace.acquirePooledBuffer(
      "main-opaque:1",
      "visibleSlots",
      1024 * 16,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      "main-view"
    );
    check(
      serialShadowBuffers[0] === serialShadowBuffers[1] &&
      serialShadowBuffers[1] === serialShadowBuffers[2] &&
      serialShadowBuffers[2] === serialShadowBuffers[3],
      "4 serial shadow views must physically share ONE GPU buffer"
    );
    check(mainBuf !== serialShadowBuffers[0], "main-opaque domain must isolate from serial-nonraster");
    const wsEv = workspace.evidence();
    check(wsEv.viewsAcquiredThisFrame === 5, `expected 5 acquired views, got ${wsEv.viewsAcquiredThisFrame}`);
    check(wsEv.serialPoolReuseCount === 3, `expected 3 serial pool reuses, got ${wsEv.serialPoolReuseCount}`);
    check(wsEv.swQueueAllocated === false, "SW micro-tri queue must stay unallocated (0 B) when unused");

    // ── 3. DeformationComputePass (Skinning + Morph + Wind + Ping-Pong + AABB) ─
    deformPass = new DeformationComputePass(device, accounting);
    await deformPass.prepare();

    const vertCount = 4;
    const baseVertData = new Float32Array([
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
    const boneData = new Float32Array([
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      1.5, 0, 0, 1
    ]);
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

    // ── 4. Early-Z Guard + CWBVH-8 Three-State Contract + OpenPBR + Medium ──
    assertFragmentShaderEarlyZCompliant("production-vis", "@fragment fn fs() -> @location(0) vec2u { return vec2u(0u); }");
    check(REAL_CWBVH8_CORE8_WORLD_STORAGE_BUFFERS === 4, "CWBVH-8 Core-8 world bindings must stay at 4 storage buffers");
    check(mapCwbvhShadowStatusToTransport(GI_CWBVH8_SHADOW_CLEAR) === TRANSPORT_STATUS.Resolved, "CLEAR -> Resolved");
    check(mapCwbvhShadowStatusToTransport(GI_CWBVH8_SHADOW_OCCLUDED) === TRANSPORT_STATUS.Resolved, "OCCLUDED -> Resolved");
    check(mapCwbvhShadowStatusToTransport(GI_CWBVH8_SHADOW_TRANSMISSIVE) === TRANSPORT_STATUS.Transparent, "TRANSMISSIVE -> Transparent");
    check(mapCwbvhShadowStatusToTransport(GI_CWBVH8_SHADOW_UNKNOWN) === TRANSPORT_STATUS.Unresolved, "UNKNOWN must NEVER be sky");
    check(mapCwbvhShadowStatusToTransport(GI_CWBVH8_SHADOW_ALPHA_FALLBACK) === TRANSPORT_STATUS.Unresolved, "ALPHA_FALLBACK must NEVER be sky");

    const evalWgsl = /* wgsl */ `
${LIGHT_AND_MEDIUM_PRIMITIVES_WGSL}
${CWBVH8_THREE_STATE_WGSL}

@group(0) @binding(0) var<storage, read> world_materials: array<WorldMaterialRecord>;
@group(0) @binding(1) var<storage, read> world_lights: array<WorldLightRecord>;
@group(0) @binding(2) var<storage, read_write> out_vec4: array<vec4f>;

@compute @workgroup_size(1)
fn main() {
  let n_ref = normalize(vec3f(-0.37, 0.42, -0.828));
  let enc = encode_oct16_normal(n_ref);
  let q = round(clamp(enc, vec2f(0.0), vec2f(1.0)) * 65535.0) / 65535.0;
  let dec = decode_oct16_normal(q);
  out_vec4[0] = vec4f(dec, clamp(dot(n_ref, dec), -1.0, 1.0));

  let wo = vec3f(0.0, 1.0, 0.0);
  let wi = vec3f(0.0, 1.0, 0.0);
  let si_diel = reconstruct_surface_interaction(
    vec3f(0.0), vec3f(0.0, 1.0, 0.0), vec3f(0.0, 1.0, 0.0),
    vec2f(0.0), vec2f(0.0), wo, world_materials[1], 13u, 103u
  );
  let si_metal = reconstruct_surface_interaction(
    vec3f(0.0), vec3f(0.0, 1.0, 0.0), vec3f(0.0, 1.0, 0.0),
    vec2f(0.0), vec2f(0.0), wo, world_materials[2], 14u, 104u
  );
  let eval_diel = evaluate_openpbr_bsdf(si_diel, wo, wi);
  let eval_metal = evaluate_openpbr_bsdf(si_metal, wo, wi);
  let f0_diel = openpbr_dielectric_f0(si_diel.ior, si_diel.specular_weight, si_diel.specular_color);
  out_vec4[1] = vec4f(eval_diel.diffuse.r, eval_diel.specular.r, f0_diel.r, eval_metal.diffuse.r);
  out_vec4[2] = vec4f(eval_metal.specular, project_diffuse_albedo(si_metal).r);

  let si_matte = reconstruct_surface_interaction(
    vec3f(0.0), vec3f(0.0, 1.0, 0.0), vec3f(0.0, 1.0, 0.0),
    vec2f(0.0), vec2f(0.0), wo, world_materials[0], 10u, 100u
  );
  let s_dir = sample_world_light(si_matte, world_lights[0], vec2f(0.5, 0.5));
  let s_pt = sample_world_light(si_matte, world_lights[1], vec2f(0.5, 0.5));
  let s_rect = sample_world_light(si_matte, world_lights[2], vec2f(0.5, 0.5));
  let d_dir = evaluate_direct_light(si_matte, wo, s_dir, vec3f(1.0));
  let d_pt = evaluate_direct_light(si_matte, wo, s_pt, vec3f(1.0));
  let d_rect = evaluate_direct_light(si_matte, wo, s_rect, vec3f(1.0));
  out_vec4[3] = vec4f(d_dir.total.r, d_pt.total.r, d_rect.total.r, f32(s_dir.valid + s_pt.valid + s_rect.valid));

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
  out_vec4[5] = vec4f(
    f32(cwbvh8_status_to_transport(${GI_CWBVH8_SHADOW_CLEAR}u)),
    f32(cwbvh8_status_to_transport(${GI_CWBVH8_SHADOW_TRANSMISSIVE}u)),
    f32(cwbvh8_status_to_transport(${GI_CWBVH8_SHADOW_UNKNOWN}u)),
    med.optical_depth_avg
  );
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
        { binding: 0, resource: { buffer: tables.materialBuffer } },
        { binding: 1, resource: { buffer: tables.lightBuffer } },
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
    const refLen = Math.hypot(-0.37, 0.42, -0.828);
    const refN = [-0.37 / refLen, 0.42 / refLen, -0.828 / refLen];
    const chord = Math.hypot(evalVals[0] - refN[0], evalVals[1] - refN[1], evalVals[2] - refN[2]);
    const octAngleDeg = (2 * Math.asin(Math.min(1, chord * 0.5)) * 180) / Math.PI;
    check(octAngleDeg < 0.01, `oct16 rg16unorm error too large: ${octAngleDeg} deg`);

    approx(evalVals[6], 1 / 9, 1e-4, "OpenPBR dielectric F0(ior=2.0)");
    check(evalVals[4] > 0 && evalVals[5] > 0, "OpenPBR dielectric must have positive diffuse and specular");
    approx(evalVals[7], 0.0, 1e-7, "OpenPBR pure metal diffuse must be exact 0");
    approx(evalVals[11], 0.0, 1e-7, "OpenPBR pure metal projected diffuse albedo must be exact 0");
    check(evalVals[8] > 0.5 && evalVals[9] > 0.3, "OpenPBR gold metal specular must be positive & tinted");

    approx(evalVals[15], 3.0, 1e-5, "All 3 light types must be valid");
    check(evalVals[12] > 0 && evalVals[13] > 0 && evalVals[14] > 0, "All 3 direct light evaluations must be positive");

    approx(evalVals[16], Math.exp(-0.5), 1e-4, "Medium transmittance.r");
    approx(evalVals[17], Math.exp(-0.4), 1e-4, "Medium transmittance.g");
    approx(evalVals[18], Math.exp(-0.3), 1e-4, "Medium transmittance.b");
    approx(evalVals[19], TRANSPORT_STATUS.Transparent, 1e-5, "Medium status must be TRANSPARENT");
    approx(evalVals[20], TRANSPORT_STATUS.Resolved, 1e-5, "WGSL CWBVH8 CLEAR -> Resolved");
    approx(evalVals[21], TRANSPORT_STATUS.Transparent, 1e-5, "WGSL CWBVH8 TRANSMISSIVE -> Transparent");
    approx(evalVals[22], TRANSPORT_STATUS.Unresolved, 1e-5, "WGSL CWBVH8 UNKNOWN -> Unresolved");

    const validationErr = await device.popErrorScope();
    const internalErr = await device.popErrorScope();
    check(validationErr === null, `WebGPU validation error: ${validationErr?.message}`);
    check(internalErr === null, `WebGPU internal error: ${internalErr?.message}`);

    const workspaceAllocatedBytes = wsEv.allocatedBytes;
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
        vgRequiredStorageBuffersPerStage: VIRTUAL_GEOMETRY_PRODUCT_REQUIRED_STORAGE_BUFFERS_PER_SHADER_STAGE,
        worldStorageBuffers: 4,
        cwbvh8StorageBuffers: REAL_CWBVH8_CORE8_WORLD_STORAGE_BUFFERS,
        deformationStorageBuffers: 6,
        sharedWorkspaceStorageBuffers: 4
      },
      memory: {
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
        oct16AngleErrorDeg: octAngleDeg,
        openPbrDielectricF0: evalVals[6],
        openPbrMetalDiffuse: evalVals[7],
        directLightsR: [evalVals[12], evalVals[13], evalVals[14]],
        mediumTransmittance: [evalVals[16], evalVals[17], evalVals[18]],
        cwbvh8ThreeStateWgsl: [evalVals[20], evalVals[21], evalVals[22]]
      }
    };
  } finally {
    deformPass?.destroy();
    workspace?.destroy();
    world?.destroy();
    for (const buf of extraBuffers) {
      buf.destroy();
    }
  }
}
