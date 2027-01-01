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
  screenProbeReprojectCompactWgsl,screenProbeRetainAnchorsWgsl,
  screenProbeTraceActiveWgsl,screenProbeGeometryWgsl,
  type ScreenProbeGridDims,
} from "../../shaders/gi/screen_probe_gi.js";
import { primarySurfaceIncidentWgsl } from "../../shaders/gi/primary_surface_incident.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";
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

export interface PrimaryIncidentEncodeInput {
  readonly view:GPUViewContext;
  readonly width:number;readonly height:number;readonly frameIndex:number;
  readonly camera:GPUBuffer;readonly depth:GPUTexture;readonly rt0:GPUTexture;readonly rt2:GPUTexture;
  readonly output:GPUTexture;
  readonly localVisibility:GPUTextureView|null;readonly sunVisibility:GPUTextureView|null;
  readonly lightEntries:readonly GPUBindGroupEntry[];
  readonly sunDirection:readonly [number,number,number];readonly sunIrradiance:readonly [number,number,number];
  readonly sunRequiresVisibility:boolean;readonly solarRadius?:number;
  readonly physical:PhysicalEnvironmentView|null;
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
  readonly gbufRt0?: GPUTexture;readonly instanceId?:GPUTexture;
  readonly primaryIncident?:GPUTexture;readonly closurePool?:GPUBuffer;
  readonly gbufFrameIndex?: number;
  readonly worldField: WorldRadianceField;readonly query:GiSceneQuery;
  readonly geometryDirty?:{readonly full:boolean;readonly boxes:readonly {min:readonly number[];max:readonly number[]}[]};
  readonly receiverRevisions?:{readonly buffer:GPUBuffer;readonly base:number;readonly capacity:number};
  readonly physical: PhysicalEnvironmentView | null;
  readonly authoredEnvironment: GPUTextureView | null;
  readonly preExposure?: number;
  readonly preExposureBuffer?: GPUBuffer;
  readonly prevPreExposureBuffer?: GPUBuffer;
}

