import type { SparseWorldBatch } from "./SparseWorldBatch.js";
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
import { GI_WORLD_ENVIRONMENT_BINDINGS } from "../../shaders/gi/gi_world_environment.js";
import {
  WRF_CASCADES,
  WRF_CASCADE_VOXELS,
  WRF_DIM_X,
  WRF_DIM_Y,
  WRF_DIM_Z,
  WRF_FACES,
  WRF_MAX_ACTIVE_FACES,
  WRF_PARAMS_BYTES,
  WRF_SURFACE_WORDS,
  WRF_FIELD_SURFACE_OFFSET, WRF_FIELD_TOTAL_OFFSET, WRF_FIELD_DIRECT_OFFSET, WRF_FIELD_QUALITY_OFFSET, WRF_FIELD_WORDS,
  WRF_SAMPLE_WORDS,
  WRF_TOTAL_COARSE_WORDS,
  WRF_TOTAL_MASK,
  WRF_TOTAL_VOXELS,
  WRF_VOXEL_SIZES,
  wrfBuildMipsAndCompactWgsl,
  wrfClearRegionWgsl,
  wrfInjectDirectWgsl,wrfResolveDirectWgsl,
  wrfSurfaceMaterialWgsl,
  wrfPropagateBounceWgsl,wrfCollectLinksWgsl,wrfResolveLinksWgsl,
  wrfShiftCascadeWgsl,
  wrfVoxelizeWgsl,
} from "../../shaders/gi/world_radiance_field.js";
import type { GiDirtyBox } from "./GiDynamicClassifier.js";
import type { GiLightGridResources } from "./GiLightGrid.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";
import type { ActiveWorldMaterials } from "../WorldSceneQuery.js";

export interface WrfStepInput {
  readonly query: GiSceneQuery;
  readonly sparseBatch:SparseWorldBatch|null;
  readonly referenceCamera: readonly [number, number, number];
  readonly referenceForward?: readonly [number, number, number];
  readonly sunDirection: readonly [number, number, number];
  readonly sunIrradiance: readonly [number, number, number];
  readonly solarRadius:number;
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
  readonly materials: ActiveWorldMaterials;
  readonly dfg: GPUTextureView;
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
  readonly arena: GPUBuffer;
}

interface WrfSharedPipelines {
  readonly clearRegion: GPUComputePipeline;
  readonly clearRegionG0: GPUBindGroupLayout;
  readonly shiftCascade: GPUComputePipeline;
  readonly shiftCascadeG0: GPUBindGroupLayout;
  readonly voxelize: GPUComputePipeline;
  readonly voxelizeG0: GPUBindGroupLayout;
  readonly voxelizeG1: GPUBindGroupLayout;
  readonly buildMip1: GPUComputePipeline;
  readonly buildMip2: GPUComputePipeline;
  readonly compactActive: GPUComputePipeline;
  readonly finalizeArgs: GPUComputePipeline;
  readonly mipCompactG0: GPUBindGroupLayout;
  readonly finalizeSamples: GPUComputePipeline;
  readonly finalizeSamplesG0: GPUBindGroupLayout;
  readonly resolveSurface: GPUComputePipeline;
  readonly resolveSurfaceG0: GPUBindGroupLayout;
  readonly collectLinks:GPUComputePipeline;
  readonly resolveLinks:GPUComputePipeline;
  readonly injectDirect: GPUComputePipeline;
  readonly injectDirectG0: GPUBindGroupLayout;
  readonly injectDirectG1: GPUBindGroupLayout;
  readonly resolveDirect:GPUComputePipeline;
}

interface WrfVoxelizeEntry {
  readonly pipeline: GPUComputePipeline;
  readonly g0: GPUBindGroupLayout;
  readonly g1: GPUBindGroupLayout;
}

interface WrfPropagateEntry {
  readonly pipeline: GPUComputePipeline;
  readonly g0: GPUBindGroupLayout;
  readonly g1: GPUBindGroupLayout;
  readonly g2: GPUBindGroupLayout;
}

type WrfEnvMode = "atlas" | "phys-fallback";

