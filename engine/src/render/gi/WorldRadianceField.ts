import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue,
  lazyPipelineShaderModule,
} from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import { VSM_PROJECTION_CONSTANT_BYTES } from "../../gpu/GpuVsmProjectionAbi.js";
import {
  WRF_ANCHOR_WORDS,
  WRF_INCIDENT_WORDS,
  WRF_SOURCE_INCIDENT_OFFSET,
  WRF_SOURCE_ARENA_WORDS,
  WRF_CASCADES,
  WRF_CASCADE_VOXELS,
  WRF_DIM_X,
  WRF_DIM_Y,
  WRF_DIM_Z,
  WRF_FACES,
  WRF_MAX_ACTIVE_FACES,
  WRF_OCC_ARENA_WORDS,
  WRF_PARAMS_BYTES,
  WRF_TOTAL_COARSE_WORDS,
  WRF_TOTAL_MASK,
  WRF_TOTAL_VOXELS,
  WRF_VOXEL_SIZES,
  wrfBuildMipsAndCompactWgsl,
  wrfClearRegionWgsl,
  wrfInjectDirectWgsl,
  wrfInjectGbufWgsl,
  wrfPropagateBounceWgsl,
  wrfVoxelizeWgsl,
} from "../../shaders/gi/world_radiance_field.js";
import type { GiDirtyBox } from "./GiDynamicClassifier.js";
import type { GiLightGridResources } from "./GiLightGrid.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";

export interface WrfStepInput {
  readonly query: GiSceneQuery;
  readonly referenceCamera: readonly [number, number, number];
  readonly referenceForward?: readonly [number, number, number];
  readonly sunDirection: readonly [number, number, number];
  readonly sunIrradiance: readonly [number, number, number];
  readonly physical: PhysicalEnvironmentView | null;
  readonly authoredEnvironment: GPUTextureView | null;
  readonly lightGrid: GiLightGridResources;
  readonly lightCount: number;
  readonly frameIndex: number;
  readonly forceRevoxelize: boolean;
  /** Actual geometry/material swept bounds, independent of camera or frame modulo. */
  readonly dirtyGeometryBounds?: readonly GiDirtyBox[];
  readonly forceBootstrap: boolean;
  /** True whenever lighting, environment, materials, or scene transforms changed this frame. */
  readonly hasSceneChange?: boolean;
  readonly sunCsm?: {
    readonly constants: GPUBuffer;
    readonly atlasView: GPUTextureView;
    readonly compareSampler: GPUSampler;
  };
  readonly gbuf?: {
    readonly camera: GPUBuffer;
    readonly depth: GPUTexture;
    readonly rt0: GPUTexture;
    readonly rt2: GPUTexture;
    readonly identity?: GPUTexture;
    readonly primaryIncident?: GPUTexture;
    readonly closurePool?: GPUBuffer;
    readonly width: number;
    readonly height: number;
    readonly frameIndex: number;
  };
}

export interface WrfRegion {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}
const WRF_FULL_REGION: WrfRegion = { min: [0, 0, 0], max: [WRF_DIM_X, WRF_DIM_Y, WRF_DIM_Z] };

/** Union of the actual old/new geometry boxes clipped to this cascade.
 * Two voxels cover the conservative stamp neighborhood; not the light influence radius.
 * Missing/invalid bounds trigger full refresh, never an invisible drop.
 */
export function wrfDirtyRegion(
  origin: readonly [number, number, number], voxelSize: number,
  bounds: readonly Pick<GiDirtyBox, "min" | "max">[]
): WrfRegion | null {
  if (!bounds.length || !origin.every(Number.isFinite)) return WRF_FULL_REGION;
  const dim = WRF_FULL_REGION.max;
  const lo: [number, number, number] = [...dim];
  const hi: [number, number, number] = [0, 0, 0];
  for (const box of bounds) {
    if (!box.min.every(Number.isFinite) || !box.max.every(Number.isFinite) ||
      box.min.some((v, i) => v > box.max[i]!)) return WRF_FULL_REGION;
    const min = [0, 1, 2].map(i => Math.max(0, Math.floor(box.min[i]! / voxelSize - origin[i]!) - 2));
    const max = [0, 1, 2].map(i => Math.min(dim[i]!, Math.floor(box.max[i]! / voxelSize - origin[i]!) + 3));
    if (min.some((v, i) => v >= max[i]!)) continue;
    for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i]!, min[i]!); hi[i] = Math.max(hi[i]!, max[i]!); }
  }
  return lo.some((v, i) => v >= hi[i]!) ? null : { min: lo, max: hi };
}
export function wrfRegionWork(region: WrfRegion): { voxels: number; rays: number } {
  const [x, y, z] = region.max.map((v, i) => v - region.min[i]!);
  return { voxels: x!*y!*z!, rays: 2*(x!*y!+y!*z!+x!*z!) };
}

