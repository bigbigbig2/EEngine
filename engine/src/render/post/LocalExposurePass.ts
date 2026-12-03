/**
 * Unreal Engine 5-aligned 3D Bilateral Grid Local Exposure & Clarity (`PostProcessLocalExposure.usf`).
 *
 * Pipeline (0 extra fullscreen color copies; fuses directly into `SurfacePresentPass` @binding(10)):
 *   1. `LocalExposure/clear_splat` — zeros the `64x36x32` x 2 `u32` fixed-point splat buffer (`576 KiB`).
 *   2. `LocalExposure/splat`       — quarter-res (`W/4 x H/4`) race-free `atomicAdd` splat of shifted
 *                                    exposed log2 luminance with 2-tap Z interpolation.
 *   3. `LocalExposure/blur_x`      — converts fixed-point splat to `(weighted_logLum, weight)` and blurs X (`spatialSigma`).
 *   4. `LocalExposure/blur_y`      — separable Gaussian blur along Y (`spatialSigma`).
 *   5. `LocalExposure/blur_z`      — separable Gaussian blur along Z (`rangeSigma`, edge-stopping -> 0 haloing!).
 *
 * Strictly honors Anchor A5: when `enabled === false`, `addToGraph()` returns `null` (0 Pass / 0 B).
 */
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import {
  DEFAULT_LOCAL_EXPOSURE_SETTINGS,
  type LocalExposureSettings
} from "./PostProcessSettings.js";

export const LOCAL_EXPOSURE_GRID_X = 64;
export const LOCAL_EXPOSURE_GRID_Y = 36;
export const LOCAL_EXPOSURE_GRID_Z = 32;
export const LOCAL_EXPOSURE_VOXEL_COUNT =
  LOCAL_EXPOSURE_GRID_X * LOCAL_EXPOSURE_GRID_Y * LOCAL_EXPOSURE_GRID_Z;
export const LOCAL_EXPOSURE_SPLAT_BYTES = LOCAL_EXPOSURE_VOXEL_COUNT * 8; // 2x u32 per voxel = 589,824 B
export const LOCAL_EXPOSURE_LOG_MIN = -10.0;
export const LOCAL_EXPOSURE_LOG_SPAN = 16.0;

const UNIFORM_BYTES = 48;
const UNIFORM_STRIDE = 256;
const UNIFORM_RING_SLOTS = 16;

