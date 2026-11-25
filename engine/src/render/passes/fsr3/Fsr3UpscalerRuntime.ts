import { beginNativeComputePass } from "../../../devtools/NativeScopes.js";
import { PreparedComputePipeline } from "../../../gpu/PreparedPipeline.js";
import { GpuBindGroupCache } from "../../../gpu/GpuBindGroupResourceCache.js";
import type { ResourceAccounting, ResourceHandle } from "../../../gpu/ResourceAccounting.js";
import type { FrameGraph } from "../../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../../framegraph/ResourceHandle.js";
import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import { Fsr3PrepareInputsPass } from "./Fsr3PrepareInputsPass.js";
import { Fsr3LumaPyramidPass } from "./Fsr3LumaPyramidPass.js";
import { Fsr3ShadingChangePyramidPass } from "./Fsr3ShadingChangePyramidPass.js";
import { Fsr3ShadingChangePass } from "./Fsr3ShadingChangePass.js";
import { Fsr3PrepareReactivityPass } from "./Fsr3PrepareReactivityPass.js";
import { Fsr3LumaInstabilityPass } from "./Fsr3LumaInstabilityPass.js";
import { Fsr3AccumulatePass } from "./Fsr3AccumulatePass.js";
import { Fsr3RcasPass, packFsr3RcasConstants } from "./Fsr3RcasPass.js";
import { FSR3_UPSCALER_CONSTANTS_BYTES, packFsr3UpscalerConstants } from "./Fsr3UpscalerConstants.js";
import { fsr3JitterPhaseCount } from "../../TemporalJitterController.js";
import { Fsr3FoliagePass } from "./Fsr3FoliagePass.js";

