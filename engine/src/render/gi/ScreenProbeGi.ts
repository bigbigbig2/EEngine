import type { GiSceneQuery } from "./GiSceneQuery.js";
import { lightingTermsCaptureArmed } from "../../devtools/LightingTermsCapture.js";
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
import { GI_WORLD_ENVIRONMENT_BINDINGS } from "../../shaders/gi/gi_world_environment.js";
import {
  SCREEN_PROBE_GEOMETRY_BYTES,
  SCREEN_PROBE_OCT_SIZE,
  SCREEN_PROBE_PARAMS_BYTES,
  computeScreenProbeGridDims,
  screenProbeAtrousShWgsl,
  screenProbePlaceWgsl,
  screenProbeProjectShWgsl,
  screenProbeReprojectCompactWgsl,
  screenProbeTraceActiveWgsl,
  type ScreenProbeGridDims,
} from "../../shaders/gi/screen_probe_gi.js";
import type { WorldRadianceField } from "./WorldRadianceField.js";

export interface ScreenProbePreparedViewOutput {
  readonly diffuse: GPUTexture;
  readonly visibility: GPUTexture;
  readonly identity: GPUTexture;
  readonly octFiltered: GPUTexture;
  readonly probeGeometry: GPUBuffer;
  readonly envDiffuse: GPUTexture;
  readonly envVisibility: GPUTexture;
}

export interface ScreenProbeEncodeInput {
  readonly view: GPUViewContext;
  readonly width: number;
  readonly height: number;
  readonly frameIndex: number;
  readonly resetHistory: boolean;
  readonly lightingResponse: 0 | 1 | 2;
  readonly viewProjectionMatrix: Float32Array;
  readonly cameraPosition: readonly [number, number, number];
  readonly depth: GPUTexture;
  readonly nearest: GPUTexture;
  readonly camera: GPUBuffer;
  readonly gbufRt2?: GPUTexture;
  readonly gbufFrameIndex?: number;
  readonly worldField: WorldRadianceField;
  readonly query:GiSceneQuery;
  readonly physical: PhysicalEnvironmentView | null;
  readonly authoredEnvironment: GPUTextureView | null;
  readonly preExposure?: number;
  readonly preExposureBuffer?: GPUBuffer;
  readonly prevPreExposureBuffer?: GPUBuffer;
}

interface ScreenProbeSharedPipelines {
  readonly place: GPUComputePipeline;
  readonly placeG0: GPUBindGroupLayout;
  readonly reproject: GPUComputePipeline;
  readonly reprojectG0: GPUBindGroupLayout;
  readonly trace: GPUComputePipeline;
  readonly traceG0: GPUBindGroupLayout;
  readonly traceG1: GPUBindGroupLayout;
  readonly traceG2: GPUBindGroupLayout;
  readonly atrousFused: GPUComputePipeline;
  readonly atrousFusedG0: GPUBindGroupLayout;
  readonly atrousSplit: GPUComputePipeline;
  readonly atrousSplitG0: GPUBindGroupLayout;
}

interface ScreenProbeProjectEntry {
  readonly pipeline: GPUComputePipeline;
  readonly g0: GPUBindGroupLayout;
  readonly g1: GPUBindGroupLayout;
}

interface ScreenProbeViewResources {
  readonly dims: ScreenProbeGridDims;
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
  readonly octBufPingPong: readonly [GPUBuffer, GPUBuffer];
  readonly probeGeometry: GPUBuffer;
  readonly activeProbesBuf: GPUBuffer;
  readonly activeArgsBuf: GPUBuffer;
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
  byteLength: number;
}

type ScreenProbeEnvMode = "atlas" | "phys-fallback";
type ScreenProbeProjectKey = `${ScreenProbeEnvMode}/${"fused" | "split"}`;

function projectKey(mode: ScreenProbeEnvMode, fused: boolean): ScreenProbeProjectKey {
  return `${mode}/${fused ? "fused" : "split"}`;
}

const sharedCache = new WeakMap<GPUDevice, Promise<ScreenProbeSharedPipelines>>();
const projectCache = new WeakMap<GPUDevice, Map<ScreenProbeProjectKey, Promise<ScreenProbeProjectEntry>>>();