const WGSL = /* wgsl */ `
const GRID_X: u32 = ${LOCAL_EXPOSURE_GRID_X}u;
const GRID_Y: u32 = ${LOCAL_EXPOSURE_GRID_Y}u;
const GRID_Z: u32 = ${LOCAL_EXPOSURE_GRID_Z}u;
const VOXEL_COUNT: u32 = ${LOCAL_EXPOSURE_VOXEL_COUNT}u;
const FIXED_SCALE: f32 = 1024.0;
const REC2020_LUMA: vec3f = vec3f(0.2627002, 0.6779981, 0.0593017);

struct LocalExposureUniforms {
  src_width: u32,
  src_height: u32,
  splat_width: u32,
  splat_height: u32,
  log_min: f32,
  log_span: f32,
  inv_log_span: f32,
  spatial_sigma: f32,
  range_sigma: f32,
  display_exposure: f32,
  pad0: f32,
  pad1: f32,
}

fn voxel_index(x: u32, y: u32, z: u32) -> u32 {
  return (z * GRID_Y + y) * GRID_X + x;
}

@group(0) @binding(0) var<storage, read_write> clear_splat_buf: array<u32>;

@compute @workgroup_size(256)
fn clear_splat(@builtin(global_invocation_id) id: vec3u) {
  let idx = id.x;
  if (idx >= VOXEL_COUNT) {
    return;
  }
  clear_splat_buf[idx * 2u] = 0u;
  clear_splat_buf[idx * 2u + 1u] = 0u;
}

@group(0) @binding(0) var scene_hdr: texture_2d<f32>;
@group(0) @binding(1) var<storage, read> adapted_exposure: array<f32>;
@group(0) @binding(2) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(3) var<uniform> params: LocalExposureUniforms;
@group(0) @binding(4) var<storage, read_write> splat_atomic: array<atomic<u32>>;

@compute @workgroup_size(8, 8)
fn splat(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= params.splat_width || id.y >= params.splat_height) {
    return;
  }
  let uv = (vec2f(id.xy) + vec2f(0.5)) / vec2f(f32(params.splat_width), f32(params.splat_height));
  let px = min(
    vec2u(uv * vec2f(f32(params.src_width), f32(params.src_height))),
    vec2u(max(params.src_width, 1u) - 1u, max(params.src_height, 1u) - 1u)
  );
  let raw = textureLoad(scene_hdr, vec2i(px), 0).rgb;
  let safe_raw = select(vec3f(0.0), max(raw, vec3f(0.0)), all(abs(raw) <= vec3f(3.402823e38)));
  let exp_scale = (adapted_exposure[0] / max(pre_exposure[0], 1e-6)) * params.display_exposure;
  let exposed = safe_raw * exp_scale;
  let luma = max(dot(exposed, REC2020_LUMA), 1e-5);
  let log_lum = log2(luma);
  let u_norm = clamp((log_lum - params.log_min) * params.inv_log_span, 0.0, 1.0);

  let gx = min(u32(uv.x * f32(GRID_X)), GRID_X - 1u);
  let gy = min(u32(uv.y * f32(GRID_Y)), GRID_Y - 1u);
  let gz_f = u_norm * f32(GRID_Z - 1u);
  let z0 = min(u32(floor(gz_f)), GRID_Z - 1u);
  let z1 = min(z0 + 1u, GRID_Z - 1u);
  let fz = gz_f - f32(z0);

  let w0 = 1.0 - fz;
  let w1 = fz;
  let q_w0 = u32(round(w0 * FIXED_SCALE));
  let q_u0 = u32(round(u_norm * w0 * FIXED_SCALE));
  let q_w1 = u32(round(w1 * FIXED_SCALE));
  let q_u1 = u32(round(u_norm * w1 * FIXED_SCALE));

  if (q_w0 > 0u) {
    let i0 = voxel_index(gx, gy, z0) * 2u;
    atomicAdd(&splat_atomic[i0], q_u0);
    atomicAdd(&splat_atomic[i0 + 1u], q_w0);
  }
  if (q_w1 > 0u) {
    let i1 = voxel_index(gx, gy, z1) * 2u;
    atomicAdd(&splat_atomic[i1], q_u1);
    atomicAdd(&splat_atomic[i1 + 1u], q_w1);
  }
}

@group(0) @binding(0) var<storage, read> splat_read: array<u32>;
@group(0) @binding(1) var blur_out_x: texture_storage_3d<rgba16float, write>;
@group(0) @binding(2) var<uniform> blur_x_params: LocalExposureUniforms;

fn read_splat_voxel(x: i32, y: i32, z: i32) -> vec2f {
  let cx = u32(clamp(x, 0, i32(GRID_X) - 1));
  let cy = u32(clamp(y, 0, i32(GRID_Y) - 1));
  let cz = u32(clamp(z, 0, i32(GRID_Z) - 1));
  let idx = voxel_index(cx, cy, cz) * 2u;
  let sum_u = f32(splat_read[idx]) / FIXED_SCALE;
  let sum_w = f32(splat_read[idx + 1u]) / FIXED_SCALE;
  if (sum_w <= 1e-5) {
    return vec2f(0.0, 0.0);
  }
  let weighted_log = blur_x_params.log_min * sum_w + sum_u * blur_x_params.log_span;
  return vec2f(weighted_log, sum_w);
}

fn gauss_weight(offset: f32, sigma: f32) -> f32 {
  let s = max(sigma, 0.25);
  return exp(-0.5 * (offset * offset) / (s * s));
}

@compute @workgroup_size(4, 4, 4)
fn blur_x(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= GRID_X || id.y >= GRID_Y || id.z >= GRID_Z) {
    return;
  }
  let p = vec3i(id);
  let sigma = blur_x_params.spatial_sigma;
  var acc = vec2f(0.0);
  var w_norm = 0.0;
  for (var dx = -3; dx <= 3; dx++) {
    let w = gauss_weight(f32(dx), sigma);
    acc += read_splat_voxel(p.x + dx, p.y, p.z) * w;
    w_norm += w;
  }
  textureStore(blur_out_x, p, vec4f(acc / max(w_norm, 1e-5), 0.0, 0.0));
}

@group(0) @binding(0) var grid_in: texture_3d<f32>;
@group(0) @binding(1) var grid_out: texture_storage_3d<rgba16float, write>;
@group(0) @binding(2) var<uniform> blur_params: LocalExposureUniforms;

@compute @workgroup_size(4, 4, 4)
fn blur_y(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= GRID_X || id.y >= GRID_Y || id.z >= GRID_Z) {
    return;
  }
  let p = vec3i(id);
  let sigma = blur_params.spatial_sigma;
  var acc = vec2f(0.0);
  var w_norm = 0.0;
  for (var dy = -3; dy <= 3; dy++) {
    let cy = clamp(p.y + dy, 0, i32(GRID_Y) - 1);
    let w = gauss_weight(f32(dy), sigma);
    acc += textureLoad(grid_in, vec3i(p.x, cy, p.z), 0).rg * w;
    w_norm += w;
  }
  textureStore(grid_out, p, vec4f(acc / max(w_norm, 1e-5), 0.0, 0.0));
}

@compute @workgroup_size(4, 4, 4)
fn blur_z(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= GRID_X || id.y >= GRID_Y || id.z >= GRID_Z) {
    return;
  }
  let p = vec3i(id);
  let sigma = blur_params.range_sigma;
  var acc = vec2f(0.0);
  var w_norm = 0.0;
  for (var dz = -2; dz <= 2; dz++) {
    let cz = clamp(p.z + dz, 0, i32(GRID_Z) - 1);
    let w = gauss_weight(f32(dz), sigma);
    acc += textureLoad(grid_in, vec3i(p.x, p.y, cz), 0).rg * w;
    w_norm += w;
  }
  textureStore(grid_out, p, vec4f(acc / max(w_norm, 1e-5), 0.0, 0.0));
}
`;

