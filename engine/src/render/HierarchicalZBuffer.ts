import { beginNativeComputePass } from "../devtools/NativeScopes.js";
import { noteProductionPipelineExecuted } from "../gpu/RuntimePipelineAudit.js";
/**
 * Unified 2-Pass SPD Reverse-Z Depth Pyramid owner (`rg32float`).
 *
 * Holds per-view ping-pong history (`.r = minReverseZ`, `.g = maxReverseZ`),
 * encodes 4 mip levels per compute dispatch via LDS (FidelityFX SPD c6efa6bf, MIT),
 * and serves HZB occlusion culling, GI Screen HiZ, SSSR HiZ, Contact AO, Fog, and Clouds.
 */

import {
  HZB_FROM_DEPTH_COMPUTE_WGSL,
  HZB_REDUCE_COMPUTE_WGSL,
  HZB_SPD_MIPS_PER_PASS,
  HZB_SPD_PARAMS_BYTES,
  HZB_WORKGROUP_SIZE
} from "../shaders/hzb_reduce.js";
import type { GraphicsContext } from "../gpu/GraphicsContext.js";
import type { CachedComputePipelineDescriptor } from "../gpu/GPUDescriptorCaches.js";
import { GPUTextureContext } from "../gpu/GPUTextureContext.js";
import { gd, id } from "../gpu/GPUTextureDescriptors.js";
import { writeGpuBuffer } from "../gpu/GpuQueueEvidence.js";
import { HzbHistoryState, type HzbHistoryRevision } from "./HzbHistory.js";
import { hzbMipLevelCount } from "./HzbReference.js";
import type { ResourceHandle } from "../gpu/ResourceAccounting.js";

export { hzbMipLevelCount } from "./HzbReference.js";

export const HZB_FORMAT: GPUTextureFormat = "rg32float";
export const HZB_FORMAT_REVISION = 4;
export const HZB_COMPUTE_PASSES_PER_BUILD = 1;
const MAX_SPD_DISPATCHES = 4; // Up to 16 mip levels (65536x65536).

const SPD_FROM_DEPTH_GROUP: GPUBindGroupLayoutDescriptor = {
  label: "HZB/spd-from-depth-group",
  entries: [
    { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth", viewDimension: "2d" } },
    {
      binding: 1,
      visibility: GPUShaderStage.COMPUTE,
      storageTexture: { access: "write-only", format: HZB_FORMAT, viewDimension: "2d" }
    },
    {
      binding: 2,
      visibility: GPUShaderStage.COMPUTE,
      storageTexture: { access: "write-only", format: HZB_FORMAT, viewDimension: "2d" }
    },
    {
      binding: 3,
      visibility: GPUShaderStage.COMPUTE,
      storageTexture: { access: "write-only", format: HZB_FORMAT, viewDimension: "2d" }
    },
    {
      binding: 4,
      visibility: GPUShaderStage.COMPUTE,
      storageTexture: { access: "write-only", format: HZB_FORMAT, viewDimension: "2d" }
    },
    {
      binding: 5,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "uniform", minBindingSize: HZB_SPD_PARAMS_BYTES }
    }
  ]
};

const SPD_REDUCE_GROUP: GPUBindGroupLayoutDescriptor = {
  label: "HZB/spd-reduce-group",
  entries: [
    {
      binding: 0,
      visibility: GPUShaderStage.COMPUTE,
      texture: { sampleType: "unfilterable-float", viewDimension: "2d" }
    },
    {
      binding: 1,
      visibility: GPUShaderStage.COMPUTE,
      storageTexture: { access: "write-only", format: HZB_FORMAT, viewDimension: "2d" }
    },
    {
      binding: 2,
      visibility: GPUShaderStage.COMPUTE,
      storageTexture: { access: "write-only", format: HZB_FORMAT, viewDimension: "2d" }
    },
    {
      binding: 3,
      visibility: GPUShaderStage.COMPUTE,
      storageTexture: { access: "write-only", format: HZB_FORMAT, viewDimension: "2d" }
    },
    {
      binding: 4,
      visibility: GPUShaderStage.COMPUTE,
      storageTexture: { access: "write-only", format: HZB_FORMAT, viewDimension: "2d" }
    },
    {
      binding: 5,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "uniform", minBindingSize: HZB_SPD_PARAMS_BYTES }
    }
  ]
};

