/**
 * Unified GPU Dynamic Deformation Compute Pass (Stage 2 / S1+S2 — Geometry Contract).
 *
 * Unifies Linear Blend Skinning (4 bone influences), Morph Target blending (up to 8
 * active morph targets), and Wind displacement into ONE Core-8 compliant compute
 * pass (`6 <= 8` storage buffers), outputting WORLD-SPACE ping-pong current/previous
 * deformed vertex positions, normals, tangents & UVs plus per-instance atomic world
 * dirty AABBs into ONE consolidated overlay consumed directly by:
 *   1. `DeformedGeometryPass.encodePrimaryMrt` (Textured OpenPBR Primary MRT + Identity + Motion Vectors)
 *   2. `DeformedGeometryPass.encodeShadowDepth` (Unified Sun CSM & Local Shadow Atlas)
 *   3. `UnifiedTransportPass` (`DeformedTransportOverlay` live ray-triangle & AABB intersection)
 *
 * Zero cost when a scene has 0 deformed instances (0 buffers allocated, 0 passes).
 */

import { PreparedComputePipeline } from "../gpu/PreparedPipeline.js";
import type { ResourceAccounting } from "../gpu/ResourceAccounting.js";
import type { StandardMaterial } from "../material/StandardMaterial.js";
import {
  DEFORMED_OVERLAY_META_STRIDE_BYTES,
  DEFORMED_OVERLAY_META_STRIDE_U32,
  type DeformedTransportOverlay
} from "../render/transport/UnifiedTransportPass.js";
import { assertCore8StorageBudget } from "./Core8WorldAbi.js";

/**
 * 64 B/vtx (`4 x vec4f` = 16 `f32`):
 *   [0..3]  = `pos.xyz`, `windWeight`
 *   [4..7]  = `normal.xyz`, `0.0`
 *   [8..11] = `tangent.xyz`, `tangentSign` (`+1` or `-1`)
 *   [12..15]= `uv0.x`, `uv0.y`, `0.0`, `0.0`
 */
export const DEFORM_BASE_VERTEX_STRIDE_BYTES = 64;
export const DEFORM_SKIN_STRIDE_BYTES = 32; // joints u32x4 + weights f32x4
/**
 * 48 B/vtx (`3 x vec4f` = 12 `f32`):
 *   [0..3]  = `world_pos.xyz`, `uv0.x`
 *   [4..7]  = `world_normal.xyz`, `uv0.y`
 *   [8..11] = `world_tangent.xyz`, `tangentSign`
 */
export const DEFORM_OUT_VERTEX_STRIDE_BYTES = 48;
export const DEFORM_BOUNDS_STRIDE_BYTES = DEFORMED_OVERLAY_META_STRIDE_BYTES; // 48 B = 12 u32

export const DEFORMATION_PARAMS_BYTES = 144;

const IDENTITY_MAT4 = new Float32Array([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1
]);

/**
 * Normalizes a caller-provided `baseVertices` float buffer to the canonical 64 B/vtx (16-float) ABI.
 * Passes through `vertexCount * 16` arrays zero-copy; upgrades legacy 32 B/vtx (`vertexCount * 8`:
 * `[pos.xyz, pad, normal.xyz, windWeight]`) with an orthogonal tangent and `(0, 0)` UV0.
 */
