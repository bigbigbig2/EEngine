import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import { GpuBindGroupCache } from "../gpu/GpuBindGroupResourceCache.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting, ResourceHandle } from "../gpu/ResourceAccounting.js";
import { LINEAR_REC2020_TO_REC709_WGSL } from "../shaders/working_color.js";

export const PREV_LIT_CAPTURE_WGSL = /* wgsl */ `
${LINEAR_REC2020_TO_REC709_WGSL}

@group(0) @binding(0) var prev_lit_instance_id: texture_2d<u32>;
@group(0) @binding(1) var prev_lit_hdr_in: texture_2d<f32>;
@group(0) @binding(2) var prev_lit_depth_in: texture_depth_2d;
@group(0) @binding(3) var<storage, read> prev_lit_pre_exposure: array<f32>;
@group(0) @binding(4) var prev_lit_hdr_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var prev_lit_depth_out: texture_storage_2d<r32float, write>;

@compute @workgroup_size(8, 8)
fn capture_prev_lit_half(@builtin(global_invocation_id) id: vec3u) {
  let outDims = textureDimensions(prev_lit_hdr_out);
  if any(id.xy >= outDims) {
    return;
  }
  let inDims = textureDimensions(prev_lit_hdr_in, 0);
  let base = id.xy * 2u;
  let preExp = max(prev_lit_pre_exposure[0], 1.0e-4);
  let invPreExp = 1.0 / preExp;

  // Pick nearest valid opaque reverse-Z pixel in the 2x2 footprint as anchor so thin foreground
  // edges and unlit light fixtures keep crisp depth & full dynamic range for both GI and Reflections.
  var bestZ = 0.0;
  var bestId = 0xffffffffu;
  var zs: array<f32, 4>;
  var ids: array<u32, 4>;
  var pxs: array<vec2i, 4>;
  for (var k = 0u; k < 4u; k++) {
    let px = vec2i(min(base + vec2u(k & 1u, k >> 1u), inDims - vec2u(1u)));
    pxs[k] = px;
    let z = textureLoad(prev_lit_depth_in, px, 0);
    let instId = textureLoad(prev_lit_instance_id, px, 0).x;
    zs[k] = z;
    ids[k] = instId;
    if z > bestZ && z <= 1.0 && instId != 0xffffffffu {
      bestZ = z;
      bestId = instId;
    }
  }
  if !(bestZ > 0.0 && bestZ <= 1.0) || bestId == 0xffffffffu {
    textureStore(prev_lit_hdr_out, vec2i(id.xy), vec4f(0.0));
    textureStore(prev_lit_depth_out, vec2i(id.xy), vec4f(0.0));
    return;
  }

  var rgbSum = vec3f(0.0);
  var viSum = vec3f(0.0);
  var count = 0.0;
  let tol = bestZ * 0.03;
  for (var k = 0u; k < 4u; k++) {
    let z = zs[k];
    if z > 0.0 && z <= 1.0 && ids[k] == bestId && abs(z - bestZ) <= tol {
      let texel = textureLoad(prev_lit_hdr_in, pxs[k], 0);
      let raw = texel.rgb * invPreExp;
      let rec709 = max(eengine_linear_rec2020_to_rec709(raw), vec3f(0.0));
      if all(rec709 == rec709) && all(rec709 < vec3f(1.0e20)) {
        let rgb = min(rec709, vec3f(65000.0));
        rgbSum += rgb;
        // HDR alpha = view-independent luminance fraction written by deferred lighting (other writers: 1).
        viSum += rgb * saturate(texel.a);
        count += 1.0;
      }
    }
  }
  let meanRgb = select(vec3f(0.0), clamp(rgbSum / max(count, 1.0), vec3f(0.0), vec3f(65000.0)), count > 0.0);
  // Alpha: 0 = invalid; 1 + f = valid, f = view-independent luminance fraction of meanRgb (M1 2026-12-11).
  // Consumers test validity with a > 0.5 (SSSR, mip downsample); GI screen hits use f (mip 0 only).
  let lumSum = dot(rgbSum, vec3f(0.2126, 0.7152, 0.0722));
  let viFraction = select(1.0, saturate(dot(viSum, vec3f(0.2126, 0.7152, 0.0722)) / lumSum), lumSum > 1.0e-12);
  textureStore(prev_lit_hdr_out, vec2i(id.xy), vec4f(meanRgb, select(0.0, 1.0 + viFraction, count > 0.0)));
  textureStore(prev_lit_depth_out, vec2i(id.xy), vec4f(bestZ, 0.0, 0.0, 0.0));
}
`;

