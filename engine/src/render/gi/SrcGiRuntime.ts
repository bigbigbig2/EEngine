import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue,
  lazyPipelineShaderModule,
} from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import type { GPUViewContext } from "../ViewContext.js";
import type { GlobalIlluminationProfile } from "./GlobalIlluminationSettings.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";
import type { GiSurfaceCache } from "./GiSurfaceCache.js";
import { giMissingLeafFeedbackWgsl } from "../../shaders/gi/gi_missing_leaf_feedback.js";
import { GI_WORLD_ENVIRONMENT_BINDINGS } from "../../shaders/gi/gi_world_environment.js";
import {
  SRC_GI_C1_INDIRECT_BYTES,
  SRC_GI_C1_SCATTER_ARGS_OFFSET,
  SRC_GI_C1_SORT_STATE_BYTES,
  SRC_GI_C1_TRACE_ARGS_OFFSET,
  SRC_GI_OCT_SIZE,
  SRC_GI_PARAMS_BYTES,
  SRC_GI_PROBE_GEOMETRY_BYTES,
  SRC_GI_WORLD_OCT_SIZE,
  computeSrcGiGridDims,
  srcGiBinC1Wgsl,
  srcGiPlaceProbesWgsl,
  srcGiPrefixC1Wgsl,
  srcGiProbeAtrousShWgsl,
  srcGiReprojectC1Wgsl,
  srcGiScatterC1Wgsl,
  srcGiShadeC1Wgsl,
  srcGiShadeC2Wgsl,
  srcGiShadeC3Wgsl,
  srcGiSpatialProjectShWgsl,
  srcGiTraceC1Wgsl,
  srcGiTraceC2Wgsl,
  srcGiTraceC3Wgsl,
  srcGiTraceOnlyC2Wgsl,
  srcGiTraceOnlyC3Wgsl,
  srcGiTraceSortedC1Wgsl,
  type SrcGiGridDims,
} from "../../shaders/gi/src_gi.js";

export interface SrcGiPreparedViewOutput {
  readonly diffuse: GPUTexture;
  readonly visibility: GPUTexture;
  readonly identity: GPUTexture;
  readonly octFiltered: GPUTexture;
  readonly probeGeometry: GPUBuffer;
  readonly envDiffuse: GPUTexture;
  readonly envVisibility: GPUTexture;
}

export interface SrcGiEncodeInput {
  readonly view: GPUViewContext;
  readonly width: number;
  readonly height: number;
  readonly profile: GlobalIlluminationProfile;
  readonly frameIndex: number;
  readonly resetHistory: boolean;
  readonly lightingResponse: 0 | 1 | 2 | 3;
  readonly viewProjectionMatrix: Float32Array;
  readonly cameraPosition: readonly [number, number, number];
  readonly depth: GPUTexture;
  readonly nearest: GPUTexture;
  readonly camera: GPUBuffer;
  readonly gbufRt2?: GPUTexture;
  readonly gbufFrameIndex?: number;
  readonly query?: GiSceneQuery | null;
  readonly surfaceCache: GiSurfaceCache;
  readonly physical: PhysicalEnvironmentView | null;
  readonly authoredEnvironment: GPUTextureView | null;
  readonly preExposure?: number;
  readonly preExposureBuffer?: GPUBuffer;
  readonly prevPreExposureBuffer?: GPUBuffer;
  readonly hasActiveSceneMotion?: boolean;
}

interface SrcGiCorePipelines {
  readonly placeProbes: GPUComputePipeline;
  readonly placeG0: GPUBindGroupLayout;
  readonly traceC3: GPUComputePipeline;
  readonly c3G0: GPUBindGroupLayout;
  readonly traceC2: GPUComputePipeline;
  readonly c2G0: GPUBindGroupLayout;
  readonly traceC1: GPUComputePipeline;
  readonly c1G0: GPUBindGroupLayout;
  readonly c1G1: GPUBindGroupLayout;
  readonly reprojectC1: GPUComputePipeline;
  readonly reprojectC1G0: GPUBindGroupLayout;
  readonly binC1: GPUComputePipeline;
  readonly binC1G0: GPUBindGroupLayout;
  readonly prefixC1: GPUComputePipeline;
  readonly prefixC1G0: GPUBindGroupLayout;
  readonly scatterC1: GPUComputePipeline;
  readonly scatterC1G0: GPUBindGroupLayout;
  readonly shadeC3: GPUComputePipeline;
  readonly shadeC3G0: GPUBindGroupLayout;
  readonly shadeC3G1: GPUBindGroupLayout;
  readonly shadeC2: GPUComputePipeline;
  readonly shadeC2G0: GPUBindGroupLayout;
  readonly shadeC2G1: GPUBindGroupLayout;
  readonly shadeC1: GPUComputePipeline;
  readonly shadeC1G0: GPUBindGroupLayout;
  readonly shadeC1G1: GPUBindGroupLayout;
  readonly atrousSh: GPUComputePipeline;
  readonly atrousG0: GPUBindGroupLayout;
}

interface SrcGiCore8Pipelines {
  readonly traceC3: GPUComputePipeline;
  readonly c3G0: GPUBindGroupLayout;
  readonly c3G1: GPUBindGroupLayout;
  readonly traceC2: GPUComputePipeline;
  readonly c2G0: GPUBindGroupLayout;
  readonly c2G1: GPUBindGroupLayout;
  readonly traceC1: GPUComputePipeline;
  readonly c1G0: GPUBindGroupLayout;
  readonly c1G1: GPUBindGroupLayout;
}

interface SrcGiShPipelineEntry {
  readonly pipeline: GPUComputePipeline;
  readonly g0: GPUBindGroupLayout;
  readonly g1: GPUBindGroupLayout;
}

interface SrcGiViewResources {
  readonly dims: SrcGiGridDims;
  readonly width: number;
  readonly height: number;
  readonly paddedRowBytes: number;
  readonly paddedRowVec4s: number;
  readonly diffuse: GPUTexture;
  readonly visibility: GPUTexture;
  readonly diffuseScratch: GPUTexture;
  readonly visibilityScratch: GPUTexture;
  readonly octFiltered: GPUTexture;
  readonly envDiffuse: GPUTexture;
  readonly envVisibility: GPUTexture;
  readonly metaPingPong: readonly [GPUTexture, GPUTexture];
  readonly octPingPong: readonly [GPUTexture, GPUTexture] | null;
  readonly nearPingPong: readonly [GPUTexture, GPUTexture] | null;
  readonly octBufPingPong: readonly [GPUBuffer, GPUBuffer] | null;
  readonly nearBufPingPong: readonly [GPUBuffer, GPUBuffer] | null;
  readonly octAnchorExpBuf: GPUBuffer | null;
  readonly c3Tex: GPUTexture;
  readonly c2Tex: GPUTexture;
  readonly c1ProbeGeometry: GPUBuffer;
  readonly c2ProbeGeometry: GPUBuffer;
  readonly c3ProbeGeometry: GPUBuffer;
  readonly traceHitsBuf: GPUBuffer;
  readonly c1SortStateBuf: GPUBuffer;
  readonly c1IndirectBuf: GPUBuffer;
  readonly c1UnsortedBuf: GPUBuffer;
  readonly c1SortedBuf: GPUBuffer;
  readonly envSh0Buf: GPUBuffer;
  readonly envSh1Buf: GPUBuffer;
  readonly envSh0ScratchBuf: GPUBuffer;
  readonly envSh1ScratchBuf: GPUBuffer;
  readonly paramsBuf: GPUBuffer;
  readonly handles: ResourceHandle[];
  readonly prevViewProj: Float32Array;
  prevPreExposure: number;
  ping: 0 | 1;
  hasHistory: boolean;
  staticFrames: number;
  c2Phase: number;
  c3Phase: number;
  byteLength: number;
}

const corePipelinesCache = new WeakMap<GPUDevice, Promise<SrcGiCorePipelines>>();
const core8PipelinesCache = new WeakMap<GPUDevice, Map<string, Promise<SrcGiCore8Pipelines>>>();
const shPipelinesCache = new WeakMap<GPUDevice, Map<boolean, Promise<SrcGiShPipelineEntry>>>();