const FROM_DEPTH_PIPELINE: CachedComputePipelineDescriptor = {
  label: "HZB/spd-from-depth-compute",
  layout: { label: "HZB/spd-from-depth-layout", bindGroupLayouts: [SPD_FROM_DEPTH_GROUP] },
  compute: {
    module: { label: "HZB/spd-from-depth-module", code: HZB_FROM_DEPTH_COMPUTE_WGSL },
    entryPoint: "main"
  }
};

const REDUCE_PIPELINE: CachedComputePipelineDescriptor = {
  label: "HZB/spd-reduce-compute",
  layout: { label: "HZB/spd-reduce-layout", bindGroupLayouts: [SPD_REDUCE_GROUP] },
  compute: {
    module: { label: "HZB/spd-reduce-module", code: HZB_REDUCE_COMPUTE_WGSL },
    entryPoint: "main"
  }
};

const CONDITIONAL_LAYOUT: GPUBindGroupLayoutDescriptor = {
  entries: [
    { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
    { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } }
  ]
};

const CONDITIONAL_PIPELINE: CachedComputePipelineDescriptor = {
  label: "HZB/recovered-depth spd dispatch arguments",
  layout: { bindGroupLayouts: [CONDITIONAL_LAYOUT] },
  compute: {
    entryPoint: "main",
    module: {
      code: /* wgsl */ `
@group(0) @binding(0) var<storage, read> geometry: array<u32>;
@group(0) @binding(1) var<storage, read_write> dispatch: array<vec4u>;
@group(0) @binding(2) var<uniform> size: vec4u;
@compute @workgroup_size(16)
fn main(@builtin(local_invocation_index) pass_idx: u32) {
  let pass_count = size.z;
  if (pass_idx >= pass_count) {
    return;
  }
  let rebuild = geometry[7] != 0u && geometry[1] == 0u;
  let base_mip = (size.w >> (pass_idx * 8u)) & 0xffu;
  let width = max(1u, size.x >> base_mip);
  let height = max(1u, size.y >> base_mip);
  dispatch[pass_idx] = vec4u(
    select(0u, (width + ${HZB_WORKGROUP_SIZE - 1}u) / ${HZB_WORKGROUP_SIZE}u, rebuild),
    (height + ${HZB_WORKGROUP_SIZE - 1}u) / ${HZB_WORKGROUP_SIZE}u,
    1u,
    0u
  );
}`
    }
  }
};

export type HzbFrameRevision = Partial<
  Pick<HzbHistoryRevision, "camera" | "renderScale" | "feature" | "format">
>;

export class HierarchicalZBuffer {
  static async preparePipelines(graphics: GraphicsContext): Promise<void> {
    await Promise.all([
      graphics.compute_pipelines.prepare(FROM_DEPTH_PIPELINE),
      graphics.compute_pipelines.prepare(REDUCE_PIPELINE),
      graphics.compute_pipelines.prepare(CONDITIONAL_PIPELINE)
    ]);
  }
  private readonly device: GPUDevice;
  private readonly graphics: GraphicsContext;
  private readonly textures: [GPUTextureContext, GPUTextureContext];
  private readonly mipViews: [GPUTextureView[], GPUTextureView[]] = [[], []];
  private readonly dummyStorageTextures: readonly [GPUTexture, GPUTexture, GPUTexture];
  private readonly dummyStorageViews: readonly [GPUTextureView, GPUTextureView, GPUTextureView];
  private readonly history = new HzbHistoryState();
  private viewportW = 1;
  private viewportH = 1;
  private hzbW = 0;
  private hzbH = 0;
  private mipCount = 0;
  private readonly passParamsBuffers: GPUBuffer[];
  private readonly passParamsScratch = new Uint32Array(HZB_SPD_PARAMS_BYTES / 4);
  private readonly uploadedPassParams: Int32Array[];
  private readonly retiredTextures = new Set<GPUTextureContext>();
  private pipelineFromDepth: GPUComputePipeline | null = null;
  private pipelineReduce: GPUComputePipeline | null = null;
  private conditionalArguments?: GPUBuffer;
  private conditionalSettings?: GPUBuffer;
  private readonly conditionalData = new Uint32Array(4);
  private readonly uploadedConditional = [-1, -1, -1, -1];
  private spdPassRanges: Array<readonly [number, number]> = [];
  private readonly conditionalHandles: ResourceHandle[] = [];