export interface WrfReadResources {
  readonly params: GPUBuffer;
  readonly occArena: GPUBuffer;
  readonly totalRadiance: GPUBuffer;
  /** One actual geometric anchor + independent source irradiance arena. */
  readonly surfaceArena: GPUBuffer;
}

interface WrfSharedPipelines {
  readonly clearRegion: GPUComputePipeline;
  readonly clearRegionG0: GPUBindGroupLayout;
  readonly voxelize: GPUComputePipeline;
  readonly voxelizeG0: GPUBindGroupLayout;
  readonly voxelizeG1: GPUBindGroupLayout;
  readonly buildMip1: GPUComputePipeline;
  readonly buildMip2: GPUComputePipeline;
  readonly compactActive: GPUComputePipeline;
  readonly finalizeArgs: GPUComputePipeline;
  readonly mipCompactG0: GPUBindGroupLayout;
  readonly injectGbuf: GPUComputePipeline;
  readonly injectGbufG0: GPUBindGroupLayout;
  readonly injectDirect: GPUComputePipeline;
  readonly injectDirectG0: GPUBindGroupLayout;
  readonly injectDirectG1: GPUBindGroupLayout;
}

interface WrfVoxelizeEntry {
  readonly pipeline: GPUComputePipeline;
  readonly g0: GPUBindGroupLayout;
  readonly g1: GPUBindGroupLayout;
}

interface WrfPropagateEntry {
  readonly pipeline: GPUComputePipeline;
  readonly g0: GPUBindGroupLayout;
}

const sharedPipelinesCache = new WeakMap<GPUDevice, Promise<WrfSharedPipelines>>();
const voxelizeWpoCache = new WeakMap<GPUDevice, Promise<WrfVoxelizeEntry>>();
const propagateCache = new WeakMap<GPUDevice, Promise<WrfPropagateEntry>>();

function compileSharedPipelines(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal
): Promise<WrfSharedPipelines> {
  let pending = sharedPipelinesCache.get(device);
  if (pending === undefined) {
    const queue = PipelineCompilationQueue.forDevice(device);
    const clearMod = lazyPipelineShaderModule(device, () => ({ label: "WRF/clear-region", code: wrfClearRegionWgsl() }));
    const voxMod = lazyPipelineShaderModule(device, () => ({
      label: "WRF/voxelize",
      code: wrfVoxelizeWgsl(false),
    }));
    const mipMod = lazyPipelineShaderModule(device, () => ({
      label: "WRF/mips-compact",
      code: wrfBuildMipsAndCompactWgsl(),
    }));
    const gbufMod = lazyPipelineShaderModule(device, () => ({
      label: "WRF/inject-gbuf",
      code: wrfInjectGbufWgsl(),
    }));
    const dirMod = lazyPipelineShaderModule(device, () => ({
      label: "WRF/inject-direct",
      code: wrfInjectDirectWgsl(),
    }));
    const mipCompactG0 = device.createBindGroupLayout({
      label: "WRF/mipCompactG0",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      ],
    });
    const mipCompactLayout = device.createPipelineLayout({
      label: "WRF/mipCompactLayout",
      bindGroupLayouts: [mipCompactG0],
    });
    const run = (
      label: string,
      mod: () => GPUShaderModule,
      entryPoint: string,
      layout: "auto" | GPUPipelineLayout = "auto"
    ) =>
      queue.run(
        () =>
          device.createComputePipelineAsync({
            label,
            layout,
            compute: { module: mod(), entryPoint },
          }),
        label,
        priority
      );
    pending = Promise.all([
      run("WRF/clearRegion", clearMod, "wrf_clear_region"),
      run("WRF/voxelize", voxMod, "wrf_voxelize"),
      run("WRF/buildMip1", mipMod, "wrf_build_mip1", mipCompactLayout),
      run("WRF/buildMip2", mipMod, "wrf_build_mip2", mipCompactLayout),
      run("WRF/compactActive", mipMod, "wrf_compact_active", mipCompactLayout),
      run("WRF/finalizeArgs", mipMod, "wrf_finalize_active_args", mipCompactLayout),
      run("WRF/injectGbuf", gbufMod, "wrf_inject_gbuf"),
      run("WRF/injectDirect", dirMod, "wrf_inject_direct"),
    ]).then(([clearRegion, voxelize, buildMip1, buildMip2, compactActive, finalizeArgs, injectGbuf, injectDirect]) => ({
      clearRegion,
      clearRegionG0: clearRegion.getBindGroupLayout(0),
      voxelize,
      voxelizeG0: voxelize.getBindGroupLayout(0),
      voxelizeG1: voxelize.getBindGroupLayout(1),
      buildMip1,
      buildMip2,
      compactActive,
      finalizeArgs,
      mipCompactG0,
      injectGbuf,
      injectGbufG0: injectGbuf.getBindGroupLayout(0),
      injectDirect,
      injectDirectG0: injectDirect.getBindGroupLayout(0),
      injectDirectG1: injectDirect.getBindGroupLayout(1),
    }));
    sharedPipelinesCache.set(device, pending);
    void pending.catch(() => {
      sharedPipelinesCache.delete(device);
    });
  }
  return pending;
}