function canDeviceUseSrcGiCore8(device: GPUDevice): boolean {
  return (device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= 13;
}

function core8VariantKey(withWpo: boolean, partial: boolean): string {
  return `${withWpo ? 1 : 0}/${partial ? 1 : 0}`;
}

function compileCorePipelines(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal
): Promise<SrcGiCorePipelines> {
  let pending = corePipelinesCache.get(device);
  if (pending === undefined) {
    const queue = PipelineCompilationQueue.forDevice(device);
    const placeMod = lazyPipelineShaderModule(device, () => ({
      label: "SRC-GI place probes",
      code: srcGiPlaceProbesWgsl(),
    }));
    const c3Mod = lazyPipelineShaderModule(device, () => ({
      label: "SRC-GI trace C3 (SDF)",
      code: srcGiTraceC3Wgsl(false, false),
    }));
    const c2Mod = lazyPipelineShaderModule(device, () => ({
      label: "SRC-GI trace C2 (SDF)",
      code: srcGiTraceC2Wgsl(false, false),
    }));
    const useBufStorage = canDeviceUseSrcGiCore8(device);
    const c1Mod = lazyPipelineShaderModule(device, () => ({
      label: "SRC-GI trace C1+C0 (SDF)",
      code: srcGiTraceC1Wgsl(false, false, useBufStorage),
    }));
    const reprojectC1Mod = lazyPipelineShaderModule(device, () => ({
      label: "SRC-GI reproject C1",
      code: srcGiReprojectC1Wgsl(useBufStorage),
    }));
    const binC1Mod = lazyPipelineShaderModule(device, () => ({
      label: "SRC-GI bin C1",
      code: srcGiBinC1Wgsl(),
    }));
    const prefixC1Mod = lazyPipelineShaderModule(device, () => ({
      label: "SRC-GI prefix C1",
      code: srcGiPrefixC1Wgsl(),
    }));
    const scatterC1Mod = lazyPipelineShaderModule(device, () => ({
      label: "SRC-GI scatter C1",
      code: srcGiScatterC1Wgsl(),
    }));
    const shadeC3Mod = lazyPipelineShaderModule(device, () => ({
      label: "SRC-GI shade C3",
      code: srcGiShadeC3Wgsl(),
    }));
    const shadeC2Mod = lazyPipelineShaderModule(device, () => ({
      label: "SRC-GI shade C2",
      code: srcGiShadeC2Wgsl(),
    }));
    const shadeC1Mod = lazyPipelineShaderModule(device, () => ({
      label: "SRC-GI shade C1",
      code: srcGiShadeC1Wgsl(useBufStorage),
    }));
    const atrousMod = lazyPipelineShaderModule(device, () => ({
      label: "SRC-GI probe A-Trous SH",
      code: srcGiProbeAtrousShWgsl(),
    }));
    pending = Promise.all([
      queue.run(
        () =>
          device.createComputePipelineAsync({
            label: "SRC-GI/placeProbes",
            layout: "auto",
            compute: { module: placeMod(), entryPoint: "src_gi_place_probes" },
          }),
        "SRC-GI/placeProbes",
        priority
      ),
      queue.run(
        () =>
          device.createComputePipelineAsync({
            label: "SRC-GI/traceC3",
            layout: "auto",
            compute: { module: c3Mod(), entryPoint: "src_gi_trace_c3" },
          }),
        "SRC-GI/traceC3",
        priority
      ),
      queue.run(
        () =>
          device.createComputePipelineAsync({
            label: "SRC-GI/traceC2",
            layout: "auto",
            compute: { module: c2Mod(), entryPoint: "src_gi_trace_c2" },
          }),
        "SRC-GI/traceC2",
        priority
      ),
      queue.run(
        () =>
          device.createComputePipelineAsync({
            label: "SRC-GI/traceC1",
            layout: "auto",
            compute: { module: c1Mod(), entryPoint: "src_gi_trace_c1" },
          }),
        "SRC-GI/traceC1",
        priority
      ),
      queue.run(
        () =>
          device.createComputePipelineAsync({
            label: "SRC-GI/reprojectC1",
            layout: "auto",
            compute: { module: reprojectC1Mod(), entryPoint: "src_gi_reproject_c1" },
          }),
        "SRC-GI/reprojectC1",
        priority
      ),
      queue.run(
        () =>
          device.createComputePipelineAsync({
            label: "SRC-GI/shadeC3",
            layout: "auto",
            compute: { module: shadeC3Mod(), entryPoint: "src_gi_shade_c3" },
          }),
        "SRC-GI/shadeC3",
        priority
      ),
      queue.run(
        () =>
          device.createComputePipelineAsync({
            label: "SRC-GI/shadeC2",
            layout: "auto",
            compute: { module: shadeC2Mod(), entryPoint: "src_gi_shade_c2" },
          }),
        "SRC-GI/shadeC2",
        priority
      ),
      queue.run(
        () =>
          device.createComputePipelineAsync({
            label: "SRC-GI/shadeC1",
            layout: "auto",
            compute: { module: shadeC1Mod(), entryPoint: "src_gi_shade_c1" },
          }),
        "SRC-GI/shadeC1",
        priority
      ),
      queue.run(
        () =>
          device.createComputePipelineAsync({
            label: "SRC-GI/probeAtrousSh",
            layout: "auto",
            compute: { module: atrousMod(), entryPoint: "src_gi_probe_atrous_sh" },
          }),
        "SRC-GI/probeAtrousSh",
        priority
      ),
      queue.run(
        () =>
          device.createComputePipelineAsync({
            label: "SRC-GI/binC1",
            layout: "auto",
            compute: { module: binC1Mod(), entryPoint: "src_gi_bin_c1" },
          }),
        "SRC-GI/binC1",
        priority
      ),
      queue.run(
        () =>
          device.createComputePipelineAsync({
            label: "SRC-GI/prefixC1",
            layout: "auto",
            compute: { module: prefixC1Mod(), entryPoint: "src_gi_prefix_c1" },
          }),
        "SRC-GI/prefixC1",
        priority
      ),
      queue.run(
        () =>
          device.createComputePipelineAsync({
            label: "SRC-GI/scatterC1",
            layout: "auto",
            compute: { module: scatterC1Mod(), entryPoint: "src_gi_scatter_c1" },
          }),
        "SRC-GI/scatterC1",
        priority
      ),
    ]).then(([placeProbes, traceC3, traceC2, traceC1, reprojectC1, shadeC3, shadeC2, shadeC1, atrousSh, binC1, prefixC1, scatterC1]) => ({
      placeProbes,
      placeG0: placeProbes.getBindGroupLayout(0),
      traceC3,
      c3G0: traceC3.getBindGroupLayout(0),
      traceC2,
      c2G0: traceC2.getBindGroupLayout(0),
      traceC1,
      c1G0: traceC1.getBindGroupLayout(0),
      c1G1: traceC1.getBindGroupLayout(1),
      reprojectC1,
      reprojectC1G0: reprojectC1.getBindGroupLayout(0),
      binC1,
      binC1G0: binC1.getBindGroupLayout(0),
      prefixC1,
      prefixC1G0: prefixC1.getBindGroupLayout(0),
      scatterC1,
      scatterC1G0: scatterC1.getBindGroupLayout(0),
      shadeC3,
      shadeC3G0: shadeC3.getBindGroupLayout(0),
      shadeC3G1: shadeC3.getBindGroupLayout(1),
      shadeC2,
      shadeC2G0: shadeC2.getBindGroupLayout(0),
      shadeC2G1: shadeC2.getBindGroupLayout(1),
      shadeC1,
      shadeC1G0: shadeC1.getBindGroupLayout(0),
      shadeC1G1: shadeC1.getBindGroupLayout(1),
      atrousSh,
      atrousG0: atrousSh.getBindGroupLayout(0),
    }));
    corePipelinesCache.set(device, pending);
    void pending.catch(() => {
      corePipelinesCache.delete(device);
    });
  }
  return pending;
}

function compileCore8Pipelines(
  device: GPUDevice,
  withWpo: boolean,
  partial: boolean,
  priority = PipelineCompilationPriority.Normal
): Promise<SrcGiCore8Pipelines> {
  let byKey = core8PipelinesCache.get(device);
  if (byKey === undefined) {
    byKey = new Map();
    core8PipelinesCache.set(device, byKey);
  }
  const key = core8VariantKey(withWpo, partial);
  let pending = byKey.get(key);
  if (pending === undefined) {
    const queue = PipelineCompilationQueue.forDevice(device);
    const suffix = `${withWpo ? "wpo" : "static"}/${partial ? "partial" : "full"}`;
    const c3Mod = lazyPipelineShaderModule(device, () => ({
      label: `SRC-GI traceOnly C3 Core8 (${suffix})`,
      code: giMissingLeafFeedbackWgsl(srcGiTraceOnlyC3Wgsl(withWpo), partial),
    }));
    const c2Mod = lazyPipelineShaderModule(device, () => ({
      label: `SRC-GI traceOnly C2 Core8 (${suffix})`,
      code: giMissingLeafFeedbackWgsl(srcGiTraceOnlyC2Wgsl(withWpo), partial),
    }));
    const c1Mod = lazyPipelineShaderModule(device, () => ({
      label: `SRC-GI traceSorted C1 Core8 (${suffix})`,
      code: giMissingLeafFeedbackWgsl(srcGiTraceSortedC1Wgsl(withWpo), partial),
    }));
    pending = Promise.all([
      queue.run(
        () =>
          device.createComputePipelineAsync({
            label: `SRC-GI/traceOnlyC3/Core8/${suffix}`,
            layout: "auto",
            compute: { module: c3Mod(), entryPoint: "src_gi_trace_only_c3" },
          }),
        `SRC-GI/traceOnlyC3/Core8/${suffix}`,
        priority
      ),
      queue.run(
        () =>
          device.createComputePipelineAsync({
            label: `SRC-GI/traceOnlyC2/Core8/${suffix}`,
            layout: "auto",
            compute: { module: c2Mod(), entryPoint: "src_gi_trace_only_c2" },
          }),
        `SRC-GI/traceOnlyC2/Core8/${suffix}`,
        priority
      ),
      queue.run(
        () =>
          device.createComputePipelineAsync({
            label: `SRC-GI/traceSortedC1/Core8/${suffix}`,
            layout: "auto",
            compute: { module: c1Mod(), entryPoint: "src_gi_trace_sorted_c1" },
          }),
        `SRC-GI/traceSortedC1/Core8/${suffix}`,
        priority
      ),
    ]).then(([traceC3, traceC2, traceC1]) => ({
      traceC3,
      c3G0: traceC3.getBindGroupLayout(0),
      c3G1: traceC3.getBindGroupLayout(1),
      traceC2,
      c2G0: traceC2.getBindGroupLayout(0),
      c2G1: traceC2.getBindGroupLayout(1),
      traceC1,
      c1G0: traceC1.getBindGroupLayout(0),
      c1G1: traceC1.getBindGroupLayout(1),
    }));
    byKey.set(key, pending);
    void pending.catch(() => {
      byKey!.delete(key);
    });
  }
  return pending;
}

function compileShPipeline(
  device: GPUDevice,
  physical: boolean,
  priority = PipelineCompilationPriority.Normal
): Promise<SrcGiShPipelineEntry> {
  let byMode = shPipelinesCache.get(device);
  if (byMode === undefined) {
    byMode = new Map();
    shPipelinesCache.set(device, byMode);
  }
  let pending = byMode.get(physical);
  if (pending === undefined) {
    const queue = PipelineCompilationQueue.forDevice(device);
    const useBufStorage = canDeviceUseSrcGiCore8(device);
    const mod = lazyPipelineShaderModule(device, () => ({
      label: `SRC-GI spatial project SH (${physical ? "physical" : "authored"})`,
      code: srcGiSpatialProjectShWgsl(physical, useBufStorage),
    }));
    pending = queue
      .run(
        () =>
          device.createComputePipelineAsync({
            label: `SRC-GI/spatialProjectSh/${physical ? "phys" : "auth"}`,
            layout: "auto",
            compute: { module: mod(), entryPoint: "src_gi_spatial_project_sh" },
          }),
        `SRC-GI/spatialProjectSh/${physical ? "phys" : "auth"}`,
        priority
      )
      .then((pipeline) => ({
        pipeline,
        g0: pipeline.getBindGroupLayout(0),
        g1: pipeline.getBindGroupLayout(1),
      }));
    byMode.set(physical, pending);
    void pending.catch(() => {
      byMode!.delete(physical);
    });
  }
  return pending;
}

export class SrcGiRuntime {
  private readonly views = new Map<GPUViewContext, SrcGiViewResources>();
  private readonly bindGroups = new GpuBindGroupCache(96);
  private readonly paramsData = new ArrayBuffer(SRC_GI_PARAMS_BYTES);
  private readonly paramsF32 = new Float32Array(this.paramsData);
  private readonly paramsU32 = new Uint32Array(this.paramsData);
  private readonly handles: ResourceHandle[] = [];

  private corePipelines: SrcGiCorePipelines | null = null;
  private readonly core8Pipelines = new Map<string, SrcGiCore8Pipelines>();
  private readonly core8Pending = new Set<string>();
  private readonly shPipelines = new Map<boolean, SrcGiShPipelineEntry>();
  private readonly shPending = new Set<boolean>();

  private readonly dummyEnvTex: GPUTexture;
  private readonly dummyEnvView: GPUTextureView;
  private readonly dummyRt2Tex: GPUTexture;
  private readonly dummyRt2View: GPUTextureView;
  private readonly atrousStepStride: number;
  private readonly atrousCtrlBuf: GPUBuffer;
  private readonly atrousCtrlBytes: number;
  private readonly linearSampler: GPUSampler;
  private stopped = false;
  private lastProbeCount = 0;

  private constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    this.dummyEnvTex = device.createTexture({
      label: "SRC-GI/dummy env 1x1",
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    this.dummyEnvView = this.dummyEnvTex.createView();
    this.trackGlobal(this.dummyEnvTex, "texture", 8, this.dummyEnvTex.label);

    this.dummyRt2Tex = device.createTexture({
      label: "SRC-GI/dummy gbuf rt2 1x1",
      size: [1, 1],
      format: "rg32uint",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    this.dummyRt2View = this.dummyRt2Tex.createView();
    this.trackGlobal(this.dummyRt2Tex, "texture", 8, this.dummyRt2Tex.label);

    this.atrousStepStride = Math.max(16, device.limits.minUniformBufferOffsetAlignment);
    this.atrousCtrlBytes = this.atrousStepStride * 3;
    this.atrousCtrlBuf = device.createBuffer({
      label: "SRC-GI/probe A-Trous steps",
      size: this.atrousCtrlBytes,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const atrousWords = new Uint32Array(this.atrousCtrlBytes >>> 2);
    const strideWords = this.atrousStepStride >>> 2;
    atrousWords[0] = 1;
    atrousWords[strideWords] = 2;
    atrousWords[strideWords * 2] = 4;
    device.queue.writeBuffer(this.atrousCtrlBuf, 0, atrousWords);
    this.trackGlobal(this.atrousCtrlBuf, "buffer", this.atrousCtrlBytes, this.atrousCtrlBuf.label);

    this.linearSampler = device.createSampler({
      label: "SRC-GI/linear clamp sampler",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
      addressModeW: "clamp-to-edge",
    });
  }

  static prewarm(
    device: GPUDevice,
    options: { readonly physical: boolean },
    priority = PipelineCompilationPriority.Background
  ): Promise<void> {
    const jobs: Promise<unknown>[] = [
      compileCorePipelines(device, priority),
      compileShPipeline(device, options.physical, priority),
    ];
    if (canDeviceUseSrcGiCore8(device)) {
      jobs.push(compileCore8Pipelines(device, false, false, priority));
    }
    return Promise.all(jobs).then(() => undefined);
  }

  static async create(
    device: GPUDevice,
    accounting: ResourceAccounting | undefined,
    options: { readonly physical: boolean },
    priority = PipelineCompilationPriority.Normal
  ): Promise<SrcGiRuntime> {
    const runtime = new SrcGiRuntime(device, accounting);
    const useCore8 = canDeviceUseSrcGiCore8(device);
    const [core, sh, core8Default] = await Promise.all([
      compileCorePipelines(device, priority),
      compileShPipeline(device, options.physical, priority),
      useCore8 ? compileCore8Pipelines(device, false, false, priority) : Promise.resolve(null),
    ]);
    runtime.corePipelines = core;
    runtime.shPipelines.set(options.physical, sh);
    if (core8Default !== null) {
      runtime.core8Pipelines.set(core8VariantKey(false, false), core8Default);
    }
    return runtime;
  }

  get ready(): boolean {
    return !this.stopped && this.corePipelines !== null;
  }

  get probeCount(): number {
    return this.lastProbeCount;
  }

  get viewCount(): number {
    return this.views.size;
  }

  get byteLength(): number {
    let sum = 16 + this.atrousCtrlBytes;
    for (const v of this.views.values()) {
      sum += v.byteLength;
    }
    return sum;
  }

  isReadyFor(physical: boolean, query?: GiSceneQuery | null): boolean {
    if (this.stopped || this.corePipelines === null) {
      return false;
    }
    let ready = true;
    if (!this.shPipelines.has(physical)) {
      this.ensureWorldMode(physical, query);
      ready = false;
    }
    if (query != null && query.shadowInlineReady && canDeviceUseSrcGiCore8(this.device)) {
      const key = core8VariantKey(query.hasWindGeometry, query.hasMissingSubtrees);
      if (!this.core8Pipelines.has(key)) {
        this.ensureCore8Mode(query.hasWindGeometry, query.hasMissingSubtrees);
        ready = false;
      }
    }
    return ready;
  }

  ensureWorldMode(physical: boolean, query?: GiSceneQuery | null): void {
    if (this.stopped) {
      return;
    }
    if (query != null && query.shadowInlineReady && canDeviceUseSrcGiCore8(this.device)) {
      this.ensureCore8Mode(query.hasWindGeometry, query.hasMissingSubtrees);
    }
    if (this.shPipelines.has(physical) || this.shPending.has(physical)) {
      return;
    }
    this.shPending.add(physical);
    void compileShPipeline(this.device, physical, PipelineCompilationPriority.Normal)
      .then((pipeline) => {
        if (!this.stopped) {
          this.shPipelines.set(physical, pipeline);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.shPending.delete(physical);
      });
  }

  private ensureCore8Mode(withWpo: boolean, partial: boolean): void {
    const key = core8VariantKey(withWpo, partial);
    if (this.stopped || this.core8Pipelines.has(key) || this.core8Pending.has(key)) {
      return;
    }
    this.core8Pending.add(key);
    void compileCore8Pipelines(this.device, withWpo, partial, PipelineCompilationPriority.Normal)
      .then((pipes) => {
        if (!this.stopped) {
          this.core8Pipelines.set(key, pipes);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.core8Pending.delete(key);
      });
  }

  prepareView(
    view: GPUViewContext,
    width: number,
    height: number,
    fence: Promise<void>
  ): SrcGiPreparedViewOutput {
    let res = this.views.get(view);
    if (res === undefined || res.width !== width || res.height !== height) {
      if (res !== undefined) {
        this.destroyViewResources(res, fence);
      }
      res = this.createViewResources(width, height);
      this.views.set(view, res);
    }
    this.lastProbeCount = res.dims.c1Count;
    return {
      diffuse: res.diffuse,
      visibility: res.visibility,
      identity: res.metaPingPong[0],
      octFiltered: res.octFiltered,
      probeGeometry: res.c1ProbeGeometry,
      envDiffuse: res.envDiffuse,
      envVisibility: res.envVisibility,
    };
  }

  encode(command: GPUCommandContext, input: SrcGiEncodeInput): boolean {
    const physical = input.physical !== null;
    if (!this.isReadyFor(physical, input.query)) {
      return false;
    }
    const res = this.views.get(input.view);
    if (res === undefined || res.width !== input.width || res.height !== input.height) {
      return false;
    }
    const core = this.corePipelines!;
    const shEntry = this.shPipelines.get(physical)!;
    const shPipeline = shEntry.pipeline;
    const useBufStorage = res.octBufPingPong !== null && res.nearBufPingPong !== null && res.octAnchorExpBuf !== null;

    const query = input.query ?? null;
    const core8Entry =
      query !== null && query.shadowInlineReady && canDeviceUseSrcGiCore8(this.device)
        ? (this.core8Pipelines.get(core8VariantKey(query.hasWindGeometry, query.hasMissingSubtrees)) ?? null)
        : null;
    const core8C3G1 =
      core8Entry !== null && query !== null
        ? query.encodeInlineCore8ShadowGroup(command, core8Entry.c3G1, { smoothNormals: false })
        : null;
    const core8C2G1 =
      core8Entry !== null && query !== null
        ? query.encodeInlineCore8ShadowGroup(command, core8Entry.c2G1, { smoothNormals: false })
        : null;
    const core8C1G1 =
      core8Entry !== null && query !== null
        ? query.encodeInlineCore8ShadowGroup(command, core8Entry.c1G1, { smoothNormals: false })
        : null;
    const useCore8 =
      useBufStorage && core8Entry !== null && core8C3G1 !== null && core8C2G1 !== null && core8C1G1 !== null;

    const maxHzbMip = Math.max(0, input.nearest.mipLevelCount);
    const resetHist = input.resetHistory || !res.hasHistory;

    let cameraMoved = !res.hasHistory;
    if (!cameraMoved) {
      for (let i = 0; i < 16; i++) {
        if (Math.abs(res.prevViewProj[i]! - input.viewProjectionMatrix[i]!) > 5e-4) {
          cameraMoved = true;
          break;
        }
      }
    }
    const hasSceneMotion = input.hasActiveSceneMotion === true;
    const isStaticCamera = !cameraMoved && !resetHist && input.lightingResponse === 0;
    const fullCascadeWarmup = resetHist || input.lightingResponse !== 0 || input.frameIndex < 4;
    if (fullCascadeWarmup || cameraMoved || hasSceneMotion) {
      res.staticFrames = 0;
    } else {
      res.staticFrames = Math.min(res.staticFrames + 1, 1024);
    }
    const staticInPlace =
      useCore8 &&
      useBufStorage &&
      isStaticCamera &&
      !hasSceneMotion &&
      !fullCascadeWarmup &&
      res.staticFrames >= 1;
    const prevSlot: 0 | 1 = res.ping;
    const curSlot: 0 | 1 = staticInPlace ? prevSlot : prevSlot === 0 ? 1 : 0;
    if (resetHist) {
      res.c2Phase = 0;
      res.c3Phase = 0;
    }
    const c1DirGroups = fullCascadeWarmup
      ? 64
      : cameraMoved || hasSceneMotion
        ? 8
        : res.staticFrames < 2
          ? 4
          : 1;
    let c2DirGroups: number;
    let c3DirGroups: number;
    if (fullCascadeWarmup) {
      c2DirGroups = 64;
      c3DirGroups = 64;
    } else if (cameraMoved || hasSceneMotion) {
      c2DirGroups = 4;
      c3DirGroups = 2;
    } else if (res.staticFrames < 2) {
      c2DirGroups = 2;
      c3DirGroups = 1;
    } else if (useCore8) {
      // Settled static camera & scene: alternate C2 (even) and C3 (odd) 1-dir incremental updates.
      const runC2 = (res.staticFrames & 1) === 0;
      c2DirGroups = runC2 ? 1 : 0;
      c3DirGroups = runC2 ? 0 : 1;
    } else {
      c2DirGroups = 1;
      c3DirGroups = 1;
    }
    const packedWorldPhase = ((res.c2Phase & 0xffff) | ((res.c3Phase & 0xffff) << 16)) >>> 0;

    this.paramsF32.fill(0);
    this.paramsF32.set(res.prevViewProj, 0);
    this.paramsU32[16] = input.width >>> 0;
    this.paramsU32[17] = input.height >>> 0;
    this.paramsU32[18] = res.dims.c1W >>> 0;
    this.paramsU32[19] = res.dims.c1H >>> 0;
    this.paramsU32[20] = res.dims.c2W >>> 0;
    this.paramsU32[21] = res.dims.c2H >>> 0;
    this.paramsU32[22] = res.dims.c3W >>> 0;
    this.paramsU32[23] = res.dims.c3H >>> 0;
    this.paramsU32[24] = input.frameIndex >>> 0;
    this.paramsU32[25] = maxHzbMip >>> 0;
    this.paramsU32[26] = input.lightingResponse >>> 0;
    this.paramsU32[27] = resetHist ? 1 : 0;
    this.paramsF32[28] = Math.min(Math.max(input.preExposure ?? 1.0, 1.0e-4), 1.0e4);
    this.paramsF32[29] = Math.min(Math.max(res.prevPreExposure, 1.0e-4), 1.0e4);
    this.paramsF32[30] = input.gbufFrameIndex ?? 0;
    this.paramsF32[31] = input.gbufRt2 !== undefined ? 1.0 : 0.0;
    this.paramsF32[32] = input.cameraPosition[0];
    this.paramsF32[33] = input.cameraPosition[1];
    this.paramsF32[34] = input.cameraPosition[2];
    this.paramsF32[35] = useCore8 ? 1.0 : 0.0;
    this.paramsU32[36] = res.paddedRowVec4s >>> 0;
    this.paramsU32[37] = (isStaticCamera ? 1 : 0) | (staticInPlace ? 2 : 0);
    this.paramsU32[38] = c1DirGroups >>> 0;
    this.paramsU32[39] = packedWorldPhase;
    command.writeBuffer(res.paramsBuf, 0, this.paramsData, 0, SRC_GI_PARAMS_BYTES);
    if (input.preExposureBuffer !== undefined) {
      command.gpu_encoder.copyBufferToBuffer(input.preExposureBuffer, 0, res.paramsBuf, 28 * 4, 4);
      if (useBufStorage && !resetHist) {
        command.gpu_encoder.copyBufferToBuffer(res.octAnchorExpBuf!, 0, res.paramsBuf, 29 * 4, 4);
      } else {
        const prevExpBuf = resetHist
          ? input.preExposureBuffer
          : (input.prevPreExposureBuffer ?? input.preExposureBuffer);
        command.gpu_encoder.copyBufferToBuffer(prevExpBuf, 0, res.paramsBuf, 29 * 4, 4);
      }
    } else if (useBufStorage && !resetHist) {
      command.gpu_encoder.copyBufferToBuffer(res.octAnchorExpBuf!, 0, res.paramsBuf, 29 * 4, 4);
    }

    const depthView = createNativeTextureView(input.depth, { aspect: "depth-only" });
    const nearestView = createNativeTextureView(input.nearest);
    const rt2View =
      input.gbufRt2 !== undefined ? createNativeTextureView(input.gbufRt2) : this.dummyRt2View;
    const sharc = input.surfaceCache.lookupResources;

    const makeSharcGroup = (layout: GPUBindGroupLayout): GPUBindGroup =>
      this.bindGroups.create(this.device, {
        layout,
        entries: [
          { binding: 0, resource: { buffer: sharc.keys } },
          { binding: 1, resource: { buffer: sharc.life } },
          { binding: 2, resource: { buffer: sharc.geometry } },
          { binding: 3, resource: { buffer: sharc.material } },
          { binding: 4, resource: { buffer: sharc.indirect } },
          { binding: 5, resource: { buffer: sharc.sun } },
          { binding: 6, resource: { buffer: sharc.worldUniform } },
          { binding: 7, resource: { buffer: sharc.local } },
        ],
      });

    const c3View = createNativeTextureView(res.c3Tex);
    const c2View = createNativeTextureView(res.c2Tex);
    const curMetaView = createNativeTextureView(res.metaPingPong[0]);
    const prevMetaView = createNativeTextureView(res.metaPingPong[1]);
    const curOctView = res.octPingPong !== null ? createNativeTextureView(res.octPingPong[curSlot]) : null;
    const prevOctView = res.octPingPong !== null ? createNativeTextureView(res.octPingPong[prevSlot]) : null;
    const curNearView = res.nearPingPong !== null ? createNativeTextureView(res.nearPingPong[curSlot]) : null;
    const prevNearView = res.nearPingPong !== null ? createNativeTextureView(res.nearPingPong[prevSlot]) : null;
    const curOctBuf = res.octBufPingPong !== null ? res.octBufPingPong[curSlot] : null;
    const prevOctBuf = res.octBufPingPong !== null ? res.octBufPingPong[prevSlot] : null;
    const curNearBuf = res.nearBufPingPong !== null ? res.nearBufPingPong[curSlot] : null;
    const prevNearBuf = res.nearBufPingPong !== null ? res.nearBufPingPong[prevSlot] : null;
    const diffuseView = createNativeTextureView(res.diffuse);
    const visibilityView = createNativeTextureView(res.visibility);
    const diffuseScratchView = createNativeTextureView(res.diffuseScratch);
    const visibilityScratchView = createNativeTextureView(res.visibilityScratch);

    const placeG0 = this.bindGroups.create(this.device, {
      layout: core.placeG0,
      entries: [
        { binding: 0, resource: { buffer: res.paramsBuf } },
        { binding: 1, resource: { buffer: input.camera } },
        { binding: 2, resource: depthView },
        { binding: 3, resource: rt2View },
        { binding: 4, resource: { buffer: res.c1ProbeGeometry } },
        { binding: 5, resource: { buffer: res.c2ProbeGeometry } },
        { binding: 6, resource: { buffer: res.c3ProbeGeometry } },
        { binding: 7, resource: curMetaView },
      ],
    });

    const c3G0 = this.bindGroups.create(this.device, {
      layout: useCore8 ? core8Entry!.c3G0 : core.c3G0,
      entries: useCore8
        ? [
            { binding: 0, resource: { buffer: res.paramsBuf } },
            { binding: 1, resource: { buffer: res.c3ProbeGeometry } },
            { binding: 2, resource: { buffer: res.traceHitsBuf } },
          ]
        : [
            { binding: 0, resource: { buffer: res.paramsBuf } },
            { binding: 1, resource: { buffer: res.c3ProbeGeometry } },
            { binding: 6, resource: c3View },
          ],
    });
    const shadeC3G0 = useCore8
      ? this.bindGroups.create(this.device, {
          layout: core.shadeC3G0,
          entries: [
            { binding: 0, resource: { buffer: res.paramsBuf } },
            { binding: 1, resource: { buffer: res.c3ProbeGeometry } },
            { binding: 2, resource: { buffer: res.traceHitsBuf } },
            { binding: 6, resource: c3View },
          ],
        })
      : null;
    const shadeC3G1 = useCore8 ? makeSharcGroup(core.shadeC3G1) : null;

    const c2G0 = this.bindGroups.create(this.device, {
      layout: useCore8 ? core8Entry!.c2G0 : core.c2G0,
      entries: useCore8
        ? [
            { binding: 0, resource: { buffer: res.paramsBuf } },
            { binding: 1, resource: { buffer: res.c2ProbeGeometry } },
            { binding: 2, resource: { buffer: res.traceHitsBuf } },
          ]
        : [
            { binding: 0, resource: { buffer: res.paramsBuf } },
            { binding: 2, resource: { buffer: res.c2ProbeGeometry } },
            { binding: 3, resource: { buffer: res.c3ProbeGeometry } },
            { binding: 11, resource: c3View },
            { binding: 12, resource: c2View },
          ],
    });
    const shadeC2G0 = useCore8
      ? this.bindGroups.create(this.device, {
          layout: core.shadeC2G0,
          entries: [
            { binding: 0, resource: { buffer: res.paramsBuf } },
            { binding: 2, resource: { buffer: res.c2ProbeGeometry } },
            { binding: 3, resource: { buffer: res.c3ProbeGeometry } },
            { binding: 4, resource: { buffer: res.traceHitsBuf } },
            { binding: 11, resource: c3View },
            { binding: 12, resource: c2View },
          ],
        })
      : null;
    const shadeC2G1 = useCore8 ? makeSharcGroup(core.shadeC2G1) : null;

    const binC1G0 = useCore8
      ? this.bindGroups.create(this.device, {
          layout: core.binC1G0,
          entries: [
            { binding: 0, resource: { buffer: res.paramsBuf } },
            { binding: 1, resource: { buffer: res.c1ProbeGeometry } },
            { binding: 2, resource: { buffer: res.traceHitsBuf } },
            { binding: 3, resource: { buffer: res.c1UnsortedBuf } },
            { binding: 4, resource: { buffer: res.c1SortStateBuf } },
            { binding: 5, resource: { buffer: input.camera } },
            { binding: 6, resource: depthView },
            { binding: 7, resource: nearestView },
            { binding: 8, resource: rt2View },
          ],
        })
      : null;
    const prefixC1G0 = useCore8
      ? this.bindGroups.create(this.device, {
          layout: core.prefixC1G0,
          entries: [
            { binding: 0, resource: { buffer: res.c1SortStateBuf } },
            { binding: 1, resource: { buffer: res.c1UnsortedBuf } },
            { binding: 2, resource: { buffer: res.c1IndirectBuf } },
          ],
        })
      : null;
    const scatterC1G0 = useCore8
      ? this.bindGroups.create(this.device, {
          layout: core.scatterC1G0,
          entries: [
            { binding: 0, resource: { buffer: res.c1SortStateBuf } },
            { binding: 1, resource: { buffer: res.c1UnsortedBuf } },
            { binding: 2, resource: { buffer: res.c1SortedBuf } },
          ],
        })
      : null;
    const c1G0 = this.bindGroups.create(this.device, {
      layout: useCore8 ? core8Entry!.c1G0 : core.c1G0,
      entries: useCore8
        ? [
            { binding: 0, resource: { buffer: res.paramsBuf } },
            { binding: 1, resource: { buffer: res.c1ProbeGeometry } },
            { binding: 2, resource: { buffer: res.traceHitsBuf } },
            { binding: 3, resource: { buffer: res.c1SortedBuf } },
            { binding: 4, resource: { buffer: res.c1SortStateBuf } },
          ]
        : useBufStorage
          ? [
              { binding: 0, resource: { buffer: res.paramsBuf } },
              { binding: 1, resource: { buffer: input.camera } },
              { binding: 2, resource: { buffer: res.c1ProbeGeometry } },
              { binding: 3, resource: { buffer: res.c2ProbeGeometry } },
              { binding: 9, resource: this.linearSampler },
              { binding: 10, resource: depthView },
              { binding: 11, resource: nearestView },
              { binding: 12, resource: rt2View },
              { binding: 13, resource: c2View },
              { binding: 14, resource: prevMetaView },
              { binding: 15, resource: { buffer: prevOctBuf! } },
              { binding: 16, resource: { buffer: prevNearBuf! } },
              { binding: 17, resource: { buffer: curOctBuf! } },
              { binding: 18, resource: { buffer: curNearBuf! } },
            ]
          : [
              { binding: 0, resource: { buffer: res.paramsBuf } },
              { binding: 1, resource: { buffer: input.camera } },
              { binding: 2, resource: { buffer: res.c1ProbeGeometry } },
              { binding: 3, resource: { buffer: res.c2ProbeGeometry } },
              { binding: 9, resource: this.linearSampler },
              { binding: 10, resource: depthView },
              { binding: 11, resource: nearestView },
              { binding: 12, resource: rt2View },
              { binding: 13, resource: c2View },
              { binding: 14, resource: prevMetaView },
              { binding: 15, resource: prevOctView! },
              { binding: 16, resource: prevNearView! },
              { binding: 17, resource: curOctView! },
              { binding: 18, resource: curNearView! },
            ],
    });
    const shadeC1G0 = useCore8
      ? this.bindGroups.create(this.device, {
          layout: core.shadeC1G0,
          entries: useBufStorage
            ? [
                { binding: 0, resource: { buffer: res.paramsBuf } },
                { binding: 2, resource: { buffer: res.c1ProbeGeometry } },
                { binding: 3, resource: { buffer: res.c2ProbeGeometry } },
                { binding: 4, resource: { buffer: res.traceHitsBuf } },
                { binding: 9, resource: this.linearSampler },
                { binding: 13, resource: c2View },
                { binding: 17, resource: { buffer: curOctBuf! } },
                { binding: 18, resource: { buffer: curNearBuf! } },
              ]
            : [
                { binding: 0, resource: { buffer: res.paramsBuf } },
                { binding: 2, resource: { buffer: res.c1ProbeGeometry } },
                { binding: 3, resource: { buffer: res.c2ProbeGeometry } },
                { binding: 4, resource: { buffer: res.traceHitsBuf } },
                { binding: 9, resource: this.linearSampler },
                { binding: 13, resource: c2View },
                { binding: 14, resource: prevMetaView },
                { binding: 15, resource: prevOctView! },
                { binding: 16, resource: prevNearView! },
                { binding: 17, resource: curOctView! },
                { binding: 18, resource: curNearView! },
              ],
        })
      : null;
    const shadeC1G1 = useCore8 ? makeSharcGroup(core.shadeC1G1) : makeSharcGroup(core.c1G1);
    const reprojectC1G0 =
      useCore8 && !staticInPlace && !resetHist
        ? this.bindGroups.create(this.device, {
            layout: core.reprojectC1G0,
            entries: useBufStorage
              ? [
                  { binding: 0, resource: { buffer: res.paramsBuf } },
                  { binding: 2, resource: { buffer: res.c1ProbeGeometry } },
                  { binding: 3, resource: { buffer: res.c2ProbeGeometry } },
                  { binding: 9, resource: this.linearSampler },
                  { binding: 13, resource: c2View },
                  { binding: 14, resource: prevMetaView },
                  { binding: 15, resource: { buffer: prevOctBuf! } },
                  { binding: 16, resource: { buffer: prevNearBuf! } },
                  { binding: 17, resource: { buffer: curOctBuf! } },
                  { binding: 18, resource: { buffer: curNearBuf! } },
                ]
              : [
                  { binding: 0, resource: { buffer: res.paramsBuf } },
                  { binding: 2, resource: { buffer: res.c1ProbeGeometry } },
                  { binding: 3, resource: { buffer: res.c2ProbeGeometry } },
                  { binding: 9, resource: this.linearSampler },
                  { binding: 13, resource: c2View },
                  { binding: 14, resource: prevMetaView },
                  { binding: 15, resource: prevOctView! },
                  { binding: 16, resource: prevNearView! },
                  { binding: 17, resource: curOctView! },
                  { binding: 18, resource: curNearView! },
                ],
          })
        : null;

    // SpatialProjectSh writes into scratch SH0/SH1, then 3 A-Trous passes (1, 2, 4) ping-pong into final SH0/SH1.
    const shG0 = this.bindGroups.create(this.device, {
      layout: shEntry.g0,
      entries: [
        { binding: 0, resource: { buffer: res.paramsBuf } },
        { binding: 1, resource: { buffer: res.c1ProbeGeometry } },
        { binding: 2, resource: useBufStorage ? { buffer: curOctBuf! } : curOctView! },
        { binding: 3, resource: useBufStorage ? { buffer: curNearBuf! } : curNearView! },
        { binding: 4, resource: diffuseScratchView },
        { binding: 5, resource: visibilityScratchView },
        { binding: 6, resource: createNativeTextureView(res.octFiltered) },
        { binding: 7, resource: { buffer: res.envSh0ScratchBuf } },
        { binding: 8, resource: { buffer: res.envSh1ScratchBuf } },
      ],
    });

    const makeAtrousGroup = (
      stepIndex: 0 | 1 | 2,
      inSh0: GPUTextureView,
      inSh1: GPUTextureView,
      outSh0: GPUTextureView,
      outSh1: GPUTextureView,
      inEnv0: GPUBuffer,
      inEnv1: GPUBuffer,
      outEnv0: GPUBuffer,
      outEnv1: GPUBuffer
    ): GPUBindGroup =>
      this.bindGroups.create(this.device, {
        layout: core.atrousG0,
        entries: [
          { binding: 0, resource: { buffer: res.paramsBuf } },
          { binding: 1, resource: { buffer: res.c1ProbeGeometry } },
          { binding: 2, resource: inSh0 },
          { binding: 3, resource: inSh1 },
          { binding: 4, resource: outSh0 },
          { binding: 5, resource: outSh1 },
          { binding: 6, resource: { buffer: inEnv0 } },
          { binding: 7, resource: { buffer: inEnv1 } },
          { binding: 8, resource: { buffer: outEnv0 } },
          { binding: 9, resource: { buffer: outEnv1 } },
          {
            binding: 10,
            resource: {
              buffer: this.atrousCtrlBuf,
              offset: stepIndex * this.atrousStepStride,
              size: 16,
            },
          },
        ],
      });

    const atrousG0s: readonly [GPUBindGroup, GPUBindGroup, GPUBindGroup] = [
      makeAtrousGroup(
        0,
        diffuseScratchView,
        visibilityScratchView,
        diffuseView,
        visibilityView,
        res.envSh0ScratchBuf,
        res.envSh1ScratchBuf,
        res.envSh0Buf,
        res.envSh1Buf
      ),
      makeAtrousGroup(
        1,
        diffuseView,
        visibilityView,
        diffuseScratchView,
        visibilityScratchView,
        res.envSh0Buf,
        res.envSh1Buf,
        res.envSh0ScratchBuf,
        res.envSh1ScratchBuf
      ),
      makeAtrousGroup(
        2,
        diffuseScratchView,
        visibilityScratchView,
        diffuseView,
        visibilityView,
        res.envSh0ScratchBuf,
        res.envSh1ScratchBuf,
        res.envSh0Buf,
        res.envSh1Buf
      ),
    ];

    const B = GI_WORLD_ENVIRONMENT_BINDINGS;
    const shEnvEntries: GPUBindGroupEntry[] =
      physical && input.physical !== null
        ? [
            {
              binding: B.environment,
              resource:
                input.physical.ibl !== null && input.physical.ibl.hasDynamicSkyContent
                  ? input.physical.ibl.views.skyCloudField
                  : this.dummyEnvView,
            },
            { binding: B.atmosphere, resource: { buffer: input.physical.parameters } },
            { binding: B.transmittance, resource: input.physical.luts.views.transmittance },
            { binding: B.skyView, resource: input.physical.luts.views.worldSkyView },
            { binding: B.atmosphereSampler, resource: input.physical.luts.sampler },
          ]
        : [{ binding: B.environment, resource: input.authoredEnvironment ?? this.dummyEnvView }];
    const shG1 = this.bindGroups.create(this.device, {
      layout: shEntry.g1,
      entries: shEnvEntries,
    });

    const probeGroupsX = Math.ceil(res.dims.c1W / 8);
    const probeGroupsY = Math.ceil(res.dims.c1H / 8);

    if (!staticInPlace && res.hasHistory) {
      command.gpu_encoder.copyTextureToTexture(
        { texture: res.metaPingPong[0] },
        { texture: res.metaPingPong[1] },
        [res.dims.c1W, res.dims.c1H, 1]
      );
    }

    const computePass = beginNativeComputePass(command.gpu_encoder, 241, {
      label: "GI/SRC-GI Place+C3+C2",
    });
    if (!staticInPlace) {
      computePass.setPipeline(core.placeProbes);
      computePass.setBindGroup(0, placeG0);
      computePass.dispatchWorkgroups(probeGroupsX, probeGroupsY, 1);
    }

    const c3GroupsX = Math.ceil(res.dims.c3W / 8);
    const c3GroupsY = Math.ceil(res.dims.c3H / 8);
    const c2GroupsX = Math.ceil(res.dims.c2W / 8);
    const c2GroupsY = Math.ceil(res.dims.c2H / 8);

    if (c3DirGroups > 0) {
      computePass.setPipeline(useCore8 ? core8Entry!.traceC3 : core.traceC3);
      computePass.setBindGroup(0, c3G0);
      if (useCore8) {
        computePass.setBindGroup(1, core8C3G1!);
      }
      computePass.dispatchWorkgroups(c3GroupsX, c3GroupsY, c3DirGroups);
      if (useCore8) {
        computePass.setPipeline(core.shadeC3);
        computePass.setBindGroup(0, shadeC3G0!);
        computePass.setBindGroup(1, shadeC3G1!);
        computePass.dispatchWorkgroups(c3GroupsX, c3GroupsY, c3DirGroups);
      }
    }

    if (c2DirGroups > 0) {
      computePass.setPipeline(useCore8 ? core8Entry!.traceC2 : core.traceC2);
      computePass.setBindGroup(0, c2G0);
      if (useCore8) {
        computePass.setBindGroup(1, core8C2G1!);
      }
      computePass.dispatchWorkgroups(c2GroupsX, c2GroupsY, c2DirGroups);
      if (useCore8) {
        computePass.setPipeline(core.shadeC2);
        computePass.setBindGroup(0, shadeC2G0!);
        computePass.setBindGroup(1, shadeC2G1!);
        computePass.dispatchWorkgroups(c2GroupsX, c2GroupsY, c2DirGroups);
      }
    }
    computePass.end();

    if (useCore8) {
      command.gpu_encoder.clearBuffer(res.c1SortStateBuf, 0, SRC_GI_C1_SORT_STATE_BYTES);
    }
    const c1Pass = beginNativeComputePass(command.gpu_encoder, 241, {
      label: "GI/SRC-GI Reproj+C1",
    });
    if (useCore8 && !staticInPlace && !resetHist && reprojectC1G0 !== null) {
      c1Pass.setPipeline(core.reprojectC1);
      c1Pass.setBindGroup(0, reprojectC1G0);
      c1Pass.dispatchWorkgroups(res.dims.c1W, res.dims.c1H, 1);
    }

    if (useCore8) {
      c1Pass.setPipeline(core.binC1);
      c1Pass.setBindGroup(0, binC1G0!);
      c1Pass.dispatchWorkgroups(probeGroupsX, probeGroupsY, c1DirGroups);
      c1Pass.setPipeline(core.prefixC1);
      c1Pass.setBindGroup(0, prefixC1G0!);
      c1Pass.dispatchWorkgroups(1, 1, 1);
      c1Pass.setPipeline(core.scatterC1);
      c1Pass.setBindGroup(0, scatterC1G0!);
      c1Pass.dispatchWorkgroupsIndirect(res.c1IndirectBuf, SRC_GI_C1_SCATTER_ARGS_OFFSET);
      c1Pass.setPipeline(core8Entry!.traceC1);
      c1Pass.setBindGroup(0, c1G0);
      c1Pass.setBindGroup(1, core8C1G1!);
      c1Pass.dispatchWorkgroupsIndirect(res.c1IndirectBuf, SRC_GI_C1_TRACE_ARGS_OFFSET);
      c1Pass.setPipeline(core.shadeC1);
      c1Pass.setBindGroup(0, shadeC1G0!);
      c1Pass.setBindGroup(1, shadeC1G1);
      c1Pass.dispatchWorkgroups(probeGroupsX, probeGroupsY, c1DirGroups);
    } else {
      c1Pass.setPipeline(core.traceC1);
      c1Pass.setBindGroup(0, c1G0);
      c1Pass.setBindGroup(1, shadeC1G1);
      c1Pass.dispatchWorkgroups(res.dims.c1W, res.dims.c1H, 1);
    }
    c1Pass.end();

    const shPass = beginNativeComputePass(command.gpu_encoder, 241, {
      label: "GI/SRC-GI Project+Atrous",
    });
    shPass.setPipeline(shPipeline);
    shPass.setBindGroup(0, shG0);
    shPass.setBindGroup(1, shG1);
    shPass.dispatchWorkgroups(res.dims.c1W, res.dims.c1H, 1);

    shPass.setPipeline(core.atrousSh);
    for (let i = 0; i < 3; i++) {
      shPass.setBindGroup(0, atrousG0s[i]!);
      shPass.dispatchWorkgroups(probeGroupsX, probeGroupsY, 1);
    }
    shPass.end();

    command.gpu_encoder.copyBufferToTexture(
      {
        buffer: res.envSh0Buf,
        offset: 0,
        bytesPerRow: res.paddedRowBytes,
        rowsPerImage: res.dims.c1H,
      },
      { texture: res.envDiffuse },
      [res.dims.c1W, res.dims.c1H, 1]
    );
    command.gpu_encoder.copyBufferToTexture(
      {
        buffer: res.envSh1Buf,
        offset: 0,
        bytesPerRow: res.paddedRowBytes,
        rowsPerImage: res.dims.c1H,
      },
      { texture: res.envVisibility },
      [res.dims.c1W, res.dims.c1H, 1]
    );

    if (useBufStorage && !staticInPlace) {
      command.gpu_encoder.copyBufferToBuffer(res.paramsBuf, 28 * 4, res.octAnchorExpBuf!, 0, 4);
    }

    res.prevViewProj.set(input.viewProjectionMatrix.subarray(0, 16));
    res.prevPreExposure = input.preExposure ?? 1.0;
    if (c2DirGroups > 0) {
      res.c2Phase = (res.c2Phase + 1) & 0xffff;
    }
    if (c3DirGroups > 0) {
      res.c3Phase = (res.c3Phase + 1) & 0xffff;
    }
    res.hasHistory = true;
    res.ping = curSlot;
    return true;
  }

  resetDiagnosticState(): void {
    for (const res of this.views.values()) {
      res.hasHistory = false;
      res.staticFrames = 0;
      res.c2Phase = 0;
      res.c3Phase = 0;
    }
  }

  releaseView(view: GPUViewContext, fence: Promise<void> = Promise.resolve()): void {
    const res = this.views.get(view);
    if (res !== undefined) {
      this.views.delete(view);
      this.destroyViewResources(res, fence);
    }
  }

  async retire(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    for (const [view, res] of [...this.views.entries()]) {
      this.views.delete(view);
      this.destroyViewResources(res, Promise.resolve());
    }
    this.bindGroups.clear();
    await this.device.queue.onSubmittedWorkDone().catch(() => undefined);
    this.dummyEnvTex.destroy();
    this.dummyRt2Tex.destroy();
    this.atrousCtrlBuf.destroy();
    for (const handle of this.handles) {
      this.accounting?.destroyed(handle);
    }
    this.handles.length = 0;
  }

  private trackGlobal(
    res: GPUBuffer | GPUTexture,
    kind: "buffer" | "texture",
    bytes: number,
    label: string
  ): void {
    if (this.accounting !== undefined) {
      this.handles.push(
        this.accounting.created(
          {
            kind,
            category: "resident",
            owner: "GI/SrcGiRuntime",
            bytes,
            label,
          },
          res
        )
      );
    }
  }

  private createViewResources(width: number, height: number): SrcGiViewResources {
    const dims = computeSrcGiGridDims(width, height);
    const handles: ResourceHandle[] = [];
    let byteLength = 0;

    const track = (
      res: GPUBuffer | GPUTexture,
      kind: "buffer" | "texture",
      bytes: number,
      label: string
    ): void => {
      byteLength += bytes;
      if (this.accounting !== undefined) {
        handles.push(
          this.accounting.created(
            {
              kind,
              category: "resident",
              owner: "GI/SrcGiView",
              bytes,
              label,
            },
            res
          )
        );
      }
    };

    const makeTex = (
      label: string,
      w: number,
      h: number,
      format: GPUTextureFormat,
      bpp: number,
      usage: GPUTextureUsageFlags
    ): GPUTexture => {
      const tex = this.device.createTexture({ label, size: [w, h], format, usage });
      track(tex, "texture", w * h * bpp, label);
      return tex;
    };

    const makeBuf = (label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer => {
      const buf = this.device.createBuffer({ label, size, usage });
      track(buf, "buffer", size, label);
      return buf;
    };

    const storageTexUsage =
      GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC;
    const copyTexUsage =
      GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC;

    const diffuse = makeTex("SRC-GI/diffuse SH0", dims.c1W, dims.c1H, "rgba32uint", 16, storageTexUsage);
    const visibility = makeTex("SRC-GI/visibility SH1", dims.c1W, dims.c1H, "rgba32uint", 16, storageTexUsage);
    const diffuseScratch = makeTex(
      "SRC-GI/diffuse SH0 scratch",
      dims.c1W,
      dims.c1H,
      "rgba32uint",
      16,
      storageTexUsage
    );
    const visibilityScratch = makeTex(
      "SRC-GI/visibility SH1 scratch",
      dims.c1W,
      dims.c1H,
      "rgba32uint",
      16,
      storageTexUsage
    );
    const octW = dims.c1W * SRC_GI_OCT_SIZE;
    const octH = dims.c1H * SRC_GI_OCT_SIZE;
    const octFiltered = makeTex("SRC-GI/octFiltered", octW, octH, "rgba16float", 8, storageTexUsage);
    const envDiffuse = makeTex("SRC-GI/envDiffuse SH0", dims.c1W, dims.c1H, "rgba32uint", 16, copyTexUsage);
    const envVisibility = makeTex("SRC-GI/envVisibility SH1", dims.c1W, dims.c1H, "rgba32uint", 16, copyTexUsage);

    const useBufStorage = canDeviceUseSrcGiCore8(this.device);
    const metaPingPong: readonly [GPUTexture, GPUTexture] = [
      makeTex("SRC-GI/meta 0", dims.c1W, dims.c1H, "rgba16float", 8, storageTexUsage | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST),
      makeTex("SRC-GI/meta 1", dims.c1W, dims.c1H, "rgba16float", 8, storageTexUsage | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST),
    ];
    const octPingPong: readonly [GPUTexture, GPUTexture] | null = useBufStorage
      ? null
      : [
          makeTex("SRC-GI/oct 0", octW, octH, "rgba16float", 8, storageTexUsage),
          makeTex("SRC-GI/oct 1", octW, octH, "rgba16float", 8, storageTexUsage),
        ];
    const nearPingPong: readonly [GPUTexture, GPUTexture] | null = useBufStorage
      ? null
      : [
          makeTex("SRC-GI/near 0", octW, octH, "rgba8unorm", 4, storageTexUsage),
          makeTex("SRC-GI/near 1", octW, octH, "rgba8unorm", 4, storageTexUsage),
        ];
    const octBufBytes = Math.max(256, dims.c1Count * 64 * 8);
    const nearBufBytes = Math.max(256, dims.c1Count * 64 * 4);
    const octBufPingPong: readonly [GPUBuffer, GPUBuffer] | null = useBufStorage
      ? [
          makeBuf("SRC-GI/octBuf 0", octBufBytes, GPUBufferUsage.STORAGE),
          makeBuf("SRC-GI/octBuf 1", octBufBytes, GPUBufferUsage.STORAGE),
        ]
      : null;
    const nearBufPingPong: readonly [GPUBuffer, GPUBuffer] | null = useBufStorage
      ? [
          makeBuf("SRC-GI/nearBuf 0", nearBufBytes, GPUBufferUsage.STORAGE),
          makeBuf("SRC-GI/nearBuf 1", nearBufBytes, GPUBufferUsage.STORAGE),
        ]
      : null;
    const octAnchorExpBuf: GPUBuffer | null = useBufStorage
      ? makeBuf("SRC-GI/octAnchorExp", 16, GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST)
      : null;
    if (octAnchorExpBuf !== null) {
      this.device.queue.writeBuffer(octAnchorExpBuf, 0, new Float32Array([1.0, 0.0, 0.0, 0.0]));
    }

    const c3Tex = makeTex(
      "SRC-GI/C3 cascade",
      dims.c3W * SRC_GI_WORLD_OCT_SIZE,
      dims.c3H * SRC_GI_WORLD_OCT_SIZE,
      "rgba16float",
      8,
      storageTexUsage
    );
    const c2Tex = makeTex(
      "SRC-GI/C2 cascade",
      dims.c2W * SRC_GI_WORLD_OCT_SIZE,
      dims.c2H * SRC_GI_WORLD_OCT_SIZE,
      "rgba16float",
      8,
      storageTexUsage
    );

    const bufUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
    const c1ProbeGeometry = makeBuf(
      "SRC-GI/C1 probe geometry",
      dims.c1Count * SRC_GI_PROBE_GEOMETRY_BYTES,
      bufUsage
    );
    const c2ProbeGeometry = makeBuf(
      "SRC-GI/C2 probe geometry",
      dims.c2Count * SRC_GI_PROBE_GEOMETRY_BYTES,
      bufUsage
    );
    const c3ProbeGeometry = makeBuf(
      "SRC-GI/C3 probe geometry",
      dims.c3Count * SRC_GI_PROBE_GEOMETRY_BYTES,
      bufUsage
    );
    const traceHitsBuf = makeBuf(
      "SRC-GI/trace hits scratch",
      Math.max(256, dims.c1Count * 64 * 16),
      GPUBufferUsage.STORAGE
    );
    const c1SortStateBuf = makeBuf(
      "SRC-GI/C1 sort state",
      SRC_GI_C1_SORT_STATE_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    const c1IndirectBuf = makeBuf(
      "SRC-GI/C1 sort indirect",
      SRC_GI_C1_INDIRECT_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
    );
    const c1SortRayBytes = Math.max(256, dims.c1Count * 64 * 4);
    const c1UnsortedBuf = makeBuf("SRC-GI/C1 unsorted rays", c1SortRayBytes, GPUBufferUsage.STORAGE);
    const c1SortedBuf = makeBuf("SRC-GI/C1 sorted rays", c1SortRayBytes, GPUBufferUsage.STORAGE);

    const paddedRowBytes = Math.ceil((dims.c1W * 16) / 256) * 256;
    const paddedRowVec4s = paddedRowBytes / 16;
    const envBufBytes = Math.max(256, paddedRowBytes * dims.c1H);
    const envSh0Buf = makeBuf("SRC-GI/envSh0 staging", envBufBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const envSh1Buf = makeBuf("SRC-GI/envSh1 staging", envBufBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const envSh0ScratchBuf = makeBuf("SRC-GI/envSh0 scratch", envBufBytes, GPUBufferUsage.STORAGE);
    const envSh1ScratchBuf = makeBuf("SRC-GI/envSh1 scratch", envBufBytes, GPUBufferUsage.STORAGE);
    const paramsBuf = makeBuf("SRC-GI/params", SRC_GI_PARAMS_BYTES, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);

    return {
      dims,
      width,
      height,
      paddedRowBytes,
      paddedRowVec4s,
      diffuse,
      visibility,
      diffuseScratch,
      visibilityScratch,
      octFiltered,
      envDiffuse,
      envVisibility,
      metaPingPong,
      octPingPong,
      nearPingPong,
      octBufPingPong,
      nearBufPingPong,
      octAnchorExpBuf,
      c3Tex,
      c2Tex,
      c1ProbeGeometry,
      c2ProbeGeometry,
      c3ProbeGeometry,
      traceHitsBuf,
      c1SortStateBuf,
      c1IndirectBuf,
      c1UnsortedBuf,
      c1SortedBuf,
      envSh0Buf,
      envSh1Buf,
      envSh0ScratchBuf,
      envSh1ScratchBuf,
      paramsBuf,
      handles,
      prevViewProj: new Float32Array(16),
      prevPreExposure: 1.0,
      ping: 0,
      hasHistory: false,
      staticFrames: 0,
      c2Phase: 0,
      c3Phase: 0,
      byteLength,
    };
  }

  private destroyViewResources(res: SrcGiViewResources, fence: Promise<void>): void {
    for (const handle of res.handles) {
      this.accounting?.setState(handle, "retiring");
    }
    const finalize = (): void => {
      res.diffuse.destroy();
      res.visibility.destroy();
      res.diffuseScratch.destroy();
      res.visibilityScratch.destroy();
      res.octFiltered.destroy();
      res.envDiffuse.destroy();
      res.envVisibility.destroy();
      res.metaPingPong[0].destroy();
      res.metaPingPong[1].destroy();
      res.octPingPong?.[0].destroy();
      res.octPingPong?.[1].destroy();
      res.nearPingPong?.[0].destroy();
      res.nearPingPong?.[1].destroy();
      res.octBufPingPong?.[0].destroy();
      res.octBufPingPong?.[1].destroy();
      res.nearBufPingPong?.[0].destroy();
      res.nearBufPingPong?.[1].destroy();
      res.octAnchorExpBuf?.destroy();
      res.c3Tex.destroy();
      res.c2Tex.destroy();
      res.c1ProbeGeometry.destroy();
      res.c2ProbeGeometry.destroy();
      res.c3ProbeGeometry.destroy();
      res.traceHitsBuf.destroy();
      res.c1SortStateBuf.destroy();
      res.c1IndirectBuf.destroy();
      res.c1UnsortedBuf.destroy();
      res.c1SortedBuf.destroy();
      res.envSh0Buf.destroy();
      res.envSh1Buf.destroy();
      res.envSh0ScratchBuf.destroy();
      res.envSh1ScratchBuf.destroy();
      res.paramsBuf.destroy();
      for (const handle of res.handles) {
        this.accounting?.destroyed(handle);
      }
    };
    void fence.then(finalize, finalize);
  }
}