// P_t and P_(t-1) remain on the GPU. The SDK constant is updated before any
// FSR stage reads it, in the same frame command encoder.
export const FSR3_PRE_EXPOSURE_RATIO_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read> current_exposure:array<f32>;
@group(0) @binding(1) var<storage, read> prior_exposure:array<f32>;
@group(0) @binding(2) var<storage, read_write> constants:array<u32>;
@group(0) @binding(3) var<uniform> history_valid:u32;
@compute @workgroup_size(1)
fn main() {
  let current=current_exposure[0];
  let prior=prior_exposure[0];
  let valid=history_valid!=0u && current>0.0 && prior>0.0 &&
    current<1e6 && prior<1e6;
  constants[29]=bitcast<u32>(select(1.0,clamp(current/prior,1e-4,1e4),valid));
}
`;

interface Fsr3HistoryTextures {
  readonly policy: "fsr3";
  readonly color: [GPUTexture, GPUTexture];
  readonly luma: [GPUTexture, GPUTexture];
  readonly lumaHistory: [GPUTexture, GPUTexture];
  readonly accumulation: [GPUTexture, GPUTexture];
  readonly frameInfo: [GPUTexture, GPUTexture];
  readonly foliage?: [GPUTexture, GPUTexture];
}
type TemporalHistoryName = Exclude<keyof Fsr3HistoryTextures, "policy">;

export interface Fsr3FrameInput {
  readonly renderWidth: number;
  readonly renderHeight: number;
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly jitter: readonly [number, number];
  readonly cameraNear: number;
  readonly cameraFar: number;
  readonly cameraFovY: number;
  readonly cameraInfiniteFar: boolean;
  readonly frameTimeMs: number;
  readonly reset: boolean;
  readonly foliage?: boolean;
  /** TemporalFabric's committed physical color role; supplied by production. */
  readonly historyReadIndex?: 0 | 1;
}

/** Resolve physical resources from the active frame, never from graph creation. */
export type Fsr3GraphResourceBinder = <T extends object>(
  name: string,
  resolve: (runtime: Fsr3UpscalerRuntime) => T
) => T;

/** One SDK reconstruction owner for Native AA (1:1) and upscaling.
 * Histories are checkpointed until the same Renderer command submits. */
export class Fsr3UpscalerRuntime {
  async preparePipelines(width: number, height: number): Promise<void> {
    await this.lumaPyramid.preparePipelines(width, height);
    await Promise.all(
      [
        this.prepareInputs,
        this.shadingPyramid,
        this.shadingChange,
        this.prepareReactivity,
        this.lumaInstability,
        this.foliage,
        this.accumulate,
        this.accumulateFoliage,
        this.rcas
      ].map((owner) => owner.preparePipelines())
    );
    await this.ratioPipeline.prepare();
  }

  private readonly bindGroups = new GpuBindGroupCache();
  private readonly prepareInputs: Fsr3PrepareInputsPass;
  private readonly lumaPyramid: Fsr3LumaPyramidPass;
  private readonly shadingPyramid: Fsr3ShadingChangePyramidPass;
  private readonly shadingChange: Fsr3ShadingChangePass;
  private readonly prepareReactivity: Fsr3PrepareReactivityPass;
  private readonly lumaInstability: Fsr3LumaInstabilityPass;
  private readonly accumulate: Fsr3AccumulatePass;
  private readonly accumulateFoliage: Fsr3AccumulatePass;
  private readonly rcas: Fsr3RcasPass;
  private readonly foliage: Fsr3FoliagePass;
  private readonly constants: GPUBuffer;
  private readonly ratioLayout: GPUBindGroupLayout;
  private readonly ratioPipeline: PreparedComputePipeline;
  private readonly rcasConstants: GPUBuffer;
  private readonly defaultMask: GPUTexture;
  private histories: Fsr3HistoryTextures | null = null;
  private lastSubmittedGpuDone: Promise<void> | null = null;
  private destroyed = false;
  private retiredBytes = 0;
  private permanentBuffersLive = true;
  private size: readonly [number, number, number, number] = [0, 0, 0, 0];
  /** Physical internal history extent; active render extent may shrink inside it. */
  private internalCapacity: readonly [number, number] = [0, 0];
  private index: 0 | 1 = 0;
  private generationValue = 0;
  private frameIndex = -1;
  private previousJitter: readonly [number, number] = [0, 0];
  /** Last submitted offsets in actual top-left raster pixels; no GPU readback. */
  jitterEvidence() {
    return {
      committed: this.previousJitter,
      pending: this.pending?.jitter ?? null,
      phaseCount: fsr3JitterPhaseCount(this.size[0], this.size[2]),
      committedFrame: this.frameIndex
    };
  }
  private pending: { jitter: readonly [number, number]; frameIndex: number } | null = null;

  private checkpoint: {
    histories: Fsr3HistoryTextures | null;
    size: readonly [number, number, number, number];
    capacity: readonly [number, number];
    index: 0 | 1;
    generation: number;
    frameIndex: number;
    jitter: readonly [number, number];
  } | null = null;

  private readonly accountingHandles = new Map<GPUBuffer | GPUTexture, ResourceHandle>();

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting,
    programs?: Fsr3UpscalerRuntime,
    private readonly foliageHistoryProtection = true
  ) {
    this.prepareInputs = programs?.prepareInputs ?? new Fsr3PrepareInputsPass(device);
    this.lumaPyramid = programs?.lumaPyramid ?? new Fsr3LumaPyramidPass(device);
    this.shadingPyramid = programs?.shadingPyramid ?? new Fsr3ShadingChangePyramidPass(device);
    this.shadingChange = programs?.shadingChange ?? new Fsr3ShadingChangePass(device);
    this.prepareReactivity = programs?.prepareReactivity ?? new Fsr3PrepareReactivityPass(device);
    this.lumaInstability = programs?.lumaInstability ?? new Fsr3LumaInstabilityPass(device);
    this.accumulate = programs?.accumulate ?? new Fsr3AccumulatePass(device);
    this.accumulateFoliage = programs?.accumulateFoliage ?? new Fsr3AccumulatePass(device, true);
    this.rcas = programs?.rcas ?? new Fsr3RcasPass(device);
    this.foliage = programs?.foliage ?? new Fsr3FoliagePass(device);
    const created: Array<GPUBuffer | GPUTexture> = [];
    try {
      this.constants = device.createBuffer({
        label: "FSR3 Upscaler constants",
        size: FSR3_UPSCALER_CONSTANTS_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      created.push(this.constants);
      this.ratioLayout =
        programs?.ratioLayout ??
        device.createBindGroupLayout({
          entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
            { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
            { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
            { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } }
          ]
        });
      this.ratioPipeline =
        programs?.ratioPipeline ??
        new PreparedComputePipeline(device, {
          label: "FSR3/GPU pre-exposure ratio",
          layout: device.createPipelineLayout({ bindGroupLayouts: [this.ratioLayout] }),
          compute: {
            module: device.createShaderModule({ code: FSR3_PRE_EXPOSURE_RATIO_WGSL }),
            entryPoint: "main"
          }
        });
      this.rcasConstants = device.createBuffer({
        label: "FSR3 RCAS constants",
        size: 16,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      created.push(this.rcasConstants);
      this.defaultMask = device.createTexture({
        label: "FSR3 default zero mask",
        size: [1, 1],
        format: "r8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING
      });
      created.push(this.defaultMask);
      device.queue.writeBuffer(this.rcasConstants, 0, packFsr3RcasConstants(0.2));
      this.track(this.constants, "buffer", FSR3_UPSCALER_CONSTANTS_BYTES);
      this.track(this.rcasConstants, "buffer", 16);
      this.track(this.defaultMask, "texture", 1);
    } catch (error) {
      for (const resource of created) {
        this.releaseResource(resource);
      }
      throw error;
    }
    void device.lost.then(() => this.destroy());
  }

  get generation(): number {
    return this.generationValue;
  }
  get policy(): Fsr3HistoryTextures["policy"] | null {
    return this.histories?.policy ?? null;
  }
  /** Physical history ownership, including unsubmitted resize candidates and
   * fence-retired sets. FrameGraph transients belong to its texture allocator. */
  get allocatedBytes(): number {
    let bytes = this.retiredBytes + (this.permanentBuffersLive ? FSR3_UPSCALER_CONSTANTS_BYTES + 17 : 0);
    bytes += this.historyBytes(this.histories);
    if (this.checkpoint && this.checkpoint.histories !== this.histories) {
      bytes += this.historyBytes(this.checkpoint.histories);
    }
    return bytes;
  }

  private historyBytes(histories: Fsr3HistoryTextures | null): number {
    if (!histories) return 0;
    let bytes = 0;
    for (const [name, textures] of Object.entries(histories)) {
      if (name === "policy") continue;
      const stride = name === "frameInfo" ? 16 : name === "luma" ? 2 : name === "accumulation" ? 1 : 8;
      for (const texture of textures) bytes += texture.width * texture.height * stride;
    }
    return bytes;
  }

  private track(resource: GPUBuffer | GPUTexture, kind: "buffer" | "texture", bytes: number): void {
    const handle = this.accounting?.created(
      { kind, bytes, owner: "Fsr3UpscalerRuntime", category: "history", label: resource.label },
      resource
    );
    if (handle) {
      this.accountingHandles.set(resource, handle);
    }
  }

  private releaseResource(resource: GPUBuffer | GPUTexture): void {
    resource.destroy();
    const handle = this.accountingHandles.get(resource);
    if (handle) {
      this.accounting!.destroyed(handle);
      this.accountingHandles.delete(resource);
    }
  }
  get readIndex(): 0 | 1 {
    return this.index;
  }
  /** Per-view successful-frame clock; an aborted prepare does not advance it. */
  get preparedFrameIndex(): number {
    return this.pending?.frameIndex ?? 0;
  }
  get writeIndex(): 0 | 1 {
    return (1 - this.index) as 0 | 1;
  }

  canRetainHistory(
    renderWidth: number,
    renderHeight: number,
    outputWidth: number,
    outputHeight: number
  ): boolean {
    return (
      this.histories !== null &&
      renderWidth <= this.internalCapacity[0] &&
      renderHeight <= this.internalCapacity[1] &&
      outputWidth === this.size[2] &&
      outputHeight === this.size[3]
    );
  }

  /** CPU-known shape check before a cached graph binds this frame's histories. */
  assertPreparedFrame(
    renderWidth: number,
    renderHeight: number,
    outputWidth: number,
    outputHeight: number
  ): void {
    if (
      !this.pending ||
      !this.histories ||
      this.size[0] !== renderWidth ||
      this.size[1] !== renderHeight ||
      this.size[2] !== outputWidth ||
      this.size[3] !== outputHeight
    ) {
      throw new Error("FSR3 prepared frame does not match the Frame Program domain");
    }
    for (const [name, pair] of Object.entries(this.histories) as [
      keyof Fsr3HistoryTextures,
      [GPUTexture, GPUTexture]
    ][]) {
      if (name === "policy") continue;
      if (pair[0] === pair[1]) throw new Error(`FSR3 ${name} read/write history aliases`);
      const width = name === "color" ? outputWidth : name === "frameInfo" ? 1 : this.internalCapacity[0];
      const height = name === "color" ? outputHeight : name === "frameInfo" ? 1 : this.internalCapacity[1];
      const format: GPUTextureFormat =
        name === "color" || name === "lumaHistory" || name === "foliage"
          ? "rgba16float"
          : name === "luma"
            ? "r16float"
            : name === "accumulation"
              ? "r8unorm"
              : "rgba32float";
      if (
        pair.some(
          (texture) => texture.width !== width || texture.height !== height || texture.format !== format
        )
      ) {
        throw new Error(`FSR3 ${name} history descriptor changed`);
      }
    }
  }

  prepareFrame(command: GPUCommandContext, frame: Fsr3FrameInput): void {
    if (this.destroyed) throw new Error("FSR3 is destroyed");
    if (this.pending || this.checkpoint) throw new Error("FSR3 frame already prepared");
    this.checkpoint = {
      histories: this.histories,
      size: this.size,
      capacity: this.internalCapacity,
      index: this.index,
      generation: this.generationValue,
      frameIndex: this.frameIndex,
      jitter: this.previousJitter
    };
    try {
      this.prepareFrameCandidate(command, frame);
    } catch (error) {
      this.abort();
      throw error;
    }
  }

  private prepareFrameCandidate(command: GPUCommandContext, frame: Fsr3FrameInput): void {
    for (const dimension of [frame.renderWidth, frame.renderHeight, frame.outputWidth, frame.outputHeight]) {
      if (
        !Number.isSafeInteger(dimension) ||
        dimension < 8 ||
        dimension > this.device.limits.maxTextureDimension2D
      ) {
        throw new RangeError("FSR3 render or output dimensions exceed the negotiated WebGPU limits");
      }
    }
    if (
      !Number.isFinite(frame.cameraNear) ||
      frame.cameraNear <= 0 ||
      !Number.isFinite(frame.cameraFar) ||
      frame.cameraFar <= frame.cameraNear ||
      !Number.isFinite(frame.cameraFovY) ||
      frame.cameraFovY <= 0 ||
      frame.cameraFovY >= Math.PI ||
      !frame.jitter.every(Number.isFinite) ||
      !Number.isFinite(frame.frameTimeMs) ||
      (frame.historyReadIndex !== undefined && frame.historyReadIndex !== 0 && frame.historyReadIndex !== 1)
    ) {
      throw new RangeError("FSR3 requires finite perspective camera and frame context");
    }
    if (frame.renderWidth > frame.outputWidth || frame.renderHeight > frame.outputHeight) {
      throw new RangeError("FSR3 does not downsample");
    }
    const size = [frame.renderWidth, frame.renderHeight, frame.outputWidth, frame.outputHeight] as const;
    const previousSize = this.size;
    const capacityExceeded =
      frame.renderWidth > this.internalCapacity[0] || frame.renderHeight > this.internalCapacity[1];
    const outputChanged = frame.outputWidth !== previousSize[2] || frame.outputHeight !== previousSize[3];
    const policyChanged = this.histories === null;
    const foliageEnabled = this.foliageHistoryProtection && (frame.foliage ?? false);
    const foliageChanged = (this.histories?.foliage !== undefined) !== foliageEnabled;
    if (capacityExceeded || outputChanged || frame.reset || foliageChanged || this.histories === null) {
      this.allocate(size, foliageEnabled);
    } else {
      this.size = size;
    }
    if (frame.historyReadIndex !== undefined) {
      if (
        !capacityExceeded &&
        !outputChanged &&
        !policyChanged &&
        !frame.reset &&
        this.frameIndex >= 0 &&
        this.index !== frame.historyReadIndex
      ) {
        throw new Error("FSR3 color history role differs from TemporalFabric");
      }
      this.index = frame.historyReadIndex;
    }
    if (
      !Number.isFinite(frame.cameraNear) ||
      frame.cameraNear <= 0 ||
      !Number.isFinite(frame.cameraFovY) ||
      frame.cameraFovY <= 0
    ) {
      throw new RangeError("FSR3 requires finite perspective camera near and vertical FOV");
    }
    const [width, height, outputWidth, outputHeight] = size;
    // TemporalFabric and raster projection use the same top-left pixel offset.
    const jitter: readonly [number, number] = [frame.jitter[0], frame.jitter[1]];
    const previousJitter = this.frameIndex < 0 ? ([0, 0] as const) : this.previousJitter;
    const near = Math.min(frame.cameraNear, frame.cameraFar);
    const far = Math.max(frame.cameraNear, frame.cameraFar);
    const q = near / (far - near);
    const depthFactors: readonly [number, number, number, number] = frame.cameraInfiniteFar
      ? [
          -1.1920928955078125e-7,
          near,
          (Math.tan(frame.cameraFovY / 2) * width) / height,
          Math.tan(frame.cameraFovY / 2)
        ]
      : [-q, q * far, (Math.tan(frame.cameraFovY / 2) * width) / height, Math.tan(frame.cameraFovY / 2)];
    const phaseCount = fsr3JitterPhaseCount(width, outputWidth);
    const nextFrameIndex = this.frameIndex + 1;
    const constants = packFsr3UpscalerConstants({
      renderSize: [width, height],
      previousFrameRenderSize: this.frameIndex < 0 ? [width, height] : [previousSize[0], previousSize[1]],
      upscaleSize: [outputWidth, outputHeight],
      previousFrameUpscaleSize:
        this.frameIndex < 0 ? [outputWidth, outputHeight] : [previousSize[2], previousSize[3]],
      maxRenderSize: this.internalCapacity,
      maxUpscaleSize: [outputWidth, outputHeight],
      deviceToViewDepth: depthFactors,
      jitterOffset: jitter,
      previousFrameJitterOffset: previousJitter,
      // Surface motion is current-minus-previous in UV; the SDK expects the
      // opposite sign. The input shader has the jittered-mv permutation.
      motionVectorScale: [-1, -1],
      downscaleFactor: [width / outputWidth, height / outputHeight],
      motionVectorJitterCancellation: [
        (previousJitter[0] - jitter[0]) / width,
        (previousJitter[1] - jitter[1]) / height
      ],
      tanHalfFOV: (Math.tan(frame.cameraFovY / 2) * width) / height,
      jitterPhaseCount: phaseCount,
      deltaTime: Math.max(0, Math.min(1, frame.frameTimeMs / 1000)),
      // GPU ratio pass overwrites this field before any FSR stage consumes it.
      deltaPreExposure: 1,
      viewSpaceToMetersFactor: 1,
      frameIndex: nextFrameIndex,
      velocityFactor: 1,
      reactivenessScale: 1,
      shadingChangeScale: 1,
      accumulationAddedPerFrame: 1 / 3,
      minDisocclusionAccumulation: -1 / 3
    });
    command.writeBuffer(this.constants, 0, constants, 0, constants.byteLength);
    this.pending = { jitter, frameIndex: nextFrameIndex };
  }

  addToGraph(
    graph: FrameGraph,
    input: {
      color: ResourceId;
      depth: ResourceId;
      motion: ResourceId;
      reactiveMask: ResourceId;
      validityMask: ResourceId;
      /** Independent T&C signal; null is the constant-zero M1 specialization. */
      transparencyMask: ResourceId | null;
      transparentReceiver?: ResourceId;
      preExposure: ResourceId;
      priorExposure: ResourceId;
      width: number;
      height: number;
      outputWidth: number;
      outputHeight: number;
    },
    bind: Fsr3GraphResourceBinder
  ): ResourceId {
    if (!this.histories || !this.pending) throw new Error("FSR3 frame must be prepared before graph build");
    const imported = (
      name: string,
      resolve: (runtime: Fsr3UpscalerRuntime) => GPUTexture,
      domain?: "internal-full" | "output-full"
    ) =>
      graph.import_resource(
        name,
        { kind: "imported", label: name, ...(domain ? { domain } : {}) },
        bind(name, resolve)
      );
    const importedConstants = graph.import_resource(
      "FSR3/constants",
      { kind: "imported", label: "FSR3 constants" },
      bind("constants", (runtime) => runtime.constants)
    );
    const ratio = graph.add("FSR3/GPU pre-exposure ratio", {}, (_data, resources, context) => {
      const command = context.encoder as GPUCommandContext;
      const valid = command.allocateTransientBufferAndLoad(
        new Uint32Array([this.frameIndex >= 0 ? 1 : 0]).buffer,
        GPUBufferUsage.UNIFORM
      );
      const group = this.bindGroups.create(this.device, {
        layout: this.ratioLayout,
        entries: [
          { binding: 0, resource: { buffer: resources.get(input.preExposure) as GPUBuffer } },
          { binding: 1, resource: { buffer: resources.get(input.priorExposure) as GPUBuffer } },
          { binding: 2, resource: { buffer: resources.get(importedConstants) as GPUBuffer } },
          { binding: 3, resource: { buffer: valid } }
        ]
      });
      const pass = beginNativeComputePass(command, 181, { label: "FSR3/GPU pre-exposure ratio" });
      pass.setPipeline(this.ratioPipeline.requirePrepared());
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(1);
      pass.end();
    });
    ratio.read(input.preExposure);
    ratio.read(input.priorExposure);
    const constants = ratio.write(importedConstants);
    const rcasConstants = graph.import_resource(
      "FSR3/RCAS constants",
      { kind: "imported", label: "FSR3 RCAS constants" },
      bind("rcas-constants", (runtime) => runtime.rcasConstants)
    );
    const defaultMask = imported("FSR3/default mask", (runtime) => runtime.defaultMask);
    const previousColor = imported(
      "FSR3/previous color",
      (runtime) => runtime.graphHistory("color", "read"),
      "output-full"
    );
    const currentColor = imported(
      "FSR3/current color",
      (runtime) => runtime.graphHistory("color", "write"),
      "output-full"
    );
    const previousLuma = imported(
      "FSR3/previous luma",
      (runtime) => runtime.graphHistory("luma", "read"),
      "internal-full"
    );
    const currentLuma = imported(
      "FSR3/current luma",
      (runtime) => runtime.graphHistory("luma", "write"),
      "internal-full"
    );
    const previousFrameInfo = imported("FSR3/previous frame info", (runtime) =>
      runtime.graphHistory("frameInfo", "read")
    );
    const currentFrameInfo = imported("FSR3/current frame info", (runtime) =>
      runtime.graphHistory("frameInfo", "write")
    );
    const prepared = this.prepareInputs.addToGraph(graph, {
      color: input.color,
      depth: input.depth,
      motion: input.motion,
      validityMask: input.validityMask,
      transparentReceiver: input.transparentReceiver ?? defaultMask,
      constants,
      currentLuma,
      width: input.width,
      height: input.height
    });
    const luma = this.lumaPyramid.addToGraph(graph, {
      currentLuma: prepared.currentLuma,
      farthestDepth: prepared.farthestDepth,
      constants,
      previousFrameInfo,
      currentFrameInfo,
      width: input.width,
      height: input.height
    });
    const previousLumaHistory = imported(
      "FSR3/previous luma history",
      (runtime) => runtime.graphHistory("lumaHistory", "read"),
      "internal-full"
    );
    const currentLumaHistory = imported(
      "FSR3/current luma history",
      (runtime) => runtime.graphHistory("lumaHistory", "write"),
      "internal-full"
    );
    const previousAccumulation = imported(
      "FSR3/previous accumulation",
      (runtime) => runtime.graphHistory("accumulation", "read"),
      "internal-full"
    );
    const currentAccumulation = imported(
      "FSR3/current accumulation",
      (runtime) => runtime.graphHistory("accumulation", "write"),
      "internal-full"
    );
    const spdMips = this.shadingPyramid.addToGraph(graph, {
      dilatedMotion: prepared.dilatedMotion,
      currentLuma: prepared.currentLuma,
      previousLuma,
      exposure: luma.frameInfo,
      constants,
      width: input.width,
      height: input.height
    });
    const shadingChange = this.shadingChange.addToGraph(graph, {
      spdMips,
      constants,
      width: input.width,
      height: input.height
    });
    const reactivity = this.prepareReactivity.addToGraph(graph, {
      reconstructedDepth: prepared.reconstructedDepth,
      dilatedMotion: prepared.dilatedMotion,
      dilatedDepth: prepared.dilatedDepth,
      reactiveMask: input.reactiveMask,
      validityMask: input.validityMask,
      transparencyMask: input.transparencyMask ?? defaultMask,
      transparentReceiver: input.transparentReceiver ?? defaultMask,
      previousAccumulation,
      currentAccumulation,
      shadingChange,
      currentLuma: prepared.currentLuma,
      exposure: luma.frameInfo,
      constants,
      width: input.width,
      height: input.height,
      outputWidth: input.outputWidth,
      outputHeight: input.outputHeight
    });
    const instability = this.lumaInstability.addToGraph(graph, {
      dilatedMotion: prepared.dilatedMotion,
      dilatedReactive: reactivity.masks,
      currentLuma: prepared.currentLuma,
      previousHistory: previousLumaHistory,
      currentHistory: currentLumaHistory,
      farthestDepthMip1: luma.farthestDepthMip1,
      exposure: luma.frameInfo,
      constants,
      width: input.width,
      height: input.height
    });
    let foliageRelaxation = defaultMask;
    if (this.histories.foliage) {
      const previousFoliage = imported("FSR3/previous foliage coverage",
        (runtime) => runtime.graphHistory("foliage", "read"), "internal-full");
      const currentFoliage = imported("FSR3/current foliage coverage",
        (runtime) => runtime.graphHistory("foliage", "write"), "internal-full");
      foliageRelaxation = this.foliage.addToGraph(graph, {
        mask: input.validityMask, depth: input.depth, motion: prepared.dilatedMotion,
        luma: prepared.currentLuma, receiver: input.transparentReceiver ?? defaultMask,
        transparency: input.transparencyMask ?? defaultMask,
        previous: previousFoliage, current: currentFoliage, reactive: reactivity.masks,
        constants, width: input.width, height: input.height
      });
    }
    const accumulatedHistory = (this.histories.foliage ? this.accumulateFoliage : this.accumulate).addToGraph(graph, {
      color: input.color,
      dilatedMotion: prepared.dilatedMotion,
      lumaInstability: instability.instability,
      farthestDepthMip1: luma.farthestDepthMip1,
      dilatedReactive: reactivity.masks,
      newLocks: reactivity.newLocks,
      foliageRelaxation,
      previousHistory: previousColor,
      currentHistory: currentColor,
      exposure: luma.frameInfo,
      constants,
      width: input.outputWidth,
      height: input.outputHeight
    });
    return this.rcas.addToGraph(graph, {
      color: accumulatedHistory,
      exposure: luma.frameInfo,
      constants: rcasConstants,
      width: input.outputWidth,
      height: input.outputHeight
    });
  }

  commit(gpuDone: Promise<void>): void {
    if (!this.pending) throw new Error("FSR3 frame was not prepared");
    if (this.checkpoint && this.checkpoint.histories !== this.histories) {
      this.retireHistories(this.checkpoint.histories, this.lastSubmittedGpuDone);
    }
    this.checkpoint = null;
    this.index = this.writeIndex;
    this.previousJitter = this.pending.jitter;
    this.frameIndex = this.pending.frameIndex;
    this.pending = null;
    this.lastSubmittedGpuDone = gpuDone;
  }

  /** The caller must discard the unsubmitted encoder; committed histories remain live. */
  abort(): void {
    const previous = this.checkpoint;
    if (previous !== null) {
      if (this.histories !== previous.histories) {
        this.retireHistories(this.histories, null);
      }
      this.histories = previous.histories;
      this.size = previous.size;
      this.internalCapacity = previous.capacity;
      this.index = previous.index;
      this.generationValue = previous.generation;
      this.frameIndex = previous.frameIndex;
      this.previousJitter = previous.jitter;
    }
    this.pending = null;
    this.checkpoint = null;
  }

  invalidate(): void {
    this.abort();
    this.frameIndex = -1;
    this.pending = null;
  }

  private graphHistory(name: TemporalHistoryName, role: "read" | "write"): GPUTexture {
    if (!this.pending || !this.histories)
      throw new Error("FSR3 history binding requires an active prepared frame");
    const pair = this.histories[name];
    if (!pair) {
      throw new Error(`FSR3 ${name} has no active consumer`);
    }
    return pair[role === "read" ? this.readIndex : this.writeIndex];
  }

  destroy(): void {
    this.bindGroups.clear();
    if (this.destroyed) return;
    this.destroyed = true;
    this.abort();
    this.destroyHistories();
    for (const resource of [this.constants, this.rcasConstants, this.defaultMask]) {
      const handle = this.accountingHandles.get(resource);
      if (handle) {
        this.accounting!.setRetired(handle, this.lastSubmittedGpuDone !== null);
      }
    }
    const release = () => {
      this.releaseResource(this.constants);
      this.releaseResource(this.rcasConstants);
      this.releaseResource(this.defaultMask);
      this.permanentBuffersLive = false;
    };
    if (this.lastSubmittedGpuDone) void this.lastSubmittedGpuDone.then(release, release);
    else release();
  }

  private allocate(size: readonly [number, number, number, number], foliageEnabled: boolean): void {
    const [width, height, outputWidth, outputHeight] = size;
    if (
      width < 8 ||
      height < 8 ||
      width > this.device.limits.maxTextureDimension2D ||
      height > this.device.limits.maxTextureDimension2D ||
      outputWidth > this.device.limits.maxTextureDimension2D ||
      outputHeight > this.device.limits.maxTextureDimension2D
    ) {
      throw new RangeError("FSR3 render or output dimensions exceed the negotiated WebGPU limits");
    }
    const candidates: GPUTexture[] = [];
    const pair = (label: string, format: GPUTextureFormat, w: number, h: number): [GPUTexture, GPUTexture] =>
      [0, 1].map((index) => {
        const texture = this.device.createTexture({
          label: `FSR3/${label}/${index}`,
          size: [w, h],
          format,
          usage:
            GPUTextureUsage.TEXTURE_BINDING |
            GPUTextureUsage.STORAGE_BINDING |
            (label === "frame info" ? GPUTextureUsage.COPY_DST : 0)
        });
        candidates.push(texture);
        const stride =
          format === "rgba32float" ? 16 : format === "rgba16float" ? 8 : format === "r16float" ? 2 : 1;
        this.track(texture, "texture", w * h * stride);
        return texture;
      }) as [GPUTexture, GPUTexture];
    try {
      const histories: Fsr3HistoryTextures = {
        policy: "fsr3",
        color: pair("color", "rgba16float", outputWidth, outputHeight),
        luma: pair("luma", "r16float", width, height),
        lumaHistory: pair("luma history", "rgba16float", width, height),
        accumulation: pair("accumulation", "r8unorm", width, height),
        frameInfo: pair("frame info", "rgba32float", 1, 1),
        ...(foliageEnabled ? { foliage: pair("foliage coverage", "rgba16float", width, height) } : {})
      };
      for (const texture of histories.frameInfo) {
        this.device.queue.writeTexture(
          { texture },
          new Float32Array([-1, 1, 0, 0]),
          { bytesPerRow: 16 },
          [1, 1]
        );
      }
      this.histories = histories;
      this.size = size;
      this.internalCapacity = [width, height];
      this.index = 0;
      this.frameIndex = -1;
      this.previousJitter = [0, 0];
      this.generationValue++;
    } catch (error) {
      for (const texture of candidates) this.releaseResource(texture);
      throw error;
    }
  }

  /** Called only at a successful domain cutover or a frame boundary. */
  releaseHistory(): void {
    if (this.pending || this.checkpoint) {
      throw new Error("FSR3 history release requires a frame boundary");
    }
    this.destroyHistories();
    this.frameIndex = -1;
    this.bindGroups.clear();
  }

  private destroyHistories(): void {
    if (!this.histories) return;
    const histories = this.histories;
    this.histories = null;
    this.retireHistories(histories, this.lastSubmittedGpuDone);
  }

  private retireHistories(histories: Fsr3HistoryTextures | null, gpuDone: Promise<void> | null): void {
    if (histories === null) return;
    const bytes = this.historyBytes(histories);
    for (const pair of Object.values(histories)) {
      if (typeof pair === "string") continue;
      for (const texture of pair) {
        const handle = this.accountingHandles.get(texture);
        if (handle) this.accounting!.setRetired(handle, gpuDone !== null);
      }
    }
    if (gpuDone) this.retiredBytes += bytes;
    const destroy = (): void => {
      for (const pair of Object.values(histories)) {
        if (typeof pair === "string") continue;
        for (const texture of pair) this.releaseResource(texture);
      }
      if (gpuDone) this.retiredBytes -= bytes;
    };
    if (gpuDone) void gpuDone.then(destroy, destroy);
    else destroy();
  }
}