function compileVoxelizeWpoPipeline(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal
): Promise<WrfVoxelizeEntry> {
  let pending = voxelizeWpoCache.get(device);
  if (pending === undefined) {
    const queue = PipelineCompilationQueue.forDevice(device);
    const mod = lazyPipelineShaderModule(device, () => ({
      label: "WRF/voxelize/wpo",
      code: wrfVoxelizeWgsl(true),
    }));
    pending = queue
      .run(
        () =>
          device.createComputePipelineAsync({
            label: "WRF/voxelize/wpo",
            layout: "auto",
            compute: { module: mod(), entryPoint: "wrf_voxelize" },
          }),
        "WRF/voxelize/wpo",
        priority
      )
      .then((pipeline) => ({
        pipeline,
        g0: pipeline.getBindGroupLayout(0),
        g1: pipeline.getBindGroupLayout(1),
      }));
    voxelizeWpoCache.set(device, pending);
    void pending.catch(() => {
      voxelizeWpoCache.delete(device);
    });
  }
  return pending;
}

function compilePropagatePipeline(device: GPUDevice,priority=PipelineCompilationPriority.Normal):Promise<WrfPropagateEntry>{
  let pending=propagateCache.get(device);
  if(pending===undefined){
    const queue=PipelineCompilationQueue.forDevice(device);
    const mod=lazyPipelineShaderModule(device,()=>({label:"WRF/propagate",code:wrfPropagateBounceWgsl()}));
    pending=queue.run(()=>device.createComputePipelineAsync({label:"WRF/propagate",layout:"auto",compute:{module:mod(),entryPoint:"wrf_propagate_bounce"}}),"WRF/propagate",priority).then(pipeline=>({pipeline,g0:pipeline.getBindGroupLayout(0)}));
    propagateCache.set(device,pending);void pending.catch(()=>propagateCache.delete(device));
  }
  return pending;
}

const ZERO_ACTIVE_ARGS = new Uint32Array([0, 1, 1, 0, 0, 1, 1, 0]);

/**
 * Unified 3-Cascade 6-Face World Radiance Field GPU owner.
 * Consumed by ScreenProbeGi (Cutover 1) and shared with Reflections & Glass (Cutover 3).
 */
export class WorldRadianceField {
  private readonly handles: ResourceHandle[] = [];
  private readonly bindGroups = new GpuBindGroupCache(64);
  private readonly paramsData = new ArrayBuffer(WRF_PARAMS_BYTES);
  private readonly paramsF32 = new Float32Array(this.paramsData);
  private readonly paramsU32 = new Uint32Array(this.paramsData);

  private readonly paramsBuf: GPUBuffer;
  private readonly occArenaBuf: GPUBuffer;
  private readonly surfaceArenaBuf: GPUBuffer;
  private readonly totalBuf: GPUBuffer;
  private readonly previousTotalBuf: GPUBuffer;
  private readonly activeVoxelsBuf: GPUBuffer;
  private readonly activeArgsBuf: GPUBuffer;
  private readonly dummyCsmConstantsBuf: GPUBuffer;
  private readonly dummyCsmAtlasTex: GPUTexture;
  private readonly dummyCsmAtlasView: GPUTextureView;
  private readonly dummyCsmCompareSampler: GPUSampler;

  private shared: WrfSharedPipelines | null = null;
  private voxelizeWpo: WrfVoxelizeEntry | null = null;
  private voxelizeWpoPending = false;
  private propagate:WrfPropagateEntry|null=null;
  private boundQuery:GiSceneQuery|null=null;

  private readonly cascadeOriginVoxel: [number, number, number][] = [
    [Number.NaN, Number.NaN, Number.NaN],
    [Number.NaN, Number.NaN, Number.NaN],
    [Number.NaN, Number.NaN, Number.NaN],
  ];
  private dirtySweeps = 32;
  private sliceCounter = 0;
  private hadSunCsm = false;
  private voxelizedOnce = false;
  private bootstrapped = false;
  private stepsCount = 0;
  private lastGeometryRefresh = { fullCascades: 0, partialCascades: 0, voxels: 0, rayColumns: 0 };
  private stopped = false;