interface ScreenProbeSharedPipelines {
  readonly place: GPUComputePipeline;
  readonly placeG0: GPUBindGroupLayout;
  readonly retain:GPUComputePipeline;readonly retainG0:GPUBindGroupLayout;
  readonly reproject: GPUComputePipeline;
  readonly reprojectG0: GPUBindGroupLayout;
  readonly trace: GPUComputePipeline;readonly geometry:GPUComputePipeline;readonly geometryWpo:GPUComputePipeline;readonly geometryFinalize:GPUComputePipeline;
  readonly traceG0: GPUBindGroupLayout;
  readonly traceG1: GPUBindGroupLayout;readonly traceG2:GPUBindGroupLayout;
  readonly primaryAuthored:GPUComputePipeline;readonly primaryPhysical:GPUComputePipeline;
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
  readonly activeArgsBuf: GPUBuffer;readonly rayFacts:GPUBuffer;readonly previousProbeGeometry:GPUBuffer;readonly dirtyGeometryParams:GPUBuffer;
  readonly anchorKeys:readonly [GPUBuffer,GPUBuffer];readonly anchorCandidates:GPUBuffer;readonly probeWork:GPUBuffer;
  readonly envSh0Buf: GPUBuffer;
  readonly envSh1Buf: GPUBuffer;
  readonly envSh0ScratchBuf: GPUBuffer;
  readonly envSh1ScratchBuf: GPUBuffer;
  readonly paramsBuf: GPUBuffer;readonly primaryParamsBuf:GPUBuffer;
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
    const retainMod=lazyPipelineShaderModule(device,()=>({label:"GI/retain actual world anchors",code:screenProbeRetainAnchorsWgsl()}));
    const reprojectMod = lazyPipelineShaderModule(device, () => ({
      label: "ScreenProbeGi/reprojectCompact",
      code: screenProbeReprojectCompactWgsl(),
    }));
    const useSubgroups = device.features?.has("subgroups" as GPUFeatureName) ?? false;
    const traceMod = lazyPipelineShaderModule(device, () => ({
      label: "ScreenProbeGi/traceActive",
      code: screenProbeTraceActiveWgsl(useSubgroups),
    }));
    const geometryMod=lazyPipelineShaderModule(device,()=>({label:"GI/sparse actual screen/world geometry",code:screenProbeGeometryWgsl(false)}));
    const geometryWpoMod=lazyPipelineShaderModule(device,()=>({label:"GI/sparse actual screen/world geometry WPO",code:screenProbeGeometryWgsl(true)}));
    const geometryFinalizeMod=lazyPipelineShaderModule(device,()=>({label:"GI/actual probe ray dispatch",code:`@group(0) @binding(0) var<storage,read_write> args:array<u32>; @compute @workgroup_size(1) fn main(){args[4]=(args[0]+3u)/4u;args[5]=1u;args[6]=1u;args[7]=0u;}`}));
    const primaryAuthoredMod=lazyPipelineShaderModule(device,()=>({label:"GI/current primary incident",code:primarySurfaceIncidentWgsl(false)}));
    const primaryPhysicalMod=lazyPipelineShaderModule(device,()=>({label:"GI/current primary incident physical",code:primarySurfaceIncidentWgsl(true)}));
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
      run("ScreenProbeGi/place", placeMod, "screen_probe_place"),run("GI/retain actual world anchors",retainMod,"main"),
      run("ScreenProbeGi/reprojectCompact", reprojectMod, "screen_probe_reproject_compact"),
      run("ScreenProbeGi/traceActive", traceMod, "screen_probe_trace_active"),
      run("GI/sparse actual screen/world geometry",geometryMod,"main"),run("GI/sparse actual screen/world geometry WPO",geometryWpoMod,"main"),
      run("GI/actual probe ray dispatch",geometryFinalizeMod,"main"),run("GI/current primary incident",primaryAuthoredMod,"main"),
      run("GI/current primary incident physical",primaryPhysicalMod,"main"),
      run("ScreenProbeGi/atrousFused", atrousFusedMod, "screen_probe_atrous_sh"),
      run("ScreenProbeGi/atrousSplit", atrousSplitMod, "screen_probe_atrous_sh"),
    ]).then(([place,retain,reproject,trace,geometry,geometryWpo,geometryFinalize,primaryAuthored,primaryPhysical,atrousFused,atrousSplit]) => ({
      place,
      placeG0: place.getBindGroupLayout(0),retain,retainG0:retain.getBindGroupLayout(0),
      reproject,
      reprojectG0: reproject.getBindGroupLayout(0),
      trace,geometry,geometryWpo,geometryFinalize,
      traceG0: trace.getBindGroupLayout(0),
      traceG1: trace.getBindGroupLayout(1),traceG2:trace.getBindGroupLayout(2),primaryAuthored,primaryPhysical,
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
const ACTIVE_ARGS_RESET = new Uint32Array([0,1,1,0,0,1,1,0]);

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
  private readonly dummyClosurePool:GPUBuffer;
  private readonly dummyEnvView: GPUTextureView;
  private readonly dummyRt2Tex: GPUTexture;
  private readonly dummyRt2View: GPUTextureView;
  private readonly atrousStep1Buf: GPUBuffer;
  private readonly atrousStep2Buf: GPUBuffer;

  private shared: ScreenProbeSharedPipelines | null = null;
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

    this.dummyClosurePool=device.createBuffer({label:"GI/absent surface closure",size:16,usage:GPUBufferUsage.STORAGE});
    track(this.dummyClosurePool,"buffer",16,"GI/absent surface closure");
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

  encodePrimaryIncident(command:GPUCommandContext,input:PrimaryIncidentEncodeInput):boolean {
    const res=this.views.get(input.view),shared=this.shared;
    if(!shared||!res||res.width!==input.width||res.height!==input.height)return false;
    const wanted=[0,1,2,3,9];
    const localEntries=input.lightEntries.filter(e=>wanted.includes(e.binding));
    if(wanted.some(b=>!localEntries.some(e=>e.binding===b)))return false;
    const pipeline=input.physical?shared.primaryPhysical:shared.primaryAuthored;
    const words=new ArrayBuffer(48),u=new Uint32Array(words),f=new Float32Array(words);
    u.set([input.width,input.height,input.frameIndex,(input.localVisibility?1:0)|(input.sunVisibility?2:0)|4|(input.sunRequiresVisibility?8:0)]);
    f.set(input.sunDirection,4);f[7]=input.solarRadius??0;f.set(input.sunIrradiance,8);
    command.writeBuffer(res.primaryParamsBuf,0,words,0,words.byteLength);
    const g0=this.bindGroups.create(this.device,{layout:pipeline.getBindGroupLayout(0),entries:[
      {binding:0,resource:{buffer:res.primaryParamsBuf}},{binding:1,resource:{buffer:input.camera}},
      {binding:2,resource:createNativeTextureView(input.depth,{aspect:"depth-only"})},
      {binding:3,resource:createNativeTextureView(input.rt0)},{binding:4,resource:createNativeTextureView(input.rt2)},
      {binding:5,resource:input.localVisibility??this.dummyRt2View},{binding:6,resource:input.sunVisibility??this.dummyEnvView},
      {binding:7,resource:createNativeTextureView(input.output)}]});
    const g1=this.bindGroups.create(this.device,{layout:pipeline.getBindGroupLayout(1),entries:[...localEntries,
      ...(input.physical?[{binding:12,resource:{buffer:input.physical.parameters}}]:[])]});
    const pass=beginNativeComputePass(command,318,{label:"GI/current surface incident from primary visibility"});
    pass.setPipeline(pipeline);pass.setBindGroup(0,g0);pass.setBindGroup(1,g1);
    pass.dispatchWorkgroups(Math.ceil(Math.ceil(input.width/2)/8),Math.ceil(Math.ceil(input.height/2)/8));pass.end();return true;
  }

  encode(command: GPUCommandContext, input: ScreenProbeEncodeInput): boolean {
    if (this.stopped || this.shared === null) {
      return false;
    }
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
    if (res === undefined || res.width !== input.width || res.height !== input.height||res.dims.probeW>4096||res.dims.probeH>4096) {
      return false;
    }

    const readSlot: 0 | 1 = res.ping;
    const writeSlot: 0 | 1 = readSlot === 0 ? 1 : 0;
    const resetHist = input.resetHistory || !res.hasHistory || input.geometryDirty?.full===true;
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
    this.paramsU32[33] = input.receiverRevisions?.base??0;
    this.paramsU32[34] = input.receiverRevisions?.capacity??0;
    this.paramsU32[35] = input.receiverRevisions?1:0;
    this.paramsU32[36] = 0;
    this.paramsU32[37] = 0;
    this.paramsU32[38] = 0;
    this.paramsU32[39] = 0;

    command.writeBuffer(res.paramsBuf, 0, this.paramsData, 0, SCREEN_PROBE_PARAMS_BYTES);
    // Actual old/new swept scene bounds, never silently truncate the invalidation set.
    const dirtyWords=new ArrayBuffer(1040),du=new Uint32Array(dirtyWords),df=new Float32Array(dirtyWords);
    let boxes=input.geometryDirty?.boxes??[];let full=input.geometryDirty?.full===true;
    if(boxes.length>32){const lo=[Infinity,Infinity,Infinity],hi=[-Infinity,-Infinity,-Infinity];for(const b of boxes)for(let a=0;a<3;a++){lo[a]=Math.min(lo[a]!,b.min[a]!);hi[a]=Math.max(hi[a]!,b.max[a]!);}boxes=[{min:lo,max:hi}];}
    if(boxes.some(b=>[...b.min,...b.max].some(v=>!Number.isFinite(v)))){full=true;boxes=[];}
    du[0]=boxes.length;du[1]=Number(full);for(let i=0;i<boxes.length;i++){df.set(boxes[i]!.min,4+i*8);df.set(boxes[i]!.max,8+i*8);}
    command.writeBuffer(res.dirtyGeometryParams,0,dirtyWords,0,dirtyWords.byteLength);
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
    const outMetaView = createNativeTextureView(res.metaPingPong[writeSlot]);
    const sh0View = createNativeTextureView(res.diffuse);
    const sh1View = createNativeTextureView(res.visibility);
    const sh0ScratchView = createNativeTextureView(res.diffuseScratch);
    const sh1ScratchView = createNativeTextureView(res.visibilityScratch);
    const octFilteredView = createNativeTextureView(res.octFiltered);
    const wrf = input.worldField.readResources;

    // 1. Keep true old world points through projection and current real
    // visibility/instance revision. This is not approximate direction reuse
    // between arbitrary neighboring receivers. New surfaces are placed fresh.
    command.clearBuffer(res.anchorCandidates,0,res.anchorCandidates.size);
    const identityView=input.instanceId?createNativeTextureView(input.instanceId):this.dummyRt2View;
    const revisions=input.receiverRevisions?.buffer??this.dummyClosurePool;
    if(!resetHist&&input.instanceId&&input.gbufRt2&&input.receiverRevisions){
      const keep=this.bindGroups.create(this.device,{layout:this.shared.retainG0,entries:[
        {binding:0,resource:{buffer:res.paramsBuf}},{binding:1,resource:{buffer:input.camera}},
        {binding:2,resource:{buffer:res.previousProbeGeometry}},{binding:3,resource:{buffer:res.anchorKeys[readSlot]}},
        {binding:4,resource:identityView},{binding:5,resource:depthView},{binding:6,resource:rt2View},
        {binding:7,resource:{buffer:revisions}},{binding:8,resource:{buffer:res.anchorCandidates}}]});
      const pass=beginNativeComputePass(command,320,{label:"GI/retain actual world anchors"});
      pass.setPipeline(this.shared.retain);pass.setBindGroup(0,keep);pass.dispatchWorkgroups(Math.ceil(res.dims.probeCount/64));pass.end();
    }
    const placeG0 = this.bindGroups.create(this.device, {
      layout: this.shared.placeG0,
      entries: [
        { binding: 0, resource: { buffer: res.paramsBuf } },
        { binding: 1, resource: { buffer: input.camera } },
        { binding: 2, resource: depthView },
        { binding: 3, resource: rt2View },
        { binding: 4, resource: { buffer: res.probeGeometry } },
        { binding: 5, resource: outMetaView },
        {binding:6,resource:{buffer:res.previousProbeGeometry}},{binding:7,resource:{buffer:res.anchorCandidates}},
        {binding:8,resource:identityView},{binding:9,resource:{buffer:revisions}},
        {binding:10,resource:{buffer:res.anchorKeys[writeSlot]}},
      ],
    });
    const placePass = beginNativeComputePass(command, 320, { label: "ScreenProbeGi/place" });
    placePass.setPipeline(this.shared.place);
    placePass.setBindGroup(0, placeG0);
    placePass.dispatchWorkgroups(Math.ceil(res.dims.probeW / 8), Math.ceil(res.dims.probeH / 8));
    placePass.end();

    // 2a. Ultra-lean History Reprojection + Active-Probe Compaction (~22 VGPRs, merged 8 B/cell octBuf)
    command.writeBuffer(res.activeArgsBuf, 0, ACTIVE_ARGS_RESET.buffer, 0, ACTIVE_ARGS_RESET.byteLength);
    const reprojectG0 = this.bindGroups.create(this.device, {
      layout: this.shared.reprojectG0,
      entries: [
        { binding: 0, resource: { buffer: res.paramsBuf } },
        { binding: 1, resource: { buffer: res.probeGeometry } },
        {binding:2,resource:{buffer:res.anchorCandidates}},
        { binding: 3, resource: { buffer: res.octBufPingPong[readSlot] } },
        { binding: 4, resource: { buffer: res.octBufPingPong[writeSlot] } },
        { binding: 5, resource: { buffer: res.activeProbesBuf } },
        { binding: 6, resource: { buffer: res.activeArgsBuf } },
        {binding:7,resource:{buffer:res.probeWork}},{binding:8,resource:{buffer:res.dirtyGeometryParams}},
      ],
    });
    const reprojectPass = beginNativeComputePass(command, 321, { label: "ScreenProbeGi/reprojectCompact" });
    reprojectPass.setPipeline(this.shared.reproject);
    reprojectPass.setBindGroup(0, reprojectG0);
    reprojectPass.dispatchWorkgroups(res.dims.probeW, res.dims.probeH);
    reprojectPass.end();

    // Geometry and radiometry have different information/lifetime. Trace just
    // eight real angular strata per active receiver, not 64 fused copies.
    const geometry=input.query.hasWindGeometry?this.shared.geometryWpo:this.shared.geometry;
    const core=input.query.encodeInlineCore8ShadowGroup(command,geometry.getBindGroupLayout(1),{smoothNormals:false});
    if(core===null)return false;
    const finPipe=this.shared.geometryFinalize;
    const finG0=this.bindGroups.create(this.device,{layout:finPipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:res.activeArgsBuf}}]});
    const finPass=beginNativeComputePass(command,321,{label:"ScreenProbeGi/actual angular work"});finPass.setPipeline(finPipe);finPass.setBindGroup(0,finG0);finPass.dispatchWorkgroups(1);finPass.end();
    const geometryG0=this.bindGroups.create(this.device,{layout:geometry.getBindGroupLayout(0),entries:[
      {binding:0,resource:{buffer:res.paramsBuf}},{binding:1,resource:{buffer:input.camera}},{binding:2,resource:{buffer:res.probeGeometry}},
      {binding:3,resource:{buffer:res.activeProbesBuf}},{binding:4,resource:{buffer:res.activeArgsBuf}},{binding:5,resource:depthView},
      {binding:6,resource:nearestView},{binding:7,resource:rt2View},{binding:8,resource:input.instanceId?createNativeTextureView(input.instanceId):this.dummyRt2View},
      {binding:9,resource:{buffer:res.rayFacts}}]});
    const geometryPass=beginNativeComputePass(command,321,{label:"ScreenProbeGi/sparse actual geometry"});geometryPass.setPipeline(geometry);geometryPass.setBindGroup(0,geometryG0);geometryPass.setBindGroup(1,core);geometryPass.dispatchWorkgroupsIndirect(res.activeArgsBuf,16);geometryPass.end();
    // Pure radiance consumption at the actual hit, no second traversal.
    const traceG0 = this.bindGroups.create(this.device, {
      layout: this.shared.traceG0,
      entries: [
        { binding: 0, resource: { buffer: res.paramsBuf } },
        { binding: 1, resource: { buffer: input.camera } },
        { binding: 2, resource: { buffer: res.probeGeometry } },
        {binding:3,resource:{buffer:res.probeWork}},
        { binding: 4, resource: depthView },
        { binding: 6, resource: rt2View },
        { binding: 7, resource: { buffer: res.octBufPingPong[writeSlot] } },
        {binding:8,resource:{buffer:res.rayFacts}},
      ],
    });
    const traceG1 = this.bindGroups.create(this.device, {
      layout: this.shared.traceG1,
      entries: [
        { binding: 0, resource: { buffer: wrf.params } },
        { binding: 1, resource: { buffer: wrf.occArena } },
        {binding:2,resource:{buffer:wrf.surfaceArena}},
      ],
    });
    const traceG2=this.bindGroups.create(this.device,{layout:this.shared.traceG2,entries:[
      {binding:0,resource:input.primaryIncident?createNativeTextureView(input.primaryIncident):this.dummyEnvView},
      {binding:1,resource:input.gbufRt0?createNativeTextureView(input.gbufRt0):this.dummyEnvView},
      {binding:2,resource:input.instanceId?createNativeTextureView(input.instanceId):this.dummyRt2View},
      {binding:3,resource:{buffer:input.closurePool??this.dummyClosurePool}}]});
    const tracePass = beginNativeComputePass(command, 321, { label: "ScreenProbeGi/trace" });
    tracePass.setPipeline(this.shared.trace);
    tracePass.setBindGroup(0, traceG0);
    tracePass.setBindGroup(1, traceG1);tracePass.setBindGroup(2,traceG2);
    tracePass.dispatchWorkgroups(res.dims.probeW,res.dims.probeH);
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

    command.gpu_encoder.copyBufferToBuffer(res.probeGeometry,0,res.previousProbeGeometry,0,Math.max(256,res.dims.probeCount*SCREEN_PROBE_GEOMETRY_BYTES));
    // If encoding is abandoned the earlier actual GPU history and CPU epoch
    // stay in lockstep. A queue failure cannot publish a usable history.
    const prior={ping:res.ping,hasHistory:res.hasHistory,viewProj:res.prevViewProj.slice(),exposure:res.prevPreExposure};
    command.observeSubmission({submitted:()=>{},aborted:()=>{res.ping=prior.ping;res.hasHistory=prior.hasHistory;res.prevViewProj.set(prior.viewProj);res.prevPreExposure=prior.exposure;},failed:()=>{res.hasHistory=false;}});
    // Commit temporal history state
    res.prevViewProj.set(input.viewProjectionMatrix);
    res.prevPreExposure = preExposure;
    res.ping = writeSlot;
    res.hasHistory = true;
    return true;
  }

  /** Optional actual GPU evidence, deliberately outside ordinary timing and
   * outside the renderer frame. Copies the existing demand and fact products;
   * introduces no instrumentation into production kernels. */
  async readActualAngularWork():Promise<unknown[]> {
    const out:unknown[]=[];
    for(const res of this.views.values()){
      if(!res.hasHistory)continue;
      const factOffset=32+res.activeProbesBuf.size,size=factOffset+res.rayFacts.size;
      const read=this.device.createBuffer({label:"GI/diagnostic actual angular work",size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
      try{
        const cmd=this.device.createCommandEncoder({label:"GI/diagnostic snapshot after timing"});
        cmd.copyBufferToBuffer(res.activeArgsBuf,0,read,0,32);cmd.copyBufferToBuffer(res.activeProbesBuf,0,read,32,res.activeProbesBuf.size);cmd.copyBufferToBuffer(res.rayFacts,0,read,factOffset,res.rayFacts.size);
        this.device.queue.submit([cmd.finish()]);await read.mapAsync(GPUMapMode.READ);
        const words=new Uint32Array(read.getMappedRange()),n=Math.min(words[0]!,res.dims.probeCount),counts={geometryDemand:0,worldQueries:0,screenOnly:0,worldHit:0,worldEscape:0,unresolved:0,transparentTail:0};
        for(let a=0;a<n;a++){
          const mask=words[8+a]!>>>24;
          for(let k=0;k<8;k++)if((mask&(1<<k))!==0){
            counts.geometryDemand++;const packed=words[8+a]!;const pi=((packed>>>12)&4095)*res.dims.probeW+(packed&4095);const base=factOffset/4+(pi*8+k)*12;const kind=words[base]!,queried=words[base+11]===1;
            if(queried)counts.worldQueries++;if(kind===5)counts.screenOnly++;else if(kind===1||kind===2)counts.worldHit++;else if(kind===3)counts.worldEscape++;else if(kind===4)counts.transparentTail++;else counts.unresolved++;
          }
        }
        out.push({receiverCapacity:res.dims.probeCount,activeGeometryProbes:n,retainedConnectionCells:words[3]!,...counts,source:"actual-current-GPU-demand-and-geometry-facts"});
      }finally{if(read.mapState==="mapped")read.unmap();read.destroy();}
    }return out;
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
    this.dummyEnvTex.destroy();this.dummyClosurePool.destroy();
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
    const octBufBytes = Math.max(256, dims.probeCount * 64 * 36);
    const octBufPingPong: readonly [GPUBuffer, GPUBuffer] = [
      makeBuf("ScreenProbeGi/octBuf0", octBufBytes, GPUBufferUsage.STORAGE),
      makeBuf("ScreenProbeGi/octBuf1", octBufBytes, GPUBufferUsage.STORAGE),
    ];
    const probeGeometry = makeBuf(
      "ScreenProbeGi/probeGeometry",
      Math.max(256, dims.probeCount * SCREEN_PROBE_GEOMETRY_BYTES),
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    );
    const previousProbeGeometry=makeBuf("GI/previous actual probe geometry",Math.max(256,dims.probeCount*SCREEN_PROBE_GEOMETRY_BYTES),GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST);
    const dirtyGeometryParams=makeBuf("GI/actual swept geometry bounds",1040,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
    const anchorKeys:readonly [GPUBuffer,GPUBuffer]=[makeBuf("GI/actual anchor keys 0",Math.max(16,dims.probeCount*16),GPUBufferUsage.STORAGE),makeBuf("GI/actual anchor keys 1",Math.max(16,dims.probeCount*16),GPUBufferUsage.STORAGE)];
    const anchorCandidates=makeBuf("GI/actual anchor placement",Math.max(4,dims.probeCount*4),GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST);
    const probeWork=makeBuf("GI/actual missing angular strata",Math.max(4,dims.probeCount*4),GPUBufferUsage.STORAGE);
    const activeProbesBuf = makeBuf(
      "ScreenProbeGi/activeProbes",
      Math.max(256, dims.probeCount * 4),
      GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC
    );
    const activeArgsBuf = makeBuf(
      "ScreenProbeGi/activeArgs",
      32,
      GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );

    const rayFacts=makeBuf("GI/current eight angular geometry facts",Math.max(48,dims.probeCount*8*48),GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC);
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

    const primaryParamsBuf=makeBuf("GI/current surface incident params",48,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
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
      activeArgsBuf,rayFacts,previousProbeGeometry,dirtyGeometryParams,anchorKeys,anchorCandidates,probeWork,
      envSh0Buf,
      envSh1Buf,
      envSh0ScratchBuf,
      envSh1ScratchBuf,
      paramsBuf,primaryParamsBuf,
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
      res.activeArgsBuf.destroy();res.rayFacts.destroy();res.previousProbeGeometry.destroy();res.dirtyGeometryParams.destroy();res.anchorKeys[0].destroy();res.anchorKeys[1].destroy();res.anchorCandidates.destroy();res.probeWork.destroy();
      res.envSh0Buf.destroy();
      res.envSh1Buf.destroy();
      res.envSh0ScratchBuf.destroy();
      res.envSh1ScratchBuf.destroy();
      res.paramsBuf.destroy();res.primaryParamsBuf.destroy();
      for (const h of res.handles) {
        this.accounting?.destroyed(h);
      }
    };
    void fence.then(destroy, destroy);
  }
}