export const PREV_LIT_MIP_DOWNSAMPLE_WGSL = /* wgsl */ `
@group(0) @binding(0) var src_mip: texture_2d<f32>;
@group(0) @binding(1) var dst_mip: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn downsample_prev_lit_mip(@builtin(global_invocation_id) id: vec3u) {
  let dst_dims = textureDimensions(dst_mip);
  if any(id.xy >= dst_dims) {
    return;
  }
  let src_dims = textureDimensions(src_mip, 0);
  let base = id.xy * 2u;
  var sum_rgb = vec3f(0.0);
  var sum_w = 0.0;
  var valid_cnt = 0.0;
  for (var dy = 0u; dy < 2u; dy++) {
    for (var dx = 0u; dx < 2u; dx++) {
      let p = min(base + vec2u(dx, dy), src_dims - vec2u(1u));
      let s = textureLoad(src_mip, vec2i(p), 0);
      if s.a > 0.5 {
        let raw = max(s.rgb, vec3f(0.0));
        // Card E H31: unbiased uniform box average preserves expectation across high-variance reflection mips
        // (removes Karis 1/(1 + 0.02*lum) luminance-dependent darkening while retaining finite FP16 clamp).
        let rgb = select(vec3f(0.0), clamp(raw, vec3f(0.0), vec3f(65000.0)), all(raw == raw) && all(abs(raw) <= vec3f(3.402823e38)));
        sum_rgb += rgb;
        sum_w += 1.0;
        valid_cnt += 1.0;
      }
    }
  }
  let out_rgb = select(vec3f(0.0), clamp(sum_rgb / max(sum_w, 1.0e-6), vec3f(0.0), vec3f(65000.0)), valid_cnt > 0.0);
  textureStore(dst_mip, vec2i(id.xy), vec4f(out_rgb, select(0.0, 1.0, valid_cnt > 0.0)));
}
`;

interface PrevLitPipelines {
  readonly capture: GPUComputePipeline;
  readonly downsample: GPUComputePipeline;
}

const capturePipelines = new WeakMap<GPUDevice, Promise<PrevLitPipelines>>();

function compileCapturePipeline(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal
): Promise<PrevLitPipelines> {
  let pending = capturePipelines.get(device);
  if (pending === undefined) {
    const capModule = device.createShaderModule({ label: "Capture/previous lit half", code: PREV_LIT_CAPTURE_WGSL });
    const mipModule = device.createShaderModule({ label: "Capture/previous lit mip", code: PREV_LIT_MIP_DOWNSAMPLE_WGSL });
    const queue = PipelineCompilationQueue.forDevice(device);
    pending = Promise.all([
      queue.run(
        () =>
          device.createComputePipelineAsync({
            label: "Capture/previous lit half",
            layout: "auto",
            compute: { module: capModule, entryPoint: "capture_prev_lit_half" },
          }),
        "Capture/previous lit half",
        priority
      ),
      queue.run(
        () =>
          device.createComputePipelineAsync({
            label: "Capture/previous lit mip",
            layout: "auto",
            compute: { module: mipModule, entryPoint: "downsample_prev_lit_mip" },
          }),
        "Capture/previous lit mip",
        priority
      ),
    ]).then(([capture, downsample]) => ({ capture, downsample }));
    capturePipelines.set(device, pending);
    void pending.catch(() => {
      capturePipelines.delete(device);
    });
  }
  return pending;
}

