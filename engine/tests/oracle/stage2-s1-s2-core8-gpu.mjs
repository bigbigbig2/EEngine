import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import { VIRTUAL_GEOMETRY_PRODUCT_REQUIRED_STORAGE_BUFFERS_PER_SHADER_STAGE } from "../../.test-dist/gpu/VirtualGeometryResidency.js";
import {
  beginProductionPipelineAuditFrame,
  endProductionPipelineAuditFrame,
  resetRuntimePipelineAudit,
  snapshotRuntimePipelineAudit
} from "../../.test-dist/gpu/RuntimePipelineAudit.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Texture, TextureImage } from "../../.test-dist/texture/Texture.js";
import { DEFERRED_OCT_CODEC_WGSL } from "../../.test-dist/shaders/deferred_surface_read.js";
import { negotiateShadowCapabilities } from "../../.test-dist/render/shadows/ShadowCapabilities.js";
import {
  CORE8_MAX_STORAGE_BUFFERS_PER_STAGE,
  TRANSPORT_STATUS
} from "../../.test-dist/world/Core8WorldAbi.js";
import { SharedTraversalWorkspace } from "../../.test-dist/world/SharedTraversalWorkspace.js";
import {
  DEFORM_BOUNDS_STRIDE_BYTES,
  DEFORM_OUT_VERTEX_STRIDE_BYTES,
  DEFORM_SKIN_STRIDE_BYTES,
  DeformationComputePass,
  orderedU32ToFloat
} from "../../.test-dist/world/DeformationComputePass.js";
import { DeformedGeometryPass } from "../../.test-dist/world/DeformedGeometryPass.js";
import { assertFragmentShaderEarlyZCompliant } from "../../.test-dist/primitives/PrimaryVisibilityAndFeedback.js";
import {
  CWBVH8_THREE_STATE_WGSL,
  REAL_CWBVH8_CORE8_WORLD_STORAGE_BUFFERS,
  mapCwbvhShadowStatusToTransport
} from "../../.test-dist/primitives/SpatialQueryPrimitives.js";
import {
  OPENPBR_CLOSURE_PRIMITIVES_WGSL,
  OPENPBR_GGX_PRIMITIVES_WGSL,
  SURFACE_OCT16_CODEC_WGSL
} from "../../.test-dist/primitives/SurfaceInteraction.js";
import {
  LIGHT_ATTENUATION_PRIMITIVES_WGSL,
  MEDIUM_INTEGRAL_PRIMITIVES_WGSL
} from "../../.test-dist/primitives/LightAndMediumPrimitives.js";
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