function compileSharedPipelines(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal
): Promise<ScreenProbeSharedPipelines> {
  let pending = sharedCache.get(device);
  if (pending === undefined) {
    const queue = PipelineCompilationQueue.forDevice(device);
    const placeMod = lazyPipelineShaderModule(device, () => ({
      label: "ScreenProbeGi/place",
      code: screenProbePlaceWgsl(),
    }));
    const reprojectMod = lazyPipelineShaderModule(device, () => ({
      label: "ScreenProbeGi/reprojectCompact",
      code: screenProbeReprojectCompactWgsl(),
    }));
    const useSubgroups = device.features?.has("subgroups" as GPUFeatureName) ?? false;
    const traceMod = lazyPipelineShaderModule(device, () => ({
      label: "ScreenProbeGi/traceActive",
      code: screenProbeTraceActiveWgsl(useSubgroups),
    }));
    const atrousFusedMod = lazyPipelineShaderModule(device, () => ({
      label: "ScreenProbeGi/atrousFused",
      code: screenProbeAtrousShWgsl(true),
    }));
    const atrousSplitMod = lazyPipelineShaderModule(device, () => ({
      label: "ScreenProbeGi/atrousSplit",
      code: screenProbeAtrousShWgsl(false),
    }));
    const run = (label: string, mod: () => GPUShaderModule, entryPoint: string) =>
      queue.run(
        () =>
          device.createComputePipelineAsync({
            label,
            layout: "auto",
            compute: { module: mod(), entryPoint },
          }),
        label,
        priority
      );
    pending = Promise.all([
      run("ScreenProbeGi/place", placeMod, "screen_probe_place"),
      run("ScreenProbeGi/reprojectCompact", reprojectMod, "screen_probe_reproject_compact"),
      run("ScreenProbeGi/traceActive", traceMod, "screen_probe_trace_active"),
      run("ScreenProbeGi/atrousFused", atrousFusedMod, "screen_probe_atrous_sh"),
      run("ScreenProbeGi/atrousSplit", atrousSplitMod, "screen_probe_atrous_sh"),
    ]).then(([place, reproject, trace, atrousFused, atrousSplit]) => ({
      place,
      placeG0: place.getBindGroupLayout(0),
      reproject,
      reprojectG0: reproject.getBindGroupLayout(0),
      trace,
      traceG0: trace.getBindGroupLayout(0),
      traceG1: trace.getBindGroupLayout(1),
      traceG2: trace.getBindGroupLayout(2),
      atrousFused,
      atrousFusedG0: atrousFused.getBindGroupLayout(0),
      atrousSplit,
      atrousSplitG0: atrousSplit.getBindGroupLayout(0),
    }));
    sharedCache.set(device, pending);
    void pending.catch(() => {
      sharedCache.delete(device);
    });
  }
  return pending;
}

function compileProjectPipeline(
  device: GPUDevice,
  mode: ScreenProbeEnvMode,
  fused = true,
  priority = PipelineCompilationPriority.Normal
): Promise<ScreenProbeProjectEntry> {
  const key = projectKey(mode, fused);
  let byMode = projectCache.get(device);
  if (byMode === undefined) {
    byMode = new Map();
    projectCache.set(device, byMode);
  }
  let pending = byMode.get(key);
  if (pending === undefined) {
    const queue = PipelineCompilationQueue.forDevice(device);
    const useSubgroups = device.features?.has("subgroups" as GPUFeatureName) ?? false;
    const mod = lazyPipelineShaderModule(device, () => ({
      label: `ScreenProbeGi/project/${key}`,
      code: screenProbeProjectShWgsl(mode, useSubgroups, fused),
    }));
    pending = queue
      .run(
        () =>
          device.createComputePipelineAsync({
            label: `ScreenProbeGi/project/${key}`,
            layout: "auto",
            compute: { module: mod(), entryPoint: "screen_probe_project_sh" },
          }),
        `ScreenProbeGi/project/${key}`,
        priority
      )
      .then((pipeline) => ({
        pipeline,
        g0: pipeline.getBindGroupLayout(0),
        g1: pipeline.getBindGroupLayout(1),
      }));
    byMode.set(key, pending);
    void pending.catch(() => {
      byMode!.delete(key);
    });
  }
  return pending;
}

const ATROUS_STEP_1 = new Uint32Array([1, 0, 0, 0]);
const ATROUS_STEP_2 = new Uint32Array([2, 0, 0, 0]);
const ACTIVE_ARGS_RESET = new Uint32Array([0, 1, 1, 0]);

/**
 * Unified Screen-Space Radiance Probe GI owner backed by `WorldRadianceField`.
 * Zero CWBVH tracing per frame; zero static-camera freeze cheats.
 */