export function normalizeDeformBaseVertices64B(
  baseVertices: Float32Array,
  vertexCount: number
): Float32Array {
  const expected16 = vertexCount * 16;
  if (baseVertices.length >= expected16) {
    return baseVertices;
  }
  const out = new Float32Array(Math.max(16, expected16));
  const legacy8 = baseVertices.length >= vertexCount * 8;
  for (let v = 0; v < vertexCount; v++) {
    const dst = v * 16;
    if (legacy8) {
      const src = v * 8;
      const nx = baseVertices[src + 4] ?? 0;
      const ny = baseVertices[src + 5] ?? 1;
      const nz = baseVertices[src + 6] ?? 0;
      out[dst + 0] = baseVertices[src + 0] ?? 0;
      out[dst + 1] = baseVertices[src + 1] ?? 0;
      out[dst + 2] = baseVertices[src + 2] ?? 0;
      out[dst + 3] = baseVertices[src + 7] ?? 0;
      out[dst + 4] = nx;
      out[dst + 5] = ny;
      out[dst + 6] = nz;
      out[dst + 7] = 0;
      // Orthogonal fallback tangent
      const upX = Math.abs(ny) < 0.999 ? 0 : 1;
      const upY = Math.abs(ny) < 0.999 ? 1 : 0;
      let tx = upY * nz;
      let ty = -upX * nz;
      let tz = upX * ny - upY * nx;
      const tLen = Math.hypot(tx, ty, tz);
      if (tLen > 1e-6) {
        tx /= tLen;
        ty /= tLen;
        tz /= tLen;
      } else {
        tx = 1;
        ty = 0;
        tz = 0;
      }
      out[dst + 8] = tx;
      out[dst + 9] = ty;
      out[dst + 10] = tz;
      out[dst + 11] = 1;
    } else {
      out[dst + 5] = 1;
      out[dst + 8] = 1;
      out[dst + 11] = 1;
    }
  }
  return out;
}

export interface DeformationDispatchInput {
  readonly vertexCount: number;
  readonly baseVertices: GPUBuffer;
  readonly skinData: GPUBuffer;
  readonly boneMatrices: GPUBuffer;
  readonly morphDeltas: GPUBuffer;
  readonly morphWeights: ArrayLike<number>; // up to 8 active weights
  readonly worldMatrix?: ArrayLike<number>; // column-major mat4x4f applied after skin/morph
  readonly windDirectionAndStrength: readonly [number, number, number, number];
  readonly timeSeconds: number;
  readonly enableSkinning: boolean;
  readonly enableMorph: boolean;
  readonly enableWind: boolean;
}

export interface DeformationBatchItem extends DeformationDispatchInput {
  readonly id: number;
  readonly indexOffset: number;
  readonly indexCount: number;
  readonly material?: StandardMaterial;
  readonly baseColor: readonly [number, number, number];
  readonly alpha?: number;
  readonly metallic: number;
  readonly roughness: number;
  readonly ior: number;
  readonly ao: number;
  readonly emissive?: readonly [number, number, number];
  readonly alphaTested?: boolean;
  readonly alphaCutoff?: number;
  readonly castsShadow: boolean;
  readonly doubleSided: boolean;
}

export interface DeformedInstanceDraw {
  readonly id: number;
  readonly vertexOffset: number;
  readonly vertexCount: number;
  readonly indexOffset: number;
  readonly indexCount: number;
  readonly material?: StandardMaterial;
  readonly baseColor: readonly [number, number, number];
  readonly alpha: number;
  readonly metallic: number;
  readonly roughness: number;
  readonly ior: number;
  readonly ao: number;
  readonly emissive: readonly [number, number, number];
  readonly alphaTested: boolean;
  readonly alphaCutoff: number;
  readonly castsShadow: boolean;
  readonly doubleSided: boolean;
}

export interface DeformedGeometryProduct {
  readonly currentVertices: GPUBuffer;
  readonly previousVertices: GPUBuffer;
  readonly dirtyBoundsBuffer: GPUBuffer;
  readonly vertexCount: number;
  readonly frameRevision: number;
  readonly previousValid: boolean;
}

export interface DeformedFrameProduct {
  readonly count: number;
  readonly totalVertices: number;
  readonly currentVerticesBuffer: GPUBuffer;
  readonly previousVerticesBuffer: GPUBuffer;
  readonly indicesBuffer: GPUBuffer;
  readonly boundsMetaBuffer: GPUBuffer;
  readonly previousValid: boolean;
  readonly frameRevision: number;
  readonly hasEmissiveDraws: boolean;
  readonly draws: readonly DeformedInstanceDraw[];
  readonly overlay: DeformedTransportOverlay;
}

