/**
 * Production GPU-Deformed Geometry Rasterizer (Stage 2 Closure — Dynamic Deformation Loop).
 *
 * Consumes `DeformedFrameProduct` produced by `DeformationComputePass` directly in world space,
 * strictly respecting ALL WebGPU Core limits (`maxColorAttachmentBytesPerSample <= 32 B`,
 * `maxStorageBuffersPerShaderStage <= 8`, `0` Fragment UAVs -> 100% Hardware Early-Z):
 *   1. `encodePrimaryMrt`:
 *      - Pass 1A (`PrimaryMRT`, `28 B/sample <= 32 B`, `depthWriteEnabled: true`, `0` Fragment UAVs):
 *        writes `RT0` (`rgba8unorm`), `RT1` (`rgba8unorm`), `RT2` (`rg32uint` via `SURFACE_OCT16_CODEC_WGSL`
 *        + `OPENPBR_FRESNEL_PRIMITIVES_WGSL`), `identity` (`r32uint` = `NATIVE_TEMPORAL_DEFORMED_SENTINEL`),
 *        and Reverse-Z `depth32float`.
 *      - Pass 1B (`MotionVectors`, `8 B/sample <= 32 B`, `depthCompare: "equal"`, `depthWriteEnabled: false`,
 *        `0` Fragment UAVs): writes exact per-vertex `rg32uint` `dynamicVelocity` (`TEMPORAL_SEED_CODEC_WGSL`)
 *        for surviving visible deformed pixels.
 *   2. `encodeShadowDepth`: Depth-only Reverse-Z raster pass (`1 <= 8` Core-8 storage buffer, `0` UAVs)
 *      drawing live deformed shadow casters into the shared 4096x4096 `UnifiedShadowSystem` depth atlas.
 *
 * Strictly lazy: allocates 0 bytes and compiles 0 pipelines on scenes without deformed geometry.
 */

import {
  NATIVE_TEMPORAL_DEFORMED_SENTINEL,
  NATIVE_TEMPORAL_IDENTITY_FORMAT,
  NATIVE_TEMPORAL_SEED_FORMAT,
  TEMPORAL_SEED_CODEC_WGSL
} from "../gpu/FinalPixelAbi.js";
import type { ResourceAccounting } from "../gpu/ResourceAccounting.js";
import { recordProductionPipelineAudit } from "../gpu/RuntimePipelineAudit.js";
import { assertFragmentShaderEarlyZCompliant } from "../primitives/PrimaryVisibilityAndFeedback.js";
import {
  OPENPBR_FRESNEL_PRIMITIVES_WGSL,
  SURFACE_OCT16_CODEC_WGSL
} from "../primitives/SurfaceInteraction.js";
import {
  OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW,
  OPAQUE_DEFERRED_FLAG_VALID,
  OPAQUE_DEFERRED_FRAME_TAG_MASK,
  OPAQUE_DEFERRED_FRAME_TAG_SHIFT,
  OPAQUE_DEFERRED_RT0_FORMAT,
  OPAQUE_DEFERRED_RT1_FORMAT,
  OPAQUE_DEFERRED_RT2_FORMAT
} from "../shaders/deferred_surface_read.js";
import { assertCore8StorageBudget } from "./Core8WorldAbi.js";
import type { DeformedFrameProduct } from "./DeformationComputePass.js";

const PRIMARY_PARAMS_BYTES = 256;
const SHADOW_PARAMS_BYTES = 96;
const MAX_DRAW_UNIFORM_SLOTS = 64;

export interface DeformedPrimaryMrtInput {
  readonly deformed: DeformedFrameProduct;
  readonly viewProjection: ArrayLike<number>;
  readonly previousViewProjection: ArrayLike<number>;
  readonly previousView: ArrayLike<number>;
  readonly frameIndex: number;
  readonly hasPreviousCamera: boolean;
  readonly width: number;
  readonly height: number;
  readonly depthView: GPUTextureView;
  readonly rt0View: GPUTextureView;
  readonly rt1View: GPUTextureView;
  readonly rt2View: GPUTextureView;
  readonly identityView: GPUTextureView;
  readonly dynamicVelocityView: GPUTextureView;
}

export interface DeformedShadowViewSpec {
  readonly rect: { readonly ox: number; readonly oy: number; readonly size: number };
  readonly scissor?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
  readonly viewProj: ArrayLike<number>;
  readonly viewProjOffset: number;
}