export class ScreenProbeGi {
  private readonly views = new Map<GPUViewContext, ScreenProbeViewResources>();
  private readonly handles: ResourceHandle[] = [];
  private readonly bindGroups = new GpuBindGroupCache(128);
  private readonly paramsData = new ArrayBuffer(SCREEN_PROBE_PARAMS_BYTES);
  private readonly paramsF32 = new Float32Array(this.paramsData);
  private readonly paramsU32 = new Uint32Array(this.paramsData);

  private readonly linearSampler: GPUSampler;
  private readonly dummyEnvTex: GPUTexture;
  private readonly dummyEnvView: GPUTextureView;
  private readonly dummyRt2Tex: GPUTexture;
  private readonly dummyRt2View: GPUTextureView;
  private readonly atrousStep1Buf: GPUBuffer;
  private readonly atrousStep2Buf: GPUBuffer;

  private shared: ScreenProbeSharedPipelines | null = null;
  private wpoTrace:GPUComputePipeline|null=null;
  private wpoPending=false;
  private readonly project = new Map<ScreenProbeProjectKey, ScreenProbeProjectEntry>();
  private readonly projectPending = new Set<ScreenProbeProjectKey>();
  private stopped = false;

  private constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    const track = (
      res: GPUBuffer | GPUTexture,
      kind: "buffer" | "texture",
      bytes: number,
      label: string
    ): void => {
      if (accounting !== undefined) {
        this.handles.push(
          accounting.created({ kind, category: "resident", owner: "GI/ScreenProbeGi", label, bytes }, res)
        );
      }
    };

    this.linearSampler = device.createSampler({
      label: "ScreenProbeGi/envLinear",
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });

    this.dummyEnvTex = device.createTexture({
      label: "ScreenProbeGi/dummyEnv",
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    this.dummyEnvView = this.dummyEnvTex.createView();
    track(this.dummyEnvTex, "texture", 8, "ScreenProbeGi/dummyEnv");

    this.dummyRt2Tex = device.createTexture({
      label: "ScreenProbeGi/dummyRt2",
      size: [1, 1],
      format: "rg32uint",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    this.dummyRt2View = this.dummyRt2Tex.createView();
    track(this.dummyRt2Tex, "texture", 8, "ScreenProbeGi/dummyRt2");

    this.atrousStep1Buf = device.createBuffer({
      label: "ScreenProbeGi/atrousStep1",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this.atrousStep1Buf, 0, ATROUS_STEP_1);
    track(this.atrousStep1Buf, "buffer", 16, "ScreenProbeGi/atrousStep1");

    this.atrousStep2Buf = device.createBuffer({
      label: "ScreenProbeGi/atrousStep2",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this.atrousStep2Buf, 0, ATROUS_STEP_2);
    track(this.atrousStep2Buf, "buffer", 16, "ScreenProbeGi/atrousStep2");
  }

  static prewarm(
    device: GPUDevice,
    _physical: boolean,
    priority = PipelineCompilationPriority.Background
  ): Promise<void> {
    return Promise.all([
      compileSharedPipelines(device, priority),
      compileProjectPipeline(device, "atlas", true, priority),
    ]).then(() => undefined);
  }

  static async create(
    device: GPUDevice,
    accounting: ResourceAccounting | undefined,
    _initialPhysical: boolean,
    priority = PipelineCompilationPriority.Normal
  ): Promise<ScreenProbeGi> {
    const owner = new ScreenProbeGi(device, accounting);
    const [shared, proj] = await Promise.all([
      compileSharedPipelines(device, priority),
      compileProjectPipeline(device, "atlas", true, priority),
    ]);
    owner.shared = shared;
    owner.project.set(projectKey("atlas", true), proj);
    return owner;
  }

  ensureMode(physical: boolean, hasPhysicalIbl = true): void {
    const mode: ScreenProbeEnvMode = physical && !hasPhysicalIbl ? "phys-fallback" : "atlas";
    const fused = !lightingTermsCaptureArmed();
    const key = projectKey(mode, fused);
    if (this.stopped || this.project.has(key) || this.projectPending.has(key)) {
      return;
    }
    this.projectPending.add(key);
    void compileProjectPipeline(this.device, mode, fused, PipelineCompilationPriority.Normal)
      .then((entry) => {
        if (!this.stopped) {
          this.project.set(key, entry);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.projectPending.delete(key);
      });
  }

  get ready(): boolean {
    return !this.stopped && this.shared !== null;
  }

  isReadyFor(physical: boolean, hasPhysicalIbl = true): boolean {
    const mode: ScreenProbeEnvMode = physical && !hasPhysicalIbl ? "phys-fallback" : "atlas";
    const fused = !lightingTermsCaptureArmed();
    return !this.stopped && this.shared !== null && this.project.has(projectKey(mode, fused));
  }

  get viewCount(): number {
    return this.views.size;
  }

  get probeCount(): number {
    let total = 0;
    for (const v of this.views.values()) {
      total += v.dims.probeCount;
    }
    return total;
  }

  get byteLength(): number {
    let total = 0;
    for (const v of this.views.values()) {
      total += v.byteLength;
    }
    return total;
  }

  resetDiagnosticState(): void {
    for (const res of this.views.values()) {
      res.hasHistory = false;
    }
  }

  prepareView(
    view: GPUViewContext,
    width: number,
    height: number,
    fence: Promise<void>
  ): ScreenProbePreparedViewOutput {
    let res = this.views.get(view);
    if (res === undefined || res.width !== width || res.height !== height) {
      if (res !== undefined) {
        this.destroyViewResources(res, fence);
      }
      res = this.createViewResources(width, height);
      this.views.set(view, res);
    }
    const writeSlot: 0 | 1 = res.ping === 0 ? 1 : 0;
    return {
      diffuse: res.diffuse,
      visibility: res.visibility,
      identity: res.metaPingPong[writeSlot],
      octFiltered: res.octFiltered,
      probeGeometry: res.probeGeometry,
      envDiffuse: res.envDiffuse,
      envVisibility: res.envVisibility,
    };
  }

  encode(command: GPUCommandContext, input: ScreenProbeEncodeInput): boolean {
    if (this.stopped || this.shared === null) {
      return false;
    }
    if(!input.query.shadowInlineReady||!input.worldField.hasPublishedField)return false;
    if(input.query.hasWindGeometry&&!this.wpoTrace){
      if(!this.wpoPending){
        this.wpoPending=true;
        const device=this.device;
        const subgroup=device.features.has("subgroups" as GPUFeatureName);
        void PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({
          label:"ScreenProbeGi/current WPO residual",layout:"auto",compute:{
            module:device.createShaderModule({code:screenProbeTraceActiveWgsl(subgroup,true)}),entryPoint:"screen_probe_trace_active",
          }}),"ScreenProbeGi/current WPO residual",PipelineCompilationPriority.Normal)
          .then(p=>{if(!this.stopped)this.wpoTrace=p;}).catch(()=>undefined).finally(()=>{this.wpoPending=false;});
      }
      return false;
    }
    const trace=input.query.hasWindGeometry?this.wpoTrace!:this.shared.trace;
    const traceG2=input.query.encodeInlineCore8ShadowGroup(command,trace.getBindGroupLayout(2),{smoothNormals:false});
    if(traceG2===null)return false;
    const physical = input.physical !== null;
    const hasPhysicalIbl = physical && input.physical.ibl !== null;
    const envMode: ScreenProbeEnvMode = physical && !hasPhysicalIbl ? "phys-fallback" : "atlas";
    const fused = !lightingTermsCaptureArmed();
    const projEntry = this.project.get(projectKey(envMode, fused));
    if (projEntry === undefined) {
      this.ensureMode(physical, hasPhysicalIbl);
      return false;
    }
    const res = this.views.get(input.view);
    if (res === undefined || res.width !== input.width || res.height !== input.height) {
      return false;
    }

    const readSlot: 0 | 1 = res.ping;
    const writeSlot: 0 | 1 = readSlot === 0 ? 1 : 0;
    const resetHist = input.resetHistory || !res.hasHistory;
    const preExposure = Math.min(Math.max(input.preExposure ?? 1.0, 1.0e-4), 1.0e4);
    const prevPreExposure = resetHist ? preExposure : res.prevPreExposure;
    const maxHzbMip = Math.max(0, (input.nearest.mipLevelCount ?? 1) - 1);

    // Pack ScreenProbeParams (160 B)
    if (resetHist) {
      this.paramsF32.set(input.viewProjectionMatrix, 0);
    } else {
      this.paramsF32.set(res.prevViewProj, 0);
    }
    this.paramsU32[16] = input.width >>> 0;
    this.paramsU32[17] = input.height >>> 0;
    this.paramsU32[18] = res.dims.probeW >>> 0;
    this.paramsU32[19] = res.dims.probeH >>> 0;

    this.paramsU32[20] = input.frameIndex >>> 0;
    this.paramsU32[21] = maxHzbMip >>> 0;
    this.paramsU32[22] = input.lightingResponse >>> 0;
    this.paramsU32[23] = resetHist ? 1 : 0;

    this.paramsF32[24] = preExposure;
    this.paramsF32[25] = prevPreExposure;
    this.paramsF32[26] = input.gbufFrameIndex ?? 0;
    this.paramsF32[27] = input.gbufRt2 !== undefined ? 1.0 : 0.0;

    this.paramsF32[28] = input.cameraPosition[0];
    this.paramsF32[29] = input.cameraPosition[1];
    this.paramsF32[30] = input.cameraPosition[2];
    this.paramsF32[31] = 0.0;

    this.paramsU32[32] = res.paddedRowVec4s >>> 0;
    this.paramsU32[33] = 0;
    this.paramsU32[34] = 0;
    this.paramsU32[35] = 0;
    this.paramsU32[36] = 0;
    this.paramsU32[37] = 0;
    this.paramsU32[38] = 0;
    this.paramsU32[39] = 0;

    command.writeBuffer(res.paramsBuf, 0, this.paramsData, 0, SCREEN_PROBE_PARAMS_BYTES);
    if (input.preExposureBuffer !== undefined) {
      command.copyBufferToBuffer(input.preExposureBuffer, 0, res.paramsBuf, 24 * 4, 4);
      const prevExpBuf = resetHist
        ? input.preExposureBuffer
        : (input.prevPreExposureBuffer ?? input.preExposureBuffer);
      command.copyBufferToBuffer(prevExpBuf, 0, res.paramsBuf, 25 * 4, 4);
    }

    const depthView = createNativeTextureView(input.depth, { aspect: "depth-only" });
    const nearestView = createNativeTextureView(input.nearest);
    const rt2View =
      input.gbufRt2 !== undefined ? createNativeTextureView(input.gbufRt2) : this.dummyRt2View;
    const prevMetaView = createNativeTextureView(res.metaPingPong[readSlot]);
    const outMetaView = createNativeTextureView(res.metaPingPong[writeSlot]);
    const sh0View = createNativeTextureView(res.diffuse);
    const sh1View = createNativeTextureView(res.visibility);
    const sh0ScratchView = createNativeTextureView(res.diffuseScratch);
    const sh1ScratchView = createNativeTextureView(res.visibilityScratch);
    const octFilteredView = createNativeTextureView(res.octFiltered);
    const wrf = input.worldField.readResources;

    // 1. Place screen probes
    const placeG0 = this.bindGroups.create(this.device, {
      layout: this.shared.placeG0,
      entries: [
        { binding: 0, resource: { buffer: res.paramsBuf } },
        { binding: 1, resource: { buffer: input.camera } },
        { binding: 2, resource: depthView },
        { binding: 3, resource: rt2View },
        { binding: 4, resource: { buffer: res.probeGeometry } },
        { binding: 5, resource: outMetaView },
      ],
    });
    const placePass = beginNativeComputePass(command, 320, { label: "ScreenProbeGi/place" });
    placePass.setPipeline(this.shared.place);
    placePass.setBindGroup(0, placeG0);
    placePass.dispatchWorkgroups(Math.ceil(res.dims.probeW / 8), Math.ceil(res.dims.probeH / 8));
    placePass.end();

    // 2a. Ultra-lean History Reprojection + Active-Probe Compaction (~22 VGPRs, merged 8 B/cell octBuf)
    command.writeBuffer(res.activeArgsBuf, 0, ACTIVE_ARGS_RESET.buffer, 0, 16);
    const reprojectG0 = this.bindGroups.create(this.device, {
      layout: this.shared.reprojectG0,
      entries: [
        { binding: 0, resource: { buffer: res.paramsBuf } },
        { binding: 1, resource: { buffer: res.probeGeometry } },
        { binding: 2, resource: prevMetaView },
        { binding: 3, resource: { buffer: res.octBufPingPong[readSlot] } },
        { binding: 4, resource: { buffer: res.octBufPingPong[writeSlot] } },
        { binding: 5, resource: { buffer: res.activeProbesBuf } },
        { binding: 6, resource: { buffer: res.activeArgsBuf } },
      ],
    });
    const reprojectPass = beginNativeComputePass(command, 321, { label: "ScreenProbeGi/reprojectCompact" });
    reprojectPass.setPipeline(this.shared.reproject);
    reprojectPass.setBindGroup(0, reprojectG0);
    reprojectPass.dispatchWorkgroups(res.dims.probeW, res.dims.probeH);
    reprojectPass.end();

    // 2b. Indirect Active-Probe Near Hi-Z Screen Trace + 3-Cascade WRF DDA
    const traceG0 = this.bindGroups.create(this.device, {
      layout: trace.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: res.paramsBuf } },
        { binding: 1, resource: { buffer: input.camera } },
        { binding: 2, resource: { buffer: res.probeGeometry } },
        { binding: 3, resource: { buffer: res.activeProbesBuf } },
        { binding: 4, resource: depthView },
        { binding: 5, resource: nearestView },
        { binding: 6, resource: rt2View },
        { binding: 7, resource: { buffer: res.octBufPingPong[writeSlot] } },
      ],
    });
    const traceG1 = this.bindGroups.create(this.device, {
      layout: trace.getBindGroupLayout(1),
      entries: [
        { binding: 0, resource: { buffer: wrf.params } },
        { binding: 1, resource: { buffer: wrf.arena } },
      ],
    });
    const tracePass = beginNativeComputePass(command, 321, { label: "ScreenProbeGi/trace" });
    tracePass.setPipeline(trace);
    tracePass.setBindGroup(0, traceG0);
    tracePass.setBindGroup(1, traceG1);
    tracePass.setBindGroup(2,traceG2);
    tracePass.dispatchWorkgroupsIndirect(res.activeArgsBuf, 0);
    tracePass.end();

    // 3. Spatial gather + SH-L1 projection (fused production: single 2-barrier reduction, sky baked into sh0/sh1 & octFiltered)
    const projG0Entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: res.paramsBuf } },
      { binding: 1, resource: { buffer: res.probeGeometry } },
      { binding: 2, resource: { buffer: res.octBufPingPong[writeSlot] } },
      { binding: 3, resource: sh0View },
      { binding: 4, resource: sh1View },
      { binding: 5, resource: octFilteredView },
    ];
    if (!fused) {
      projG0Entries.push(
        { binding: 6, resource: { buffer: res.envSh0Buf } },
        { binding: 7, resource: { buffer: res.envSh1Buf } }
      );
    }
    const projG0 = this.bindGroups.create(this.device, {
      layout: projEntry.g0,
      entries: projG0Entries,
    });
    const B = GI_WORLD_ENVIRONMENT_BINDINGS;
    const envEntries: GPUBindGroupEntry[] =
      envMode === "atlas"
        ? [
            {
              binding: B.environment,
              resource:
                physical && input.physical?.ibl !== null && input.physical?.ibl !== undefined
                  ? input.physical.ibl.views.specular
                  : (input.authoredEnvironment ?? this.dummyEnvView),
            },
            { binding: B.atmosphereSampler, resource: this.linearSampler },
          ]
        : [
            { binding: B.environment, resource: this.dummyEnvView },
            { binding: B.atmosphere, resource: { buffer: input.physical!.parameters } },
            { binding: B.transmittance, resource: input.physical!.luts.views.transmittance },
            { binding: B.skyView, resource: input.physical!.luts.views.worldSkyView },
            { binding: B.atmosphereSampler, resource: input.physical!.luts.sampler },
          ];
    const projG1 = this.bindGroups.create(this.device, {
      layout: projEntry.g1,
      entries: envEntries,
    });
    const projPass = beginNativeComputePass(command, 322, { label: "ScreenProbeGi/projectSH" });
    projPass.setPipeline(projEntry.pipeline);
    projPass.setBindGroup(0, projG0);
    projPass.setBindGroup(1, projG1);
    projPass.dispatchWorkgroups(res.dims.probeW, res.dims.probeH);
    projPass.end();

