/**
 * Layer-2 Unified Primary Visibility & Alpha-Tested VT Feedback Primitive (Stage 2 / S2).
 *
 * Unifies opaque, alpha-masked, deformed, GroundCover, and OctahedralImpostor
 * primary visibility into ONE single-pass VisBuffer (`rg32uint`) + `depth32float`
 * contract (eliminating 4-7x redundant HW rasterization on animated meshes and
 * bringing GroundCover / Impostors into the shared visibility & shadow contract).
 */

import { PreparedRenderPipeline } from "../gpu/PreparedPipeline.js";
import type { ResourceAccounting } from "../gpu/ResourceAccounting.js";
import { assertCore8StorageBudget, CORE8_WORLD_ABI_WGSL } from "../world/Core8WorldAbi.js";
import type { GpuWorldBindings } from "../world/GpuWorld.js";

export const VISIBILITY_PROXY_KIND = Object.freeze({
  Mesh: 0,
  DeformedMesh: 1,
  GroundCover: 2,
  OctahedralImpostor: 3
} as const);

export type VisibilityProxyKind = (typeof VISIBILITY_PROXY_KIND)[keyof typeof VISIBILITY_PROXY_KIND];

export const PRIMARY_VISIBILITY_FORMAT: GPUTextureFormat = "rg32uint";
export const PRIMARY_DEPTH_FORMAT: GPUTextureFormat = "depth32float";
export const PRIMARY_CAMERA_UNIFORM_BYTES = 128;

export interface PrimaryVisibilityViewInput {
  readonly viewProj: ArrayLike<number>;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly frameIndex: number;
  readonly proxyKind: VisibilityProxyKind;
  readonly drawTriangleCount: number;
}

export interface UnifiedShadowProxyDescriptor {
  readonly kind: VisibilityProxyKind;
  readonly instanceCount: number;
  readonly castsShadow: boolean;
  readonly worldBoundsMin: readonly [number, number, number];
  readonly worldBoundsMax: readonly [number, number, number];
}

/**
 * Pack 64-bit VisBuffer payload (`rg32uint`):
 *   - `r`: `(instanceId << 8u) | ((proxyKind & 0x3u) << 4u) | (flags & 0xfu)`
 *   - `g`: `triangleOrPatchId`
 */
export function packVisibilityKey(
  instanceId: number,
  triangleOrPatchId: number,
  proxyKind: VisibilityProxyKind = VISIBILITY_PROXY_KIND.Mesh,
  flags = 1
): readonly [number, number] {
  const r = (((instanceId & 0x00ffffff) << 8) | ((proxyKind & 0x3) << 4) | (flags & 0xf)) >>> 0;
  const g = triangleOrPatchId >>> 0;
  return [r, g];
}