export interface PrevLitHistorySnapshot {
  readonly hdr: GPUTexture;
  readonly hdrView: GPUTextureView;
  readonly depth: GPUTexture;
  readonly depthView: GPUTextureView;
  readonly width: number;
  readonly height: number;
  readonly valid: boolean;
  readonly viewProjection: Float32Array;
}

/**
 * Shared half-res previous-frame lit HDR + depth history (`rgba16float` 3.96 MiB + `r32float` 1.98 MiB @ 1080p).
 * Consumed by BOTH Wave 3 GI (`GI/screen hit resolve`, with inline Lumen soft-knee) AND Wave 3 Unified
 * Reflections (`Refl/Trace`, full dynamic range), eliminating both GI's private `rgba32uint` lit history
 * and SSSR's `16.59 MiB` full-res corrected opaque copy. Allocated lazily ONLY when GI or Reflections run.
 */
export class PrevLitHistory {
  private hdrTex: GPUTexture | null = null;
  private hdrView: GPUTextureView | null = null;
  private hdrMipViews: GPUTextureView[] = [];
  private mipCount = 1;
  private depthTex: GPUTexture | null = null;
  private depthView: GPUTextureView | null = null;
  private dummyHdrTex: GPUTexture | null = null;
  private dummyHdrView: GPUTextureView | null = null;
  private dummyDepthTex: GPUTexture | null = null;
  private dummyDepthView: GPUTextureView | null = null;
  private width = 0;
  private height = 0;
  private readonly handles: ResourceHandle[] = [];
  private readonly dummyHandles: ResourceHandle[] = [];
  private readonly bindGroups = new GpuBindGroupCache(32);
  private readonly views = new WeakMap<GPUTexture, GPUTextureView>();
  private pipeline: GPUComputePipeline | null = null;
  private mipPipeline: GPUComputePipeline | null = null;
  private pipelinePending: Promise<void> | null = null;
  private capturedViewFrame = -2;
  private readonly capturedViewProjection = new Float32Array(16);
  private lastFence: Promise<void> = Promise.resolve();
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    this.pipelinePending = compileCapturePipeline(device)
      .then((pipelines) => {
        if (!this.destroyed) {
          this.pipeline = pipelines.capture;
          this.mipPipeline = pipelines.downsample;
        }
      }, () => undefined)
      .finally(() => {
        this.pipelinePending = null;
      });
  }

  private viewOf(texture: GPUTexture): GPUTextureView {
    let view = this.views.get(texture);
    if (view === undefined) {
      view = texture.createView();
      this.views.set(texture, view);
    }
    return view;
  }

  private ensureDummy(): { hdr: GPUTexture; hdrView: GPUTextureView; depth: GPUTexture; depthView: GPUTextureView } {
    if (this.dummyHdrTex === null) {
      this.dummyHdrTex = this.device.createTexture({
        label: "PrevLitHistory/dummy hdr",
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      this.dummyHdrView = this.dummyHdrTex.createView();
      this.dummyDepthTex = this.device.createTexture({
        label: "PrevLitHistory/dummy depth",
        size: [1, 1],
        format: "r32float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      this.dummyDepthView = this.dummyDepthTex.createView();
      if (this.accounting !== undefined) {
        this.dummyHandles.push(
          this.accounting.created(
            { kind: "texture", category: "resident", owner: "Shared/prev lit half", label: this.dummyHdrTex.label, bytes: 8 },
            this.dummyHdrTex
          ),
          this.accounting.created(
            { kind: "texture", category: "resident", owner: "Shared/prev lit half", label: this.dummyDepthTex.label, bytes: 4 },
            this.dummyDepthTex
          )
        );
      }
    }
    return {
      hdr: this.dummyHdrTex,
      hdrView: this.dummyHdrView!,
      depth: this.dummyDepthTex!,
      depthView: this.dummyDepthView!,
    };
  }

  ensure(internalWidth: number, internalHeight: number): void {
    if (this.destroyed) return;
    const halfW = Math.max(1, Math.ceil(internalWidth / 2));
    const halfH = Math.max(1, Math.ceil(internalHeight / 2));
    if (this.hdrTex !== null && this.width === halfW && this.height === halfH) {
      return;
    }
    this.releaseTextures();
    this.width = halfW;
    this.height = halfH;
    this.mipCount = Math.min(4, Math.floor(Math.log2(Math.max(1, Math.min(halfW, halfH)))) + 1);
    this.capturedViewFrame = -2;
    this.hdrTex = this.device.createTexture({
      label: "PrevLitHistory/hdr half",
      size: [halfW, halfH],
      mipLevelCount: this.mipCount,
      format: "rgba16float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    this.hdrView = this.hdrTex.createView();
    this.hdrMipViews = [];
    let hdrBytes = 0;
    for (let m = 0; m < this.mipCount; m++) {
      this.hdrMipViews.push(this.hdrTex.createView({ baseMipLevel: m, mipLevelCount: 1 }));
      hdrBytes += Math.max(1, halfW >> m) * Math.max(1, halfH >> m) * 8;
    }
    this.depthTex = this.device.createTexture({
      label: "PrevLitHistory/depth half",
      size: [halfW, halfH],
      format: "r32float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    this.depthView = this.depthTex.createView();
    if (this.accounting !== undefined) {
      this.handles.push(
        this.accounting.created(
          { kind: "texture", category: "history", owner: "Shared/prev lit half", label: this.hdrTex.label, bytes: hdrBytes },
          this.hdrTex
        ),
        this.accounting.created(
          { kind: "texture", category: "history", owner: "Shared/prev lit half", label: this.depthTex.label, bytes: halfW * halfH * 4 },
          this.depthTex
        )
      );
    }
  }

  snapshot(
    currentViewFrame: number,
    resetHistory: boolean,
    internalWidth?: number,
    internalHeight?: number
  ): PrevLitHistorySnapshot {
    if (internalWidth !== undefined && internalHeight !== undefined) {
      this.ensure(internalWidth, internalHeight);
    }
    if (this.hdrTex === null || this.depthTex === null) {
      const dummy = this.ensureDummy();
      return {
        hdr: dummy.hdr,
        hdrView: dummy.hdrView,
        depth: dummy.depth,
        depthView: dummy.depthView,
        width: 1,
        height: 1,
        valid: false,
        viewProjection: this.capturedViewProjection,
      };
    }
    const valid = !resetHistory && this.capturedViewFrame === currentViewFrame - 1;
    return {
      hdr: this.hdrTex,
      hdrView: this.hdrView!,
      depth: this.depthTex,
      depthView: this.depthView!,
      width: this.width,
      height: this.height,
      valid,
      viewProjection: this.capturedViewProjection,
    };
  }

  invalidate(): void {
    this.capturedViewFrame = -2;
  }

  encodeCapture(
    command: GPUCommandContext,
    input: {
      readonly viewFrameIndex: number;
      readonly viewProjection: ArrayLike<number>;
      readonly source: {
        readonly litColor: GPUTexture;
        readonly depth: GPUTexture;
        readonly instanceId: GPUTexture;
        readonly preExposure: GPUBuffer;
      } | null;
      readonly hold?: boolean;
    }
  ): void {
    if (this.destroyed || this.pipeline === null) {
      return;
    }
    const rollbackFrame = this.capturedViewFrame;
    const rollbackVp = new Float32Array(this.capturedViewProjection);
    if (input.source !== null) {
      this.ensure(input.source.litColor.width, input.source.litColor.height);
      const group = this.bindGroups.create(this.device, {
        layout: this.pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: this.viewOf(input.source.instanceId) },
          { binding: 1, resource: this.viewOf(input.source.litColor) },
          { binding: 2, resource: this.viewOf(input.source.depth) },
          { binding: 3, resource: { buffer: input.source.preExposure, size: 4 } },
          { binding: 4, resource: this.hdrMipViews[0]! },
          { binding: 5, resource: this.depthView! },
        ],
      });
      const pass = command.beginComputePass({ label: "GI/CaptureLit" }, 243);
      pass.setPipeline(this.pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
      if (this.mipPipeline !== null && this.mipCount > 1) {
        pass.setPipeline(this.mipPipeline);
        for (let m = 1; m < this.mipCount; m++) {
          const mw = Math.max(1, this.width >> m);
          const mh = Math.max(1, this.height >> m);
          const mipGroup = this.bindGroups.create(this.device, {
            layout: this.mipPipeline.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: this.hdrMipViews[m - 1]! },
              { binding: 1, resource: this.hdrMipViews[m]! },
            ],
          });
          pass.setBindGroup(0, mipGroup);
          pass.dispatchWorkgroups(Math.ceil(mw / 8), Math.ceil(mh / 8));
        }
      }
      pass.end();
      this.capturedViewFrame = input.viewFrameIndex;
      for (let i = 0; i < 16; i++) {
        this.capturedViewProjection[i] = input.viewProjection[i] ?? 0;
      }
    } else if (input.hold === true) {
      // Debug view overwrote nativeHdr with non-HDR false color: preserve the last valid lit
      // capture and its original viewProjection so GI/SSSR reprojection keeps working cleanly.
      if (this.hdrTex !== null && this.capturedViewFrame >= 0) {
        this.capturedViewFrame = input.viewFrameIndex;
      }
    } else {
      this.capturedViewFrame = -2;
    }
    command.observeSubmission({
      submitted: (fence) => {
        this.lastFence = fence;
      },
      aborted: () => {
        if (this.destroyed) return;
        this.capturedViewFrame = rollbackFrame;
        this.capturedViewProjection.set(rollbackVp);
      },
      failed: () => {},
    });
  }

  /** Releases half-res lit history and dummy textures after the given fence (0 B when neither GI nor SSSR is active). */
  release(fence: Promise<unknown> = this.lastFence): void {
    this.releaseTextures(fence);
    const oldDummyHdr = this.dummyHdrTex;
    const oldDummyDepth = this.dummyDepthTex;
    const oldDummyHandles = this.dummyHandles.splice(0);
    this.dummyHdrTex = null;
    this.dummyHdrView = null;
    this.dummyDepthTex = null;
    this.dummyDepthView = null;
    if (oldDummyHdr === null && oldDummyDepth === null) {
      return;
    }
    for (const h of oldDummyHandles) {
      this.accounting?.setState(h, "retiring");
    }
    const dispose = (): void => {
      oldDummyHdr?.destroy();
      oldDummyDepth?.destroy();
      for (const h of oldDummyHandles) {
        this.accounting?.destroyed(h);
      }
    };
    void Promise.all([this.lastFence, fence]).then(dispose, dispose);
  }

  private releaseTextures(fence: Promise<unknown> = this.lastFence): void {
    this.bindGroups.clear();
    const oldHdr = this.hdrTex;
    const oldDepth = this.depthTex;
    const oldHandles = this.handles.splice(0);
    this.hdrTex = null;
    this.hdrView = null;
    this.hdrMipViews = [];
    this.mipCount = 1;
    this.depthTex = null;
    this.depthView = null;
    this.width = 0;
    this.height = 0;
    this.capturedViewFrame = -2;
    if (oldHdr === null && oldDepth === null) {
      return;
    }
    for (const handle of oldHandles) {
      this.accounting?.setState(handle, "retiring");
    }
    const release = (): void => {
      oldHdr?.destroy();
      oldDepth?.destroy();
      for (const handle of oldHandles) {
        this.accounting?.destroyed(handle);
      }
    };
    void Promise.all([this.lastFence, fence]).then(release, release);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.release(this.lastFence);
  }
}