const DEFORMATION_COMPUTE_WGSL = /* wgsl */ `
struct DeformParams {
  world_matrix: mat4x4f,
  vertex_count: u32,
  morph_count: u32,
  flags: u32,
  time_sec: f32,
  wind_dir_strength: vec4f,
  morph_weights_0: vec4f,
  morph_weights_1: vec4f,
  offsets_meta: vec4u, // x=outVertexOffset, y=boundsInstIndex, z=legacy32BBaseStride, w=0
}

struct SkinInfluence {
  joints: vec4u,
  weights: vec4f,
}

// Core-8 compliant: 1 uniform + 6 storage buffers (<= 8 storage buffer hard limit).
@group(0) @binding(0) var<uniform> params: DeformParams;
@group(0) @binding(1) var<storage, read> base_vertices_vec4: array<vec4f>;
@group(0) @binding(2) var<storage, read> skin_influences: array<SkinInfluence>;
@group(0) @binding(3) var<storage, read> bone_matrices: array<mat4x4f>;
@group(0) @binding(4) var<storage, read> morph_deltas: array<vec4f>;
@group(0) @binding(5) var<storage, read_write> out_vertices_vec4: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> out_bounds_meta: array<atomic<u32>>;

fn float_to_ordered_u32(v: f32) -> u32 {
  let bits = bitcast<u32>(v);
  let mask = select(0x80000000u, 0xffffffffu, (bits & 0x80000000u) != 0u);
  return bits ^ mask;
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let vid = gid.x;
  if (vid >= params.vertex_count) {
    return;
  }

  var pos: vec3f;
  var wind_weight: f32;
  var nrm: vec3f;
  var tan_xyz: vec3f;
  var tan_sign: f32;
  var uv0: vec2f;

  if (params.offsets_meta.z != 0u) {
    // Legacy 32 B/vtx (2 x vec4f): [pos.xyz, pad], [normal.xyz, windWeight]
    let b0 = base_vertices_vec4[vid * 2u + 0u];
    let b1 = base_vertices_vec4[vid * 2u + 1u];
    pos = b0.xyz;
    nrm = b1.xyz;
    wind_weight = b1.w;
    let up = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), abs(nrm.y) < 0.999);
    let t_raw = cross(up, nrm);
    let t_len = length(t_raw);
    tan_xyz = select(vec3f(1.0, 0.0, 0.0), t_raw / t_len, t_len > 1.0e-6);
    tan_sign = 1.0;
    uv0 = vec2f(0.0, 0.0);
  } else {
    // Canonical 64 B/vtx (4 x vec4f): [pos.xyz, wind], [normal.xyz, 0], [tangent.xyz, sign], [uv0.xy, 0, 0]
    let base_idx = vid * 4u;
    let b0 = base_vertices_vec4[base_idx + 0u];
    let b1 = base_vertices_vec4[base_idx + 1u];
    let b2 = base_vertices_vec4[base_idx + 2u];
    let b3 = base_vertices_vec4[base_idx + 3u];
    pos = b0.xyz;
    wind_weight = b0.w;
    nrm = b1.xyz;
    tan_xyz = b2.xyz;
    tan_sign = select(-1.0, 1.0, b2.w >= 0.0);
    uv0 = b3.xy;
  }

  // 1. Morph targets (up to 8 active targets packed per target block).
  if ((params.flags & 2u) != 0u && params.morph_count > 0u) {
    let mc = min(params.morph_count, 8u);
    for (var m = 0u; m < mc; m = m + 1u) {
      var w = 0.0;
      if (m < 4u) {
        w = params.morph_weights_0[m];
      } else {
        w = params.morph_weights_1[m - 4u];
      }
      if (abs(w) > 1.0e-6) {
        let delta = morph_deltas[m * params.vertex_count + vid];
        pos = pos + delta.xyz * w;
      }
    }
  }

  // 2. Linear Blend Skinning (4 bone influences).
  if ((params.flags & 1u) != 0u) {
    let sk = skin_influences[vid];
    let b0 = bone_matrices[sk.joints.x];
    let b1 = bone_matrices[sk.joints.y];
    let b2 = bone_matrices[sk.joints.z];
    let b3 = bone_matrices[sk.joints.w];
    let skin_mat =
      b0 * sk.weights.x +
      b1 * sk.weights.y +
      b2 * sk.weights.z +
      b3 * sk.weights.w;
    pos = (skin_mat * vec4f(pos, 1.0)).xyz;
    let sn = (skin_mat * vec4f(nrm, 0.0)).xyz;
    let sn_len = length(sn);
    if (sn_len > 1.0e-6) {
      nrm = sn / sn_len;
    }
    let st = (skin_mat * vec4f(tan_xyz, 0.0)).xyz;
    let st_len = length(st);
    if (st_len > 1.0e-6) {
      tan_xyz = st / st_len;
    }
  }

  // 3. Deterministic Wind displacement.
  if ((params.flags & 4u) != 0u) {
    let phase = params.time_sec * 2.3 + dot(pos, vec3f(0.7, 0.3, 0.5));
    let sway = sin(phase) * params.wind_dir_strength.w * wind_weight;
    pos = pos + params.wind_dir_strength.xyz * sway;
  }

  // 4. Transform to world space so Primary MRT, Motion Vectors, Shadow Atlas & Spatial Queries share exact world coords.
  let world_pos = (params.world_matrix * vec4f(pos, 1.0)).xyz;
  let world_nrm_raw = (params.world_matrix * vec4f(nrm, 0.0)).xyz;
  let wn_len = length(world_nrm_raw);
  let world_nrm = select(vec3f(0.0, 1.0, 0.0), world_nrm_raw / wn_len, wn_len > 1.0e-6);

  let world_tan_raw = (params.world_matrix * vec4f(tan_xyz, 0.0)).xyz;
  let wt_len = length(world_tan_raw);
  let world_tan = select(vec3f(1.0, 0.0, 0.0), world_tan_raw / wt_len, wt_len > 1.0e-6);

  let out_base = (params.offsets_meta.x + vid) * 3u;
  out_vertices_vec4[out_base + 0u] = vec4f(world_pos, uv0.x);
  out_vertices_vec4[out_base + 1u] = vec4f(world_nrm, uv0.y);
  out_vertices_vec4[out_base + 2u] = vec4f(world_tan, tan_sign);

  let base = params.offsets_meta.y * ${DEFORMED_OVERLAY_META_STRIDE_U32}u;
  atomicMin(&out_bounds_meta[base + 0u], float_to_ordered_u32(world_pos.x));
  atomicMin(&out_bounds_meta[base + 1u], float_to_ordered_u32(world_pos.y));
  atomicMin(&out_bounds_meta[base + 2u], float_to_ordered_u32(world_pos.z));
  atomicMax(&out_bounds_meta[base + 4u], float_to_ordered_u32(world_pos.x));
  atomicMax(&out_bounds_meta[base + 5u], float_to_ordered_u32(world_pos.y));
  atomicMax(&out_bounds_meta[base + 6u], float_to_ordered_u32(world_pos.z));
}
`;