const DEFORMED_PRIMARY_MRT_WGSL = /* wgsl */ `
${SURFACE_OCT16_CODEC_WGSL}
${OPENPBR_FRESNEL_PRIMITIVES_WGSL}
${TEMPORAL_SEED_CODEC_WGSL}

struct DeformedPrimaryParams {
  view_proj: mat4x4f,
  prev_view_proj: mat4x4f,
  prev_view: mat4x4f,
  base_color_ao: vec4f,         // rgb=linear base color, a=ao
  metal_rough_ior_pad: vec4f,   // x=metallic, y=roughness, z=ior, w=0
  draw_info: vec4u,             // x=vertexOffset, y=frameTag, z=prevValid, w=0
}

@group(0) @binding(0) var<uniform> params: DeformedPrimaryParams;
@group(0) @binding(1) var<storage, read> curr_vertices: array<vec4f>;
@group(0) @binding(2) var<storage, read> prev_vertices: array<vec4f>;

struct VsOut {
  @builtin(position) clip_pos: vec4f,
  @location(0) world_normal: vec3f,
  @location(1) curr_clip: vec4f,
  @location(2) prev_clip: vec4f,
  @location(3) prev_view_depth: f32,
}

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {
  let idx = (params.draw_info.x + vid) * 2u;
  let curr_pos = curr_vertices[idx].xyz;
  let curr_nrm = curr_vertices[idx + 1u].xyz;
  let prev_pos = select(curr_pos, prev_vertices[idx].xyz, params.draw_info.z != 0u);

  let curr_clip = params.view_proj * vec4f(curr_pos, 1.0);
  let prev_clip = params.prev_view_proj * vec4f(prev_pos, 1.0);
  let prev_v = params.prev_view * vec4f(prev_pos, 1.0);
  return VsOut(curr_clip, curr_nrm, curr_clip, prev_clip, max(-prev_v.z, 0.0));
}

struct FsMrtOut {
  @location(0) rt0: vec4f,
  @location(1) rt1: vec4f,
  @location(2) rt2: vec2u,
  @location(3) identity: u32,
}

@fragment
fn fs_mrt(input: VsOut, @builtin(front_facing) front_facing: bool) -> FsMrtOut {
  let n_len = length(input.world_normal);
  var n = select(vec3f(0.0, 1.0, 0.0), input.world_normal / n_len, n_len > 1.0e-6);
  if (!front_facing) {
    n = -n;
  }

  let base_color = clamp(params.base_color_ao.rgb, vec3f(0.0), vec3f(1.0));
  let ao = clamp(params.base_color_ao.a, 0.0, 1.0);
  let metallic = clamp(params.metal_rough_ior_pad.x, 0.0, 1.0);
  let roughness = clamp(params.metal_rough_ior_pad.y, 0.02, 1.0);
  let ior = max(params.metal_rough_ior_pad.z, 1.0);

  let diffuse_rgb = base_color * (1.0 - metallic);
  let dielec_f0 = openpbr_dielectric_f0(ior, 1.0, vec3f(1.0));
  let f0_rgb = mix(dielec_f0, base_color, metallic);

  let rt0 = vec4f(sqrt(max(diffuse_rgb, vec3f(0.0))), ao);
  let rt1 = vec4f(sqrt(max(f0_rgb, vec3f(0.0))), sqrt(roughness));

  let motion_valid =
    params.draw_info.z != 0u &&
    input.curr_clip.w > 1.0e-6 &&
    input.prev_clip.w > 1.0e-6 &&
    input.prev_view_depth > 0.0;
  let seed_meta = select(0u, 1u, motion_valid);
  let geom_oct8 = pack_oct8_normal(n);
  let flags =
    ${OPAQUE_DEFERRED_FLAG_VALID}u |
    ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u |
    (seed_meta << 3u) |
    ((geom_oct8 & 0xffffu) << 8u) |
    ((params.draw_info.y & ${OPAQUE_DEFERRED_FRAME_TAG_MASK}u) << ${OPAQUE_DEFERRED_FRAME_TAG_SHIFT}u);

  let rt2 = vec2u(pack2x16snorm(encode_oct16_snorm(n)), flags);
  return FsMrtOut(rt0, rt1, rt2, ${NATIVE_TEMPORAL_DEFORMED_SENTINEL}u);
}

@fragment
fn fs_velocity(input: VsOut) -> @location(0) vec2u {
  if (params.draw_info.z != 0u && input.curr_clip.w > 1.0e-6 && input.prev_clip.w > 1.0e-6 && input.prev_view_depth > 0.0) {
    let curr_uv = (input.curr_clip.xy / input.curr_clip.w) * vec2f(0.5, -0.5) + vec2f(0.5);
    let prev_uv = (input.prev_clip.xy / input.prev_clip.w) * vec2f(0.5, -0.5) + vec2f(0.5);
    let motion = curr_uv - prev_uv;
    if (all(abs(motion) < vec2f(2.0))) {
      return pack_temporal_seed(motion, input.prev_view_depth);
    }
  }
  return vec2u(0u, 0u);
}
`;

