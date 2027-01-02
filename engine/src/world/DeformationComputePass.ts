/**
 * Unified GPU Dynamic Deformation Compute Pass (Stage 2 / S1 — Geometry Contract).
 *
 * Unifies Linear Blend Skinning (4 bone influences), Morph Target blending (up to 8
 * active morph targets), and Wind displacement into ONE Core-8 compliant compute
 * pass (<= 6 storage buffers), producing ping-pong current/previous deformed
 * vertex positions & normals plus per-instance world dirty AABBs.
 *
 * Zero cost when a scene has 0 deformed instances (0 buffers allocated, 0 passes).
 */

import { PreparedComputePipeline } from "../gpu/PreparedPipeline.js";
import type { ResourceAccounting } from "../gpu/ResourceAccounting.js";
import { assertCore8StorageBudget } from "./Core8WorldAbi.js";

export const DEFORM_BASE_VERTEX_STRIDE_BYTES = 32; // pos.xyz + pad, normal.xyz + windWeight
export const DEFORM_SKIN_STRIDE_BYTES = 32; // joints u32x4 + weights f32x4
export const DEFORM_OUT_VERTEX_STRIDE_BYTES = 32; // pos.xyz + pad, normal.xyz + pad
export const DEFORM_BOUNDS_STRIDE_BYTES = 32; // min.xyz (ordered u32) + pad, max.xyz (ordered u32) + pad

export const DEFORMATION_PARAMS_BYTES = 64;

export interface DeformationDispatchInput {
  readonly vertexCount: number;
  readonly baseVertices: GPUBuffer;
  readonly skinData: GPUBuffer;
  readonly boneMatrices: GPUBuffer;
  readonly morphDeltas: GPUBuffer;
  readonly morphWeights: ArrayLike<number>; // up to 8 active weights
  readonly windDirectionAndStrength: readonly [number, number, number, number];
  readonly timeSeconds: number;
  readonly enableSkinning: boolean;
  readonly enableMorph: boolean;
  readonly enableWind: boolean;
}

export interface DeformedGeometryProduct {
  readonly currentVertices: GPUBuffer;
  readonly previousVertices: GPUBuffer;
  readonly dirtyBoundsBuffer: GPUBuffer;
  readonly vertexCount: number;
  readonly frameRevision: number;
  readonly previousValid: boolean;
}

