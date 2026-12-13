import { beginNativeComputePass, recordNativeFact } from "../../devtools/NativeScopes.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import { ENVIRONMENT_DIFFUSE_SAMPLE_COUNT } from "../../shaders/environment_prefilter.js";
import {
  PHYSICAL_SKY_DFG_WGSL,
  PHYSICAL_SKY_MIP_WGSL,
  PHYSICAL_SKY_RADIANCE_WGSL,
  physicalSkyRadianceWgsl
} from "../../shaders/physical_sky_ibl.js";
import type { AtmosphereLutName } from "./AtmosphereLutResources.js";
import { cloudEntries, cloudLayoutEntries, type CloudResources, type CloudSelection } from "./CloudResources.js";
import {
  octahedralAtlasDiffuseWgsl,
  octahedralAtlasExtent,
  octahedralAtlasPrefilterWgsl
} from "./OctahedralAtlas.js";
import type { PhysicalEnvironmentSnapshot } from "./PhysicalEnvironmentState.js";

const SKY_RESOLUTION = 128;
const SKY_MIP_COUNT = 8;
const DFG_RESOLUTION = 64;
const FILTER_SAMPLES = 128;
const SKY_CACHE_CAPACITY = 4;

const dfgByDevice = new WeakMap<
  GPUDevice,
  {
    texture: GPUTexture;
    view: GPUTextureView;
    users: number;
    ready: boolean;
    recorded: WeakSet<GPUCommandEncoder>;
  }
>();

export type PhysicalSkyIblSelection = Readonly<{
  views: Readonly<{
    radiance: GPUTextureView;
    specular: GPUTextureView;
    diffuse: GPUTextureView;
    dfg: GPUTextureView;
  }>;
  specularTexture: GPUTexture;
  sampler: GPUSampler;
}>;

type SkySet = {
  key: string;
  lutViews: readonly GPUTextureView[];
  lutSampler: GPUSampler;
  readonly source: GPUTexture;
  readonly sourceMipViews: readonly GPUTextureView[];
  readonly radiance: GPUTextureView;
  readonly specular: GPUTextureView;
  readonly diffuse: GPUTextureView;
  readonly atlas: GPUTexture;
  readonly diffuseAtlas: GPUTexture;
  readonly temporary: GPUBuffer[];
  readonly uniforms: Map<string, GPUBuffer>;
  readonly bindGroups: GpuBindGroupCache;
  destroyed: boolean;
};

type SkyJob = {
  set: SkySet;
  clouds: CloudSelection;
  snapshot: Omit<PhysicalEnvironmentSnapshot, "generation">;
  position: readonly [number, number, number];
  stage: number;
  time: number;
};

type SkyScope = {
  active: SkySet | null;
  job: SkyJob | null;
  hard: string;
  time: number;
  cloudKey: string;
};

type SkyStep = {
  scope: object;
  state: SkyScope;
  job: SkyJob;
  created: boolean;
  complete: boolean;
  cancelled: SkyJob | null;
};

type ClearSkyJob = {
  set: SkySet;
  key: string;
  lutViews: readonly GPUTextureView[];
  lutSampler: GPUSampler;
  snapshot: Omit<PhysicalEnvironmentSnapshot, "generation">;
  position: readonly [number, number, number];
  stage: number;
};

type ClearSkyScope = {
  active: SkySet | null;
  job: ClearSkyJob | null;
};

type ClearSkyStep = {
  scope: object;
  state: ClearSkyScope;
  job: ClearSkyJob | null;
  hitSet: SkySet | null;
  cancelledSet: SkySet | null;
  created: boolean;
  complete: boolean;
  priorStage: number;
};