export function orderedU32ToFloat(ordered: number): number {
  const mask = (ordered & 0x80000000) !== 0 ? 0x80000000 : 0xffffffff;
  const bits = (ordered ^ mask) >>> 0;
  const tmp = new ArrayBuffer(4);
  new DataView(tmp).setUint32(0, bits, true);
  return new DataView(tmp).getFloat32(0, true);
}

export class DeformationComputePass {
  private readonly device: GPUDevice;
  private readonly accounting?: ResourceAccounting;
  private readonly layout: GPUBindGroupLayout;
  private readonly pipeline: PreparedComputePipeline;
  private paramsBuffer: GPUBuffer;
  private readonly paramsStaging = new ArrayBuffer(DEFORMATION_PARAMS_BYTES);
  private maxDispatchesPerSubmit = 128;
  private nextDispatchSlot = 0;

  private vertexBuffers: [GPUBuffer, GPUBuffer] | null = null;
  private dirtyBoundsBuffer: GPUBuffer | null = null;
  private capacityVertices = 0;
  private capacityInstances = 0;
  private writeIndex: 0 | 1 = 0;
  private frameRevision = 0;
  private destroyed = false;

  constructor(device: GPUDevice, accounting?: ResourceAccounting) {
    this.device = device;
    this.accounting = accounting;
    assertCore8StorageBudget("DeformationComputePass", 6);

    const layoutEntries: GPUBindGroupLayoutEntry[] = [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: DEFORMATION_PARAMS_BYTES }
      },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
    ];
    this.layout = device.createBindGroupLayout({
      label: "DeformationComputePass/bgl",
      entries: layoutEntries
    });
    this.pipeline = new PreparedComputePipeline(
      device,
      {
        label: "DeformationComputePass/pipeline",
        layout: device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
        compute: {
          module: device.createShaderModule({
            label: "DeformationComputePass/wgsl",
            code: DEFORMATION_COMPUTE_WGSL
          }),
          entryPoint: "main"
        }
      },
      {
        layoutDescriptors: [{ entries: layoutEntries }]
      }
    );
    this.paramsBuffer = device.createBuffer({
      label: "DeformationComputePass/params-ring",
      size: this.maxDispatchesPerSubmit * 256,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.accounting?.trackBuffer(this.paramsBuffer, "DeformationComputePass", "resident");
  }

  get isReady(): boolean {
    return this.pipeline.isPrepared;
  }

  async prepare(): Promise<void> {
    await this.pipeline.prepare();
  }

  private ensureParamsSlots(neededSlots: number): void {
    if (neededSlots <= this.maxDispatchesPerSubmit) {
      return;
    }
    let nextCap = this.maxDispatchesPerSubmit;
    while (nextCap < neededSlots) {
      nextCap *= 2;
    }
    this.accounting?.destroyedPhysical(this.paramsBuffer);
    this.paramsBuffer.destroy();
    this.maxDispatchesPerSubmit = nextCap;
    this.nextDispatchSlot = 0;
    this.paramsBuffer = this.device.createBuffer({
      label: "DeformationComputePass/params-ring",
      size: this.maxDispatchesPerSubmit * 256,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.accounting?.trackBuffer(this.paramsBuffer, "DeformationComputePass", "resident");
  }

  private ensureCapacity(totalVertices: number, instanceCount: number): void {
    const needVerts = Math.max(256, totalVertices);
    const needInsts = Math.max(1, instanceCount);
    if (this.vertexBuffers === null || this.capacityVertices < needVerts) {
      if (this.vertexBuffers !== null) {
        for (const buf of this.vertexBuffers) {
          this.accounting?.destroyedPhysical(buf);
          buf.destroy();
        }
      }
      const bytes = needVerts * DEFORM_OUT_VERTEX_STRIDE_BYTES;
      const bufA = this.device.createBuffer({
        label: "DeformationComputePass/deformed-A",
        size: bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      });
      const bufB = this.device.createBuffer({
        label: "DeformationComputePass/deformed-B",
        size: bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      });
      this.accounting?.trackBuffer(bufA, "DeformationComputePass", "history");
      this.accounting?.trackBuffer(bufB, "DeformationComputePass", "history");
      this.vertexBuffers = [bufA, bufB];
      this.capacityVertices = needVerts;
      this.frameRevision = 0;
    }

    if (this.dirtyBoundsBuffer === null || this.capacityInstances < needInsts) {
      if (this.dirtyBoundsBuffer !== null) {
        this.accounting?.destroyedPhysical(this.dirtyBoundsBuffer);
        this.dirtyBoundsBuffer.destroy();
      }
      const boundsBytes = needInsts * DEFORM_BOUNDS_STRIDE_BYTES;
      this.dirtyBoundsBuffer = this.device.createBuffer({
        label: "DeformationComputePass/dirty-bounds-meta",
        size: boundsBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      });
      this.accounting?.trackBuffer(this.dirtyBoundsBuffer, "DeformationComputePass", "transient");
      this.capacityInstances = needInsts;
    }
  }

  private writeParams(
    input: DeformationDispatchInput,
    outVertexOffset: number,
    boundsInstIndex: number
  ): number {
    const flags =
      (input.enableSkinning ? 1 : 0) |
      (input.enableMorph ? 2 : 0) |
      (input.enableWind ? 4 : 0);
    const isLegacy32B = input.baseVertices.size < input.vertexCount * DEFORM_BASE_VERTEX_STRIDE_BYTES;
    const view = new DataView(this.paramsStaging);
    const m = input.worldMatrix ?? IDENTITY_MAT4;
    for (let i = 0; i < 16; i++) {
      view.setFloat32(i * 4, Number(m[i] ?? (i % 5 === 0 ? 1 : 0)), true);
    }
    view.setUint32(64, input.vertexCount >>> 0, true);
    view.setUint32(68, Math.min(8, input.morphWeights.length) >>> 0, true);
    view.setUint32(72, flags >>> 0, true);
    view.setFloat32(76, input.timeSeconds, true);
    view.setFloat32(80, input.windDirectionAndStrength[0], true);
    view.setFloat32(84, input.windDirectionAndStrength[1], true);
    view.setFloat32(88, input.windDirectionAndStrength[2], true);
    view.setFloat32(92, input.windDirectionAndStrength[3], true);
    for (let i = 0; i < 8; i++) {
      view.setFloat32(96 + i * 4, input.morphWeights[i] ?? 0, true);
    }
    view.setUint32(128, outVertexOffset >>> 0, true);
    view.setUint32(132, boundsInstIndex >>> 0, true);
    view.setUint32(136, isLegacy32B ? 1 : 0, true);
    view.setUint32(140, 0, true);

    const slot = this.nextDispatchSlot % this.maxDispatchesPerSubmit;
    this.nextDispatchSlot = (this.nextDispatchSlot + 1) % this.maxDispatchesPerSubmit;
    const dynamicOffset = slot * 256;
    this.device.queue.writeBuffer(this.paramsBuffer, dynamicOffset, this.paramsStaging);
    return dynamicOffset;
  }

  /** Single-mesh encode helper (keeps isolated deformation checks & batching unified on the exact same kernel). */
  encode(encoder: GPUCommandEncoder, input: DeformationDispatchInput): DeformedGeometryProduct {
    if (this.destroyed) {
      throw new Error("DeformationComputePass has been destroyed");
    }
    if (input.vertexCount <= 0) {
      throw new RangeError("DeformationComputePass requires vertexCount > 0");
    }
    this.ensureCapacity(input.vertexCount, 1);
    const metaInit = new Uint32Array(DEFORMED_OVERLAY_META_STRIDE_U32);
    metaInit[0] = 0xffffffff;
    metaInit[1] = 0xffffffff;
    metaInit[2] = 0xffffffff;
    metaInit[3] = 0;
    metaInit[4] = 0x00000000;
    metaInit[5] = 0x00000000;
    metaInit[6] = 0x00000000;
    this.device.queue.writeBuffer(this.dirtyBoundsBuffer!, 0, metaInit);

    const dynamicOffset = this.writeParams(input, 0, 0);
    const writeBuf = this.vertexBuffers![this.writeIndex]!;
    const prevBuf = this.vertexBuffers![1 - this.writeIndex]!;
    const group = this.device.createBindGroup({
      label: "DeformationComputePass/bg",
      layout: this.layout,
      entries: [
        { binding: 0, resource: { buffer: this.paramsBuffer, offset: 0, size: DEFORMATION_PARAMS_BYTES } },
        { binding: 1, resource: { buffer: input.baseVertices } },
        { binding: 2, resource: { buffer: input.skinData } },
        { binding: 3, resource: { buffer: input.boneMatrices } },
        { binding: 4, resource: { buffer: input.morphDeltas } },
        { binding: 5, resource: { buffer: writeBuf } },
        { binding: 6, resource: { buffer: this.dirtyBoundsBuffer! } }
      ]
    });

    const pass = encoder.beginComputePass({ label: "Deformation/SkinMorphWind" });
    pass.setPipeline(this.pipeline.requirePrepared());
    pass.setBindGroup(0, group, [dynamicOffset]);
    pass.dispatchWorkgroups(Math.ceil(input.vertexCount / 64));
    pass.end();

    const prevValid = this.frameRevision > 0;
    this.frameRevision++;
    this.writeIndex = this.writeIndex === 0 ? 1 : 0;

    return Object.freeze({
      currentVertices: writeBuf,
      previousVertices: prevBuf,
      dirtyBoundsBuffer: this.dirtyBoundsBuffer!,
      vertexCount: input.vertexCount,
      frameRevision: this.frameRevision,
      previousValid: prevValid
    });
  }

  /**
   * Production consolidated batch encode: deforms all active scene instances in ONE compute pass
   * into ONE ping-pong world-space vertex buffer + ONE atomic world dirty-AABB metadata array.
   */
  encodeBatch(
    encoder: GPUCommandEncoder,
    items: readonly DeformationBatchItem[],
    consolidatedIndicesBuffer: GPUBuffer
  ): DeformedFrameProduct | null {
    if (this.destroyed || items.length === 0 || !this.pipeline.isPrepared) {
      return null;
    }
    let totalVertices = 0;
    for (const item of items) {
      totalVertices += item.vertexCount;
    }
    if (totalVertices <= 0) {
      return null;
    }
    this.ensureParamsSlots(items.length * 2);
    this.ensureCapacity(totalVertices, items.length);

    const metaInit = new Uint32Array(items.length * DEFORMED_OVERLAY_META_STRIDE_U32);
    const draws: DeformedInstanceDraw[] = [];
    const dispatches: Array<{ readonly dynamicOffset: number; readonly group: GPUBindGroup; readonly groupsX: number }> = [];

    const writeBuf = this.vertexBuffers![this.writeIndex]!;
    const prevBuf = this.vertexBuffers![1 - this.writeIndex]!;
    let vertexOffset = 0;
    let hasEmissiveDraws = false;

    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const base = i * DEFORMED_OVERLAY_META_STRIDE_U32;
      metaInit[base + 0] = 0xffffffff;
      metaInit[base + 1] = 0xffffffff;
      metaInit[base + 2] = 0xffffffff;
      metaInit[base + 3] = vertexOffset >>> 0;
      metaInit[base + 4] = 0x00000000;
      metaInit[base + 5] = 0x00000000;
      metaInit[base + 6] = 0x00000000;
      metaInit[base + 7] = item.indexOffset >>> 0;
      metaInit[base + 8] = item.indexCount >>> 0;
      metaInit[base + 9] = item.id >>> 0;
      metaInit[base + 10] = (item.castsShadow ? 1 : 0) | (item.doubleSided ? 2 : 0);
      metaInit[base + 11] = 0;

      const dynamicOffset = this.writeParams(item, vertexOffset, i);
      const group = this.device.createBindGroup({
        label: `DeformationComputePass/bg-${i}`,
        layout: this.layout,
        entries: [
          { binding: 0, resource: { buffer: this.paramsBuffer, offset: 0, size: DEFORMATION_PARAMS_BYTES } },
          { binding: 1, resource: { buffer: item.baseVertices } },
          { binding: 2, resource: { buffer: item.skinData } },
          { binding: 3, resource: { buffer: item.boneMatrices } },
          { binding: 4, resource: { buffer: item.morphDeltas } },
          { binding: 5, resource: { buffer: writeBuf } },
          { binding: 6, resource: { buffer: this.dirtyBoundsBuffer! } }
        ]
      });
      dispatches.push({
        dynamicOffset,
        group,
        groupsX: Math.ceil(item.vertexCount / 64)
      });

      const mat = item.material;
      const emissive: readonly [number, number, number] = item.emissive ?? (
        mat !== undefined
          ? [mat.emissive_factor.r, mat.emissive_factor.g, mat.emissive_factor.b]
          : [0, 0, 0]
      );
      if (
        item.indexCount > 0 &&
        (emissive[0] > 1e-6 || emissive[1] > 1e-6 || emissive[2] > 1e-6 || mat?.texture_emissive !== undefined)
      ) {
        hasEmissiveDraws = true;
      }

      draws.push(
        Object.freeze({
          id: item.id,
          vertexOffset,
          vertexCount: item.vertexCount,
          indexOffset: item.indexOffset,
          indexCount: item.indexCount,
          material: mat,
          baseColor: item.baseColor,
          alpha: item.alpha ?? mat?.diffuse_color.a ?? 1.0,
          metallic: item.metallic,
          roughness: item.roughness,
          ior: item.ior,
          ao: item.ao,
          emissive,
          alphaTested: item.alphaTested ?? false,
          alphaCutoff: item.alphaCutoff ?? mat?.alpha_cutoff ?? 0.5,
          castsShadow: item.castsShadow,
          doubleSided: item.doubleSided
        })
      );
      vertexOffset += item.vertexCount;
    }

    this.device.queue.writeBuffer(this.dirtyBoundsBuffer!, 0, metaInit);

    const pass = encoder.beginComputePass({ label: "Deformation/SkinMorphWindBatch" });
    pass.setPipeline(this.pipeline.requirePrepared());
    for (const d of dispatches) {
      pass.setBindGroup(0, d.group, [d.dynamicOffset]);
      pass.dispatchWorkgroups(d.groupsX);
    }
    pass.end();

    const prevValid = this.frameRevision > 0;
    this.frameRevision++;
    this.writeIndex = this.writeIndex === 0 ? 1 : 0;

    const overlay: DeformedTransportOverlay = Object.freeze({
      count: items.length,
      boundsMetaBuffer: this.dirtyBoundsBuffer!,
      currentVerticesBuffer: writeBuf,
      indicesBuffer: consolidatedIndicesBuffer
    });
    return Object.freeze({
      count: items.length,
      totalVertices,
      currentVerticesBuffer: writeBuf,
      previousVerticesBuffer: prevBuf,
      indicesBuffer: consolidatedIndicesBuffer,
      boundsMetaBuffer: this.dirtyBoundsBuffer!,
      previousValid: prevValid,
      frameRevision: this.frameRevision,
      hasEmissiveDraws,
      draws: Object.freeze(draws),
      overlay
    });
  }

  resetHistory(): void {
    this.frameRevision = 0;
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.accounting?.destroyedPhysical(this.paramsBuffer);
    this.paramsBuffer.destroy();
    if (this.vertexBuffers !== null) {
      for (const buf of this.vertexBuffers) {
        this.accounting?.destroyedPhysical(buf);
        buf.destroy();
      }
      this.vertexBuffers = null;
    }
    if (this.dirtyBoundsBuffer !== null) {
      this.accounting?.destroyedPhysical(this.dirtyBoundsBuffer);
      this.dirtyBoundsBuffer.destroy();
      this.dirtyBoundsBuffer = null;
    }
  }
}