const DEFORMED_SHADOW_DEPTH_WGSL = /* wgsl */ `
struct DeformedShadowParams {
  view_proj: mat4x4f,
  draw_info: vec4u, // x=vertexOffset
}

@group(0) @binding(0) var<uniform> params: DeformedShadowParams;
@group(0) @binding(1) var<storage, read> curr_vertices: array<vec4f>;

@vertex
fn vs_shadow(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4f {
  let idx = (params.draw_info.x + vid) * 2u;
  let world_pos = curr_vertices[idx].xyz;
  return params.view_proj * vec4f(world_pos, 1.0);
}
`;

export class DeformedGeometryPass {
  private readonly device: GPUDevice;
  private readonly accounting?: ResourceAccounting;

  private primaryLayout: GPUBindGroupLayout | null = null;
  private primaryPipelineCullBack: GPURenderPipeline | null = null;
  private primaryPipelineCullNone: GPURenderPipeline | null = null;
  private velocityPipelineCullBack: GPURenderPipeline | null = null;
  private velocityPipelineCullNone: GPURenderPipeline | null = null;
  private shadowLayout: GPUBindGroupLayout | null = null;
  private shadowPipelineCullBack: GPURenderPipeline | null = null;
  private shadowPipelineCullNone: GPURenderPipeline | null = null;

  private primaryParamsBuffer: GPUBuffer | null = null;
  private shadowParamsBuffer: GPUBuffer | null = null;
  private readonly primaryStaging = new ArrayBuffer(PRIMARY_PARAMS_BYTES);
  private readonly shadowStaging = new ArrayBuffer(SHADOW_PARAMS_BYTES);
  private primarySlot = 0;
  private shadowSlot = 0;
  private destroyed = false;

  constructor(device: GPUDevice, accounting?: ResourceAccounting) {
    this.device = device;
    this.accounting = accounting;
  }