  lastBuilt = false;
  lastMipCount = 0;
  lastBuildCount = 0;
  lastComputePassCount = 0;
  lastDispatchCount = 0;
  lastOutputPixels = 0;

  constructor(graphics: GraphicsContext) {
    const device = graphics.device;
    if (device === null) {
      throw new Error("HierarchicalZBuffer: GraphicsContext has no device");
    }
    this.graphics = graphics;
    this.device = device;
    const makeTexture = (index: number): GPUTextureContext =>
      graphics.textures.contextFromDescriptor(
        id.from({
          label: `HZB/history-${index}`,
          format: HZB_FORMAT,
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
          mipLevelCount: 1,
          size: [1, 1, 1]
        })
      );
    this.textures = [makeTexture(0), makeTexture(1)];
    // Three distinct 1x1 dummy storage textures guarantee zero subresource aliasing when
    // trailing SPD slots (out_mip1..3) are unused on the final dispatch.
    const makeDummy = (slot: number): GPUTexture =>
      device.createTexture({
        label: `HZB/spd-dummy-slot-${slot}`,
        size: [1, 1, 1],
        format: HZB_FORMAT,
        usage: GPUTextureUsage.STORAGE_BINDING
      });
    this.dummyStorageTextures = [makeDummy(1), makeDummy(2), makeDummy(3)];
    this.dummyStorageViews = [
      this.dummyStorageTextures[0].createView(),
      this.dummyStorageTextures[1].createView(),
      this.dummyStorageTextures[2].createView()
    ];
    this.passParamsBuffers = Array.from({ length: MAX_SPD_DISPATCHES }, (_, passIndex) =>
      device.createBuffer({
        label: `HZB/spd-params-${passIndex}`,
        size: HZB_SPD_PARAMS_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      })
    );
    this.uploadedPassParams = Array.from({ length: MAX_SPD_DISPATCHES }, () =>
      new Int32Array(HZB_SPD_PARAMS_BYTES / 4).fill(-1)
    );
  }

  get width(): number {
    return this.hzbW;
  }
  get height(): number {
    return this.hzbH;
  }
  get mipLevelCount(): number {
    return this.mipCount;
  }
  get historyValid(): boolean {
    return this.history.valid;
  }
  get historyInvalidationCount(): number {
    return this.history.invalidationCount;
  }

  getCurrentTexture(): GPUTextureContext {
    return this.textures[this.history.writeTextureIndex];
  }

  getPreviousTexture(): GPUTextureContext {
    return this.textures[this.history.committedTextureIndex];
  }

  setViewportSize(width: number, height: number, fence?: Promise<void>): void {
    this.viewportW = Math.max(1, width | 0);
    this.viewportH = Math.max(1, height | 0);
    this.ensureTextures(Math.max(this.viewportW >>> 1, 1), Math.max(this.viewportH >>> 1, 1), fence);
  }

  beginFrame(frameIndex: number, revision: HzbFrameRevision = {}): void {
    this.history.beginFrame(frameIndex, {
      width: this.hzbW,
      height: this.hzbH,
      camera: revision.camera ?? 0,
      renderScale: revision.renderScale ?? 0,
      feature: revision.feature ?? 0,
      format: revision.format ?? HZB_FORMAT_REVISION
    });
  }

  commitHistory(frameIndex: number): boolean {
    return this.history.commit(frameIndex);
  }

  invalidate(reason: "camera-cut" | "feature-toggle" | "explicit" = "explicit"): void {
    this.history.invalidate(reason);
  }

  resetFrameStatistics(): void {
    this.lastBuilt = false;
    this.lastMipCount = 0;
    this.lastBuildCount = 0;
    this.lastComputePassCount = 0;
    this.lastDispatchCount = 0;
    this.lastOutputPixels = 0;
  }

