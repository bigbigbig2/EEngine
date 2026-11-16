import { beginNativeComputePass, recordNativeFact } from "../../devtools/NativeScopes.js";
import { cloudEntries, type CloudSelection, type CloudResources } from "./CloudResources.js";
import { physicalSkyRadianceWgsl } from "../../shaders/physical_sky_ibl.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import {
  octahedralAtlasExtent,
  octahedralAtlasPrefilterWgsl,
  octahedralAtlasDiffuseWgsl
} from "./OctahedralAtlas.js";
import type { AtmosphereLutName } from "./AtmosphereLutResources.js";
import {
  PHYSICAL_SKY_DFG_WGSL,
  PHYSICAL_SKY_MIP_WGSL,
  PHYSICAL_SKY_PREFILTER_WGSL,
  PHYSICAL_SKY_RADIANCE_WGSL
} from "../../shaders/physical_sky_ibl.js";
import type { PhysicalEnvironmentSnapshot } from "./PhysicalEnvironmentState.js";
import {
  ENVIRONMENT_PREFILTER_WGSL,
  ENVIRONMENT_DIFFUSE_SAMPLE_COUNT
} from "../../shaders/environment_prefilter.js";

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
  readonly radiance: GPUTextureView;
  readonly specular: GPUTextureView;
  readonly diffuse: GPUTextureView;
  readonly atlas: GPUTexture;
  readonly diffuseAtlas: GPUTexture;
  readonly temporary: GPUBuffer[];
  readonly uniforms: Map<string, GPUBuffer>;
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
type SkyScope = { active: SkySet | null; job: SkyJob | null; hard: string; time: number; cloudKey: string };
type SkyStep = {
  scope: object;
  state: SkyScope;
  job: SkyJob;
  created: boolean;
  complete: boolean;
  cancelled: SkyJob | null;
};

/** Device-local sky radiance, Filament GGX prefilter and DFG publication. */
export class PhysicalSkyIblResources {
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