    // 4. 2-pass coplanar probe À-Trous filter (fused production filters sh0/sh1 only: -50% DRAM & 0 copyBufferToTexture!)
    const atrousWgx = Math.ceil(res.dims.probeW / 8);
    const atrousWgy = Math.ceil(res.dims.probeH / 8);
    const atrousPipe = fused ? this.shared.atrousFused : this.shared.atrousSplit;
    const atrousLayout = fused ? this.shared.atrousFusedG0 : this.shared.atrousSplitG0;
    const atrous1G0 = this.bindGroups.create(this.device, {
      layout: atrousLayout,
      entries: fused
        ? [
            { binding: 0, resource: { buffer: res.paramsBuf } },
            { binding: 1, resource: { buffer: res.probeGeometry } },
            { binding: 2, resource: sh0View },
            { binding: 3, resource: sh1View },
            { binding: 4, resource: sh0ScratchView },
            { binding: 5, resource: sh1ScratchView },
            { binding: 6, resource: { buffer: this.atrousStep1Buf } },
          ]
        : [
            { binding: 0, resource: { buffer: res.paramsBuf } },
            { binding: 1, resource: { buffer: res.probeGeometry } },
            { binding: 2, resource: sh0View },
            { binding: 3, resource: sh1View },
            { binding: 4, resource: sh0ScratchView },
            { binding: 5, resource: sh1ScratchView },
            { binding: 6, resource: { buffer: res.envSh0Buf } },
            { binding: 7, resource: { buffer: res.envSh1Buf } },
            { binding: 8, resource: { buffer: res.envSh0ScratchBuf } },
            { binding: 9, resource: { buffer: res.envSh1ScratchBuf } },
            { binding: 10, resource: { buffer: this.atrousStep1Buf } },
          ],
    });
    const atrous2G0 = this.bindGroups.create(this.device, {
      layout: atrousLayout,
      entries: fused
        ? [
            { binding: 0, resource: { buffer: res.paramsBuf } },
            { binding: 1, resource: { buffer: res.probeGeometry } },
            { binding: 2, resource: sh0ScratchView },
            { binding: 3, resource: sh1ScratchView },
            { binding: 4, resource: sh0View },
            { binding: 5, resource: sh1View },
            { binding: 6, resource: { buffer: this.atrousStep2Buf } },
          ]
        : [
            { binding: 0, resource: { buffer: res.paramsBuf } },
            { binding: 1, resource: { buffer: res.probeGeometry } },
            { binding: 2, resource: sh0ScratchView },
            { binding: 3, resource: sh1ScratchView },
            { binding: 4, resource: sh0View },
            { binding: 5, resource: sh1View },
            { binding: 6, resource: { buffer: res.envSh0ScratchBuf } },
            { binding: 7, resource: { buffer: res.envSh1ScratchBuf } },
            { binding: 8, resource: { buffer: res.envSh0Buf } },
            { binding: 9, resource: { buffer: res.envSh1Buf } },
            { binding: 10, resource: { buffer: this.atrousStep2Buf } },
          ],
    });
    const atrousPass = beginNativeComputePass(command, 323, { label: "ScreenProbeGi/atrousSH" });
    atrousPass.setPipeline(atrousPipe);
    atrousPass.setBindGroup(0, atrous1G0);
    atrousPass.dispatchWorkgroups(atrousWgx, atrousWgy);
    atrousPass.setBindGroup(0, atrous2G0);
    atrousPass.dispatchWorkgroups(atrousWgx, atrousWgy);
    atrousPass.end();