  private constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    const rw = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const alloc = (label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer => {
      const buf = device.createBuffer({ label, size, usage });
      if (accounting) {
        this.handles.push(
          accounting.created({ kind: "buffer", category: "resident", owner: "GI/WRF", label, bytes: size }, buf)
        );
      }
      return buf;
    };

    this.paramsBuf = alloc("WRF/params", WRF_PARAMS_BYTES, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    this.occArenaBuf = alloc("WRF/occArena", WRF_OCC_ARENA_WORDS * 4, rw);
    this.surfaceArenaBuf=alloc("WRF/actual source anchors and independent E/pi",WRF_SOURCE_ARENA_WORDS*4,rw);
    this.totalBuf = alloc("WRF/total", WRF_TOTAL_VOXELS * WRF_FACES * 4, rw);
    this.previousTotalBuf = alloc("WRF/previous outgoing sweep", this.totalBuf.size, rw);
    this.activeVoxelsBuf = alloc("WRF/activeFaces", (WRF_MAX_ACTIVE_FACES + 1) * 4, rw);
    this.activeArgsBuf = alloc(
      "WRF/activeArgs",
      32,
      GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
    );
    this.dummyCsmConstantsBuf = alloc(
      "WRF/dummySunCsmConstants",
      VSM_PROJECTION_CONSTANT_BYTES,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    this.dummyCsmAtlasTex = device.createTexture({
      label: "WRF/dummySunCsmAtlas",
      size: [1, 1],
      format: "depth32float",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    this.dummyCsmAtlasView = this.dummyCsmAtlasTex.createView({ aspect: "depth-only" });
    this.dummyCsmCompareSampler = device.createSampler({
      label: "WRF/dummySunCsmCompare",
      magFilter: "linear",
      minFilter: "linear",
      compare: "greater-equal",
    });
    if (accounting) {
      this.handles.push(
        accounting.created(
          { kind: "texture", category: "resident", owner: "GI/WRF", label: "WRF/dummySunCsmAtlas", bytes: 4 },
          this.dummyCsmAtlasTex
        )
      );
    }
  }

  static prewarm(
    device: GPUDevice,
    _physical: boolean,
    priority = PipelineCompilationPriority.Background
  ): Promise<void> {
    return Promise.all([
      compileSharedPipelines(device, priority),
      compilePropagatePipeline(device, priority),
    ]).then(() => undefined);
  }

  static async create(
    device: GPUDevice,
    accounting: ResourceAccounting | undefined,
    _initialPhysical: boolean,
    priority = PipelineCompilationPriority.Normal
  ): Promise<WorldRadianceField> {
    const owner = new WorldRadianceField(device, accounting);
    const [shared, prop] = await Promise.all([
      compileSharedPipelines(device, priority),
      compilePropagatePipeline(device, priority),
    ]);
    owner.shared = shared;
    owner.propagate=prop;
    return owner;
  }

  // Propagation has one geometric-source product; environment escape is not inferred from proxy misses.
  ensureMode(_physical:boolean,_hasPhysicalIbl=true):void{}
  isReadyFor(_physical:boolean,_hasPhysicalIbl=true):boolean{return !this.stopped&&this.shared!==null&&this.propagate!==null;}

  get ready(): boolean {
    return !this.stopped && this.shared !== null;
  }

  get geometryRefreshEvidence() { return { ...this.lastGeometryRefresh }; }

  get hasPublishedField(): boolean {
    return this.ready && this.voxelizedOnce && this.bootstrapped;
  }

  get steps(): number {
    return this.stepsCount;
  }

  get byteLength(): number {
    return (
      WRF_PARAMS_BYTES +
      WRF_OCC_ARENA_WORDS * 4 +
      WRF_TOTAL_VOXELS * WRF_FACES * 4 * 2 +
      WRF_SOURCE_ARENA_WORDS*4 +
      (WRF_MAX_ACTIVE_FACES + 1) * 4 +
      32
    );
  }

  get readResources(): WrfReadResources {
    return {
      params: this.paramsBuf,
      occArena: this.occArenaBuf,
      totalRadiance: this.totalBuf,
      surfaceArena:this.surfaceArenaBuf,
    };
  }

  requestFullReset(): void {
    this.voxelizedOnce = false;
    this.bootstrapped = false;
    this.dirtySweeps = 32;
    this.hadSunCsm = false;
    for (let c = 0; c < WRF_CASCADES; c++) {
      this.cascadeOriginVoxel[c] = [Number.NaN, Number.NaN, Number.NaN];
    }
  }

  private writeParams(
    command: GPUCommandContext,
    input: WrfStepInput,
    bounceAlpha: number,
    bouncePassIdx: number,
    activeCascade: number,
    fullUpdate: boolean,
    region?: WrfRegion
  ): void {
    this.paramsF32.fill(0);
    for (let c = 0; c < WRF_CASCADES; c++) {
      const s = WRF_VOXEL_SIZES[c]!;
      const orig = this.cascadeOriginVoxel[c]!;
      this.paramsF32[c * 4 + 0] = orig[0] * s;
      this.paramsF32[c * 4 + 1] = orig[1] * s;
      this.paramsF32[c * 4 + 2] = orig[2] * s;
      this.paramsF32[c * 4 + 3] = s;
    }
    const hasSun =
      input.sunIrradiance[0] > 1e-5 || input.sunIrradiance[1] > 1e-5 || input.sunIrradiance[2] > 1e-5;
    this.paramsF32[12] = input.sunDirection[0];
    this.paramsF32[13] = input.sunDirection[1];
    this.paramsF32[14] = input.sunDirection[2];
    this.paramsF32[15] = hasSun ? 1.0 : 0.0;

    this.paramsF32[16] = input.sunIrradiance[0];
    this.paramsF32[17] = input.sunIrradiance[1];
    this.paramsF32[18] = input.sunIrradiance[2];
    this.paramsF32[19] = bounceAlpha;

    this.paramsF32[20] = input.referenceCamera[0];
    this.paramsF32[21] = input.referenceCamera[1];
    this.paramsF32[22] = input.referenceCamera[2];
    this.paramsF32[23] = 1.0;

    this.paramsU32[24] = this.sliceCounter >>> 0;
    this.paramsU32[25] = bouncePassIdx >>> 0;
    this.paramsU32[26] = activeCascade >>> 0;
    this.paramsU32[27] = input.lightCount >>> 0;

    this.paramsU32[28] = (input.gbuf?.width ?? 0) >>> 0;
    this.paramsU32[29] = (input.gbuf?.height ?? 0) >>> 0;
    this.paramsU32[30] = (input.gbuf?.frameIndex ?? 0) >>> 0;
    this.paramsU32[31] = (fullUpdate ? 1:0) | (this.hasCurrentPrimary(input)?2:0);

    if (region !== undefined) {
      this.paramsU32.set(region.min, 33);
      this.paramsU32.set(region.max, 36);
      this.paramsU32[39] = 1;
    }
    command.writeBuffer(this.paramsBuf, 0, this.paramsData, 0, WRF_PARAMS_BYTES);
  }

  private hasCurrentPrimary(input:WrfStepInput):boolean{
    const g=input.gbuf;
    return g!==undefined&&g.width>0&&g.height>0&&g.identity!==undefined&&g.primaryIncident!==undefined&&g.closurePool!==undefined&&
      g.identity.width===g.width&&g.identity.height===g.height&&g.primaryIncident.width===Math.ceil(g.width/2)&&g.primaryIncident.height===Math.ceil(g.height/2);
  }

  step(command: GPUCommandContext, input: WrfStepInput): boolean {
    if (this.stopped || this.shared === null) {
      return false;
    }
    const propEntry=this.propagate;if(propEntry===null)return false;
    const query=input.query;
    if(this.boundQuery!==query){this.boundQuery=query;this.requestFullReset();}
    if (!query.shadowInlineReady) {
      return false;
    }

    const invalidate = () => {
      if (this.stopped) return;
      this.voxelizedOnce = false;
      this.bootstrapped = false;
      this.hadSunCsm = false;
      this.dirtySweeps = 32;
    };
    command.observeSubmission({ submitted: fence => { void fence.catch(invalidate); }, aborted: invalidate, failed: invalidate });

    // 1. Determine which cascades need voxelization.
    // Cascade 0 (0.25 m, +-8 m) stays camera-centered (0 revoxelize on any 360 deg rotation).
    // Cascade 1 (0.75 m, 48x24x48 m) shifts forward +12 m along horizontal view direction on a coarse
    // 16-voxel (12 m) snap grid so distant hero buildings (e.g. Barcelona pavilion @ 25 m) stay inside
    // crisp 0.75 m C1 instead of collapsing into 2.25 m C2, with 0 revoxelize on +-8 deg yaw motion!
    const fwd = input.referenceForward;
    const hLen = fwd !== undefined ? Math.hypot(fwd[0], fwd[2]) : 0;
    const fx = hLen > 1e-4 ? fwd![0] / hLen : 0;
    const fz = hLen > 1e-4 ? fwd![2] / hLen : 0;
    const dirtyCascades: Array<{
      readonly c: number;
      readonly region: WrfRegion;
      readonly partial: boolean;
    }> = [];
    for (let c = 0; c < WRF_CASCADES; c++) {
      const s = WRF_VOXEL_SIZES[c]!;
      const snap = c === 1 ? 12 : c === 2 ? 8 : 4;
      // Modest +6 m C1 forward bias reaches +30 m (covers Barcelona pavilion) while avoiding
      // unnecessary C1 revoxelization on 36-deg whip-pans (6*sin(36deg)=3.5m < 7.65m deadband).
      const fwdBias = c === 1 ? 6.0 : 0.0;
      const cx = input.referenceCamera[0] + fx * fwdBias;
      const cy = input.referenceCamera[1];
      const cz = input.referenceCamera[2] + fz * fwdBias;
      const prev = this.cascadeOriginVoxel[c]!;
      const hasPrev = this.voxelizedOnce && !input.forceRevoxelize && Number.isFinite(prev[0]);
      // Schmitt-trigger hysteresis deadband: only shift cascade anchor when desired center moves
      // more than 0.85 * snap * s from the current cascade center -> 0 boundary chatter during yaw/pan!
      let needShift = !hasPrev;
      if (hasPrev) {
        const curCenterX = (prev[0] + (WRF_DIM_X >> 1)) * s;
        const curCenterY = (prev[1] + (WRF_DIM_Y >> 1)) * s;
        const curCenterZ = (prev[2] + (WRF_DIM_Z >> 1)) * s;
        const deadband = 0.85 * snap * s;
        needShift =
          Math.abs(cx - curCenterX) > deadband ||
          Math.abs(cy - curCenterY) > deadband ||
          Math.abs(cz - curCenterZ) > deadband;
      }
      const dirtyRegion = input.dirtyGeometryBounds !== undefined
        ? wrfDirtyRegion(prev, s, input.dirtyGeometryBounds) : null;
      const geometryDirty = dirtyRegion !== null;
      if (needShift || geometryDirty) {
        const nx = needShift ? Math.round(cx / (snap * s)) * snap - (WRF_DIM_X >> 1) : prev[0];
        const ny = needShift ? Math.round(cy / (snap * s)) * snap - (WRF_DIM_Y >> 1) : prev[1];
        const nz = needShift ? Math.round(cz / (snap * s)) * snap - (WRF_DIM_Z >> 1) : prev[2];
        this.cascadeOriginVoxel[c] = [nx, ny, nz];
        const region = needShift ? WRF_FULL_REGION : dirtyRegion!;
        const partial = wrfRegionWork(region).voxels < WRF_CASCADE_VOXELS;
        dirtyCascades.push({c,region,partial});
      }
    }

    const hasSunCsmNow = input.sunCsm !== null && input.sunCsm !== undefined;
    const sunCsmBecameReady = hasSunCsmNow && !this.hadSunCsm;
    if (hasSunCsmNow) {
      this.hadSunCsm = true;
    }

    const needRevoxelize = dirtyCascades.length > 0;
    this.lastGeometryRefresh = { fullCascades: 0, partialCascades: 0, voxels: 0, rayColumns: 0 };
    const coldBootstrap = !this.bootstrapped || input.forceBootstrap || (!this.voxelizedOnce && needRevoxelize);
    const doBootstrap = coldBootstrap || sunCsmBecameReady;
    const fullDirectBounce = doBootstrap || needRevoxelize || input.hasSceneChange === true;

    // 2. Voxelize dirty cascade(s) using coherent 6-axis Core8 triangle rays.
    if (needRevoxelize) {
      query.ensureTopLevelBuilt(command);
      const wantWpo = query.hasWindGeometry === true;
      if (wantWpo && this.voxelizeWpo === null && !this.voxelizeWpoPending) {
        this.voxelizeWpoPending = true;
        void compileVoxelizeWpoPipeline(this.device)
          .then((entry) => {
            if (!this.stopped) {
              this.voxelizeWpo = entry;
            }
          })
          .catch(() => undefined)
          .finally(() => {
            this.voxelizeWpoPending = false;
          });
      }
      if(wantWpo&&this.voxelizeWpo===null){invalidate();return false;}
      const useWpo = wantWpo && this.voxelizeWpo !== null;
      const voxPipeline = useWpo ? this.voxelizeWpo!.pipeline : this.shared.voxelize;
      const voxG0Layout = useWpo ? this.voxelizeWpo!.g0 : this.shared.voxelizeG0;
      const voxG1Layout = useWpo ? this.voxelizeWpo!.g1 : this.shared.voxelizeG1;
      const voxG1 = query.encodeInlineCore8ShadowGroup(command, voxG1Layout, { smoothNormals: false });
      if (voxG1 === null) {
        invalidate();
        return false;
      }
      const voxG0 = this.bindGroups.create(this.device, {
        layout: voxG0Layout,
        entries: [
          { binding: 0, resource: { buffer: this.paramsBuf } },
          { binding: 1, resource: { buffer: this.occArenaBuf } },
          { binding: 2, resource: { buffer: this.surfaceArenaBuf } },
        ],
      });
      const cFaceBytes=WRF_CASCADE_VOXELS*WRF_FACES*4;
      // A shifted cascade is already revoxelized in full. Reusing old radiance without
      // comparing actual source ID/triangle is invalid; clear both source products together.
      for(const dirty of dirtyCascades){
        const {c,region,partial}=dirty;const occByteOff=c*WRF_CASCADE_VOXELS*4;const occBytes=WRF_CASCADE_VOXELS*4;
        const cFaceOff=c*cFaceBytes;
        if(partial){
          this.writeParams(command,input,1.0,0,c,true,region);
          const clear=beginNativeComputePass(command,316,{label:`WRF/clear dirty source region c${c}`});clear.setPipeline(this.shared.clearRegion);
          clear.setBindGroup(0,this.bindGroups.create(this.device,{layout:this.shared.clearRegionG0,entries:[
            {binding:0,resource:{buffer:this.paramsBuf}},{binding:1,resource:{buffer:this.occArenaBuf}},
            {binding:2,resource:{buffer:this.surfaceArenaBuf}},{binding:5,resource:{buffer:this.totalBuf}}]}));
          clear.dispatchWorkgroups(Math.ceil(wrfRegionWork(region).voxels/64));clear.end();
        }else{
          command.clearBuffer(this.occArenaBuf,occByteOff,occBytes);
          command.clearBuffer(this.surfaceArenaBuf,cFaceOff*WRF_ANCHOR_WORDS,cFaceBytes*WRF_ANCHOR_WORDS);
          command.clearBuffer(this.surfaceArenaBuf,WRF_SOURCE_INCIDENT_OFFSET*4+cFaceOff*WRF_INCIDENT_WORDS,cFaceBytes*WRF_INCIDENT_WORDS);
          command.clearBuffer(this.totalBuf,cFaceOff,cFaceBytes);
        }
        this.writeParams(command, input, 1.0, 0, c, true, partial ? region : undefined);
        const pass = beginNativeComputePass(command, 316, { label: `WRF/voxelize c${c}` });
        pass.setPipeline(voxPipeline);
        pass.setBindGroup(0, voxG0);
        pass.setBindGroup(1, voxG1);
        const work = wrfRegionWork(region);
        pass.dispatchWorkgroups(Math.ceil(work.rays / 64));
        pass.end();
        this.lastGeometryRefresh[partial ? "partialCascades" : "fullCascades"]++;
        this.lastGeometryRefresh.voxels += work.voxels;
        this.lastGeometryRefresh.rayColumns += work.rays;
      }

      // Build occupancy mips + compact active voxels.
      command.writeBuffer(
        this.activeArgsBuf,
        0,
        ZERO_ACTIVE_ARGS.buffer,
        ZERO_ACTIVE_ARGS.byteOffset,
        ZERO_ACTIVE_ARGS.byteLength
      );
      const mipG0 = this.bindGroups.create(this.device, {
        layout: this.shared.mipCompactG0,
        entries: [
          { binding: 0, resource: { buffer: this.occArenaBuf } },
          { binding: 1, resource: { buffer: this.activeVoxelsBuf } },
          { binding: 2, resource: { buffer: this.activeArgsBuf } },
        ],
      });
      const mipPass = beginNativeComputePass(command, 316, { label: "WRF/mips & compact" });
      mipPass.setBindGroup(0, mipG0);
      mipPass.setPipeline(this.shared.buildMip1);
      mipPass.dispatchWorkgroups(Math.ceil(WRF_TOTAL_MASK / 64));
      mipPass.setPipeline(this.shared.buildMip2);
      mipPass.dispatchWorkgroups(Math.ceil(WRF_TOTAL_COARSE_WORDS / 64));
      mipPass.setPipeline(this.shared.compactActive);
      mipPass.dispatchWorkgroups(Math.ceil(WRF_TOTAL_VOXELS / 64));
      mipPass.setPipeline(this.shared.finalizeArgs);
      mipPass.dispatchWorkgroups(1);
      mipPass.end();
      this.voxelizedOnce = true;
    }

    if(doBootstrap)this.dirtySweeps=12;
    else if(input.hasSceneChange===true)this.dirtySweeps=Math.max(this.dirtySweeps,8);
    else if(needRevoxelize)this.dirtySweeps=Math.max(this.dirtySweeps,4);
    const runDirectBounce=fullDirectBounce||this.dirtySweeps>0||(input.frameIndex&31)===0;
    if(!runDirectBounce){this.bootstrapped=true;this.stepsCount++;return true;}
    this.sliceCounter=(this.sliceCounter+1)>>>0;
    if(this.dirtySweeps>0&&!fullDirectBounce)this.dirtySweeps--;
    const activeArgsOffset=fullDirectBounce?0:16;
    // Direct/Native source ownership is selected on the exact same active-face domain.
    // One writer per anchor projects it into the current raster, not many pixels into one voxel.
    if(this.hasCurrentPrimary(input)){
      const g=input.gbuf!;this.writeParams(command,input,doBootstrap?1.0:0.25,0,0,fullDirectBounce);
      const bg=this.bindGroups.create(this.device,{layout:this.shared.injectGbufG0,entries:[
        {binding:0,resource:{buffer:this.paramsBuf}},{binding:1,resource:{buffer:g.camera}},
        {binding:2,resource:g.depth.createView({aspect:"depth-only"})},{binding:3,resource:g.rt0.createView()},{binding:4,resource:g.rt2.createView()},
        {binding:5,resource:{buffer:this.occArenaBuf}},{binding:6,resource:{buffer:this.surfaceArenaBuf}},{binding:7,resource:{buffer:this.activeVoxelsBuf}},
        {binding:9,resource:g.identity!.createView()},{binding:10,resource:g.primaryIncident!.createView()},{binding:11,resource:{buffer:g.closurePool!}}]});
      const pass=beginNativeComputePass(command,318,{label:"WRF/current actual surface source"});pass.setPipeline(this.shared.injectGbuf);pass.setBindGroup(0,bg);
      pass.dispatchWorkgroupsIndirect(this.activeArgsBuf,activeArgsOffset);pass.end();
    }

    // 4. Direct Sun + Local + Emissive injection (instant F0, zero PENDING deadlock!).
    this.writeParams(command, input, doBootstrap ? 1.0 : 0.25, 0, 0, fullDirectBounce);
    const dirG0 = this.bindGroups.create(this.device, {
      layout: this.shared.injectDirectG0,
      entries: [
        { binding: 0, resource: { buffer: this.paramsBuf } },
        { binding: 1, resource: { buffer: this.occArenaBuf } },
        { binding: 2, resource: { buffer: this.surfaceArenaBuf } },
        { binding: 4, resource: { buffer: this.activeVoxelsBuf } },
        { binding: 6, resource: { buffer: this.totalBuf } },
      ],
    });
    const dirG1 = this.bindGroups.create(this.device, {
      layout: this.shared.injectDirectG1,
      entries: [
        { binding: 0, resource: { buffer: input.lightGrid.uniform } },
        { binding: 1, resource: { buffer: input.lightGrid.records } },
        { binding: 2, resource: { buffer: input.lightGrid.gridData } },
        { binding: 3, resource: { buffer: input.sunCsm?.constants ?? this.dummyCsmConstantsBuf } },
        { binding: 4, resource: input.sunCsm?.atlasView ?? this.dummyCsmAtlasView },
        { binding: 5, resource: input.sunCsm?.compareSampler ?? this.dummyCsmCompareSampler },
      ],
    });
    const dirPass = beginNativeComputePass(command, 318, { label: "WRF/inject direct" });
    dirPass.setPipeline(this.shared.injectDirect);
    dirPass.setBindGroup(0, dirG0);
    dirPass.setBindGroup(1, dirG1);
    dirPass.dispatchWorkgroupsIndirect(this.activeArgsBuf, activeArgsOffset);
    dirPass.end();

    // 5. Each sweep samples only the completed previous outgoing field. An unresolved
    // coarse miss is not an environment visibility certificate; independent E/pi keeps that partial.
    const propG0 = this.bindGroups.create(this.device, {
      layout: propEntry.g0,
      entries: [
        { binding: 0, resource: { buffer: this.paramsBuf } },
        { binding: 1, resource: { buffer: this.occArenaBuf } },
        { binding: 2, resource: { buffer: this.surfaceArenaBuf } },
        { binding: 3, resource: { buffer: this.activeVoxelsBuf } },
        { binding: 5, resource: { buffer: this.totalBuf } },
        { binding: 6, resource: { buffer: this.previousTotalBuf } },
      ],
    });

    // Fixed bootstrap budget is not a guarantee of convergence.
    const sweeps = coldBootstrap ? 12 : doBootstrap ? 8 : needRevoxelize ? 2 : 1;
    for (let sweep = 0; sweep < sweeps; sweep++) {
      const alpha = doBootstrap ? 1.0 : 0.30;
      this.writeParams(command, input, alpha, sweep, 0, fullDirectBounce);
      command.copyBufferToBuffer(this.totalBuf, 0, this.previousTotalBuf, 0, this.totalBuf.size);
      const pass = beginNativeComputePass(command, 318, { label: `WRF/propagate bounce ${sweep}` });
      pass.setPipeline(propEntry.pipeline);
      pass.setBindGroup(0, propG0);
      pass.dispatchWorkgroupsIndirect(this.activeArgsBuf, activeArgsOffset);
      pass.end();
    }

    this.bootstrapped = true;
    this.stepsCount++;
    return true;
  }

  async retire(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.paramsBuf.destroy();
    this.occArenaBuf.destroy();
    this.surfaceArenaBuf.destroy();
    this.totalBuf.destroy();
    this.previousTotalBuf.destroy();
    this.activeVoxelsBuf.destroy();
    this.activeArgsBuf.destroy();
    this.dummyCsmConstantsBuf.destroy();
    this.dummyCsmAtlasTex.destroy();
    if (this.accounting) {
      for (const h of this.handles) {
        this.accounting.destroyed(h);
      }
    }
  }
}