export interface LocalExposureDynamicParams {
  readonly settings?: Readonly<LocalExposureSettings>;
  readonly displayExposure?: number;
}

export interface LocalExposureGraphInput {
  readonly scene: ResourceId;
  readonly adaptedExposure: ResourceId;
  readonly preExposure: ResourceId;
  readonly width: number;
  readonly height: number;
  readonly enabled?: boolean;
  readonly settings?: Readonly<LocalExposureSettings>;
  readonly displayExposure?: number;
  readonly bindDynamic?: LocalExposureDynamicParams;
}

/**
 * Lazy GPU owner for UE5 64x36x32 3D Bilateral Grid Local Exposure & Clarity.
 * Strictly A5: 0 GPU allocations and 0 FrameGraph passes when disabled.
 */
export class LocalExposurePass {
  private clearLayout?: GPUBindGroupLayout;
  private splatLayout?: GPUBindGroupLayout;
  private blurXLayout?: GPUBindGroupLayout;
  private blurYZLayout?: GPUBindGroupLayout;
  private clearPipeline?: PreparedComputePipeline;
  private splatPipeline?: PreparedComputePipeline;
  private blurXPipeline?: PreparedComputePipeline;
  private blurYPipeline?: PreparedComputePipeline;
  private blurZPipeline?: PreparedComputePipeline;
  private uniformBuffer: GPUBuffer | null = null;
  private uniformSlot = 0;
  private readonly uniformRaw = new ArrayBuffer(UNIFORM_BYTES);
  private readonly uniformU32 = new Uint32Array(this.uniformRaw);
  private readonly uniformF32 = new Float32Array(this.uniformRaw);
  private readonly bindGroups = new GpuBindGroupCache();
  private destroyed = false;