export async function runStage2S1S2Core8Gpu(device) {
  const accounting = new ResourceAccounting();
  const extraBuffers = [];
  const extraTextures = [];
  const trackBuf = (buf) => {
    extraBuffers.push(buf);
    return buf;
  };
  const trackTex = (tex) => {
    extraTextures.push(tex);
    return tex;
  };

  let workspace = null;
  let deformPass = null;
  let deformGeoPass = null;

  resetRuntimePipelineAudit(device);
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

    // ── 1. SharedTraversalWorkspace Serial Reuse (Main + 4 Sun CSM = 5 views) ─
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

    // ── 2. DeformationComputePass + DeformedGeometryPass (Primary MRT + Vel + Shadow) ─
    deformPass = new DeformationComputePass(device, accounting);
    deformGeoPass = new DeformedGeometryPass(device, accounting);
    await deformPass.prepare();

    const vertCount = 4;
    // Canonical 64 B/vtx (16 floats): [pos.xyz, windWeight, normal.xyz, 0, tangent.xyz, sign, uv0.xy, 0, 0]
    const baseVertData = new Float32Array([
      -1.0, 0.0, 0.0, 0.00,  0.0, 1.0, 0.0, 0.0,  1.0, 0.0, 0.0, 1.0,  0.0, 0.0, 0.0, 0.0,
       1.0, 0.0, 0.0, 0.50,  0.0, 1.0, 0.0, 0.0,  1.0, 0.0, 0.0, 1.0,  1.0, 0.0, 0.0, 0.0,
       0.0, 2.0, 0.0, 1.00,  0.0, 1.0, 0.0, 0.0,  1.0, 0.0, 0.0, 1.0,  0.5, 1.0, 0.0, 0.0,
       0.0,-1.0, 0.5, 0.25,  0.0, 1.0, 0.0, 0.0,  1.0, 0.0, 0.0, 1.0,  0.5, 0.0, 0.0, 0.0
    ]);
    const texMat = new StandardMaterial();
    texMat.texture_albedo = Texture.from(
      TextureImage.fromSampler2D({
        width: 2,
        height: 2,
        itemSize: 4,
        data: new Uint8Array([
          255, 40, 40, 255,   40, 255, 40, 255,
          40, 40, 255, 255,  255, 255, 40, 255
        ])
      })
    );
    await deformGeoPass.prepareMaterials([texMat]);
    const skinBufData = new ArrayBuffer(vertCount * DEFORM_SKIN_STRIDE_BYTES);
    const skinView = new DataView(skinBufData);
    for (let i = 0; i < vertCount; i++) {
      const off = i * DEFORM_SKIN_STRIDE_BYTES;
      skinView.setUint32(off + 0, 0, true);
      skinView.setFloat32(off + 16, 1.0, true);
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
    const idxData = new Uint32Array([0, 1, 2]);

    const baseVertBuf = trackBuf(
      device.createBuffer({
        label: "stage2-oracle/deform-base",
        size: baseVertData.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      })
    );
    const skinBuf = trackBuf(
      device.createBuffer({
        label: "stage2-oracle/deform-skin",
        size: skinBufData.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      })
    );
    const boneBuf = trackBuf(
      device.createBuffer({
        label: "stage2-oracle/deform-bones",
        size: boneData.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      })
    );
    const morphBuf = trackBuf(
      device.createBuffer({
        label: "stage2-oracle/deform-morph",
        size: morphData.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      })
    );
    const idxBuf = trackBuf(
      device.createBuffer({
        label: "stage2-oracle/deform-indices",
        size: 16,
        usage: GPUBufferUsage.INDEX | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      })
    );
    device.queue.writeBuffer(baseVertBuf, 0, baseVertData);
    device.queue.writeBuffer(skinBuf, 0, skinBufData);
    device.queue.writeBuffer(boneBuf, 0, boneData);
    device.queue.writeBuffer(morphBuf, 0, morphData);
    device.queue.writeBuffer(idxBuf, 0, idxData);

    const encDef1 = device.createCommandEncoder({ label: "stage2-oracle/deform-f1" });
    const prod1 = deformPass.encodeBatch(
      encDef1,
      [
        {
          id: 1,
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
          enableWind: true,
          indexOffset: 0,
          indexCount: 3,
          baseColor: [0.8, 0.2, 0.2],
          metallic: 0.0,
          roughness: 0.4,
          ior: 1.5,
          ao: 1.0,
          castsShadow: true,
          doubleSided: true
        }
      ],
      idxBuf
    );
    device.queue.submit([encDef1.finish()]);
    check(prod1 !== null && prod1.previousValid === false && prod1.frameRevision === 1, "Deformation Frame 1 mismatch");

    beginProductionPipelineAuditFrame(device, 2);
    const encDef2 = device.createCommandEncoder({ label: "stage2-oracle/deform-f2" });
    const prod2 = deformPass.encodeBatch(
      encDef2,
      [
        {
          id: 1,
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
          enableWind: true,
          indexOffset: 0,
          indexCount: 3,
          material: texMat,
          baseColor: [1.0, 1.0, 1.0],
          metallic: 0.0,
          roughness: 0.4,
          ior: 1.5,
          ao: 1.0,
          castsShadow: true,
          doubleSided: true
        }
      ],
      idxBuf
    );
    // Execute DeformedGeometryPass Primary MRT + Motion Vectors + Shadow Depth on live GPU!
    const rt0 = trackTex(device.createTexture({ size: [32, 32], format: "rgba8unorm", usage: GPUTextureUsage.RENDER_ATTACHMENT }));
    const rt1 = trackTex(device.createTexture({ size: [32, 32], format: "rgba8unorm", usage: GPUTextureUsage.RENDER_ATTACHMENT }));
    const rt2 = trackTex(device.createTexture({ size: [32, 32], format: "rg32uint", usage: GPUTextureUsage.RENDER_ATTACHMENT }));
    const idTex = trackTex(device.createTexture({ size: [32, 32], format: "r32uint", usage: GPUTextureUsage.RENDER_ATTACHMENT }));
    const velTex = trackTex(device.createTexture({ size: [32, 32], format: "rg32uint", usage: GPUTextureUsage.RENDER_ATTACHMENT }));
    const depthTex = trackTex(device.createTexture({ size: [32, 32], format: "depth32float", usage: GPUTextureUsage.RENDER_ATTACHMENT }));
    const shadowTex = trackTex(device.createTexture({ size: [64, 64], format: "depth32float", usage: GPUTextureUsage.RENDER_ATTACHMENT }));
    const idMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    deformGeoPass.encodePrimaryMrt(encDef2, {
      deformed: prod2,
      viewProjection: idMat,
      previousViewProjection: idMat,
      previousView: idMat,
      frameIndex: 2,
      hasPreviousCamera: true,
      width: 32,
      height: 32,
      depthView: depthTex.createView(),
      rt0View: rt0.createView(),
      rt1View: rt1.createView(),
      rt2View: rt2.createView(),
      identityView: idTex.createView(),
      dynamicVelocityView: velTex.createView()
    });
    deformGeoPass.encodeShadowDepth(encDef2, prod2, shadowTex.createView(), [
      { rect: { ox: 0, oy: 0, size: 64 }, viewProj: idMat, viewProjOffset: 0 }
    ]);
    endProductionPipelineAuditFrame(device, true);
    device.queue.submit([encDef2.finish()]);
    check(prod2.previousValid === true && prod2.frameRevision === 2, "Deformation Frame 2 revision mismatch");
    check(prod2.currentVerticesBuffer !== prod2.previousVerticesBuffer, "Deformation ping-pong must swap vertex buffers");

    const curVerts = await readBufferTyped(
      device,
      prod2.currentVerticesBuffer,
      vertCount * DEFORM_OUT_VERTEX_STRIDE_BYTES,
      Float32Array
    );
    const prevVerts = await readBufferTyped(
      device,
      prod2.previousVerticesBuffer,
      vertCount * DEFORM_OUT_VERTEX_STRIDE_BYTES,
      Float32Array
    );
    const boundsWords = await readBufferTyped(device, prod2.boundsMetaBuffer, DEFORM_BOUNDS_STRIDE_BYTES, Uint32Array);

    const cpuDeform = (idx, timeSec) => {
      const bx = baseVertData[idx * 16 + 0];
      const by = baseVertData[idx * 16 + 1] + 0.8 * 0.5;
      const bz = baseVertData[idx * 16 + 2];
      const windW = baseVertData[idx * 16 + 3];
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
      approx(curVerts[i * 12 + 0], c2[0], 1e-4, `deform f2 v${i}.x`);
      approx(curVerts[i * 12 + 1], c2[1], 1e-4, `deform f2 v${i}.y`);
      approx(curVerts[i * 12 + 2], c2[2], 1e-4, `deform f2 v${i}.z`);
      approx(curVerts[i * 12 + 3], baseVertData[i * 16 + 12], 1e-5, `deform f2 v${i}.u`);
      approx(curVerts[i * 12 + 7], baseVertData[i * 16 + 13], 1e-5, `deform f2 v${i}.v`);
      approx(prevVerts[i * 12 + 0], c1[0], 1e-4, `deform f1 v${i}.x`);
      approx(prevVerts[i * 12 + 1], c1[1], 1e-4, `deform f1 v${i}.y`);
      approx(prevVerts[i * 12 + 2], c1[2], 1e-4, `deform f1 v${i}.z`);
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

    // Verify dynamic RuntimePipelineAudit distinguishes preparedPipelineCount vs executedInLastFrameCount!
    const liveAudit = snapshotRuntimePipelineAudit(device);
    check(liveAudit.preparedPipelineCount >= 9, `expected >= 9 prepared pipelines, got ${liveAudit.preparedPipelineCount}`);
    check(
      liveAudit.executedInLastFrameCount === 4,
      `expected exactly 4 executed pipelines in frame 2 (DeformCompute + PrimaryMRT none + MotionVectors none + ShadowDepth none), got ${liveAudit.executedInLastFrameCount}`
    );
    check(
      liveAudit.executedInLastFrameCount < liveAudit.preparedPipelineCount,
      "executedInLastFrameCount must strictly separate executed variants from idle prepared variants"
    );
    check(liveAudit.core8Compliant === true, "live RuntimePipelineAudit must be Core-8 compliant");
    check(liveAudit.fragmentUavFree === true, "live RuntimePipelineAudit must be fragment UAV free");
    check(liveAudit.hardwareEarlyZPreserved === true, "live RuntimePipelineAudit must preserve Hardware Early-Z");
    check(liveAudit.maxObservedStorageBuffersPerStage === 6, `expected max observed storage=6, got ${liveAudit.maxObservedStorageBuffersPerStage}`);

    // ── 3. Production Primitives GPU Verification (oct16, OpenPBR, CWBVH-8 exit & slab T, Medium) ─
    assertFragmentShaderEarlyZCompliant("production-vis", "@fragment fn fs() -> @location(0) vec2u { return vec2u(0u); }");
    check(REAL_CWBVH8_CORE8_WORLD_STORAGE_BUFFERS === 4, "CWBVH-8 Core-8 world bindings must stay at 4 storage buffers");
    check(mapCwbvhShadowStatusToTransport(GI_CWBVH8_SHADOW_CLEAR) === TRANSPORT_STATUS.Resolved, "CLEAR -> Resolved");
    check(mapCwbvhShadowStatusToTransport(GI_CWBVH8_SHADOW_OCCLUDED) === TRANSPORT_STATUS.Resolved, "OCCLUDED -> Resolved");
    check(mapCwbvhShadowStatusToTransport(GI_CWBVH8_SHADOW_TRANSMISSIVE) === TRANSPORT_STATUS.Transparent, "TRANSMISSIVE -> Transparent");
    check(mapCwbvhShadowStatusToTransport(GI_CWBVH8_SHADOW_UNKNOWN) === TRANSPORT_STATUS.Unresolved, "UNKNOWN must NEVER be sky");
    check(mapCwbvhShadowStatusToTransport(GI_CWBVH8_SHADOW_ALPHA_FALLBACK) === TRANSPORT_STATUS.Unresolved, "ALPHA_FALLBACK must NEVER be sky");

    const evalWgsl = /* wgsl */ `
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
${DEFERRED_OCT_CODEC_WGSL}
${CWBVH8_THREE_STATE_WGSL}
${OPENPBR_GGX_PRIMITIVES_WGSL}
${LIGHT_ATTENUATION_PRIMITIVES_WGSL}
${MEDIUM_INTEGRAL_PRIMITIVES_WGSL}

@group(0) @binding(0) var<storage, read_write> out_vec4: array<vec4f>;

@compute @workgroup_size(1)
fn main() {
  let n_ref = normalize(vec3f(-0.37, 0.42, -0.828));
  let enc_snorm = encode_oct16_snorm(n_ref);
  let packed = pack2x16snorm(enc_snorm);
  let dec = decode_oct16_snorm(unpack2x16snorm(packed));
  out_vec4[0] = vec4f(dec, clamp(dot(n_ref, dec), -1.0, 1.0));

  let f0_ior2 = openpbr_dielectric_f0(2.0, 1.0, vec3f(1.0)).r;
  let slab_t = cwbvh8_transparent_slab_transmittance(vec3f(0.5, 0.25, 0.0), 1.5, 0.2, 1.0, 1.0);
  let slab_grazing = cwbvh8_transparent_slab_transmittance(vec3f(0.5, 0.25, 0.0), 1.5, 0.2, 1.0, 0.25);
  let t_exit = cwbvh8_ray_aabb_exit_distance(vec3f(0.0), vec3f(1.0, 0.0, 0.0), vec3f(-10.0), vec3f(25.0));
  out_vec4[1] = vec4f(f0_ior2, slab_t.r, slab_t.b, t_exit);

  let seg = compose_medium_segments(vec3f(0.1, 0.2, 0.3), vec3f(0.5), vec3f(0.4, 0.6, 0.8), vec3f(0.8));
  let path_len = medium_exponential_layer_integral(0.0, 0.0, 0.0, 10.0, 0.0, 0.1);
  out_vec4[2] = vec4f(seg.inscattering, seg.transmittance.x);

  let r_enc = deferred_encode_base_roughness(0.16, 1.0);
  let r_dec = deferred_decode_base_roughness(r_enc);
  out_vec4[3] = vec4f(
    f32(cwbvh8_status_to_transport(${GI_CWBVH8_SHADOW_CLEAR}u)),
    r_dec,
    slab_grazing.b,
    path_len
  );
}
`;
    const evalOutBuf = trackBuf(
      device.createBuffer({
        label: "stage2-oracle/eval-out",
        size: 4 * 16,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      })
    );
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
      entries: [{ binding: 0, resource: { buffer: evalOutBuf } }]
    });
    const evalEnc = device.createCommandEncoder({ label: "stage2-oracle/eval" });
    const evalPass = evalEnc.beginComputePass();
    evalPass.setPipeline(evalPipe);
    evalPass.setBindGroup(0, evalBg);
    evalPass.dispatchWorkgroups(1);
    evalPass.end();
    device.queue.submit([evalEnc.finish()]);

    const evalVals = await readBufferTyped(device, evalOutBuf, 4 * 16, Float32Array);
    const refLen = Math.hypot(-0.37, 0.42, -0.828);
    const refN = [-0.37 / refLen, 0.42 / refLen, -0.828 / refLen];
    const chord = Math.hypot(evalVals[0] - refN[0], evalVals[1] - refN[1], evalVals[2] - refN[2]);
    const octAngleDeg = (2 * Math.asin(Math.min(1, chord * 0.5)) * 180) / Math.PI;
    check(octAngleDeg < 0.01, `oct16 snorm error too large: ${octAngleDeg} deg`);

    approx(evalVals[4], 1 / 9, 1e-4, "OpenPBR dielectric F0(ior=2.0)");
    approx(evalVals[5], 0.96 * 0.96 * Math.exp(-0.1), 1e-3, "Transparent slab physical Beer-Lambert + Fresnel T.r");
    approx(evalVals[6], 0.96 * 0.96, 1e-3, "Transparent slab physical Fresnel T.b");
    approx(evalVals[7], 25.0, 1e-4, "TLAS root AABB exit distance");
    approx(evalVals[8], 0.1 + 0.5 * 0.4, 1e-4, "compose_medium_segments inscattering.r");
    approx(evalVals[11], 0.4, 1e-4, "compose_medium_segments transmittance");
    approx(evalVals[12], TRANSPORT_STATUS.Resolved, 1e-5, "WGSL CWBVH8 CLEAR -> Resolved");
    approx(evalVals[13], 0.16, 1e-4, "deferred_decode_base_roughness(deferred_encode_base_roughness(0.16))");
    check(
      evalVals[14] < evalVals[6] - 0.1,
      `grazing cos_theta=0.25 Fresnel slab transmittance (${evalVals[14]}) must be strictly lower than normal incidence (${evalVals[6]})`
    );
    approx(evalVals[15], 10.0, 1e-4, "medium_exponential_layer_integral horizontal ray");

    const validationErr = await device.popErrorScope();
    const internalErr = await device.popErrorScope();
    check(validationErr === null, `WebGPU validation error: ${validationErr?.message}`);
    check(internalErr === null, `WebGPU internal error: ${internalErr?.message}`);

    const workspaceAllocatedBytes = wsEv.allocatedBytes;
    deformPass.destroy();
    deformPass = null;
    deformGeoPass.destroy();
    deformGeoPass = null;
    workspace.destroy();
    workspace = null;

    const postDestroyLiveBytes = accounting.liveBytes;
    const postDestroyTotalBytes = accounting.totalBytes;
    check(
      postDestroyLiveBytes === 0 && postDestroyTotalBytes === 0,
      `ResourceAccounting leaked live=${postDestroyLiveBytes}, total=${postDestroyTotalBytes} bytes after destroy`
    );

    return {
      ok: true,
      runtimeAudit: liveAudit,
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
        openPbrDielectricF0: evalVals[4],
        transparentSlabTransmittanceRB: [evalVals[5], evalVals[6]],
        tlasExitDistance: evalVals[7],
        mediumSegmentRAndT: [evalVals[8], evalVals[11]],
        cwbvh8ThreeStateWgsl: [evalVals[12], evalVals[13], evalVals[14]]
      }
    };
  } finally {
    deformPass?.destroy();
    deformGeoPass?.destroy();
    workspace?.destroy();
    for (const buf of extraBuffers) {
      buf.destroy();
    }
    for (const tex of extraTextures) {
      tex.destroy();
    }
  }
}