  private uploadPassParams(
    passIndex: number,
    srcOriginX: number,
    srcOriginY: number,
    srcW: number,
    srcH: number,
    mip0W: number,
    mip0H: number,
    mipsInPass: number
  ): GPUBuffer {
    const data = this.passParamsScratch;
    data[0] = srcOriginX;
    data[1] = srcOriginY;
    data[2] = srcW;
    data[3] = srcH;
    data[4] = mip0W;
    data[5] = mip0H;
    data[6] = mipsInPass;
    data[7] = 0;
    const cached = this.uploadedPassParams[passIndex]!;
    let changed = false;
    for (let i = 0; i < 8; i++) {
      if (cached[i] !== (data[i]! | 0)) {
        changed = true;
        break;
      }
    }
    const buffer = this.passParamsBuffers[passIndex]!;
    if (changed) {
      writeGpuBuffer(this.device.queue, `HierarchicalZBuffer/spd-params-${passIndex}`, buffer, 0, data);
      for (let i = 0; i < 8; i++) {
        cached[i] = data[i]! | 0;
      }
    }
    return buffer;
  }

  build(
    encoder: GPUCommandEncoder,
    sourceDepth: GPUTextureContext,
    viewport?: readonly [number, number, number, number],
    recoveredGeometry?: GPUBuffer
  ): void {
    if (this.mipCount < 1) {
      this.setViewportSize(sourceDepth.width, sourceDepth.height);
    }
    if (this.mipCount < 1) {
      return;
    }
    this.ensurePipelines();
    if (!this.pipelineFromDepth || !this.pipelineReduce) {
      return;
    }

    const originX = Math.max(0, Math.floor(viewport?.[0] ?? 0));
    const originY = Math.max(0, Math.floor(viewport?.[1] ?? 0));
    const sourceView = sourceDepth.obtainView(
      gd.from({
        dimension: "2d",
        baseMipLevel: 0,
        mipLevelCount: 1,
        baseArrayLayer: 0,
        arrayLayerCount: 1
      })
    );
    const writeIndex = this.history.writeTextureIndex;
    const ranges = this.spdPassRanges;
    const passCount = ranges.length;
    const pass = beginNativeComputePass(encoder, 122, { label: "HZB/spd-unified-pyramid" });

    if (recoveredGeometry) {
      if (!this.conditionalArguments) {
        this.conditionalArguments = this.device.createBuffer({
          label: "HZB/conditional spd dispatch",
          size: MAX_SPD_DISPATCHES * 16,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT
        });
        this.conditionalSettings = this.device.createBuffer({
          label: "HZB/conditional spd dimensions",
          size: 16,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        });
        for (const buffer of [this.conditionalArguments, this.conditionalSettings]) {
          this.conditionalHandles.push(
            this.graphics.resource_accounting.created(
              {
                kind: "buffer",
                category: "transient",
                owner: "HierarchicalZBuffer",
                bytes: buffer.size,
                label: buffer.label
              },
              buffer
            )
          );
        }
      }
      let packedBaseMips = 0;
      for (let i = 0; i < passCount; i++) {
        packedBaseMips |= (ranges[i]![0] & 0xff) << (i * 8);
      }
      packedBaseMips >>>= 0;
      if (
        this.uploadedConditional[0] !== this.hzbW ||
        this.uploadedConditional[1] !== this.hzbH ||
        this.uploadedConditional[2] !== passCount ||
        this.uploadedConditional[3] !== packedBaseMips
      ) {
        this.conditionalData[0] = this.hzbW;
        this.conditionalData[1] = this.hzbH;
        this.conditionalData[2] = passCount;
        this.conditionalData[3] = packedBaseMips;
        this.device.queue.writeBuffer(this.conditionalSettings!, 0, this.conditionalData);
        this.uploadedConditional[0] = this.hzbW;
        this.uploadedConditional[1] = this.hzbH;
        this.uploadedConditional[2] = passCount;
        this.uploadedConditional[3] = packedBaseMips;
      }
      pass.setPipeline(this.graphics.compute_pipelines.requirePrepared(CONDITIONAL_PIPELINE));
      pass.setBindGroup(
        0,
        this.graphics.bind_groups.obtain({
          layout: CONDITIONAL_LAYOUT,
          entries: [
            { buffer: recoveredGeometry },
            { buffer: this.conditionalArguments },
            { buffer: this.conditionalSettings! }
          ]
        })
      );
      pass.dispatchWorkgroups(1);
    }

    for (let passIndex = 0; passIndex < passCount; passIndex++) {
      const [baseMip, mipsInPass] = ranges[passIndex]!;
      const fromDepth = passIndex === 0;
      const mip0W = Math.max(1, this.hzbW >> baseMip);
      const mip0H = Math.max(1, this.hzbH >> baseMip);
      const srcW = fromDepth ? this.viewportW : Math.max(1, this.hzbW >> (baseMip - 1));
      const srcH = fromDepth ? this.viewportH : Math.max(1, this.hzbH >> (baseMip - 1));
      const paramsBuffer = this.uploadPassParams(
        passIndex,
        fromDepth ? originX : 0,
        fromDepth ? originY : 0,
        srcW,
        srcH,
        mip0W,
        mip0H,
        mipsInPass
      );
      const out0 = this.obtainMipView(writeIndex, baseMip);
      const out1 = mipsInPass > 1 ? this.obtainMipView(writeIndex, baseMip + 1) : this.dummyStorageViews[0];
      const out2 = mipsInPass > 2 ? this.obtainMipView(writeIndex, baseMip + 2) : this.dummyStorageViews[1];
      const out3 = mipsInPass > 3 ? this.obtainMipView(writeIndex, baseMip + 3) : this.dummyStorageViews[2];
      const inputView = fromDepth ? sourceView : this.obtainMipView(writeIndex, baseMip - 1);

      const activeSpdPipeline = fromDepth ? this.pipelineFromDepth : this.pipelineReduce;
      noteProductionPipelineExecuted(this.device, activeSpdPipeline);
      pass.setPipeline(activeSpdPipeline);
      pass.setBindGroup(
        0,
        this.graphics.bind_groups.obtain({
          layout: fromDepth ? SPD_FROM_DEPTH_GROUP : SPD_REDUCE_GROUP,
          entries: [
            inputView,
            out0,
            out1,
            out2,
            out3,
            {
              buffer: paramsBuffer,
              offset: 0,
              size: HZB_SPD_PARAMS_BYTES
            }
          ]
        })
      );
      if (recoveredGeometry === undefined) {
        pass.dispatchWorkgroups(
          Math.ceil(mip0W / HZB_WORKGROUP_SIZE),
          Math.ceil(mip0H / HZB_WORKGROUP_SIZE),
          1
        );
      } else {
        pass.dispatchWorkgroupsIndirect(this.conditionalArguments!, passIndex * 16);
      }
      for (let m = 0; m < mipsInPass; m++) {
        this.lastOutputPixels += Math.max(1, this.hzbW >> (baseMip + m)) * Math.max(1, this.hzbH >> (baseMip + m));
      }
    }
    pass.end();

    this.history.markBuilt();
    this.lastBuilt = true;
    this.lastMipCount = this.mipCount;
    this.lastBuildCount++;
    this.lastComputePassCount++;
    this.lastDispatchCount += passCount;
  }