  readonly sampler: GPUSampler;
  private readonly radiancePipeline: PreparedComputePipeline;
  private readonly cloudRadiancePipeline: PreparedComputePipeline;
  private readonly mipPipeline: PreparedComputePipeline;
  private readonly prefilterPipeline: PreparedComputePipeline;
  private readonly dfgPipeline: PreparedComputePipeline;
  private readonly diffusePipeline: PreparedComputePipeline;
  private readonly dfgTexture: GPUTexture;
  private readonly dfgView: GPUTextureView;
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
  private readonly selectedScopes = new Set<object>();
  private cloudOwner: CloudResources | null = null;
  private lastDone: Promise<unknown> = Promise.resolve();
  private _clearSkyUpdatesEnabled = true;
  get evidence() {
    return {
      scopes: this.scopes.size,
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
                (_, level) => Math.max(1, texture.width >> level) * Math.max(1, texture.height >> level) * 8
              ).reduce((total, value) => total + value, 0),
            0
          ),
        0
      ),
      pending: [...this.scopes.values()].filter((s) => s.job).length,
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
    return this.pending.length > 0;
  }

  constructor(private readonly device: GPUDevice) {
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
    this.cloudRadiancePipeline = pipeline(
      "PhysicalSkyIBL/cloud radiance",
      physicalSkyRadianceWgsl(true),
      "radiance"
    );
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
    let dfg = dfgByDevice.get(device);
    if (!dfg) {
      const texture = device.createTexture({
        label: "PhysicalSkyIBL/DFG",
        size: [DFG_RESOLUTION, DFG_RESOLUTION],
        format: "rgba16float",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
      });
      dfg = { texture, view: texture.createView(), users: 0, ready: false, recorded: new WeakSet() };
      dfgByDevice.set(device, dfg);
    }
    dfg.users++;
    this.dfg = dfg;
    this.dfgTexture = dfg.texture;
    this.dfgView = dfg.view;
  }

  get views(): Readonly<{
    radiance: GPUTextureView;
    specular: GPUTextureView;
    diffuse: GPUTextureView;
    dfg: GPUTextureView;
  }> {
    const selected = this.pending.at(-1) ?? this.active;
    if (selected === null) throw new Error("Physical sky IBL has no recorded generation");
    return Object.freeze({
      radiance: selected.radiance,
      specular: selected.specular,
      diffuse: selected.diffuse,
      dfg: this.dfgView
    });
  }
  get specularTexture(): GPUTexture {
    const selected = this.pending.at(-1) ?? this.active;
    if (!selected) throw new Error("Physical sky IBL has no recorded generation");
    return selected.atlas;
  }

  record(
    encoder: GPUCommandEncoder,
    luts: Readonly<Record<AtmosphereLutName, GPUTextureView>>,
    lutSampler: GPUSampler,
    snapshot: Omit<PhysicalEnvironmentSnapshot, "generation">,
    cameraPosition: readonly [number, number, number],
    clouds: CloudSelection | null = null,
    scope?: object,
    cloudOwner?: CloudResources,
    reset = false
  ): PhysicalSkyIblSelection {
    if (clouds && scope && cloudOwner)
      return this.recordCloud(
        encoder,
        luts,
        lutSampler,
        snapshot,
        cameraPosition,
        clouds,
        scope,
        cloudOwner,
        reset
      );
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
      return this.selection(this.active);
    }
    const probeData = new Float32Array([
      ...snapshot.sunDirectionWorld,
      snapshot.skyLuminanceScale,
      ...cameraPosition,
      snapshot.worldToUnit,
      0,
      0,
      0,
      0
    ]);
    // Match every bit of the actual producer uniform, including signed zero.
    // LUT resource identity also separates pending replacements and device epochs.
    const key = `${snapshot.lutGeneration}:${new Uint32Array(probeData.buffer).join(",")}:${clouds?.key ?? "clear"}`;
    const lutViews = [luts.transmittance, luts.scattering, luts.higherOrderScattering];
    const existing = [...this.pending, ...this.cached].find(
      (set) =>
        set.key === key &&
        set.lutSampler === lutSampler &&
        set.lutViews.every((view, index) => view === lutViews[index])
    );
    if (existing !== undefined) {
      // Immutable completed-or-queue-ordered output: no upload or dispatch.
      // Record alone does not change LRU order or the active publication.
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
    this.encodeSet(encoder, set, luts, lutSampler, snapshot, cameraPosition, clouds, -1);
    return this.selection(set);
  }

  private recordCloud(
    encoder: GPUCommandEncoder,
    luts: Readonly<Record<AtmosphereLutName, GPUTextureView>>,
    lutSampler: GPUSampler,
    snapshot: Omit<PhysicalEnvironmentSnapshot, "generation">,
    position: readonly [number, number, number],
    clouds: CloudSelection,
    scope: object,
    owner: CloudResources,
    reset: boolean
  ): PhysicalSkyIblSelection {
    if (this.steps.some((s) => s.scope === scope))
      throw new Error("Cloud IBL scope selected twice in one command");
    this.cloudOwner = owner;
    this.selectedScopes.add(scope);
    const hard = JSON.stringify([
      snapshot.lutGeneration,
      snapshot.source,
      snapshot.weather?.revision,
      snapshot.sunDirectionWorld,
      snapshot.sunIrradiance,
      snapshot.solarEnabled,
      snapshot.skyLuminanceScale,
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
      if (!this.scopes.has(scope) && this.scopes.size >= SKY_CACHE_CAPACITY)
        throw new RangeError("Cloud IBL exceeds four admitted View scopes");
      const set = this.createSet(
        clouds.key,
        [luts.transmittance, luts.scattering, luts.higherOrderScattering],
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
      if (!this.pending.includes(state.active!)) this.pending.push(state.active!);
      return this.selection(state.active!);
    }
    const urgent = !!state.active && snapshot.timeSeconds - job.time > 0.25;
    const complete = !state.active || job.stage === 5 || urgent;
    recordNativeFact(encoder, "weather.iblStage", urgent ? 6 : state.active ? job.stage : -1);
    recordNativeFact(encoder, "weather.iblAge", state.active ? snapshot.timeSeconds - state.time : 0);
    recordNativeFact(encoder, "weather.iblPublishPending", Number(complete));
    this.steps.push({ scope, state, job, created, complete, cancelled });
    if (urgent) {
      for (let stage = job.stage; stage <= 5; stage++)
        this.encodeSet(encoder, job.set, luts, lutSampler, job.snapshot, job.position, job.clouds, stage);
    } else {
      this.encodeSet(
        encoder,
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
    if (!this.pending.includes(selected)) this.pending.push(selected);
    return this.selection(selected);
  }

  private encodeSet(
    encoder: GPUCommandEncoder,
    set: SkySet,
    luts: Readonly<Record<AtmosphereLutName, GPUTextureView>>,
    lutSampler: GPUSampler,
    snapshot: Omit<PhysicalEnvironmentSnapshot, "generation">,
    cameraPosition: readonly [number, number, number],
    clouds: CloudSelection | null,
    stage: number
  ): void {
    const uniform = (
      label: string,
      data: Float32Array<ArrayBuffer> | Uint32Array<ArrayBuffer>
    ): GPUBuffer => {
      let buffer = set.uniforms.get(label);
      if (!buffer) {
        buffer = this.device.createBuffer({
          label,
          size: Math.max(16, data.byteLength),
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        });
        set.uniforms.set(label, buffer);
      }
      this.device.queue.writeBuffer(buffer, 0, data);
      return buffer;
    };
    const dispatch = (
      label: string,
      pipeline: PreparedComputePipeline,
      resources: readonly GPUBindingResource[],
      size: number
    ): void => {
      const group = this.device.createBindGroup({
        label,
        layout: pipeline.requirePrepared().getBindGroupLayout(0),
        entries: [
          ...resources.map((resource, binding) => ({ binding, resource })),
          ...(clouds && pipeline === this.cloudRadiancePipeline
            ? [
                { binding: 31, resource: clouds.totalTau },
                { binding: 34, resource: { buffer: clouds.fogBuffer } }
              ]
            : [])
        ]
      });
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
      pass.setPipeline(pipeline.requirePrepared());
      pass.setBindGroup(0, group);
      const tileRows = stage >= 0 && stage < 4 && pipeline === this.cloudRadiancePipeline ? 32 : size;
      pass.dispatchWorkgroups(Math.ceil(size / 8), Math.ceil(tileRows / 8));
      pass.end();
    };
    const probeData = new Float32Array([
      ...snapshot.sunDirectionWorld,
      snapshot.skyLuminanceScale,
      ...cameraPosition,
      snapshot.worldToUnit,
      0,
      0,
      0,
      0
    ]);
    const tile = new Uint32Array(probeData.buffer);
    tile[8] = stage >= 0 && stage < 4 ? stage * 32 : 0;
    tile[9] = stage >= 0 && stage < 4 ? (stage + 1) * 32 : 128;
    if (stage < 4) {
      const probe = uniform(`PhysicalSkyIBL/probe stage ${stage}`, probeData);
      dispatch(
        "PhysicalSkyIBL/sky radiance",
        clouds ? this.cloudRadiancePipeline : this.radiancePipeline,
        [
          { buffer: probe },
          luts.transmittance,
          luts.scattering,
          luts.higherOrderScattering,
          lutSampler,
          set.source.createView({ baseMipLevel: 0, mipLevelCount: 1 }),
          ...(clouds
            ? cloudEntries(clouds, 6)
                .filter(
                  (entry) =>
                    entry.binding !== 31 &&
                    entry.binding !== 34 &&
                    entry.binding !== 35 &&
                    entry.binding !== 36
                )
                .map((entry) => entry.resource)
            : [])
        ],
        SKY_RESOLUTION
      );
    }
    if (stage === -1 || stage === 4) {
      const diffuseParams = uniform(
        "PhysicalSkyIBL/diffuse parameters",
        new Uint32Array([0, ENVIRONMENT_DIFFUSE_SAMPLE_COUNT, SKY_RESOLUTION, 0])
      );
      dispatch(
        "PhysicalSkyIBL/diffuse convolution",
        this.diffusePipeline,
        [
          { buffer: diffuseParams },
          set.source.createView({ baseMipLevel: 0, mipLevelCount: 1 }),
          set.diffuse
        ],
        34
      );
      for (let mip = 1; mip < SKY_MIP_COUNT; mip++) {
        dispatch(
          `PhysicalSkyIBL/source mip ${mip}`,
          this.mipPipeline,
          [
            // Bind a disjoint source subresource. Sampling an all-mips view while
            // storing another mip of the same texture is an invalid WebGPU scope.
            set.source.createView({ baseMipLevel: mip - 1, mipLevelCount: 1 }),
            set.source.createView({ baseMipLevel: mip, mipLevelCount: 1 })
          ],
          SKY_RESOLUTION >> mip
        );
      }
    }
    if (stage === -1 || stage === 5) {
      let atlasOrigin = 0;
      for (let mip = 0; mip < SKY_MIP_COUNT; mip++) {
        // Inverse of Filament's perceptualRoughnessToLod quadratic mapping.
        const level = mip / (SKY_MIP_COUNT - 1);
        const roughness = 1 - Math.sqrt(1 - level);
        const params = new ArrayBuffer(16);
        const view = new DataView(params);
        view.setFloat32(0, roughness, true);
        view.setUint32(4, FILTER_SAMPLES, true);
        view.setUint32(8, SKY_RESOLUTION, true);
        view.setUint32(12, SKY_MIP_COUNT - 1, true);
        const buffer = uniform(`PhysicalSkyIBL/filter mip ${mip}`, new Uint32Array(params));
        dispatch(
          `PhysicalSkyIBL/filter mip ${mip}`,
          this.prefilterPipeline,
          [
            { buffer },
            set.source.createView(),
            set.specular,
            {
              buffer: uniform(
                `PhysicalSkyIBL/atlas mip ${mip}`,
                new Uint32Array([SKY_RESOLUTION >> mip, atlasOrigin, 0, 0])
              )
            }
          ],
          (SKY_RESOLUTION >> mip) + 2
        );
        atlasOrigin += (SKY_RESOLUTION >> mip) + 2;
      }
    }
    if (!this.dfg.ready && !this.dfg.recorded.has(encoder)) {
      dispatch("PhysicalSkyIBL/DFG", this.dfgPipeline, [this.dfgView], DFG_RESOLUTION);
      this.dfg.recorded.add(encoder);
    }
  }

  async prepareCloudPipelines(): Promise<void> {
    await this.cloudRadiancePipeline.prepare();
  }

  retireUnusedScopes(done: Promise<unknown>): void {
    this.lastDone = done;
    for (const [scope, state] of this.scopes) {
      if (this.selectedScopes.has(scope)) continue;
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
        if (!this.pending.includes(step.job.set)) this.pending.push(step.job.set);
      } else {
        step.job.stage++;
        step.state.job = step.job;
        const temporary = step.job.set.temporary.splice(0);
        void done.then(
          () => temporary.forEach((b) => b.destroy()),
          () => temporary.forEach((b) => b.destroy())
        );
      }
      this.scopes.set(step.scope, step.state);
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
        (set) => set !== selected && ![...this.scopes.values()].some((scope) => scope.active === set)
      );
      if (index < 0) {
        throw new Error("Physical sky batch capacity was not admitted");
      }
      evicted.push(...this.cached.splice(index, 1));
    }
    for (const set of evicted) {
      this.retired.add(set);
    }
    // This submission follows all earlier uses on the same queue. Its completion
    // covers the evicted probe even when another frame still sampled it.
    const temporary = borrowed.flatMap((set) => set.temporary.splice(0));
    const release = (): void => {
      for (const set of evicted) {
        this.retired.delete(set);
        this.recycleSet(set);
      }
      temporary.forEach((buffer) => buffer.destroy());
    };
    void done.then(release, release);
  }

  abort(): void {
    this.selectedScopes.clear();
    for (const step of this.steps.splice(0)) {
      const temporary = step.job.set.temporary.splice(0);
      temporary.forEach((b) => b.destroy());
      if (step.created) {
        this.cloudOwner!.releaseSelection(step.job.clouds, this.lastDone);
        this.destroySet(step.job.set);
      }
    }

    if (this.pending.length === 0) {
      throw new Error("Physical sky IBL has no pending generation");
    }
    for (const set of this.pending.splice(0)) {
      if (!this.cached.includes(set)) {
        this.destroySet(set);
      }
    }
  }

  abortIfPending(): void {
    if (this.pending.length > 0) this.abort();
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.abortIfPending();
    for (const scope of this.scopes.values())
      if (scope.job) {
        this.cloudOwner!.releaseSelection(scope.job.clouds, this.lastDone);
        const set = scope.job.set;
        void this.lastDone.then(
          () => this.destroySet(set),
          () => this.destroySet(set)
        );
      }
    this.scopes.clear();
    this.cached.forEach((set) => this.destroySet(set));
    this.retired.forEach((set) => this.destroySet(set));
    this.pool.splice(0).forEach((set) => this.destroySet(set));
    this.pending.length = 0;
    this.active = null;
    this.cached.length = 0;
    this.retired.clear();
    this.dfg.users--;
    if (this.dfg.users === 0) {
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
    const make = (label: string): GPUTexture => {
      const texture = this.device.createTexture({
        label,
        size: [SKY_RESOLUTION, SKY_RESOLUTION],
        mipLevelCount: SKY_MIP_COUNT,
        format: "rgba16float",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
      });
      allocated.push(texture);
      return texture;
    };
    try {
      const source = make("PhysicalSkyIBL/source radiance");
      const makeAtlas = (size: number, label: string): GPUTexture => {
        const extent = octahedralAtlasExtent(size);
        const texture = this.device.createTexture({
          label,
          size: [extent[0], extent[1]],
          format: "rgba16float",
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
        });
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
      allocated.push(diffuseAtlas);
      const set: SkySet = {
        key,
        lutViews,
        lutSampler,
        source,
        radiance: source.createView(),
        specular: atlas.createView(),
        atlas,
        diffuseAtlas,
        diffuse: diffuseAtlas.createView(),
        temporary: [],
        uniforms: new Map(),
        destroyed: false
      };
      this.allocations.add(set);
      return set;
    } catch (error) {
      allocated.forEach((texture) => texture.destroy());
      throw error;
    }
  }

  private destroySet(set: SkySet): void {
    if (set.destroyed) {
      return;
    }
    set.destroyed = true;
    this.allocations.delete(set);
    set.source.destroy();
    set.atlas.destroy();
    set.diffuseAtlas.destroy();
    set.temporary.forEach((buffer) => buffer.destroy());
    set.temporary.length = 0;
    set.uniforms.forEach((buffer) => buffer.destroy());
    set.uniforms.clear();
  }

  private recycleSet(set: SkySet): void {
    if (this.destroyed || set.destroyed || this.pool.length >= SKY_CACHE_CAPACITY) {
      this.destroySet(set);
      return;
    }
    set.temporary.splice(0).forEach((buffer) => buffer.destroy());
    this.pool.push(set);
  }
}