/** Device-local sky radiance, Filament GGX prefilter and DFG publication. */
export class PhysicalSkyIblResources {
  readonly sampler: GPUSampler;
  private readonly radiancePipeline: PreparedComputePipeline;
  private readonly cloudRadiancePipeline: PreparedComputePipeline;
  private readonly mipPipeline: PreparedComputePipeline;
  private readonly prefilterPipeline: PreparedComputePipeline;
  private readonly dfgPipeline: PreparedComputePipeline;
  private readonly diffusePipeline: PreparedComputePipeline;
  private readonly dfgTexture: GPUTexture;
  private readonly dfgView: GPUTextureView;
  private readonly diffuseParamsBuffer: GPUBuffer;
  private readonly filterMipBuffers: readonly GPUBuffer[];
  private readonly atlasMipBuffers: readonly GPUBuffer[];
  private readonly dfgGroups = new GpuBindGroupCache(4);
  private readonly pipelineLayouts = new WeakMap<GPUComputePipeline, GPUBindGroupLayout>();
  private active: SkySet | null = null;
  private readonly pending: SkySet[] = [];
  private readonly cached: SkySet[] = [];
  private readonly retired = new Set<SkySet>();
  private readonly pool: SkySet[] = [];
  private readonly allocations = new Set<SkySet>();
  private readonly dfg: NonNullable<ReturnType<typeof dfgByDevice.get>>;
  private destroyed = false;
  private readonly scopes = new Map<object, SkyScope>();
  private readonly steps: SkyStep[] = [];
  private readonly clearScopes = new Map<object, ClearSkyScope>();
  private readonly clearSteps: ClearSkyStep[] = [];
  private readonly selectedScopes = new Set<object>();
  private readonly selectedClearScopes = new Set<object>();
  private cloudOwner: CloudResources | null = null;
  private lastDone: Promise<unknown> = Promise.resolve();
  private _clearSkyUpdatesEnabled = true;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    if (
      Number(device.limits.maxTextureDimension2D) < Math.max(...octahedralAtlasExtent(SKY_RESOLUTION)) ||
      Number(device.limits.maxComputeWorkgroupsPerDimension) < SKY_RESOLUTION / 8
    ) {
      throw new RangeError("Physical sky IBL exceeds device limits");
    }
    this.sampler = device.createSampler({
      label: "PhysicalSkyIBL/DFG linear clamp",
      minFilter: "linear",
      magFilter: "linear",
      mipmapFilter: "nearest",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });
    const pipeline = (label: string, code: string, entryPoint: string): PreparedComputePipeline =>
      new PreparedComputePipeline(device, {
        label,
        layout: "auto",
        compute: {
          module: device.createShaderModule({ label, code }),
          entryPoint
        }
      });
    this.radiancePipeline = pipeline("PhysicalSkyIBL/radiance", PHYSICAL_SKY_RADIANCE_WGSL, "radiance");
    const cloudRadianceLayout = device.createBindGroupLayout({
      label: "PhysicalSkyIBL/cloud radiance layout",
      entries: [
        { binding: 0, visibility: 4, buffer: { type: "uniform" } },
        { binding: 1, visibility: 4, buffer: { type: "uniform" } },
        { binding: 2, visibility: 4, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 3, visibility: 4, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 4, visibility: 4, sampler: { type: "filtering" } },
        {
          binding: 5,
          visibility: 4,
          storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "2d" }
        },
        ...cloudLayoutEntries(6, 4, false)
      ]
    });
    this.cloudRadiancePipeline = new PreparedComputePipeline(device, {
      label: "PhysicalSkyIBL/cloud radiance",
      layout: device.createPipelineLayout({ bindGroupLayouts: [cloudRadianceLayout] }),
      compute: {
        module: device.createShaderModule({
          label: "PhysicalSkyIBL/cloud radiance",
          code: physicalSkyRadianceWgsl(true)
        }),
        entryPoint: "radiance"
      }
    });
    this.mipPipeline = pipeline("PhysicalSkyIBL/source mips", PHYSICAL_SKY_MIP_WGSL, "downsample");
    this.prefilterPipeline = pipeline(
      "PhysicalSkyIBL/GGX prefilter",
      octahedralAtlasPrefilterWgsl(),
      "prefilter"
    );
    this.dfgPipeline = pipeline("PhysicalSkyIBL/DFG", PHYSICAL_SKY_DFG_WGSL, "dfg");
    this.diffusePipeline = pipeline(
      "PhysicalSkyIBL/diffuse convolution",
      octahedralAtlasDiffuseWgsl(),
      "convolve_diffuse"
    );

    const createStaticUniform = (label: string, bytes: ArrayBuffer): GPUBuffer => {
      const buffer = device.createBuffer({
        label,
        size: Math.max(16, bytes.byteLength),
        usage: GPUBufferUsage.UNIFORM,
        mappedAtCreation: true
      });
      this.accounting?.trackBuffer(buffer, "PhysicalSkyIblResources", "resident");
      new Uint8Array(buffer.getMappedRange()).set(new Uint8Array(bytes));
      buffer.unmap();
      return buffer;
    };

    this.diffuseParamsBuffer = createStaticUniform(
      "PhysicalSkyIBL/diffuse parameters",
      new Uint32Array([0, ENVIRONMENT_DIFFUSE_SAMPLE_COUNT, SKY_RESOLUTION, 0]).buffer
    );

    const filterBuffers: GPUBuffer[] = [];
    const atlasBuffers: GPUBuffer[] = [];
    let atlasOrigin = 0;
    for (let mip = 0; mip < SKY_MIP_COUNT; mip++) {
      const level = mip / (SKY_MIP_COUNT - 1);
      const roughness = 1 - Math.sqrt(1 - level);
      const filterBytes = new ArrayBuffer(16);
      const view = new DataView(filterBytes);
      view.setFloat32(0, roughness, true);
      view.setUint32(4, FILTER_SAMPLES, true);
      view.setUint32(8, SKY_RESOLUTION, true);
      view.setUint32(12, SKY_MIP_COUNT - 1, true);
      filterBuffers.push(createStaticUniform(`PhysicalSkyIBL/filter mip ${mip}`, filterBytes));
      atlasBuffers.push(
        createStaticUniform(
          `PhysicalSkyIBL/atlas mip ${mip}`,
          new Uint32Array([SKY_RESOLUTION >> mip, atlasOrigin, 0, 0]).buffer
        )
      );
      atlasOrigin += (SKY_RESOLUTION >> mip) + 2;
    }
    this.filterMipBuffers = filterBuffers;
    this.atlasMipBuffers = atlasBuffers;

    let dfg = dfgByDevice.get(device);
    if (!dfg) {
      const texture = device.createTexture({
        label: "PhysicalSkyIBL/DFG",
        size: [DFG_RESOLUTION, DFG_RESOLUTION],
        format: "rgba16float",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
      });
      this.accounting?.trackTexture(
        texture,
        DFG_RESOLUTION * DFG_RESOLUTION * 8,
        "PhysicalSkyIblResources",
        "resident"
      );
      dfg = { texture, view: texture.createView(), users: 0, ready: false, recorded: new WeakSet() };
      dfgByDevice.set(device, dfg);
    }
    dfg.users++;
    this.dfg = dfg;
    this.dfgTexture = dfg.texture;
    this.dfgView = dfg.view;
  }

  async preparePipelines(): Promise<void> {
    await Promise.all(
      [
        this.radiancePipeline,
        this.mipPipeline,
        this.prefilterPipeline,
        this.dfgPipeline,
        this.diffusePipeline
      ].map((pipeline) => pipeline.prepare())
    );
  }

  async prepareCloudPipelines(): Promise<void> {
    await this.cloudRadiancePipeline.prepare();
  }

  get evidence() {
    return {
      scopes: this.scopes.size + this.clearScopes.size,
      pooled: this.pool.length,
      allocatedSets: this.allocations.size,
      allocatedBytes: [...this.allocations].reduce(
        (sum, set) =>
          sum +
          [set.source, set.atlas, set.diffuseAtlas].reduce(
            (bytes, texture) =>
              bytes +
              Array.from(
                { length: texture.mipLevelCount },
                (_, level) =>
                  Math.max(1, texture.width >> level) * Math.max(1, texture.height >> level) * 8
              ).reduce((total, value) => total + value, 0),
            0
          ),
        0
      ),
      pending:
        [...this.scopes.values()].filter((s) => s.job).length +
        [...this.clearScopes.values()].filter((s) => s.job).length,
      clearSkyUpdatesEnabled: this._clearSkyUpdatesEnabled,
      generations: [...this.scopes.values()].map((s) => ({
        time: s.time,
        stage: s.job?.stage ?? null,
        sampledTime: s.job?.time ?? null
      }))
    };
  }

  get clearSkyUpdatesEnabled(): boolean {
    return this._clearSkyUpdatesEnabled;
  }

  set clearSkyUpdatesEnabled(enabled: boolean) {
    if (this._clearSkyUpdatesEnabled === enabled) {
      return;
    }
    this._clearSkyUpdatesEnabled = enabled;
  }

  get ready(): boolean {
    return this.active !== null || this.pending.length > 0;
  }

  get hasPending(): boolean {
    return this.pending.length > 0 || this.steps.length > 0 || this.clearSteps.length > 0;
  }

  get views(): Readonly<{
    radiance: GPUTextureView;
    specular: GPUTextureView;
    diffuse: GPUTextureView;
    dfg: GPUTextureView;
  }> {
    const selected = this.pending.at(-1) ?? this.active;
    if (selected === null) {
      throw new Error("Physical sky IBL has no recorded generation");
    }
    return Object.freeze({
      radiance: selected.radiance,
      specular: selected.specular,
      diffuse: selected.diffuse,
      dfg: this.dfgView
    });
  }

  get specularTexture(): GPUTexture {
    const selected = this.pending.at(-1) ?? this.active;
    if (!selected) {
      throw new Error("Physical sky IBL has no recorded generation");
    }
    return selected.atlas;
  }

  record(
    encoder: GPUCommandEncoder,
    parameters: GPUBuffer,
    luts: Readonly<Record<AtmosphereLutName, GPUTextureView>>,
    lutSampler: GPUSampler,
    snapshot: Omit<PhysicalEnvironmentSnapshot, "generation">,
    cameraPosition: readonly [number, number, number],
    clouds: CloudSelection | null = null,
    scope?: object,
    cloudOwner?: CloudResources,
    reset = false
  ): PhysicalSkyIblSelection {
    if (clouds && scope && cloudOwner) {
      return this.recordCloud(
        encoder,
        parameters,
        luts,
        lutSampler,
        snapshot,
        cameraPosition,
        clouds,
        scope,
        cloudOwner,
        reset
      );
    }
    if (this.destroyed) {
      throw new Error("Physical sky IBL resources are destroyed");
    }
    if (!this._clearSkyUpdatesEnabled && this.active !== null) {
      if (!this.pending.includes(this.active)) {
        if (this.pending.length >= SKY_CACHE_CAPACITY) {
          throw new RangeError("Physical sky batch exceeds four admitted probe scopes");
        }
        this.pending.push(this.active);
      }
      if (scope !== undefined) {
        this.selectedClearScopes.add(scope);
      }
      return this.selection(this.active);
    }
    const probeData = new Float32Array([
      ...snapshot.sunDirectionWorld,
      snapshot.skyLuminanceScale * (snapshot.skyIblScale ?? 1),
      ...cameraPosition,
      snapshot.worldToUnit,
      0,
      0,
      0,
      0
    ]);
    const key = `${snapshot.lutGeneration}:${snapshot.opticalRevision ?? 0}:${snapshot.celestialRevision ?? 0}:${snapshot.solarEnabled ? 1 : 0}:${new Uint32Array(probeData.buffer).join(",")}:${clouds?.key ?? "clear"}`;
    const lutViews = [luts.transmittance, luts.worldSkyView, luts.multiScattering];

    if (scope !== undefined && clouds === null) {
      return this.recordScopedClearSky(
        encoder,
        parameters,
        luts,
        lutViews,
        lutSampler,
        snapshot,
        cameraPosition,
        key,
        scope,
        reset
      );
    }

    const existing = [...this.pending, ...this.cached].find(
      (set) =>
        set.key === key &&
        set.lutSampler === lutSampler &&
        set.lutViews.every((view, index) => view === lutViews[index])
    );
    if (existing !== undefined) {
      if (!this.pending.includes(existing)) {
        if (this.pending.length >= SKY_CACHE_CAPACITY) {
          throw new RangeError("Physical sky batch exceeds four admitted probe scopes");
        }
        this.pending.push(existing);
      }
      return this.selection(existing);
    }
    if (this.pending.length >= SKY_CACHE_CAPACITY) {
      throw new RangeError("Physical sky batch exceeds four admitted probe scopes");
    }
    const set = this.createSet(key, lutViews, lutSampler);
    this.pending.push(set);
    this.encodeSet(encoder, parameters, set, luts, lutSampler, snapshot, cameraPosition, clouds, -1);
    return this.selection(set);
  }

  private recordScopedClearSky(
    encoder: GPUCommandEncoder,
    parameters: GPUBuffer,
    luts: Readonly<Record<AtmosphereLutName, GPUTextureView>>,
    lutViews: readonly GPUTextureView[],
    lutSampler: GPUSampler,
    snapshot: Omit<PhysicalEnvironmentSnapshot, "generation">,
    position: readonly [number, number, number],
    key: string,
    scope: object,
    reset: boolean
  ): PhysicalSkyIblSelection {
    if (this.clearSteps.some((step) => step.scope === scope)) {
      throw new Error("Clear-sky IBL scope selected twice in one command");
    }
    if (this.selectedScopes.size + this.selectedClearScopes.size >= SKY_CACHE_CAPACITY) {
      throw new RangeError("Physical sky batch exceeds four admitted probe scopes");
    }
    this.selectedClearScopes.add(scope);

    const existing = [...this.pending, ...this.cached].find(
      (set) =>
        set.key === key &&
        set.lutSampler === lutSampler &&
        set.lutViews.every((view, index) => view === lutViews[index])
    );
    let state = this.clearScopes.get(scope);
    if (existing !== undefined) {
      if (!this.pending.includes(existing)) {
        if (this.pending.length >= SKY_CACHE_CAPACITY) {
          throw new RangeError("Physical sky batch exceeds four admitted probe scopes");
        }
        this.pending.push(existing);
      }
      const nextState = state ?? { active: null, job: null };
      this.clearSteps.push({
        scope,
        state: nextState,
        job: null,
        hitSet: existing,
        cancelledSet: nextState.job ? nextState.job.set : null,
        created: false,
        complete: true,
        priorStage: nextState.job?.stage ?? 0
      });
      return this.selection(existing);
    }

    if (!state) {
      state = { active: null, job: null };
    }

    const activeValid =
      !reset &&
      state.active !== null &&
      !state.active.destroyed &&
      state.active.lutSampler === lutSampler &&
      state.active.lutViews.every((view, index) => view === lutViews[index]);

    // First frame or explicit reset/LUT replacement: build synchronously in 1 frame
    // so the initial rendered image has 100% physically valid environment IBL.
    if (!activeValid) {
      if (this.pending.length >= SKY_CACHE_CAPACITY) {
        throw new RangeError("Physical sky batch exceeds four admitted probe scopes");
      }
      const set = state.job ? state.job.set : this.createSet(key, lutViews, lutSampler);
      set.key = key;
      set.lutViews = lutViews;
      set.lutSampler = lutSampler;
      const created = state.job === null;
      const job: ClearSkyJob = {
        set,
        key,
        lutViews,
        lutSampler,
        snapshot,
        position: [...position],
        stage: 5
      };
      this.pending.push(set);
      this.clearSteps.push({
        scope,
        state,
        job,
        hitSet: null,
        cancelledSet: null,
        created,
        complete: true,
        priorStage: state.job?.stage ?? 0
      });
      this.encodeSet(encoder, parameters, set, luts, lutSampler, snapshot, position, null, -1);
      return this.selection(set);
    }

    // Live clear-sky update while serving committed `state.active`: slice across 6 balanced
    // stages (`stage 0..5`) to eliminate single-frame GGX prefilter P99 stalls.
    if (!this.pending.includes(state.active!)) {
      if (this.pending.length >= SKY_CACHE_CAPACITY) {
        throw new RangeError("Physical sky batch exceeds four admitted probe scopes");
      }
      this.pending.push(state.active!);
    }

    let job = state.job;
    let created = false;
    const priorStage = job?.stage ?? 0;
    if (
      !job ||
      job.key !== key ||
      job.lutSampler !== lutSampler ||
      job.lutViews.some((view, index) => view !== lutViews[index])
    ) {
      const set = job ? job.set : this.createSet(key, lutViews, lutSampler);
      created = job === null;
      set.key = key;
      set.lutViews = lutViews;
      set.lutSampler = lutSampler;
      job = {
        set,
        key,
        lutViews,
        lutSampler,
        snapshot,
        position: [...position],
        stage: 0
      };
    }

    const complete = job.stage === 5;
    this.clearSteps.push({
      scope,
      state,
      job,
      hitSet: null,
      cancelledSet: null,
      created,
      complete,
      priorStage
    });
    this.encodeClearSkyStage(encoder, parameters, job.set, luts, lutSampler, job.snapshot, job.position, job.stage);
    return this.selection(state.active!);
  }

  private recordCloud(
    encoder: GPUCommandEncoder,
    parameters: GPUBuffer,
    luts: Readonly<Record<AtmosphereLutName, GPUTextureView>>,
    lutSampler: GPUSampler,
    snapshot: Omit<PhysicalEnvironmentSnapshot, "generation">,
    position: readonly [number, number, number],
    clouds: CloudSelection,
    scope: object,
    owner: CloudResources,
    reset: boolean
  ): PhysicalSkyIblSelection {
    if (this.steps.some((s) => s.scope === scope)) {
      throw new Error("Cloud IBL scope selected twice in one command");
    }
    this.cloudOwner = owner;
    this.selectedScopes.add(scope);
    const hard = JSON.stringify([
      snapshot.lutGeneration,
      snapshot.opticalRevision ?? 0,
      snapshot.celestialRevision ?? 0,
      snapshot.source,
      snapshot.weather?.revision,
      snapshot.sunDirectionWorld,
      snapshot.sunIrradiance,
      snapshot.solarEnabled,
      snapshot.skyLuminanceScale * (snapshot.skyIblScale ?? 1),
      snapshot.worldToUnit
    ]);
    const old = this.scopes.get(scope);
    const compatible =
      !reset &&
      old?.hard === hard &&
      snapshot.timeSeconds >= old.time &&
      old.active !== null &&
      old.active.lutSampler === lutSampler &&
      old.active.lutViews[0] === luts.transmittance;
    const state: SkyScope = compatible
      ? old!
      : { active: null, job: null, hard, time: -Infinity, cloudKey: "" };
    let job = state.job;
    let created = false;
    const cancelled = compatible ? null : (old?.job ?? null);
    if (
      !job &&
      (!state.active || (snapshot.timeSeconds - state.time >= 0.1 && state.cloudKey !== clouds.key))
    ) {
      if (!this.scopes.has(scope) && this.scopes.size >= SKY_CACHE_CAPACITY) {
        throw new RangeError("Cloud IBL exceeds four admitted View scopes");
      }
      const set = this.createSet(
        clouds.key,
        [luts.transmittance, luts.worldSkyView, luts.multiScattering],
        lutSampler
      );
      job = { set, clouds, snapshot, position: [...position], stage: 0, time: snapshot.timeSeconds };
      owner.retain(clouds);
      created = true;
    }
    if (!job) {
      recordNativeFact(encoder, "weather.iblStage", -2);
      recordNativeFact(encoder, "weather.iblAge", snapshot.timeSeconds - state.time);
      recordNativeFact(encoder, "weather.iblPublishPending", 0);
      if (!this.pending.includes(state.active!)) {
        this.pending.push(state.active!);
      }
      return this.selection(state.active!);
    }
    const urgent = !!state.active && snapshot.timeSeconds - job.time > 0.25;
    const complete = !state.active || job.stage === 5 || urgent;
    recordNativeFact(encoder, "weather.iblStage", urgent ? 6 : state.active ? job.stage : -1);
    recordNativeFact(encoder, "weather.iblAge", state.active ? snapshot.timeSeconds - state.time : 0);
    recordNativeFact(encoder, "weather.iblPublishPending", Number(complete));
    this.steps.push({ scope, state, job, created, complete, cancelled });
    if (urgent) {
      for (let stage = job.stage; stage <= 5; stage++) {
        this.encodeSet(encoder, parameters, job.set, luts, lutSampler, job.snapshot, job.position, job.clouds, stage);
      }
    } else {
      this.encodeSet(
        encoder,
        parameters,
        job.set,
        luts,
        lutSampler,
        job.snapshot,
        job.position,
        job.clouds,
        state.active ? job.stage : -1
      );
    }
    const selected = state.active ?? job.set;
    if (!this.pending.includes(selected)) {
      this.pending.push(selected);
    }
    return this.selection(selected);
  }

  private writeDynamicUniform(
    set: SkySet,
    label: string,
    data: Float32Array<ArrayBuffer> | Uint32Array<ArrayBuffer>
  ): GPUBuffer {
    let buffer = set.uniforms.get(label);
    if (buffer && this.device.queue?.writeBuffer) {
      this.device.queue.writeBuffer(buffer, 0, data);
      return buffer;
    }
    if (!buffer && this.device.queue?.writeBuffer) {
      buffer = this.device.createBuffer({
        label,
        size: Math.max(16, data.byteLength),
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      this.accounting?.trackBuffer(buffer, "PhysicalSkyIblResources", "work-cache");
      set.uniforms.set(label, buffer);
      this.device.queue.writeBuffer(buffer, 0, data);
      return buffer;
    }
    const mapped = this.device.createBuffer({
      label,
      size: Math.max(16, data.byteLength),
      usage: GPUBufferUsage.UNIFORM,
      mappedAtCreation: true
    });
    this.accounting?.trackBuffer(mapped, "PhysicalSkyIblResources", "transient");
    new Uint8Array(mapped.getMappedRange()).set(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    );
    mapped.unmap();
    set.temporary.push(mapped);
    return mapped;
  }

  private getGroupLayout(pipeline: GPUComputePipeline): GPUBindGroupLayout {
    let layout = this.pipelineLayouts.get(pipeline);
    if (!layout) {
      layout = pipeline.getBindGroupLayout(0);
      this.pipelineLayouts.set(pipeline, layout);
    }
    return layout;
  }

  private encodeSet(
    encoder: GPUCommandEncoder,
    parameters: GPUBuffer,
    set: SkySet,
    luts: Readonly<Record<AtmosphereLutName, GPUTextureView>>,
    lutSampler: GPUSampler,
    snapshot: Omit<PhysicalEnvironmentSnapshot, "generation">,
    cameraPosition: readonly [number, number, number],
    clouds: CloudSelection | null,
    stage: number
  ): void {
    const dispatch = (
      label: string,
      pipeline: PreparedComputePipeline,
      resources: readonly GPUBindingResource[],
      size: number,
      cacheable = true
    ): void => {
      const prepared = pipeline.requirePrepared();
      const layout = this.getGroupLayout(prepared);
      const entries = resources.map((resource, binding) => ({ binding, resource }));
      const group = cacheable
        ? set.bindGroups.create(this.device, { label, layout, entries })
        : this.device.createBindGroup({ label, layout, entries });
      const id =
        pipeline === this.cloudRadiancePipeline || pipeline === this.radiancePipeline
          ? 292
          : pipeline === this.diffusePipeline
            ? 293
            : pipeline === this.mipPipeline
              ? 294
              : pipeline === this.prefilterPipeline
                ? 295
                : 136;
      const pass = beginNativeComputePass(encoder, id, { label });
      pass.setPipeline(prepared);
      pass.setBindGroup(0, group);
      const tileRows = stage >= 0 && stage < 4 ? 32 : size;
      pass.dispatchWorkgroups(Math.ceil(size / 8), Math.ceil(tileRows / 8));
      pass.end();
    };

    const probeData = new Float32Array([
      ...snapshot.sunDirectionWorld,
      snapshot.skyLuminanceScale * (snapshot.skyIblScale ?? 1),
      ...cameraPosition,
      snapshot.worldToUnit,
      0,
      0,
      0,
      0
    ]);
    const tile = new Uint32Array(probeData.buffer);
    tile[8] = stage >= 0 && stage < 4 ? stage * 32 : 0;
    tile[9] = stage >= 0 && stage < 4 ? (stage + 1) * 32 : SKY_RESOLUTION;

    if (stage < 4) {
      const probe = this.writeDynamicUniform(set, `PhysicalSkyIBL/probe stage ${stage}`, probeData);
      dispatch(
        "PhysicalSkyIBL/sky radiance",
        clouds ? this.cloudRadiancePipeline : this.radiancePipeline,
        [
          { buffer: probe },
          { buffer: parameters },
          luts.transmittance,
          luts.worldSkyView,
          lutSampler,
          set.sourceMipViews[0]!,
          ...(clouds
            ? cloudEntries(clouds, 6, false).map((entry) => entry.resource)
            : [])
        ],
        SKY_RESOLUTION,
        clouds === null
      );
    }

    if (stage === -1 || stage === 4) {
      dispatch(
        "PhysicalSkyIBL/diffuse convolution",
        this.diffusePipeline,
        [{ buffer: this.diffuseParamsBuffer }, set.sourceMipViews[0]!, set.diffuse],
        34
      );
      for (let mip = 1; mip < SKY_MIP_COUNT; mip++) {
        dispatch(
          `PhysicalSkyIBL/source mip ${mip}`,
          this.mipPipeline,
          [set.sourceMipViews[mip - 1]!, set.sourceMipViews[mip]!],
          SKY_RESOLUTION >> mip
        );
      }
    }

    if (stage === -1 || stage === 5) {
      for (let mip = 0; mip < SKY_MIP_COUNT; mip++) {
        dispatch(
          `PhysicalSkyIBL/filter mip ${mip}`,
          this.prefilterPipeline,
          [
            { buffer: this.filterMipBuffers[mip]! },
            set.radiance,
            set.specular,
            { buffer: this.atlasMipBuffers[mip]! }
          ],
          (SKY_RESOLUTION >> mip) + 2
        );
      }
    }

    if (!this.dfg.ready && !this.dfg.recorded.has(encoder)) {
      const prepared = this.dfgPipeline.requirePrepared();
      const group = this.dfgGroups.create(this.device, {
        label: "PhysicalSkyIBL/DFG",
        layout: this.getGroupLayout(prepared),
        entries: [{ binding: 0, resource: this.dfgView }]
      });
      const pass = beginNativeComputePass(encoder, 136, { label: "PhysicalSkyIBL/DFG" });
      pass.setPipeline(prepared);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(DFG_RESOLUTION / 8), Math.ceil(DFG_RESOLUTION / 8));
      pass.end();
      this.dfg.recorded.add(encoder);
    }
  }

  /** Balanced 6-stage clear-sky slicer (`stage 0..5`) splitting heavy GGX mip1/mip2 work
   * so every progressive frame stays well below 0.5 ms. */
  private encodeClearSkyStage(
    encoder: GPUCommandEncoder,
    parameters: GPUBuffer,
    set: SkySet,
    luts: Readonly<Record<AtmosphereLutName, GPUTextureView>>,
    lutSampler: GPUSampler,
    snapshot: Omit<PhysicalEnvironmentSnapshot, "generation">,
    cameraPosition: readonly [number, number, number],
    stage: number
  ): void {
    const dispatchCached = (
      label: string,
      scopeId: number,
      pipeline: PreparedComputePipeline,
      resources: readonly GPUBindingResource[],
      width: number,
      height = width
    ): void => {
      const prepared = pipeline.requirePrepared();
      const group = set.bindGroups.create(this.device, {
        label,
        layout: this.getGroupLayout(prepared),
        entries: resources.map((resource, binding) => ({ binding, resource }))
      });
      const pass = beginNativeComputePass(encoder, scopeId, { label });
      pass.setPipeline(prepared);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
      pass.end();
    };

    if (stage === 0 || stage === 1) {
      const probeData = new Float32Array([
        ...snapshot.sunDirectionWorld,
        snapshot.skyLuminanceScale * (snapshot.skyIblScale ?? 1),
        ...cameraPosition,
        snapshot.worldToUnit,
        0,
        0,
        0,
        0
      ]);
      const tile = new Uint32Array(probeData.buffer);
      tile[8] = stage * 64;
      tile[9] = (stage + 1) * 64;
      const probe = this.writeDynamicUniform(set, `PhysicalSkyIBL/clear stage ${stage}`, probeData);
      dispatchCached(
        "PhysicalSkyIBL/sky radiance",
        292,
        this.radiancePipeline,
        [
          { buffer: probe },
          { buffer: parameters },
          luts.transmittance,
          luts.worldSkyView,
          lutSampler,
          set.sourceMipViews[0]!
        ],
        SKY_RESOLUTION,
        64
      );
      if (stage === 1) {
        for (let mip = 1; mip < SKY_MIP_COUNT; mip++) {
          dispatchCached(
            `PhysicalSkyIBL/source mip ${mip}`,
            294,
            this.mipPipeline,
            [set.sourceMipViews[mip - 1]!, set.sourceMipViews[mip]!],
            SKY_RESOLUTION >> mip
          );
        }
      }
    } else if (stage === 2) {
      dispatchCached(
        "PhysicalSkyIBL/diffuse convolution",
        293,
        this.diffusePipeline,
        [{ buffer: this.diffuseParamsBuffer }, set.sourceMipViews[0]!, set.diffuse],
        34
      );
      dispatchCached(
        "PhysicalSkyIBL/filter mip 0",
        295,
        this.prefilterPipeline,
        [
          { buffer: this.filterMipBuffers[0]! },
          set.radiance,
          set.specular,
          { buffer: this.atlasMipBuffers[0]! }
        ],
        SKY_RESOLUTION + 2
      );
    } else if (stage === 3) {
      dispatchCached(
        "PhysicalSkyIBL/filter mip 1",
        295,
        this.prefilterPipeline,
        [
          { buffer: this.filterMipBuffers[1]! },
          set.radiance,
          set.specular,
          { buffer: this.atlasMipBuffers[1]! }
        ],
        (SKY_RESOLUTION >> 1) + 2
      );
    } else if (stage === 4) {
      dispatchCached(
        "PhysicalSkyIBL/filter mip 2",
        295,
        this.prefilterPipeline,
        [
          { buffer: this.filterMipBuffers[2]! },
          set.radiance,
          set.specular,
          { buffer: this.atlasMipBuffers[2]! }
        ],
        (SKY_RESOLUTION >> 2) + 2
      );
    } else if (stage === 5) {
      for (let mip = 3; mip < SKY_MIP_COUNT; mip++) {
        dispatchCached(
          `PhysicalSkyIBL/filter mip ${mip}`,
          295,
          this.prefilterPipeline,
          [
            { buffer: this.filterMipBuffers[mip]! },
            set.radiance,
            set.specular,
            { buffer: this.atlasMipBuffers[mip]! }
          ],
          (SKY_RESOLUTION >> mip) + 2
        );
      }
    }

    if (!this.dfg.ready && !this.dfg.recorded.has(encoder)) {
      const prepared = this.dfgPipeline.requirePrepared();
      const group = this.dfgGroups.create(this.device, {
        label: "PhysicalSkyIBL/DFG",
        layout: this.getGroupLayout(prepared),
        entries: [{ binding: 0, resource: this.dfgView }]
      });
      const pass = beginNativeComputePass(encoder, 136, { label: "PhysicalSkyIBL/DFG" });
      pass.setPipeline(prepared);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(DFG_RESOLUTION / 8), Math.ceil(DFG_RESOLUTION / 8));
      pass.end();
      this.dfg.recorded.add(encoder);
    }
  }

  retireUnusedScopes(done: Promise<unknown>): void {
    this.lastDone = done;
    for (const [scope, state] of this.scopes) {
      if (this.selectedScopes.has(scope)) {
        continue;
      }
      if (state.job) {
        this.cloudOwner!.releaseSelection(state.job.clouds, done);
        const set = state.job.set;
        void done.then(
          () => this.destroySet(set),
          () => this.destroySet(set)
        );
      }
      this.scopes.delete(scope);
    }
    this.selectedScopes.clear();

    for (const [scope, state] of this.clearScopes) {
      if (this.selectedClearScopes.has(scope)) {
        continue;
      }
      if (state.job) {
        const set = state.job.set;
        void done.then(
          () => this.recycleSet(set),
          () => this.recycleSet(set)
        );
      }
      this.clearScopes.delete(scope);
    }
    this.selectedClearScopes.clear();
  }

  commit(done: Promise<unknown>): void {
    this.retireUnusedScopes(done);
    for (const step of this.steps.splice(0)) {
      if (step.cancelled) {
        this.cloudOwner!.releaseSelection(step.cancelled.clouds, done);
        void done.then(
          () => this.destroySet(step.cancelled!.set),
          () => this.destroySet(step.cancelled!.set)
        );
      }
      if (step.complete) {
        step.state.active = step.job.set;
        step.state.job = null;
        step.state.time = step.job.time;
        step.state.cloudKey = step.job.clouds.key;
        this.cloudOwner!.releaseSelection(step.job.clouds, done);
        if (!this.pending.includes(step.job.set)) {
          this.pending.push(step.job.set);
        }
      } else {
        step.job.stage++;
        step.state.job = step.job;
        const temporary = step.job.set.temporary.splice(0);
        temporary.forEach((b) => this.accounting?.retirePhysical(b));
        const dropTemp = () => temporary.forEach((b) => {
          this.accounting?.destroyedPhysical(b);
          b.destroy();
        });
        void done.then(dropTemp, dropTemp);
      }
      this.scopes.set(step.scope, step.state);
    }

    for (const step of this.clearSteps.splice(0)) {
      if (step.cancelledSet) {
        const obsolete = step.cancelledSet;
        void done.then(
          () => this.recycleSet(obsolete),
          () => this.recycleSet(obsolete)
        );
      }
      if (step.hitSet) {
        step.state.active = step.hitSet;
        step.state.job = null;
      } else if (step.complete && step.job) {
        step.state.active = step.job.set;
        step.state.job = null;
        if (!this.pending.includes(step.job.set)) {
          this.pending.push(step.job.set);
        }
      } else if (step.job) {
        step.job.stage++;
        step.state.job = step.job;
        const temporary = step.job.set.temporary.splice(0);
        temporary.forEach((b) => this.accounting?.retirePhysical(b));
        const dropTemp = () => temporary.forEach((b) => {
          this.accounting?.destroyedPhysical(b);
          b.destroy();
        });
        void done.then(dropTemp, dropTemp);
      }
      this.clearScopes.set(step.scope, step.state);
    }

    if (this.pending.length === 0) {
      throw new Error("Physical sky IBL has no pending generation");
    }
    const selected = this.pending.at(-1)!;
    const borrowed = this.pending.splice(0);
    for (const set of borrowed) {
      const previousIndex = this.cached.indexOf(set);
      if (previousIndex >= 0) {
        this.cached.splice(previousIndex, 1);
      }
      this.cached.push(set);
    }
    this.active = selected;
    this.dfg.ready = true;
    const evicted: SkySet[] = [];
    for (let index = this.cached.length - 1; index >= 0; index--) {
      const cached = this.cached[index]!;
      if (
        !borrowed.includes(cached) &&
        (cached.lutSampler !== selected.lutSampler ||
          cached.lutViews.some((view, lane) => view !== selected.lutViews[lane]))
      ) {
        evicted.push(...this.cached.splice(index, 1));
      }
    }
    while (this.cached.length > SKY_CACHE_CAPACITY) {
      const index = this.cached.findIndex(
        (set) =>
          set !== selected &&
          ![...this.scopes.values()].some((scope) => scope.active === set) &&
          ![...this.clearScopes.values()].some((scope) => scope.active === set)
      );
      if (index < 0) {
        throw new Error("Physical sky batch capacity was not admitted");
      }
      evicted.push(...this.cached.splice(index, 1));
    }
    for (const set of evicted) {
      this.retired.add(set);
    }
    const temporary = borrowed.flatMap((set) => set.temporary.splice(0));
    temporary.forEach((buffer) => this.accounting?.retirePhysical(buffer));
    const release = (): void => {
      for (const set of evicted) {
        this.retired.delete(set);
        this.recycleSet(set);
      }
      temporary.forEach((buffer) => {
        this.accounting?.destroyedPhysical(buffer);
        buffer.destroy();
      });
    };
    void done.then(release, release);
  }

  abort(): void {
    if (!this.hasPending) {
      throw new Error("Physical sky IBL has no pending generation");
    }
    this.selectedScopes.clear();
    this.selectedClearScopes.clear();
    for (const step of this.steps.splice(0)) {
      const temporary = step.job.set.temporary.splice(0);
      temporary.forEach((b) => {
        this.accounting?.destroyedPhysical(b);
        b.destroy();
      });
      if (step.created) {
        this.cloudOwner!.releaseSelection(step.job.clouds, this.lastDone);
        this.destroySet(step.job.set);
      }
    }
    for (const step of this.clearSteps.splice(0)) {
      if (!step.job) {
        continue;
      }
      const temporary = step.job.set.temporary.splice(0);
      temporary.forEach((b) => {
        this.accounting?.destroyedPhysical(b);
        b.destroy();
      });
      if (step.created) {
        step.state.job = null;
        if (!this.pending.includes(step.job.set) && !this.cached.includes(step.job.set)) {
          this.destroySet(step.job.set);
        }
      } else {
        step.job.stage = step.priorStage;
        step.state.job = step.job;
      }
    }
    for (const set of this.pending.splice(0)) {
      if (!this.cached.includes(set)) {
        this.destroySet(set);
      }
    }
  }

  abortIfPending(): void {
    if (this.hasPending) {
      this.abort();
    }
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.abortIfPending();
    for (const scope of this.scopes.values()) {
      if (scope.job) {
        this.cloudOwner!.releaseSelection(scope.job.clouds, this.lastDone);
        const set = scope.job.set;
        void this.lastDone.then(
          () => this.destroySet(set),
          () => this.destroySet(set)
        );
      }
    }
    this.scopes.clear();
    for (const scope of this.clearScopes.values()) {
      if (scope.job) {
        const set = scope.job.set;
        void this.lastDone.then(
          () => this.destroySet(set),
          () => this.destroySet(set)
        );
      }
    }
    this.clearScopes.clear();
    this.cached.forEach((set) => this.destroySet(set));
    this.retired.forEach((set) => this.destroySet(set));
    this.pool.splice(0).forEach((set) => this.destroySet(set));
    this.pending.length = 0;
    this.active = null;
    this.cached.length = 0;
    this.retired.clear();
    this.accounting?.destroyedPhysical(this.diffuseParamsBuffer);
    this.diffuseParamsBuffer.destroy();
    this.filterMipBuffers.forEach((buffer) => {
      this.accounting?.destroyedPhysical(buffer);
      buffer.destroy();
    });
    this.atlasMipBuffers.forEach((buffer) => {
      this.accounting?.destroyedPhysical(buffer);
      buffer.destroy();
    });
    this.dfgGroups.clear();
    this.dfg.users--;
    if (this.dfg.users === 0) {
      this.accounting?.destroyedPhysical(this.dfgTexture);
      this.dfgTexture.destroy();
      dfgByDevice.delete(this.device);
    }
  }

  private selection(set: SkySet): PhysicalSkyIblSelection {
    return Object.freeze({
      views: Object.freeze({
        radiance: set.radiance,
        specular: set.specular,
        diffuse: set.diffuse,
        dfg: this.dfgView
      }),
      specularTexture: set.atlas,
      sampler: this.sampler
    });
  }

  private createSet(key: string, lutViews: readonly GPUTextureView[], lutSampler: GPUSampler): SkySet {
    const pooled = this.pool.pop();
    if (pooled) {
      pooled.key = key;
      pooled.lutViews = lutViews;
      pooled.lutSampler = lutSampler;
      return pooled;
    }
    if (this.allocations.size >= 16) {
      throw new RangeError("Physical sky active/job/pending/retired sets exceed sixteen admitted roles");
    }
    const allocated: GPUTexture[] = [];
    const mipChainBytes = (base: number, mips: number, bpp: number): number => {
      let total = 0;
      for (let m = 0; m < mips; m++) {
        const s = Math.max(1, base >> m);
        total += s * s * bpp;
      }
      return total;
    };
    const make = (label: string): GPUTexture => {
      const texture = this.device.createTexture({
        label,
        size: [SKY_RESOLUTION, SKY_RESOLUTION],
        mipLevelCount: SKY_MIP_COUNT,
        format: "rgba16float",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
      });
      this.accounting?.trackTexture(
        texture,
        mipChainBytes(SKY_RESOLUTION, SKY_MIP_COUNT, 8),
        "PhysicalSkyIblResources",
        "work-cache"
      );
      allocated.push(texture);
      return texture;
    };
    try {
      const source = make("PhysicalSkyIBL/source radiance");
      const sourceMipViews = Array.from({ length: SKY_MIP_COUNT }, (_, mip) =>
        source.createView({ baseMipLevel: mip, mipLevelCount: 1 })
      );
      const makeAtlas = (size: number, label: string): GPUTexture => {
        const extent = octahedralAtlasExtent(size);
        const texture = this.device.createTexture({
          label,
          size: [extent[0], extent[1]],
          format: "rgba16float",
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
        });
        this.accounting?.trackTexture(
          texture,
          extent[0] * extent[1] * 8,
          "PhysicalSkyIblResources",
          "work-cache"
        );
        allocated.push(texture);
        return texture;
      };
      const atlas = makeAtlas(SKY_RESOLUTION, "PhysicalSkyIBL/specular atlas");
      const diffuseAtlas = this.device.createTexture({
        label: "PhysicalSkyIBL/diffuse atlas",
        size: [34, 35],
        format: "rgba16float",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
      });
      this.accounting?.trackTexture(diffuseAtlas, 34 * 35 * 8, "PhysicalSkyIblResources", "work-cache");
      allocated.push(diffuseAtlas);
      const set: SkySet = {
        key,
        lutViews,
        lutSampler,
        source,
        sourceMipViews,
        radiance: source.createView(),
        specular: atlas.createView(),
        atlas,
        diffuseAtlas,
        diffuse: diffuseAtlas.createView(),
        temporary: [],
        uniforms: new Map(),
        bindGroups: new GpuBindGroupCache(32),
        destroyed: false
      };
      this.allocations.add(set);
      return set;
    } catch (error) {
      allocated.forEach((texture) => {
        this.accounting?.destroyedPhysical(texture);
        texture.destroy();
      });
      throw error;
    }
  }

  private destroySet(set: SkySet): void {
    if (set.destroyed) {
      return;
    }
    set.destroyed = true;
    this.allocations.delete(set);
    this.accounting?.destroyedPhysical(set.source);
    set.source.destroy();
    this.accounting?.destroyedPhysical(set.atlas);
    set.atlas.destroy();
    this.accounting?.destroyedPhysical(set.diffuseAtlas);
    set.diffuseAtlas.destroy();
    set.temporary.forEach((buffer) => {
      this.accounting?.destroyedPhysical(buffer);
      buffer.destroy();
    });
    set.temporary.length = 0;
    set.uniforms.forEach((buffer) => {
      this.accounting?.destroyedPhysical(buffer);
      buffer.destroy();
    });
    set.uniforms.clear();
    set.bindGroups.clear();
  }

  private recycleSet(set: SkySet): void {
    this.destroySet(set);
  }
}