  constructor(private readonly device: GPUDevice) {}

  private ensurePipelines(): void {
    if (this.clearPipeline) {
      return;
    }
    if (this.destroyed) {
      throw new Error("LocalExposurePass is destroyed");
    }
    const module = this.device.createShaderModule({
      label: "LocalExposure/3D bilateral grid",
      code: WGSL
    });
    this.clearLayout = this.device.createBindGroupLayout({
      label: "LocalExposure/clear layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
      ]
    });
    this.splatLayout = this.device.createBindGroupLayout({
      label: "LocalExposure/splat layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        {
          binding: 3,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: UNIFORM_BYTES }
        },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
      ]
    });
    this.blurXLayout = this.device.createBindGroupLayout({
      label: "LocalExposure/blurX layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "3d" }
        },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: UNIFORM_BYTES }
        }
      ]
    });
    this.blurYZLayout = this.device.createBindGroupLayout({
      label: "LocalExposure/blurYZ layout",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: "float", viewDimension: "3d" }
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "3d" }
        },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: UNIFORM_BYTES }
        }
      ]
    });

    this.clearPipeline = new PreparedComputePipeline(this.device, {
      label: "LocalExposure/clear_splat",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.clearLayout] }),
      compute: { module, entryPoint: "clear_splat" }
    });
    this.splatPipeline = new PreparedComputePipeline(this.device, {
      label: "LocalExposure/splat",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.splatLayout] }),
      compute: { module, entryPoint: "splat" }
    });
    this.blurXPipeline = new PreparedComputePipeline(this.device, {
      label: "LocalExposure/blur_x",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.blurXLayout] }),
      compute: { module, entryPoint: "blur_x" }
    });
    this.blurYPipeline = new PreparedComputePipeline(this.device, {
      label: "LocalExposure/blur_y",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.blurYZLayout] }),
      compute: { module, entryPoint: "blur_y" }
    });
    this.blurZPipeline = new PreparedComputePipeline(this.device, {
      label: "LocalExposure/blur_z",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.blurYZLayout] }),
      compute: { module, entryPoint: "blur_z" }
    });
  }

  async preparePipelines(): Promise<void> {
    this.ensurePipelines();
    await Promise.all([
      this.clearPipeline!.prepare(),
      this.splatPipeline!.prepare(),
      this.blurXPipeline!.prepare(),
      this.blurYPipeline!.prepare(),
      this.blurZPipeline!.prepare()
    ]);
  }

  private obtainUniformBuffer(): GPUBuffer {
    if (!this.uniformBuffer) {
      this.uniformBuffer = this.device.createBuffer({
        label: "LocalExposure/uniforms ring",
        size: UNIFORM_RING_SLOTS * UNIFORM_STRIDE,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
    }
    return this.uniformBuffer;
  }

  private writeUniformSlot(
    srcWidth: number,
    srcHeight: number,
    splatWidth: number,
    splatHeight: number,
    settings: Readonly<LocalExposureSettings>,
    displayExposure: number
  ): { buffer: GPUBuffer; offset: number } {
    const buffer = this.obtainUniformBuffer();
    const slot = this.uniformSlot;
    this.uniformSlot = (this.uniformSlot + 1) % UNIFORM_RING_SLOTS;
    const offset = slot * UNIFORM_STRIDE;
    this.uniformU32[0] = srcWidth >>> 0;
    this.uniformU32[1] = srcHeight >>> 0;
    this.uniformU32[2] = splatWidth >>> 0;
    this.uniformU32[3] = splatHeight >>> 0;
    this.uniformF32[4] = LOCAL_EXPOSURE_LOG_MIN;
    this.uniformF32[5] = LOCAL_EXPOSURE_LOG_SPAN;
    this.uniformF32[6] = 1.0 / LOCAL_EXPOSURE_LOG_SPAN;
    this.uniformF32[7] = settings.spatialSigma;
    this.uniformF32[8] = settings.rangeSigma;
    this.uniformF32[9] = displayExposure;
    this.uniformF32[10] = 0;
    this.uniformF32[11] = 0;
    this.device.queue.writeBuffer(buffer, offset, this.uniformRaw);
    return { buffer, offset };
  }

  /** Returns the `64x36x32` `rgba16float` 3D bilateral grid ResourceId, or `null` when disabled (A5). */
  addToGraph(graph: FrameGraph, input: LocalExposureGraphInput): ResourceId | null {
    if (input.enabled === false || (input.settings !== undefined && !input.settings.enabled)) {
      return null;
    }
    const splatWidth = Math.max(1, Math.ceil(input.width / 4));
    const splatHeight = Math.max(1, Math.ceil(input.height / 4));

    let splatBufId = -1;
    let gridAId = -1;
    let gridBId = -1;
    let gridFinalId = -1;

    const passNode = graph.add(
      "LocalExposure/3D bilateral grid",
      input.bindDynamic ?? {},
      (data, res, ctx) => {
        this.ensurePipelines();
        const command = ctx.encoder as GPUCommandContext;
        const dyn = input.bindDynamic ? (data as LocalExposureDynamicParams | undefined) : undefined;
        const settings = dyn?.settings ?? input.settings ?? DEFAULT_LOCAL_EXPOSURE_SETTINGS;
        const displayExposure = dyn?.displayExposure ?? input.displayExposure ?? 1.0;

        const { buffer: ubo, offset: dynOff } = this.writeUniformSlot(
          input.width,
          input.height,
          splatWidth,
          splatHeight,
          settings,
          displayExposure
        );
        const uboEntry = { buffer: ubo, offset: 0, size: UNIFORM_BYTES };
        const splatBuf = res.get(splatBufId) as GPUBuffer;
        const gridAView = (res.get(gridAId) as GPUTexture).createView({ dimension: "3d" });
        const gridBView = (res.get(gridBId) as GPUTexture).createView({ dimension: "3d" });
        const gridFinalView = (res.get(gridFinalId) as GPUTexture).createView({ dimension: "3d" });

        // 1. Clear splat buffer
        const clearBg = this.bindGroups.create(this.device, {
          layout: this.clearLayout!,
          entries: [{ binding: 0, resource: { buffer: splatBuf } }]
        });
        const pClear = beginNativeComputePass(command, 167, { label: "LocalExposure/clear_splat" });
        pClear.setPipeline(this.clearPipeline!.requirePrepared());
        pClear.setBindGroup(0, clearBg);
        pClear.dispatchWorkgroups(Math.ceil(LOCAL_EXPOSURE_VOXEL_COUNT / 256));
        pClear.end();

        // 2. Quarter-res atomic fixed-point splat into 64x36x32 bilateral grid
        const splatBg = this.bindGroups.create(this.device, {
          layout: this.splatLayout!,
          entries: [
            { binding: 0, resource: resolveTextureView(res.get(input.scene)) },
            { binding: 1, resource: { buffer: res.get(input.adaptedExposure) as GPUBuffer } },
            { binding: 2, resource: { buffer: res.get(input.preExposure) as GPUBuffer } },
            { binding: 3, resource: uboEntry },
            { binding: 4, resource: { buffer: splatBuf } }
          ]
        });
        const pSplat = beginNativeComputePass(command, 167, { label: "LocalExposure/splat" });
        pSplat.setPipeline(this.splatPipeline!.requirePrepared());
        pSplat.setBindGroup(0, splatBg, [dynOff]);
        pSplat.dispatchWorkgroups(Math.ceil(splatWidth / 8), Math.ceil(splatHeight / 8));
        pSplat.end();

        const gx = Math.ceil(LOCAL_EXPOSURE_GRID_X / 4);
        const gy = Math.ceil(LOCAL_EXPOSURE_GRID_Y / 4);
        const gz = Math.ceil(LOCAL_EXPOSURE_GRID_Z / 4);

        // 3. Separable X blur (splat u32 -> 3D rgba16float grid A)
        const blurXBg = this.bindGroups.create(this.device, {
          layout: this.blurXLayout!,
          entries: [
            { binding: 0, resource: { buffer: splatBuf } },
            { binding: 1, resource: gridAView },
            { binding: 2, resource: uboEntry }
          ]
        });
        const pX = beginNativeComputePass(command, 168, { label: "LocalExposure/blur_x" });
        pX.setPipeline(this.blurXPipeline!.requirePrepared());
        pX.setBindGroup(0, blurXBg, [dynOff]);
        pX.dispatchWorkgroups(gx, gy, gz);
        pX.end();

        // 4. Separable Y blur (grid A -> grid B)
        const blurYBg = this.bindGroups.create(this.device, {
          layout: this.blurYZLayout!,
          entries: [
            { binding: 0, resource: gridAView },
            { binding: 1, resource: gridBView },
            { binding: 2, resource: uboEntry }
          ]
        });
        const pY = beginNativeComputePass(command, 168, { label: "LocalExposure/blur_y" });
        pY.setPipeline(this.blurYPipeline!.requirePrepared());
        pY.setBindGroup(0, blurYBg, [dynOff]);
        pY.dispatchWorkgroups(gx, gy, gz);
        pY.end();

        // 5. Separable Z bilateral range blur (grid B -> final 3D grid consumed by SurfacePresentPass)
        const blurZBg = this.bindGroups.create(this.device, {
          layout: this.blurYZLayout!,
          entries: [
            { binding: 0, resource: gridBView },
            { binding: 1, resource: gridFinalView },
            { binding: 2, resource: uboEntry }
          ]
        });
        const pZ = beginNativeComputePass(command, 169, { label: "LocalExposure/blur_z" });
        pZ.setPipeline(this.blurZPipeline!.requirePrepared());
        pZ.setBindGroup(0, blurZBg, [dynOff]);
        pZ.dispatchWorkgroups(gx, gy, gz);
        pZ.end();
      }
    );

    passNode.read(input.scene);
    passNode.read(input.adaptedExposure);
    passNode.read(input.preExposure);

    splatBufId = passNode.create("LocalExposure/splat_u32", {
      kind: "transient_buffer",
      size: LOCAL_EXPOSURE_SPLAT_BYTES,
      usage: GPUBufferUsage.STORAGE
    });
    const gridDesc = {
      kind: "transient_texture" as const,
      dimension: "3d" as const,
      width: LOCAL_EXPOSURE_GRID_X,
      height: LOCAL_EXPOSURE_GRID_Y,
      depthOrArrayLayers: LOCAL_EXPOSURE_GRID_Z,
      format: "rgba16float" as const,
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
    };
    gridAId = passNode.create("LocalExposure/gridA", gridDesc);
    gridBId = passNode.create("LocalExposure/gridB", gridDesc);
    gridFinalId = passNode.create("LocalExposure/gridFinal", gridDesc);
    return gridFinalId;
  }

  destroy(): void {
    this.destroyed = true;
    this.uniformBuffer?.destroy();
    this.uniformBuffer = null;
    this.bindGroups.clear();
  }
}

export const LOCAL_EXPOSURE_WGSL = WGSL;
