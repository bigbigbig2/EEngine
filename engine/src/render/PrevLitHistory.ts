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
  var count = 0.0;
  let tol = bestZ * 0.03;
  for (var k = 0u; k < 4u; k++) {
    let z = zs[k];
    if z > 0.0 && z <= 1.0 && ids[k] == bestId && abs(z - bestZ) <= tol {
      let raw = textureLoad(prev_lit_hdr_in, pxs[k], 0).rgb * invPreExp;
      let rec709 = max(eengine_linear_rec2020_to_rec709(raw), vec3f(0.0));
      if all(rec709 == rec709) && all(rec709 < vec3f(1.0e20)) {
        rgbSum += min(rec709, vec3f(65000.0));
        count += 1.0;
      }
    }
  }
  let meanRgb = select(vec3f(0.0), clamp(rgbSum / max(count, 1.0), vec3f(0.0), vec3f(65000.0)), count > 0.0);
  textureStore(prev_lit_hdr_out, vec2i(id.xy), vec4f(meanRgb, select(0.0, 1.0, count > 0.0)));
  textureStore(prev_lit_depth_out, vec2i(id.xy), vec4f(bestZ, 0.0, 0.0, 0.0));
}
`;

const capturePipelines = new WeakMap<GPUDevice, Promise<GPUComputePipeline>>();

function compileCapturePipeline(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal
): Promise<GPUComputePipeline> {
  let pending = capturePipelines.get(device);
  if (pending === undefined) {
    const module = device.createShaderModule({ label: "Capture/previous lit half", code: PREV_LIT_CAPTURE_WGSL });
    const queue = PipelineCompilationQueue.forDevice(device);
    pending = queue.run(
      () =>
        device.createComputePipelineAsync({
          label: "Capture/previous lit half",
          layout: "auto",
          compute: { module, entryPoint: "capture_prev_lit_half" },
        }),
      "Capture/previous lit half",
      priority
    );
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
  private depthTex: GPUTexture | null = null;
  private depthView: GPUTextureView | null = null;
  private dummyHdrTex: GPUTexture | null = null;
  private dummyHdrView: GPUTextureView | null = null;
  private dummyDepthTex: GPUTexture | null = null;
  private dummyDepthView: GPUTextureView | null = null;
  private width = 0;
  private height = 0;
  private readonly handles: ResourceHandle[] = [];
  private readonly bindGroups = new GpuBindGroupCache(32);
  private readonly views = new WeakMap<GPUTexture, GPUTextureView>();
  private pipeline: GPUComputePipeline | null = null;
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
      .then((pipeline) => {
        if (!this.destroyed) {
          this.pipeline = pipeline;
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
    this.capturedViewFrame = -2;
    this.hdrTex = this.device.createTexture({
      label: "PrevLitHistory/hdr half",
      size: [halfW, halfH],
      format: "rgba16float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    this.hdrView = this.hdrTex.createView();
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
          { kind: "texture", category: "resident", owner: "GI/prev lit half", label: this.hdrTex.label, bytes: halfW * halfH * 8 },
          this.hdrTex
        ),
        this.accounting.created(
          { kind: "texture", category: "resident", owner: "GI/prev lit half", label: this.depthTex.label, bytes: halfW * halfH * 4 },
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
          { binding: 4, resource: this.hdrView! },
          { binding: 5, resource: this.depthView! },
        ],
      });
      const pass = command.beginComputePass({ label: "GI/CaptureLit" }, 243);
      pass.setPipeline(this.pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
      pass.end();
      this.capturedViewFrame = input.viewFrameIndex;
      for (let i = 0; i < 16; i++) {
        this.capturedViewProjection[i] = input.viewProjection[i] ?? 0;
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

  private releaseTextures(): void {
    this.bindGroups.clear();
    const oldHdr = this.hdrTex;
    const oldDepth = this.depthTex;
    const oldHandles = this.handles.splice(0);
    this.hdrTex = null;
    this.hdrView = null;
    this.depthTex = null;
    this.depthView = null;
    this.width = 0;
    this.height = 0;
    if (oldHdr === null && oldDepth === null) {
      return;
    }
    const release = (): void => {
      oldHdr?.destroy();
      oldDepth?.destroy();
      for (const handle of oldHandles) {
        this.accounting?.destroyed(handle);
      }
    };
    void this.lastFence.then(release, release);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.releaseTextures();
    this.dummyHdrTex?.destroy();
    this.dummyDepthTex?.destroy();
    this.dummyHdrTex = null;
    this.dummyHdrView = null;
    this.dummyDepthTex = null;
    this.dummyDepthView = null;
  }
}