const DEFORMATION_COMPUTE_WGSL = /* wgsl */ `
struct DeformParams {
  vertex_count: u32,
  morph_count: u32,
  flags: u32,
  time_sec: f32,
  wind_dir_strength: vec4f,
  morph_weights_0: vec4f,
  morph_weights_1: vec4f,
}

struct BaseVertex {
  pos_pad: vec4f,
  normal_wind: vec4f,
}

struct SkinInfluence {
  joints: vec4u,
  weights: vec4f,
}

struct DeformedVertex {
  pos_pad: vec4f,
  normal_pad: vec4f,
}

struct AtomicBounds {
  min_x: atomic<u32>,
  min_y: atomic<u32>,
  min_z: atomic<u32>,
  pad0: u32,
  max_x: atomic<u32>,
  max_y: atomic<u32>,
  max_z: atomic<u32>,
  pad1: u32,
}

// Core-8 compliant: 1 uniform + 6 storage buffers (<= 8 storage buffer hard limit).
@group(0) @binding(0) var<uniform> params: DeformParams;
@group(0) @binding(1) var<storage, read> base_vertices: array<BaseVertex>;
@group(0) @binding(2) var<storage, read> skin_influences: array<SkinInfluence>;
@group(0) @binding(3) var<storage, read> bone_matrices: array<mat4x4f>;
@group(0) @binding(4) var<storage, read> morph_deltas: array<vec4f>;
@group(0) @binding(5) var<storage, read_write> out_vertices: array<DeformedVertex>;
@group(0) @binding(6) var<storage, read_write> out_bounds: AtomicBounds;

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

  let bv = base_vertices[vid];
  var pos = bv.pos_pad.xyz;
  var nrm = bv.normal_wind.xyz;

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
      if (abs(w) > 1e-6) {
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
    if (sn_len > 1e-6) {
      nrm = sn / sn_len;
    }
  }

  // 3. Deterministic Wind displacement.
  if ((params.flags & 4u) != 0u) {
    let wind_weight = bv.normal_wind.w;
    let phase = params.time_sec * 2.3 + dot(pos, vec3f(0.7, 0.3, 0.5));
    let sway = sin(phase) * params.wind_dir_strength.w * wind_weight;
    pos = pos + params.wind_dir_strength.xyz * sway;
  }

  out_vertices[vid] = DeformedVertex(vec4f(pos, 1.0), vec4f(nrm, 0.0));

  atomicMin(&out_bounds.min_x, float_to_ordered_u32(pos.x));
  atomicMin(&out_bounds.min_y, float_to_ordered_u32(pos.y));
  atomicMin(&out_bounds.min_z, float_to_ordered_u32(pos.z));
  atomicMax(&out_bounds.max_x, float_to_ordered_u32(pos.x));
  atomicMax(&out_bounds.max_y, float_to_ordered_u32(pos.y));
  atomicMax(&out_bounds.max_z, float_to_ordered_u32(pos.z));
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
  private readonly paramsBuffer: GPUBuffer;
  private readonly boundsInitBuffer: GPUBuffer;
  private readonly paramsStaging = new ArrayBuffer(DEFORMATION_PARAMS_BYTES);
  private readonly maxDispatchesPerSubmit = 32;
  private nextDispatchSlot = 0;
  private readonly boundsInit = new Uint32Array([
    0xffffffff, 0xffffffff, 0xffffffff, 0,
    0x00000000, 0x00000000, 0x00000000, 0
  ]);

  private vertexBuffers: [GPUBuffer, GPUBuffer] | null = null;
  private dirtyBoundsBuffer: GPUBuffer | null = null;
  private capacityVertices = 0;
  private writeIndex: 0 | 1 = 0;
  private frameRevision = 0;
  private destroyed = false;

  constructor(device: GPUDevice, accounting?: ResourceAccounting) {
    this.device = device;
    this.accounting = accounting;
    assertCore8StorageBudget("DeformationComputePass", 6);

    this.layout = device.createBindGroupLayout({
      label: "DeformationComputePass/bgl",
      entries: [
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
      ]
    });
    this.pipeline = new PreparedComputePipeline(device, {
      label: "DeformationComputePass/pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      compute: {
        module: device.createShaderModule({
          label: "DeformationComputePass/wgsl",
          code: DEFORMATION_COMPUTE_WGSL
        }),
        entryPoint: "main"
      }
    });
    this.paramsBuffer = device.createBuffer({
      label: "DeformationComputePass/params-ring",
      size: this.maxDispatchesPerSubmit * 256,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.boundsInitBuffer = device.createBuffer({
      label: "DeformationComputePass/bounds-init",
      size: DEFORM_BOUNDS_STRIDE_BYTES,
      usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(this.boundsInitBuffer, 0, this.boundsInit);
    this.accounting?.trackBuffer(this.paramsBuffer, "DeformationComputePass", "resident");
    this.accounting?.trackBuffer(this.boundsInitBuffer, "DeformationComputePass", "resident");
  }

  async prepare(): Promise<void> {
    await this.pipeline.prepare();
  }

  private ensureCapacity(vertexCount: number): void {
    if (this.vertexBuffers !== null && this.capacityVertices >= vertexCount) {
      return;
    }
    if (this.vertexBuffers !== null) {
      for (const buf of this.vertexBuffers) {
        this.accounting?.destroyedPhysical(buf);
        buf.destroy();
      }
    }
    const cap = Math.max(256, vertexCount);
    const bytes = cap * DEFORM_OUT_VERTEX_STRIDE_BYTES;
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
    this.capacityVertices = cap;
    this.frameRevision = 0;

    if (this.dirtyBoundsBuffer === null) {
      this.dirtyBoundsBuffer = this.device.createBuffer({
        label: "DeformationComputePass/dirty-bounds",
        size: DEFORM_BOUNDS_STRIDE_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      });
      this.accounting?.trackBuffer(this.dirtyBoundsBuffer, "DeformationComputePass", "transient");
    }
  }

  /** Encode unified Skinning / Morph / Wind deformation and output ping-pong vertices + dirty AABB. */
  encode(encoder: GPUCommandEncoder, input: DeformationDispatchInput): DeformedGeometryProduct {
    if (this.destroyed) {
      throw new Error("DeformationComputePass has been destroyed");
    }
    if (input.vertexCount <= 0) {
      throw new RangeError("DeformationComputePass requires vertexCount > 0");
    }
    this.ensureCapacity(input.vertexCount);

    const flags =
      (input.enableSkinning ? 1 : 0) |
      (input.enableMorph ? 2 : 0) |
      (input.enableWind ? 4 : 0);
    const view = new DataView(this.paramsStaging);
    view.setUint32(0, input.vertexCount >>> 0, true);
    view.setUint32(4, Math.min(8, input.morphWeights.length) >>> 0, true);
    view.setUint32(8, flags >>> 0, true);
    view.setFloat32(12, input.timeSeconds, true);
    view.setFloat32(16, input.windDirectionAndStrength[0], true);
    view.setFloat32(20, input.windDirectionAndStrength[1], true);
    view.setFloat32(24, input.windDirectionAndStrength[2], true);
    view.setFloat32(28, input.windDirectionAndStrength[3], true);
    for (let i = 0; i < 8; i++) {
      view.setFloat32(32 + i * 4, input.morphWeights[i] ?? 0, true);
    }
    const slot = this.nextDispatchSlot % this.maxDispatchesPerSubmit;
    this.nextDispatchSlot = (this.nextDispatchSlot + 1) % this.maxDispatchesPerSubmit;
    const dynamicOffset = slot * 256;
    this.device.queue.writeBuffer(this.paramsBuffer, dynamicOffset, this.paramsStaging);
    encoder.copyBufferToBuffer(this.boundsInitBuffer, 0, this.dirtyBoundsBuffer!, 0, DEFORM_BOUNDS_STRIDE_BYTES);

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

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.accounting?.destroyedPhysical(this.paramsBuffer);
    this.accounting?.destroyedPhysical(this.boundsInitBuffer);
    this.paramsBuffer.destroy();
    this.boundsInitBuffer.destroy();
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