const sharedPipelinesCache = new WeakMap<GPUDevice, Promise<WrfSharedPipelines>>();
const voxelizeWpoCache = new WeakMap<GPUDevice, Promise<WrfVoxelizeEntry>>();
const propagateCache=new WeakMap<GPUDevice,Map<string,Promise<WrfPropagateEntry>>>();

function compileSharedPipelines(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal
): Promise<WrfSharedPipelines> {
  let pending = sharedPipelinesCache.get(device);
  if (pending === undefined) {
    const queue = PipelineCompilationQueue.forDevice(device);
    const clearMod = lazyPipelineShaderModule(device, () => ({ label: "WRF/clear-region", code: wrfClearRegionWgsl() }));
    const shiftMod = lazyPipelineShaderModule(device, () => ({
      label: "WRF/shift-cascade",
      code: wrfShiftCascadeWgsl(),
    }));
    const voxMod = lazyPipelineShaderModule(device, () => ({
      label: "WRF/voxelize",
      code: wrfVoxelizeWgsl(false),
    }));
    const mipMod = lazyPipelineShaderModule(device, () => ({
      label: "WRF/mips-compact",
      code: wrfBuildMipsAndCompactWgsl(),
    }));
    const linkCollectMod=lazyPipelineShaderModule(device,()=>({label:"WRF/collect links",code:wrfCollectLinksWgsl()}));
    const linkResolveMod=lazyPipelineShaderModule(device,()=>({label:"WRF/resolve links",code:wrfResolveLinksWgsl()}));
    const surfaceMod = lazyPipelineShaderModule(device, () => ({ label: "WRF/Native-surface", code: wrfSurfaceMaterialWgsl() }));
    const resolveDirectMod=lazyPipelineShaderModule(device,()=>({label:"WRF/resolve sampled direct",code:wrfResolveDirectWgsl()}));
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
      run("WRF/shiftCascade", shiftMod, "wrf_shift_cascade"),
      run("WRF/voxelize", voxMod, "wrf_voxelize"),
      run("WRF/buildMip1", mipMod, "wrf_build_mip1", mipCompactLayout),
      run("WRF/buildMip2", mipMod, "wrf_build_mip2", mipCompactLayout),
      run("WRF/compactActive", mipMod, "wrf_compact_active", mipCompactLayout),
      run("WRF/finalizeArgs", mipMod, "wrf_finalize_active_args", mipCompactLayout),
      run("WRF/finalizeSamples", surfaceMod, "wrf_finalize_samples"),
      run("WRF/resolveSurface", surfaceMod, "wrf_resolve_surface"),
      run("WRF/injectDirect", dirMod, "wrf_inject_direct"),
      run("WRF/collectLinks",linkCollectMod,"main"),run("WRF/resolveLinks",linkResolveMod,"main"),run("WRF/resolveDirect",resolveDirectMod,"main"),
    ]).then(([clearRegion, shiftCascade, voxelize, buildMip1, buildMip2, compactActive, finalizeArgs, finalizeSamples, resolveSurface, injectDirect,collectLinks,resolveLinks,resolveDirect]) => ({
      clearRegion,
      clearRegionG0: clearRegion.getBindGroupLayout(0),
      shiftCascade,
      shiftCascadeG0: shiftCascade.getBindGroupLayout(0),
      voxelize,
      voxelizeG0: voxelize.getBindGroupLayout(0),
      voxelizeG1: voxelize.getBindGroupLayout(1),
      buildMip1,
      buildMip2,
      compactActive,
      finalizeArgs,
      mipCompactG0,
      finalizeSamples,
      finalizeSamplesG0: finalizeSamples.getBindGroupLayout(0),
      resolveSurface,
      resolveSurfaceG0: resolveSurface.getBindGroupLayout(0),
      collectLinks,resolveLinks,
      injectDirect,
      injectDirectG0: injectDirect.getBindGroupLayout(0),
      injectDirectG1: injectDirect.getBindGroupLayout(1),
      resolveDirect,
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

function compilePropagatePipeline(
  device: GPUDevice,
  mode: WrfEnvMode,
  priority=PipelineCompilationPriority.Normal,withWpo=false
):Promise<WrfPropagateEntry> {
  let byMode = propagateCache.get(device);
  if (byMode === undefined) {
    byMode = new Map();
    propagateCache.set(device, byMode);
  }
  const key=mode;
  let pending=byMode.get(key);
  if (pending === undefined) {
    const queue = PipelineCompilationQueue.forDevice(device);
    const mod = lazyPipelineShaderModule(device, () => ({
      label: `WRF/propagate/${mode}`,
      code: wrfPropagateBounceWgsl(mode,withWpo),
    }));
    pending = queue
      .run(
        () =>
          device.createComputePipelineAsync({
            label: `WRF/propagate/${mode}`,
            layout: "auto",
            compute: { module: mod(), entryPoint: "wrf_propagate_bounce" },
          }),
        `WRF/propagate/${mode}`,
        priority
      )
      .then((pipeline) => ({
        pipeline,
        g0: pipeline.getBindGroupLayout(0),
        g1:pipeline.getBindGroupLayout(1),
        g2: pipeline.getBindGroupLayout(GI_WORLD_ENVIRONMENT_BINDINGS.group),
      }));
    byMode.set(key,pending);
    void pending.catch(() => {
      byMode!.delete(key);
    });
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
  private readonly fieldBuf: GPUBuffer;
  private readonly linksBuf:GPUBuffer;
  private readonly sampleBuf: GPUBuffer;
  private readonly sampleArgs: GPUBuffer;
  private readonly sampleHits: GPUBuffer;
  private readonly sampleMaterials: GPUBuffer;
  private readonly sampleCapacity: number;

  private readonly previousTotalBuf: GPUBuffer;
  private readonly activeVoxelsBuf: GPUBuffer;
  private readonly activeArgsBuf: GPUBuffer;
  private readonly linearSampler: GPUSampler;
  private readonly dummyEnvTex: GPUTexture;
  private readonly dummyEnvView: GPUTextureView;
  private readonly dummyCsmConstantsBuf: GPUBuffer;
  private readonly dummyCsmAtlasTex: GPUTexture;
  private readonly dummyCsmAtlasView: GPUTextureView;
  private readonly dummyCsmCompareSampler: GPUSampler;

  private shared: WrfSharedPipelines | null = null;
  private voxelizeWpo: WrfVoxelizeEntry | null = null;
  private voxelizeWpoPending = false;
  private readonly propagate = new Map<WrfEnvMode, WrfPropagateEntry>();
  private readonly propagatePending = new Set<WrfEnvMode>();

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
    this.fieldBuf=alloc("WRF/physical surface field arena",WRF_FIELD_WORDS*4,rw);
    this.linksBuf=alloc("WRF/immutable geometry transport links",WRF_TOTAL_VOXELS*WRF_FACES*8*4,rw);
    this.sampleCapacity = Math.min(65536, Math.floor((device.limits.maxStorageBufferBindingSize - 4) / (WRF_SAMPLE_WORDS * 4 * 64)) * 64);
    this.sampleBuf = alloc("WRF/source material batch", (this.sampleCapacity * WRF_SAMPLE_WORDS + 1) * 4, rw);
    this.sampleArgs = alloc("WRF/source batch counters & dispatch", 64, rw | GPUBufferUsage.INDIRECT);
    this.sampleHits = alloc("WRF/current resolved Native hit attributes",this.sampleCapacity*288,rw);
    this.sampleMaterials = alloc("WRF/current Native material result",this.sampleCapacity*48,rw);
    this.previousTotalBuf = alloc("WRF/previous sweep / shift scratch", WRF_TOTAL_VOXELS*WRF_FACES*4, rw);
    this.activeVoxelsBuf = alloc("WRF/activeFaces", (WRF_MAX_ACTIVE_FACES + 1) * 4, rw);
    this.activeArgsBuf = alloc(
      "WRF/activeArgs",
      32,
      GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
    );
    this.linearSampler = device.createSampler({
      label: "WRF/envLinear",
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });

    this.dummyEnvTex = device.createTexture({
      label: "WRF/dummyEnv",
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    this.dummyEnvView = this.dummyEnvTex.createView();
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
          { kind: "texture", category: "resident", owner: "GI/WRF", label: "WRF/dummyEnv", bytes: 8 },
          this.dummyEnvTex
        ),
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
      compilePropagatePipeline(device, "atlas", priority),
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
      compilePropagatePipeline(device, "atlas", priority),
    ]);
    owner.shared = shared;
    owner.propagate.set("atlas", prop);
    return owner;
  }

  ensureMode(physical: boolean, hasPhysicalIbl = true): void {
    const mode: WrfEnvMode = physical && !hasPhysicalIbl ? "phys-fallback" : "atlas";
    if (this.stopped || this.propagate.has(mode) || this.propagatePending.has(mode)) {
      return;
    }
    this.propagatePending.add(mode);
    void compilePropagatePipeline(this.device, mode, PipelineCompilationPriority.Normal)
      .then((entry) => {
        if (!this.stopped) {
          this.propagate.set(mode, entry);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.propagatePending.delete(mode);
      });
  }

  isReadyFor(physical: boolean, hasPhysicalIbl = true): boolean {
    const mode: WrfEnvMode = physical && !hasPhysicalIbl ? "phys-fallback" : "atlas";
    return !this.stopped && this.shared !== null && this.propagate.has(mode);
  }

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
      this.fieldBuf.size+this.linksBuf.size+this.previousTotalBuf.size + this.sampleBuf.size + this.sampleArgs.size + this.sampleHits.size + this.sampleMaterials.size +
      (WRF_MAX_ACTIVE_FACES + 1) * 4 +
      32
    );
  }

  get readResources(): WrfReadResources {
    return {
      params: this.paramsBuf,
      arena: this.fieldBuf,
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
    shiftInfo?: readonly [number, number, number, number],
    region?:WrfRegion,batch?:readonly [number,number,number],linkDirty?:{readonly full:boolean;readonly bounds:readonly GiDirtyBox[]}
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
    this.paramsF32[23]=input.solarRadius;

    this.paramsU32[24] = this.sliceCounter >>> 0;
    this.paramsU32[25] = bouncePassIdx >>> 0;
    this.paramsU32[26] = activeCascade >>> 0;
    this.paramsU32[27] = input.lightCount >>> 0;

    if (batch !== undefined) this.paramsU32.set(batch, 28);
    this.paramsU32[31] = fullUpdate ? 1 : 0;

    if (shiftInfo !== undefined) {
      this.paramsU32[32] = shiftInfo[0] >>> 0;
      this.paramsU32[33] = (shiftInfo[1] | 0) >>> 0;
      this.paramsU32[34] = (shiftInfo[2] | 0) >>> 0;
      this.paramsU32[35] = (shiftInfo[3] | 0) >>> 0;
    }

    if (region !== undefined) {
      this.paramsU32.set(region.min, 33);
      this.paramsU32.set(region.max, 36);
      this.paramsU32[39] = 1;
    }
    if(linkDirty){
      this.paramsU32[28]=Number(linkDirty.full);
      if(!linkDirty.full&&linkDirty.bounds.length){
        this.paramsU32[28]=2;
        const lo=[Infinity,Infinity,Infinity],hi=[-Infinity,-Infinity,-Infinity];
        for(const box of linkDirty.bounds)for(let i=0;i<3;i++){
          lo[i]=Math.min(lo[i]!,box.min[i]!);hi[i]=Math.max(hi[i]!,box.max[i]!);
        }
        if(!lo.every(Number.isFinite)||!hi.every(Number.isFinite))this.paramsU32[28]=1;
        else{this.paramsF32.set(lo,32);this.paramsF32.set(hi,36);}
      }
    }
    command.writeBuffer(this.paramsBuf, 0, this.paramsData, 0, WRF_PARAMS_BYTES);
  }

  step(command: GPUCommandContext, input: WrfStepInput): boolean {
    if (this.stopped || this.shared === null) {
      return false;
    }
    const physical = input.physical !== null;
    const hasPhysicalIbl = physical && input.physical.ibl !== null;
    const envMode: WrfEnvMode = physical && !hasPhysicalIbl ? "phys-fallback" : "atlas";
    const query=input.query;
    if(!query.shadowInlineReady)return false;
    const propEntry=this.propagate.get(envMode);
    if(!propEntry){this.ensureMode(physical,hasPhysicalIbl);return false;}
    const batch=input.sparseBatch;
    if(!batch||!batch.readyFor(query,input.materials,false))return false;
    const directPipeline=this.shared.injectDirect;
    query.ensureTopLevelBuilt(command);
    const sourceHeight=input.materials.materials.hasSourceHeight;
    if(sourceHeight&&!query.sourceHeightContextReady){
      void query.prepareSourceHeightContext().catch(()=>undefined);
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
      readonly canShift: boolean;
      readonly dx: number;
      readonly dy: number;
      readonly dz: number;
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
        const dx = hasPrev ? nx - prev[0] : 0;
        const dy = hasPrev ? ny - prev[1] : 0;
        const dz = hasPrev ? nz - prev[2] : 0;
        this.cascadeOriginVoxel[c] = [nx, ny, nz];
        const region = needShift ? WRF_FULL_REGION : dirtyRegion!;
        const partial = wrfRegionWork(region).voxels < WRF_CASCADE_VOXELS;
        dirtyCascades.push({ c, canShift: hasPrev && !input.forceBootstrap && !geometryDirty, dx, dy, dz, region, partial });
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
      if (wantWpo && this.voxelizeWpo === null) { invalidate(); return false; }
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
          { binding: 1, resource: { buffer: this.fieldBuf } },
          { binding: 3, resource: { buffer: this.sampleBuf } },
          { binding: 4, resource: { buffer: this.sampleArgs } },
          {binding:5,resource:{buffer:this.sampleHits}},
        ],
      });
      const cFaceBytes = WRF_CASCADE_VOXELS * WRF_FACES * 4;
      // One scratch is shared by clipmap shifts and immutable bounce snapshots.
      // Direct light is physical data, not disposable scratch.
      const shiftGroup = (offset: number) => this.bindGroups.create(this.device, {
        layout: this.shared!.shiftCascadeG0,
        entries: [
          { binding: 0, resource: { buffer: this.paramsBuf } },
          { binding: 1, resource: { buffer:this.fieldBuf, offset, size: this.previousTotalBuf.size } },
          { binding: 2, resource: { buffer: this.previousTotalBuf } },
        ],
      });
      const shiftOffsets = [WRF_FIELD_TOTAL_OFFSET*4, WRF_FIELD_DIRECT_OFFSET*4, WRF_FIELD_QUALITY_OFFSET*4];
      const materials = input.materials.materials;
      // Multiple of 64 makes every subrange valid for WebGPU offsets and pads
      // partial final workgroups. Real capacity limits partition columns.
      const cap = Math.floor(Math.min(this.sampleCapacity, materials.capacity) / 64) * 64;
      const feedback = input.materials.acquireVtQueryFeedback(command);
      if (cap < 128 || (materials.virtual && feedback === undefined)) { invalidate(); return false; }
      const finishGroup = this.bindGroups.create(this.device, {
        layout:this.shared.finalizeSamplesG0, entries:[
          {binding:0,resource:{buffer:this.paramsBuf}},
          {binding:1,resource:{buffer:this.sampleBuf}},
          {binding:2,resource:{buffer:this.sampleArgs}},
          {binding:6,resource:{buffer:this.sampleMaterials}},
          {binding:7,resource:{buffer:this.sampleHits}},
        ],
      });
      const resolveGroup = this.bindGroups.create(this.device,{
        layout:this.shared.resolveSurfaceG0,entries:[
          {binding:0,resource:{buffer:this.paramsBuf}},
          {binding:1,resource:{buffer:this.sampleBuf}},
          {binding:3,resource:{buffer:this.fieldBuf}},
          {binding:4,resource:input.dfg},
          {binding:5,resource:this.linearSampler},
          {binding:6,resource:{buffer:this.sampleMaterials}},
        ],
      });
      for (const dirty of dirtyCascades) {
        const { c, canShift, dx, dy, dz, region, partial } = dirty;
        const occByteOff = c * (WRF_TOTAL_VOXELS / WRF_CASCADES) * 4;
        const occBytes = (WRF_TOTAL_VOXELS / WRF_CASCADES) * 4;
        const cFaceOff = c * cFaceBytes;
        if (canShift && (dx !== 0 || dy !== 0 || dz !== 0)) {
          // Preserve all three fields at the same world-space addresses.
          this.writeParams(command, input, 1.0, 0, c, true, [c, dx, dy, dz]);
          for (const offset of shiftOffsets) {
            const shift = beginNativeComputePass(command, 316, { label: `WRF/shift ${offset} c${c}` });
            shift.setPipeline(this.shared.shiftCascade);
            shift.setBindGroup(0, shiftGroup(offset));
            shift.dispatchWorkgroups(Math.ceil(WRF_CASCADE_VOXELS / 64));
            shift.end();
            command.copyBufferToBuffer(this.previousTotalBuf,cFaceOff,this.fieldBuf,offset+cFaceOff,cFaceBytes);
          }
        }
        if (partial) {
          this.writeParams(command, input, 1.0, 0, c, true, undefined, region);
          const clear = beginNativeComputePass(command, 316, { label: `WRF/clear dirty region c${c}` });
          clear.setPipeline(this.shared.clearRegion);
          clear.setBindGroup(0, this.bindGroups.create(this.device, {
            layout: this.shared.clearRegionG0,
            entries:[{binding:0,resource:{buffer:this.paramsBuf}},{binding:1,resource:{buffer:this.fieldBuf}},{binding:2,resource:{buffer:this.linksBuf}}],
          }));
          clear.dispatchWorkgroups(Math.ceil(wrfRegionWork(region).voxels / 64));
          clear.end();
        } else {
          if(!canShift)for(const offset of shiftOffsets)command.clearBuffer(this.fieldBuf,offset+cFaceOff,cFaceBytes);
          command.clearBuffer(this.fieldBuf,occByteOff,occBytes);
          command.clearBuffer(this.fieldBuf,WRF_FIELD_SURFACE_OFFSET*4+cFaceOff*WRF_SURFACE_WORDS,cFaceBytes*WRF_SURFACE_WORDS);
          command.clearBuffer(this.linksBuf,cFaceOff*8,cFaceBytes*8);
        }
        const work = wrfRegionWork(region);
        const maxCells = Math.max(...region.max.map((v,i)=>v-region.min[i]!))+2;
        const batchColumns = Math.max(1,Math.floor(cap/maxCells));
        for(let start=0;start<work.rays;start+=batchColumns){
          const end=Math.min(work.rays,start+batchColumns);
          this.writeParams(command,input,1,0,c,true,undefined,region,[start,end,cap]);
          command.clearBuffer(this.sampleArgs);
          const pass=beginNativeComputePass(command,316,{label:`WRF/source columns c${c}`});
          pass.setPipeline(voxPipeline);
          pass.setBindGroup(0,voxG0);pass.setBindGroup(1,voxG1);
          pass.dispatchWorkgroups(Math.ceil((end-start)/64));
          pass.setPipeline(this.shared.finalizeSamples);pass.setBindGroup(0,finishGroup);
          pass.dispatchWorkgroups(1);pass.end();
          // W0 already produced the compact real hit stream. No full-capacity
          // intermediate copy or material clear: finalizer invalidates only
          // actual active/padded records before the existing Native route.
          const attrPass=beginNativeComputePass(command,316,{label:`WRF/Native source attributes c${c}`});
          query.encodeHitAttributes(command,this.sampleBuf,this.sampleHits,cap,attrPass,0,0,this.sampleArgs,0,sourceHeight);
          attrPass.end();
          materials.encode(command,this.sampleHits,this.sampleMaterials,false,feedback,cap,undefined,this.sampleArgs,16,316,
            "WRF source",undefined,0,0,this.sampleArgs,32,sourceHeight);
          const resolve=beginNativeComputePass(command,316,{label:`WRF/publish Native surfaces c${c}`});
          resolve.setPipeline(this.shared.resolveSurface);resolve.setBindGroup(0,resolveGroup);
          resolve.dispatchWorkgroupsIndirect(this.sampleArgs,0);resolve.end();
        }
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
          { binding: 0, resource: { buffer: this.fieldBuf } },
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

    // The radiance field now has world-owned material samples. Camera motion
    // alone does not mutate material or start a second screen-dependent writer.
    if (doBootstrap) {
      this.dirtySweeps = 36;
    } else if (input.hasSceneChange === true) {
      this.dirtySweeps = Math.max(this.dirtySweeps, 8);
    } else if (needRevoxelize) {
      this.dirtySweeps = Math.max(this.dirtySweeps, 32);
    }

    const runDirectBounce = fullDirectBounce || this.dirtySweeps > 0 || (input.frameIndex & 31) === 0;
    if (!runDirectBounce) { this.bootstrapped=true; this.stepsCount++; return true; }
    this.sliceCounter=(this.sliceCounter+1)>>>0;
    if(this.dirtySweeps>0&&!fullDirectBounce)this.dirtySweeps--;

    const activeArgsOffset = fullDirectBounce ? 0 : 16;
    const linkCapacity=batch.capacityFor(input.materials);
    const bi=(binding:number,buffer:GPUBuffer)=>({binding,resource:{buffer}});
    // Direct light samples use real projected sun visibility where supported,
    // and the single sparse physical segment product otherwise. Convergence
    // updates only the selected face slice; no loop of full-light ray traces.
    this.writeParams(command,input,fullDirectBounce?1.0:0.25,0,0,fullDirectBounce,undefined,undefined,[0,0,linkCapacity]);
    batch.reset(command);
    const dirG0=this.bindGroups.create(this.device,{layout:directPipeline.getBindGroupLayout(0),entries:[
      bi(0,this.paramsBuf),bi(1,this.fieldBuf),bi(2,this.activeVoxelsBuf),bi(3,batch.rays),bi(4,batch.result),bi(5,batch.args)
    ]});
    const dirG1=this.bindGroups.create(this.device,{layout:directPipeline.getBindGroupLayout(1),entries:[
      bi(0,input.lightGrid.uniform),bi(1,input.lightGrid.records),bi(2,input.lightGrid.gridData),
      bi(3,input.sunCsm?.constants??this.dummyCsmConstantsBuf),
      {binding:4,resource:input.sunCsm?.atlasView??this.dummyCsmAtlasView},
      {binding:5,resource:input.sunCsm?.compareSampler??this.dummyCsmCompareSampler},
    ]});
    const dir=beginNativeComputePass(command,318,{label:"WRF/sample direct physical demand"});
    dir.setPipeline(directPipeline);dir.setBindGroup(0,dirG0);dir.setBindGroup(1,dirG1);
    dir.dispatchWorkgroupsIndirect(this.activeArgsBuf,activeArgsOffset);dir.end();
    batch.finishRays(command);batch.trace(command,query,input.materials,linkCapacity,false);
    const directResolve=beginNativeComputePass(command,318,{label:"WRF/publish current sampled direct"});
    directResolve.setPipeline(this.shared.resolveDirect);directResolve.setBindGroup(0,this.bindGroups.create(this.device,{
      layout:this.shared.resolveDirect.getBindGroupLayout(0),entries:[bi(0,this.paramsBuf),bi(1,this.fieldBuf),bi(2,batch.result),bi(3,batch.hits),{binding:4,resource:{buffer:batch.args,offset:0,size:16}}]
    }));directResolve.dispatchWorkgroupsIndirect(batch.args,0);directResolve.end();

    // Geometric connectivity is a distinct once-per-update product; only
    // unresolved anchored broad links issue actual sparse world queries.
    this.writeParams(command,input,0.30,0,0,fullDirectBounce,undefined,undefined,[0,0,linkCapacity]);
    // Preserve actual swept boxes and batch capacity in the same uniform.
    this.paramsU32[28]=Number(input.forceRevoxelize||dirtyCascades.some(d=>!d.partial));
    if(!this.paramsU32[28]&&input.dirtyGeometryBounds?.length){
      this.paramsU32[28]=2;
      const lo=[Infinity,Infinity,Infinity],hi=[-Infinity,-Infinity,-Infinity];
      for(const box of input.dirtyGeometryBounds)for(let i=0;i<3;i++){lo[i]=Math.min(lo[i]!,box.min[i]!);hi[i]=Math.max(hi[i]!,box.max[i]!);}
      if(!lo.every(Number.isFinite)||!hi.every(Number.isFinite))this.paramsU32[28]=1;
      else{this.paramsF32.set(lo,32);this.paramsF32.set(hi,36);}
    }
    command.writeBuffer(this.paramsBuf,0,this.paramsData,0,WRF_PARAMS_BYTES);
    batch.reset(command);
    const collector=beginNativeComputePass(command,318,{label:"WRF/collect sparse physical links"});
    collector.setPipeline(this.shared.collectLinks);collector.setBindGroup(0,this.bindGroups.create(this.device,{
      layout:this.shared.collectLinks.getBindGroupLayout(0),entries:[bi(0,this.paramsBuf),bi(1,this.fieldBuf),bi(2,this.activeVoxelsBuf),bi(3,this.linksBuf),bi(4,batch.rays),bi(5,batch.result),bi(6,batch.args)]
    }));collector.dispatchWorkgroupsIndirect(this.activeArgsBuf,activeArgsOffset);collector.end();
    batch.finishRays(command);batch.trace(command,query,input.materials,linkCapacity,false);
    const resolver=beginNativeComputePass(command,318,{label:"WRF/publish resolved physical links"});
    resolver.setPipeline(this.shared.resolveLinks);resolver.setBindGroup(0,this.bindGroups.create(this.device,{
       layout:this.shared.resolveLinks.getBindGroupLayout(0),entries:[bi(0,this.paramsBuf),bi(1,this.fieldBuf),bi(2,this.linksBuf),bi(3,batch.rays),bi(4,batch.hits),bi(5,batch.result),{binding:6,resource:{buffer:batch.args,offset:0,size:16}}]
    }));resolver.dispatchWorkgroupsIndirect(batch.args,0);resolver.end();

    // 5. Each sweep samples only the completed previous field.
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
    const envG2 = this.bindGroups.create(this.device, {
      layout: propEntry.g2,
      entries: envEntries,
    });
    const propG0 = this.bindGroups.create(this.device, {
      layout: propEntry.g0,
      entries: [
        { binding: 0, resource: { buffer: this.paramsBuf } },
        { binding: 1, resource: { buffer: this.fieldBuf } },
        { binding: 3, resource: { buffer: this.activeVoxelsBuf } },
        { binding: 6, resource: { buffer: this.previousTotalBuf } },
        {binding:7,resource:{buffer:this.linksBuf}},
      ],
    });

    // Fixed bootstrap budget is not a guarantee of convergence.
    const sweeps = doBootstrap ? 3 : needRevoxelize ? 2 : 1;
    for (let sweep = 0; sweep < sweeps; sweep++) {
      const alpha = doBootstrap ? 1.0 : 0.30;
      this.writeParams(command,input,alpha,sweep,0,fullDirectBounce,undefined,undefined,undefined,{
        full:input.forceRevoxelize||dirtyCascades.some(d=>!d.partial),bounds:input.dirtyGeometryBounds??[],
      });
      command.copyBufferToBuffer(this.fieldBuf,WRF_FIELD_TOTAL_OFFSET*4,this.previousTotalBuf,0,this.previousTotalBuf.size);
      const pass = beginNativeComputePass(command, 318, { label: `WRF/propagate bounce ${sweep}` });
      pass.setPipeline(propEntry.pipeline);
      pass.setBindGroup(0, propG0);
      pass.setBindGroup(GI_WORLD_ENVIRONMENT_BINDINGS.group, envG2);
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
    this.fieldBuf.destroy();
    this.linksBuf.destroy();
    this.sampleBuf.destroy();
    this.sampleArgs.destroy();
    this.sampleHits.destroy();
    this.sampleMaterials.destroy();

    this.previousTotalBuf.destroy();
    this.activeVoxelsBuf.destroy();
    this.activeArgsBuf.destroy();
    this.dummyEnvTex.destroy();
    this.dummyCsmConstantsBuf.destroy();
    this.dummyCsmAtlasTex.destroy();
    if (this.accounting) {
      for (const h of this.handles) {
        this.accounting.destroyed(h);
      }
    }
  }
}