  private ensurePipelines(): void {
    if (this.primaryPipelineCullBack !== null) {
      return;
    }
    assertCore8StorageBudget("DeformedGeometryPass/PrimaryMRT", 2);
    assertCore8StorageBudget("DeformedGeometryPass/ShadowDepth", 1);
    assertFragmentShaderEarlyZCompliant("DeformedGeometryPass/PrimaryMRT", DEFORMED_PRIMARY_MRT_WGSL);

    const primaryEntries: GPUBindGroupLayoutEntry[] = [
      {
        binding: 0,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: PRIMARY_PARAMS_BYTES }
      },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
      { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } }
    ];
    this.primaryLayout = this.device.createBindGroupLayout({
      label: "DeformedGeometryPass/PrimaryMRT bgl",
      entries: primaryEntries
    });
    const primaryModule = this.device.createShaderModule({
      label: "DeformedGeometryPass/PrimaryMRT wgsl",
      code: DEFORMED_PRIMARY_MRT_WGSL
    });
    const primaryPipelineLayout = this.device.createPipelineLayout({
      bindGroupLayouts: [this.primaryLayout]
    });
    const makePrimary = (cullMode: GPUCullMode): GPURenderPipeline => {
      const label = `DeformedGeometryPass/PrimaryMRT (${cullMode})`;
      recordProductionPipelineAudit(this.device, {
        label,
        kind: "render",
        layoutDescriptors: [{ entries: primaryEntries }],
        fragmentWgsl: DEFORMED_PRIMARY_MRT_WGSL,
        isPrimaryVisibility: true
      });
      return this.device.createRenderPipeline({
        label,
        layout: primaryPipelineLayout,
        vertex: { module: primaryModule, entryPoint: "vs_main" },
        fragment: {
          module: primaryModule,
          entryPoint: "fs_mrt",
          targets: [
            { format: OPAQUE_DEFERRED_RT0_FORMAT },
            { format: OPAQUE_DEFERRED_RT1_FORMAT },
            { format: OPAQUE_DEFERRED_RT2_FORMAT },
            { format: NATIVE_TEMPORAL_IDENTITY_FORMAT }
          ]
        },
        primitive: { topology: "triangle-list", cullMode, frontFace: "ccw" },
        depthStencil: {
          format: "depth32float",
          depthWriteEnabled: true,
          depthCompare: "greater-equal"
        }
      });
    };
    const makeVelocity = (cullMode: GPUCullMode): GPURenderPipeline => {
      const label = `DeformedGeometryPass/MotionVectors (${cullMode})`;
      recordProductionPipelineAudit(this.device, {
        label,
        kind: "render",
        layoutDescriptors: [{ entries: primaryEntries }],
        fragmentWgsl: DEFORMED_PRIMARY_MRT_WGSL,
        isPrimaryVisibility: false
      });
      return this.device.createRenderPipeline({
        label,
        layout: primaryPipelineLayout,
        vertex: { module: primaryModule, entryPoint: "vs_main" },
        fragment: {
          module: primaryModule,
          entryPoint: "fs_velocity",
          targets: [{ format: NATIVE_TEMPORAL_SEED_FORMAT }]
        },
        primitive: { topology: "triangle-list", cullMode, frontFace: "ccw" },
        depthStencil: {
          format: "depth32float",
          depthWriteEnabled: false,
          depthCompare: "equal"
        }
      });
    };
    this.primaryPipelineCullBack = makePrimary("back");
    this.primaryPipelineCullNone = makePrimary("none");
    this.velocityPipelineCullBack = makeVelocity("back");
    this.velocityPipelineCullNone = makeVelocity("none");

    const shadowEntries: GPUBindGroupLayoutEntry[] = [
      {
        binding: 0,
        visibility: GPUShaderStage.VERTEX,
        buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: SHADOW_PARAMS_BYTES }
      },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } }
    ];
    this.shadowLayout = this.device.createBindGroupLayout({
      label: "DeformedGeometryPass/ShadowDepth bgl",
      entries: shadowEntries
    });
    const shadowModule = this.device.createShaderModule({
      label: "DeformedGeometryPass/ShadowDepth wgsl",
      code: DEFORMED_SHADOW_DEPTH_WGSL
    });
    const shadowPipelineLayout = this.device.createPipelineLayout({
      bindGroupLayouts: [this.shadowLayout]
    });
    const makeShadow = (cullMode: GPUCullMode): GPURenderPipeline => {
      const label = `DeformedGeometryPass/ShadowDepth (${cullMode})`;
      recordProductionPipelineAudit(this.device, {
        label,
        kind: "render",
        layoutDescriptors: [{ entries: shadowEntries }],
        isPrimaryVisibility: false
      });
      return this.device.createRenderPipeline({
        label,
        layout: shadowPipelineLayout,
        vertex: { module: shadowModule, entryPoint: "vs_shadow" },
        primitive: { topology: "triangle-list", cullMode, frontFace: "ccw" },
        depthStencil: {
          format: "depth32float",
          depthWriteEnabled: true,
          depthCompare: "greater-equal"
        }
      });
    };
    this.shadowPipelineCullBack = makeShadow("back");
    this.shadowPipelineCullNone = makeShadow("none");

    this.primaryParamsBuffer = this.device.createBuffer({
      label: "DeformedGeometryPass/primary-params-ring",
      size: MAX_DRAW_UNIFORM_SLOTS * 256,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.shadowParamsBuffer = this.device.createBuffer({
      label: "DeformedGeometryPass/shadow-params-ring",
      size: MAX_DRAW_UNIFORM_SLOTS * 256,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.accounting?.trackBuffer(this.primaryParamsBuffer, "DeformedGeometryPass", "resident");
    this.accounting?.trackBuffer(this.shadowParamsBuffer, "DeformedGeometryPass", "resident");
  }

  encodePrimaryMrt(encoder: GPUCommandEncoder, input: DeformedPrimaryMrtInput): void {
    if (this.destroyed || input.deformed.count === 0) {
      return;
    }
    this.ensurePipelines();

    const group = this.device.createBindGroup({
      label: "DeformedGeometryPass/PrimaryMRT bg",
      layout: this.primaryLayout!,
      entries: [
        { binding: 0, resource: { buffer: this.primaryParamsBuffer!, offset: 0, size: PRIMARY_PARAMS_BYTES } },
        { binding: 1, resource: { buffer: input.deformed.currentVerticesBuffer } },
        { binding: 2, resource: { buffer: input.deformed.previousVerticesBuffer } }
      ]
    });

    const prevValid = input.deformed.previousValid && input.hasPreviousCamera ? 1 : 0;
    const view = new DataView(this.primaryStaging);
    for (let i = 0; i < 16; i++) {
      view.setFloat32(i * 4, Number(input.viewProjection[i] ?? 0), true);
      view.setFloat32(64 + i * 4, Number(input.previousViewProjection[i] ?? 0), true);
      view.setFloat32(128 + i * 4, Number(input.previousView[i] ?? 0), true);
    }

    const drawCommands: Array<{
      readonly dynamicOffset: number;
      readonly indexCount: number;
      readonly indexOffset: number;
      readonly doubleSided: boolean;
    }> = [];
    for (const draw of input.deformed.draws) {
      if (draw.indexCount === 0) continue;
      view.setFloat32(192, draw.baseColor[0], true);
      view.setFloat32(196, draw.baseColor[1], true);
      view.setFloat32(200, draw.baseColor[2], true);
      view.setFloat32(204, draw.ao, true);
      view.setFloat32(208, draw.metallic, true);
      view.setFloat32(212, draw.roughness, true);
      view.setFloat32(216, draw.ior, true);
      view.setFloat32(220, 0, true);
      view.setUint32(224, draw.vertexOffset >>> 0, true);
      view.setUint32(228, input.frameIndex >>> 0, true);
      view.setUint32(232, prevValid >>> 0, true);
      view.setUint32(236, 0, true);

      const slot = this.primarySlot % MAX_DRAW_UNIFORM_SLOTS;
      this.primarySlot = (this.primarySlot + 1) % MAX_DRAW_UNIFORM_SLOTS;
      const dynamicOffset = slot * 256;
      this.device.queue.writeBuffer(this.primaryParamsBuffer!, dynamicOffset, this.primaryStaging);
      drawCommands.push({
        dynamicOffset,
        indexCount: draw.indexCount,
        indexOffset: draw.indexOffset,
        doubleSided: draw.doubleSided
      });
    }
    if (drawCommands.length === 0) {
      return;
    }

    // Pass 1A: Core-compliant 28 B/px MRT (RT0 + RT1 + RT2 + identity) + Reverse-Z depth write (0 UAVs).
    const mrtPass = encoder.beginRenderPass({
      label: "DeformedGeometry/PrimaryMRT",
      colorAttachments: [
        { view: input.rt0View, loadOp: "load", storeOp: "store" },
        { view: input.rt1View, loadOp: "load", storeOp: "store" },
        { view: input.rt2View, loadOp: "load", storeOp: "store" },
        { view: input.identityView, loadOp: "load", storeOp: "store" }
      ],
      depthStencilAttachment: {
        view: input.depthView,
        depthLoadOp: "load",
        depthStoreOp: "store"
      }
    });
    mrtPass.setViewport(0, 0, input.width, input.height, 0, 1);
    mrtPass.setScissorRect(0, 0, input.width, input.height);
    mrtPass.setIndexBuffer(input.deformed.indicesBuffer, "uint32");
    for (const cmd of drawCommands) {
      mrtPass.setPipeline(cmd.doubleSided ? this.primaryPipelineCullNone! : this.primaryPipelineCullBack!);
      mrtPass.setBindGroup(0, group, [cmd.dynamicOffset]);
      mrtPass.drawIndexed(cmd.indexCount, 1, cmd.indexOffset, 0, 0);
    }
    mrtPass.end();

    // Pass 1B: Depth-equal per-vertex motion vectors (8 B/px <= 32 B, 0 UAVs).
    const velPass = encoder.beginRenderPass({
      label: "DeformedGeometry/MotionVectors",
      colorAttachments: [{ view: input.dynamicVelocityView, loadOp: "load", storeOp: "store" }],
      depthStencilAttachment: {
        view: input.depthView,
        depthLoadOp: "load",
        depthStoreOp: "store"
      }
    });
    velPass.setViewport(0, 0, input.width, input.height, 0, 1);
    velPass.setScissorRect(0, 0, input.width, input.height);
    velPass.setIndexBuffer(input.deformed.indicesBuffer, "uint32");
    for (const cmd of drawCommands) {
      velPass.setPipeline(cmd.doubleSided ? this.velocityPipelineCullNone! : this.velocityPipelineCullBack!);
      velPass.setBindGroup(0, group, [cmd.dynamicOffset]);
      velPass.drawIndexed(cmd.indexCount, 1, cmd.indexOffset, 0, 0);
    }
    velPass.end();
  }

  encodeShadowDepth(
    encoder: GPUCommandEncoder,
    deformed: DeformedFrameProduct,
    atlasDepthView: GPUTextureView,
    views: readonly DeformedShadowViewSpec[]
  ): void {
    if (this.destroyed || deformed.count === 0 || views.length === 0) {
      return;
    }
    const casters = deformed.draws.filter((d) => d.castsShadow && d.indexCount > 0);
    if (casters.length === 0) {
      return;
    }
    this.ensurePipelines();

    const group = this.device.createBindGroup({
      label: "DeformedGeometryPass/ShadowDepth bg",
      layout: this.shadowLayout!,
      entries: [
        { binding: 0, resource: { buffer: this.shadowParamsBuffer!, offset: 0, size: SHADOW_PARAMS_BYTES } },
        { binding: 1, resource: { buffer: deformed.currentVerticesBuffer } }
      ]
    });

    const pass = encoder.beginRenderPass({
      label: "DeformedGeometry/ShadowAtlasDepth",
      colorAttachments: [],
      depthStencilAttachment: {
        view: atlasDepthView,
        depthLoadOp: "load",
        depthStoreOp: "store"
      }
    });
    pass.setIndexBuffer(deformed.indicesBuffer, "uint32");

    const view = new DataView(this.shadowStaging);
    for (const sv of views) {
      pass.setViewport(sv.rect.ox, sv.rect.oy, sv.rect.size, sv.rect.size, 0, 1);
      const sc = sv.scissor ?? { x: sv.rect.ox, y: sv.rect.oy, w: sv.rect.size, h: sv.rect.size };
      pass.setScissorRect(sc.x, sc.y, sc.w, sc.h);
      for (let i = 0; i < 16; i++) {
        view.setFloat32(i * 4, Number(sv.viewProj[sv.viewProjOffset + i] ?? 0), true);
      }
      for (const draw of casters) {
        view.setUint32(64, draw.vertexOffset >>> 0, true);
        view.setUint32(68, 0, true);
        view.setUint32(72, 0, true);
        view.setUint32(76, 0, true);

        const slot = this.shadowSlot % MAX_DRAW_UNIFORM_SLOTS;
        this.shadowSlot = (this.shadowSlot + 1) % MAX_DRAW_UNIFORM_SLOTS;
        const dynamicOffset = slot * 256;
        this.device.queue.writeBuffer(this.shadowParamsBuffer!, dynamicOffset, this.shadowStaging);

        pass.setPipeline(draw.doubleSided ? this.shadowPipelineCullNone! : this.shadowPipelineCullBack!);
        pass.setBindGroup(0, group, [dynamicOffset]);
        pass.drawIndexed(draw.indexCount, 1, draw.indexOffset, 0, 0);
      }
    }
    pass.end();
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    if (this.primaryParamsBuffer !== null) {
      this.accounting?.destroyedPhysical(this.primaryParamsBuffer);
      this.primaryParamsBuffer.destroy();
      this.primaryParamsBuffer = null;
    }
    if (this.shadowParamsBuffer !== null) {
      this.accounting?.destroyedPhysical(this.shadowParamsBuffer);
      this.shadowParamsBuffer.destroy();
      this.shadowParamsBuffer = null;
    }
    this.primaryPipelineCullBack = null;
    this.primaryPipelineCullNone = null;
    this.velocityPipelineCullBack = null;
    this.velocityPipelineCullNone = null;
    this.shadowPipelineCullBack = null;
    this.shadowPipelineCullNone = null;
    this.primaryLayout = null;
    this.shadowLayout = null;
  }
}