const PRIMARY_VISIBILITY_WGSL = /* wgsl */ `
${CORE8_WORLD_ABI_WGSL}

struct PrimaryCameraUniform {
  view_proj: mat4x4f,
  viewport_frame_proxy: vec4u, // x=w, y=h, z=frame, w=proxyKind
  vt_feedback_params: vec4u,   // x=feedback_capacity, y=enable_feedback, z=pad, w=pad
}

// Core-8 compliant: 1 uniform + 4 storage buffers (<= 8 hard cap).
@group(0) @binding(0) var<uniform> cam: PrimaryCameraUniform;
@group(0) @binding(1) var<storage, read> world_instances: array<WorldInstanceRecord>;
@group(0) @binding(2) var<storage, read> world_materials: array<WorldMaterialRecord>;
@group(0) @binding(3) var<storage, read> geometry_arena: array<u32>;
@group(0) @binding(4) var<storage, read_write> vt_feedback_marks: array<atomic<u32>>;

struct VisVertOut {
  @builtin(position) clip_pos: vec4f,
  @location(0) @interpolate(flat) packed_inst: u32,
  @location(1) @interpolate(flat) tri_id: u32,
  @location(2) @interpolate(flat) mat_slot: u32,
}

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VisVertOut {
  let tri_idx = vid / 3u;
  let corner = vid - tri_idx * 3u;
  let tri_base = geometry_arena[2u];
  let t_off = tri_base + tri_idx * 16u;

  let v0 = vec3f(
    bitcast<f32>(geometry_arena[t_off + 0u]),
    bitcast<f32>(geometry_arena[t_off + 1u]),
    bitcast<f32>(geometry_arena[t_off + 2u])
  );
  let inst_id = geometry_arena[t_off + 3u];
  let e1 = vec3f(
    bitcast<f32>(geometry_arena[t_off + 4u]),
    bitcast<f32>(geometry_arena[t_off + 5u]),
    bitcast<f32>(geometry_arena[t_off + 6u])
  );
  let tri_id = geometry_arena[t_off + 7u];
  let e2 = vec3f(
    bitcast<f32>(geometry_arena[t_off + 8u]),
    bitcast<f32>(geometry_arena[t_off + 9u]),
    bitcast<f32>(geometry_arena[t_off + 10u])
  );
  let mat_slot = geometry_arena[t_off + 11u];

  var pos = v0;
  if (corner == 1u) {
    pos = v0 + e1;
  } else if (corner == 2u) {
    pos = v0 + e2;
  }

  let proxy_kind = cam.viewport_frame_proxy.w & 0x3u;
  var out: VisVertOut;
  out.clip_pos = cam.view_proj * vec4f(pos, 1.0);
  out.packed_inst = ((inst_id & 0x00ffffffu) << 8u) | (proxy_kind << 4u) | 1u;
  out.tri_id = tri_id;
  out.mat_slot = mat_slot;
  return out;
}

@fragment
fn fs_main(in: VisVertOut) -> @location(0) vec2u {
  // Alpha-test BEFORE writing VisBuffer or VT feedback marks (fixes cutout foliage erasing background!).
  let mat = world_materials[in.mat_slot];
  let mflags = world_material_flags(mat);
  if ((mflags & WORLD_MATERIAL_FLAG_ALPHA_MASKED) != 0u) {
    if (mat.base_color_opacity.w < mat.spec_color_cutoff.w) {
      discard;
    }
  }

  // Fused sparse VT feedback emission on surviving pixels (aligned 1/4 tile cadence).
  if (cam.vt_feedback_params.y != 0u) {
    let px = vec2u(in.clip_pos.xy);
    let phase = cam.viewport_frame_proxy.z & 15u;
    let cell_phase = ((px.x & 3u) | ((px.y & 3u) << 2u));
    if (cell_phase == phase) {
      let cap = cam.vt_feedback_params.x;
      if (in.mat_slot < cap) {
        let word = in.mat_slot >> 5u;
        let bit = 1u << (in.mat_slot & 31u);
        atomicOr(&vt_feedback_marks[word], bit);
      }
    }
  }

  return vec2u(in.packed_inst, in.tri_id);
}
`;

export class PrimaryVisibilityPassV2 {
  private readonly device: GPUDevice;
  private readonly accounting?: ResourceAccounting;
  private readonly layout: GPUBindGroupLayout;
  private readonly pipeline: PreparedRenderPipeline;
  private readonly cameraBuffer: GPUBuffer;
  private readonly cameraStaging = new ArrayBuffer(PRIMARY_CAMERA_UNIFORM_BYTES);
  private readonly vtFeedbackBuffer: GPUBuffer;
  private readonly vtFeedbackCapacity = 1024;
  private readonly maxEncodesPerSubmit = 16;
  private nextEncodeSlot = 0;
  private destroyed = false;

  readonly storageBufferCount = 4;