    // 5. Copy env SH staging buffers to envDiffuse / envVisibility textures ONLY in split capture mode.
    if (!fused) {
      command.gpu_encoder.copyBufferToTexture(
        { buffer: res.envSh0Buf, bytesPerRow: res.paddedRowBytes, rowsPerImage: res.dims.probeH },
        { texture: res.envDiffuse },
        [res.dims.probeW, res.dims.probeH, 1]
      );
      command.gpu_encoder.copyBufferToTexture(
        { buffer: res.envSh1Buf, bytesPerRow: res.paddedRowBytes, rowsPerImage: res.dims.probeH },
        { texture: res.envVisibility },
        [res.dims.probeW, res.dims.probeH, 1]
      );
    }

    // Commit temporal history state
    res.prevViewProj.set(input.viewProjectionMatrix);
    res.prevPreExposure = preExposure;
    res.ping = writeSlot;
    res.hasHistory = true;
    return true;
  }

  releaseView(view: GPUViewContext, fence: Promise<void>): void {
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
    this.atrousStep1Buf.destroy();
    this.atrousStep2Buf.destroy();
    for (const h of this.handles) {
      this.accounting?.destroyed(h);
    }
    this.handles.length = 0;
  }

  private createViewResources(width: number, height: number): ScreenProbeViewResources {
    const dims = computeScreenProbeGridDims(width, height);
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
          this.accounting.created({ kind, category: "resident", owner: "GI/ScreenProbeView", label, bytes }, res)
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

    const diffuse = makeTex("ScreenProbeGi/diffuse", dims.probeW, dims.probeH, "rgba32uint", 16, storageTexUsage);
    const visibility = makeTex("ScreenProbeGi/visibility", dims.probeW, dims.probeH, "rgba32uint", 16, storageTexUsage);
    const diffuseScratch = makeTex(
      "ScreenProbeGi/diffuseScratch",
      dims.probeW,
      dims.probeH,
      "rgba32uint",
      16,
      storageTexUsage
    );
    const visibilityScratch = makeTex(
      "ScreenProbeGi/visibilityScratch",
      dims.probeW,
      dims.probeH,
      "rgba32uint",
      16,
      storageTexUsage
    );
    const octW = dims.probeW * SCREEN_PROBE_OCT_SIZE;
    const octH = dims.probeH * SCREEN_PROBE_OCT_SIZE;
    const octFiltered = makeTex("ScreenProbeGi/octFiltered", octW, octH, "rgba16float", 8, storageTexUsage);
    const envDiffuse = makeTex("ScreenProbeGi/envDiffuse", dims.probeW, dims.probeH, "rgba32uint", 16, copyTexUsage);
    const envVisibility = makeTex("ScreenProbeGi/envVisibility", dims.probeW, dims.probeH, "rgba32uint", 16, copyTexUsage);

    const metaPingPong: readonly [GPUTexture, GPUTexture] = [
      makeTex("ScreenProbeGi/meta0", dims.probeW, dims.probeH, "rgba16float", 8, storageTexUsage),
      makeTex("ScreenProbeGi/meta1", dims.probeW, dims.probeH, "rgba16float", 8, storageTexUsage),
    ];
    const octBufBytes = Math.max(256, dims.probeCount * 64 * 8);
    const octBufPingPong: readonly [GPUBuffer, GPUBuffer] = [
      makeBuf("ScreenProbeGi/octBuf0", octBufBytes, GPUBufferUsage.STORAGE),
      makeBuf("ScreenProbeGi/octBuf1", octBufBytes, GPUBufferUsage.STORAGE),
    ];
    const probeGeometry = makeBuf(
      "ScreenProbeGi/probeGeometry",
      Math.max(256, dims.probeCount * SCREEN_PROBE_GEOMETRY_BYTES),
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    );
    const activeProbesBuf = makeBuf(
      "ScreenProbeGi/activeProbes",
      Math.max(256, dims.probeCount * 4),
      GPUBufferUsage.STORAGE
    );
    const activeArgsBuf = makeBuf(
      "ScreenProbeGi/activeArgs",
      16,
      GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
    );

    const paddedRowBytes = Math.ceil((dims.probeW * 16) / 256) * 256;
    const paddedRowVec4s = paddedRowBytes / 16;
    const envBufBytes = Math.max(256, paddedRowBytes * dims.probeH);
    const envSh0Buf = makeBuf("ScreenProbeGi/envSh0", envBufBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const envSh1Buf = makeBuf("ScreenProbeGi/envSh1", envBufBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const envSh0ScratchBuf = makeBuf("ScreenProbeGi/envSh0Scratch", envBufBytes, GPUBufferUsage.STORAGE);
    const envSh1ScratchBuf = makeBuf("ScreenProbeGi/envSh1Scratch", envBufBytes, GPUBufferUsage.STORAGE);
    const paramsBuf = makeBuf(
      "ScreenProbeGi/params",
      SCREEN_PROBE_PARAMS_BYTES,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    );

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
      octBufPingPong,
      probeGeometry,
      activeProbesBuf,
      activeArgsBuf,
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
      byteLength,
    };
  }

  private destroyViewResources(res: ScreenProbeViewResources, fence: Promise<void>): void {
    const destroy = (): void => {
      res.diffuse.destroy();
      res.visibility.destroy();
      res.diffuseScratch.destroy();
      res.visibilityScratch.destroy();
      res.octFiltered.destroy();
      res.envDiffuse.destroy();
      res.envVisibility.destroy();
      res.metaPingPong[0].destroy();
      res.metaPingPong[1].destroy();
      res.octBufPingPong[0].destroy();
      res.octBufPingPong[1].destroy();
      res.probeGeometry.destroy();
      res.activeProbesBuf.destroy();
      res.activeArgsBuf.destroy();
      res.envSh0Buf.destroy();
      res.envSh1Buf.destroy();
      res.envSh0ScratchBuf.destroy();
      res.envSh1ScratchBuf.destroy();
      res.paramsBuf.destroy();
      for (const h of res.handles) {
        this.accounting?.destroyed(h);
      }
    };
    void fence.then(destroy, destroy);
  }
}