  obtainPreviousView(): GPUTextureView | null {
    return this.history.valid ? this.obtainFullView(this.history.committedTextureIndex) : null;
  }

  obtainCurrentView(): GPUTextureView | null {
    return this.mipCount > 0 ? this.obtainFullView(this.history.writeTextureIndex) : null;
  }

  obtainFinalView(): GPUTextureView | null {
    return this.history.builtThisFrame ? this.obtainCurrentView() : this.obtainPreviousView();
  }

  private ensureTextures(width: number, height: number, fence?: Promise<void>): void {
    const mips = hzbMipLevelCount(width, height);
    if (this.hzbW === width && this.hzbH === height && this.mipCount === mips) {
      return;
    }
    this.hzbW = width;
    this.hzbH = height;
    this.mipCount = mips;
    // Choose optimal SPD pass spans without increasing dispatch count: when mip 0 & 1 are even
    // (e.g. 1920x1080 -> 960x540 -> 480x270 -> 240x135) while mip 2 is odd, cap Pass 0 to 3 mips
    // so Pass 0 runs exact 16x16=256 (0 NPOT halo, 25% fewer full-res depth loads).
    const ranges: Array<readonly [number, number]> = [];
    const oddAt = (m: number): boolean => {
      const w = Math.max(1, width >> m);
      const h = Math.max(1, height >> m);
      return (w > 1 && (w & 1) !== 0) || (h > 1 && (h & 1) !== 0);
    };
    const defaultPasses = Math.ceil(mips / HZB_SPD_MIPS_PER_PASS);
    let cursor = 0;
    if (
      mips >= 4 &&
      !oddAt(0) &&
      !oddAt(1) &&
      oddAt(2) &&
      1 + Math.ceil((mips - 3) / HZB_SPD_MIPS_PER_PASS) <= defaultPasses
    ) {
      ranges.push([0, 3]);
      cursor = 3;
    } else if (
      mips >= 3 &&
      !oddAt(0) &&
      oddAt(1) &&
      1 + Math.ceil((mips - 2) / HZB_SPD_MIPS_PER_PASS) <= defaultPasses
    ) {
      ranges.push([0, 2]);
      cursor = 2;
    }
    while (cursor < mips) {
      const count = Math.min(HZB_SPD_MIPS_PER_PASS, mips - cursor);
      ranges.push([cursor, count]);
      cursor += count;
    }
    this.spdPassRanges = ranges;
    for (let index = 0; index < 2; index++) {
      const texture = this.textures[index as 0 | 1];
      if (fence) {
        this.textures[index as 0 | 1] = this.graphics.textures.contextFromDescriptor(
          id.from({
            label: `HZB/history-${index}`,
            format: HZB_FORMAT,
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
            mipLevelCount: mips,
            size: [width, height, 1]
          })
        );
        this.retiredTextures.add(texture);
        void fence.then(
          () => {
            texture.destroy();
            this.retiredTextures.delete(texture);
          },
          () => {}
        );
      } else {
        texture.descriptor.mipLevelCount = mips;
        texture.resize(width, height);
      }
      this.mipViews[index as 0 | 1] = [];
    }
  }