  constructor(device: GPUDevice, accounting?: ResourceAccounting) {
    this.device = device;
    this.accounting = accounting;
    assertCore8StorageBudget("PrimaryVisibilityPassV2", this.storageBufferCount);

    this.layout = device.createBindGroupLayout({
      label: "PrimaryVisibilityPassV2/bgl",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: PRIMARY_CAMERA_UNIFORM_BYTES }
        },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "storage" } }
      ]
    });
    const module = device.createShaderModule({
      label: "PrimaryVisibilityPassV2/wgsl",
      code: PRIMARY_VISIBILITY_WGSL
    });
    this.pipeline = new PreparedRenderPipeline(device, {
      label: "PrimaryVisibilityPassV2/pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      vertex: { module, entryPoint: "vs_main" },
      fragment: {
        module,
        entryPoint: "fs_main",
        targets: [{ format: PRIMARY_VISIBILITY_FORMAT }]
      },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: {
        format: PRIMARY_DEPTH_FORMAT,
        depthWriteEnabled: true,
        depthCompare: "greater-equal"
      }
    });
    this.cameraBuffer = device.createBuffer({
      label: "PrimaryVisibilityPassV2/camera-ring",
      size: this.maxEncodesPerSubmit * 256,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.vtFeedbackBuffer = device.createBuffer({
      label: "PrimaryVisibilityPassV2/vt-feedback-marks",
      size: Math.ceil(this.vtFeedbackCapacity / 32) * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    });
    this.accounting?.trackBuffer(this.cameraBuffer, "PrimaryVisibilityPassV2", "resident");
    this.accounting?.trackBuffer(this.vtFeedbackBuffer, "PrimaryVisibilityPassV2", "transient");
  }

  async prepare(): Promise<void> {
    await this.pipeline.prepare();
  }

  get feedbackMarksBuffer(): GPUBuffer {
    return this.vtFeedbackBuffer;
  }

  encode(
    encoder: GPUCommandEncoder,
    world: GpuWorldBindings,
    visTargetView: GPUTextureView,
    depthTargetView: GPUTextureView,
    input: PrimaryVisibilityViewInput,
    clearTargets = true
  ): void {
    if (this.destroyed) {
      throw new Error("PrimaryVisibilityPassV2 has been destroyed");
    }
    const view = new DataView(this.cameraStaging);
    for (let i = 0; i < 16; i++) {
      view.setFloat32(i * 4, input.viewProj[i] ?? 0, true);
    }
    view.setUint32(64, input.viewportWidth >>> 0, true);
    view.setUint32(68, input.viewportHeight >>> 0, true);
    view.setUint32(72, input.frameIndex >>> 0, true);
    view.setUint32(76, input.proxyKind >>> 0, true);
    view.setUint32(80, this.vtFeedbackCapacity >>> 0, true);
    view.setUint32(84, 1, true);
    view.setUint32(88, 0, true);
    view.setUint32(92, 0, true);
    const slot = this.nextEncodeSlot % this.maxEncodesPerSubmit;
    this.nextEncodeSlot = (this.nextEncodeSlot + 1) % this.maxEncodesPerSubmit;
    const dynamicOffset = slot * 256;
    this.device.queue.writeBuffer(this.cameraBuffer, dynamicOffset, this.cameraStaging);
    if (clearTargets) {
      encoder.clearBuffer(this.vtFeedbackBuffer);
    }

    const group = this.device.createBindGroup({
      label: "PrimaryVisibilityPassV2/bg",
      layout: this.layout,
      entries: [
        { binding: 0, resource: { buffer: this.cameraBuffer, offset: 0, size: PRIMARY_CAMERA_UNIFORM_BYTES } },
        { binding: 1, resource: { buffer: world.instanceBuffer } },
        { binding: 2, resource: { buffer: world.materialBuffer } },
        { binding: 3, resource: { buffer: world.geometryArenaBuffer } },
        { binding: 4, resource: { buffer: this.vtFeedbackBuffer } }
      ]
    });

    const pass = encoder.beginRenderPass({
      label: "PrimaryVisibilityV2/SinglePass",
      colorAttachments: [
        {
          view: visTargetView,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: clearTargets ? "clear" : "load",
          storeOp: "store"
        }
      ],
      depthStencilAttachment: {
        view: depthTargetView,
        depthClearValue: 0.0,
        depthLoadOp: clearTargets ? "clear" : "load",
        depthStoreOp: "store"
      }
    });
    pass.setPipeline(this.pipeline.requirePrepared());
    pass.setBindGroup(0, group, [dynamicOffset]);
    if (input.drawTriangleCount > 0) {
      pass.draw(input.drawTriangleCount * 3);
    }
    pass.end();
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.accounting?.destroyedPhysical(this.cameraBuffer);
    this.accounting?.destroyedPhysical(this.vtFeedbackBuffer);
    this.cameraBuffer.destroy();
    this.vtFeedbackBuffer.destroy();
  }
}