  private ensurePipelines(): void {
    this.pipelineFromDepth ??= this.graphics.compute_pipelines.requirePrepared(FROM_DEPTH_PIPELINE);
    this.pipelineReduce ??= this.graphics.compute_pipelines.requirePrepared(REDUCE_PIPELINE);
  }

  private obtainFullView(textureIndex: 0 | 1): GPUTextureView {
    return this.textures[textureIndex].obtainView(
      gd.from({
        dimension: "2d",
        baseMipLevel: 0,
        mipLevelCount: this.mipCount,
        baseArrayLayer: 0,
        arrayLayerCount: 1
      })
    );
  }

  private obtainMipView(textureIndex: 0 | 1, mip: number): GPUTextureView {
    let view = this.mipViews[textureIndex][mip];
    if (view === undefined) {
      view = this.textures[textureIndex].obtainView(
        gd.from({
          baseMipLevel: mip,
          mipLevelCount: 1,
          dimension: "2d",
          baseArrayLayer: 0,
          arrayLayerCount: 1
        })
      );
      this.mipViews[textureIndex][mip] = view;
    }
    return view;
  }

  destroy(): void {
    for (const texture of this.retiredTextures) {
      texture.destroy();
    }
    this.retiredTextures.clear();
    this.textures[0].destroy();
    this.textures[1].destroy();
    for (const dummy of this.dummyStorageTextures) {
      dummy.destroy();
    }
    this.mipViews[0] = [];
    this.mipViews[1] = [];
    for (const buffer of this.passParamsBuffers) {
      buffer.destroy();
    }
    this.conditionalArguments?.destroy();
    this.conditionalSettings?.destroy();
    this.uploadedConditional.fill(-1);
    for (const handle of this.conditionalHandles) {
      this.graphics.resource_accounting.destroyed(handle);
    }
    this.conditionalHandles.length = 0;
    this.hzbW = 0;
    this.hzbH = 0;
    this.mipCount = 0;
    this.pipelineFromDepth = null;
    this.pipelineReduce = null;
  }
}
