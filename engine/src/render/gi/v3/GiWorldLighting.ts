import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import type { FrameGraph } from "../../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../../framegraph/ResourceHandle.js";
import type { ResourceAccounting } from "../../../gpu/ResourceAccounting.js";
import type { GPULightCollection } from "../../../gpu/LightDatabase.js";
import { geometryQueryPipelines } from "../../../gpu/GeometryQueryPipelines.js";
import { localLightPublication } from "../../lighting/LocalLightWorkGenerator.js";
import type { PhysicalEnvironmentView } from "../../environment/PhysicalEnvironmentRuntime.js";
import { cloudEntries, cloudLayoutEntries } from "../../environment/CloudResources.js";
import { VSM_PROJECTION_CONSTANT_BYTES } from "../../../gpu/GpuVsmProjectionAbi.js";
import {
  GI_WORLD_LIGHTING_BINDINGS as B,
  GI_WORLD_LIGHTING_STAGES,
  giWorldLightingWgsl,
  type GiWorldLightingStage
} from "../../../shaders/gi_world_lighting.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import { beginNativeComputePass } from "../../../devtools/NativeScopes.js";

/** Devtools scope ids of the four world lighting passes (NativeScopeCatalog). */
export const GI_WORLD_LIGHTING_SCOPES: Readonly<Record<GiWorldLightingStage, number>> = Object.freeze({
  schedule: 228,
  direct: 229,
  gather: 230,
  publish: 231
});
import type { GiVoxelWorld } from "./GiVoxelWorld.js";

/** Captured lighting for the world update. Live database and environment views
 * are bound directly; physical/cloud parameters are copied into owned uniforms. */
export interface GiWorldLightingCapture {
  /** Changing either epoch restarts every voxel's statistics at its next update. */
  readonly lightEpoch: number;
  readonly environmentEpoch: number;
  readonly lights: GPULightCollection;
  /** Immutable raw octahedral radiance, excluding any separately injected sun disc. */
  readonly environment: GPUTextureView;
  readonly sunDirection: readonly [number, number, number];
  readonly sunIrradiance: readonly [number, number, number];
  readonly physical?: PhysicalEnvironmentView;
  /** Keeps every external environment/LUT/weather resource alive through all use fences. */
  retain(): { readonly valid: boolean; release(): void };
}

/** Resource identities a lighting owner binds. Per-frame capture records (for
 * example a fresh PhysicalEnvironmentView object) with the same resources reuse
 * the owner; clouds are never captured by GI (copied parameters would churn). */
export function giLightingCaptureKey(lighting: GiWorldLightingCapture): readonly unknown[] {
  return [
    lighting.lights,
    lighting.environment,
    lighting.physical?.parameters,
    lighting.physical?.luts,
    lighting.physical?.clouds ?? null
  ];
}

export function sameGiLightingCapture(a: GiWorldLightingCapture, b: GiWorldLightingCapture): boolean {
  const left = giLightingCaptureKey(a);
  const right = giLightingCaptureKey(b);
  return left.every((value, index) => value === right[index]);
}

/** Directional VSM sampling product of the same frame (constants/descriptors/atlas).
 * Only resident pages are sampled; non-resident pages fall back to the coarse clip. */
export interface GiWorldShadowSource {
  readonly constants: GPUBufferBinding;
  readonly descriptors: GPUBufferBinding;
  readonly atlas: GPUTextureView;
}

export interface GiWorldLightingFrame {
  /** Monotonic submitted-frame serial (age and visibility bucket clock). */
  readonly serial: number;
  readonly shadow?: GiWorldShadowSource;
  /** Lighting event response (W6 S6): voxel blends use RESPONSE_ALPHA_FLOOR. */
  readonly response?: boolean;
  /** Optional begin/end timestamps per pass: 8 query slots from `first`. */
  readonly timing?: { readonly querySet: GPUQuerySet; readonly first: number };
}

export interface GiWorldLightingPolicy {
  readonly alphaFloor: number;
  /** Gather origin offset along the voxel normal, in voxels. */
  readonly originOffset: number;
  readonly maximumDistance: number;
}

/** Voxel blend floor while responding to a lighting event (halves the remaining error per update). */
const RESPONSE_ALPHA_FLOOR = 0.5;

const DEFAULT_POLICY: GiWorldLightingPolicy = Object.freeze({
  alphaFloor: 0.05,
  originOffset: 1.5,
  maximumDistance: 200
});

const storage = (binding: number, write = false): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  buffer: { type: write ? "storage" : "read-only-storage" }
});
const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  buffer: { type: "uniform" }
});

/**
 * World lighting update owner (scheme S §7.4). Exactly four compute passes per
 * frame (schedule/direct/gather/publish), each a fixed dispatch independent of
 * light, material and voxel counts. Strict Jacobi: direct and gather only read
 * the committed records; publish is the single writer of the scheduled subset.
 */
export class GiWorldLighting extends GiGpuOwner {
  readonly frame: GPUBuffer;
  readonly work: GPUBuffer;
  private readonly localLights: GPUBuffer;
  private readonly capturedPhysical: GPUBuffer | undefined;
  private readonly capturedCloud: GPUBuffer | undefined;
  private readonly emptyShadowConstants: GPUBuffer;
  private readonly emptyShadowDescriptors: GPUBuffer;
  private readonly emptyShadowAtlas: GPUTexture;
  private readonly pipelines = new Map<GiWorldLightingStage, GPUComputePipeline>();
  private worldGroup!: GPUBindGroup;
  private workGroup!: GPUBindGroup;
  private lightingGroup!: GPUBindGroup;
  private shadowGroups = new WeakMap<GPUBuffer, { descriptors: GPUBuffer; offset: number; atlas: GPUTextureView; group: GPUBindGroup }>();
  private emptyShadowGroup!: GPUBindGroup;
  private readonly frameWords = new Uint32Array(24);
  private localRevision = -1;
  private localCount = 0;
  private readonly lease: { readonly valid: boolean; release(): void };
  readonly policy: GiWorldLightingPolicy;

  private constructor(
    readonly world: GiVoxelWorld,
    readonly lighting: GiWorldLightingCapture,
    policy: GiWorldLightingPolicy,
    accounting?: ResourceAccounting
  ) {
    super(world.device, "GI V3/world lighting", world.capacity.workBytes + 16 * 1024 ** 2, accounting);
    this.policy = policy;
    const lease = lighting.retain();
    this.lease = lease;
    this.releases.push(() => lease.release());
    try {
      if (!lease.valid) {
        throw new Error("GI world lighting capture lease is not valid");
      }
      this.frame = this.allocate("frame", 96, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      this.work = this.allocate("work", world.capacity.workBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
      const maximumLocal = lighting.lights.pointLights.count + lighting.lights.spotLights.count;
      this.localLights = this.allocate("local light ids", Math.max(16, (maximumLocal + 64) * 4),
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
      this.capturedPhysical = lighting.physical === undefined
        ? undefined
        : this.allocate("physical environment", 64, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      this.capturedCloud = lighting.physical?.clouds == null
        ? undefined
        : this.allocate("clouds", lighting.physical.clouds.parameters.size,
          GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      this.emptyShadowConstants = this.allocate("empty VSM constants", Math.max(1024, VSM_PROJECTION_CONSTANT_BYTES),
        GPUBufferUsage.UNIFORM);
      this.emptyShadowDescriptors = this.allocate("empty VSM descriptors", 16, GPUBufferUsage.STORAGE);
      this.emptyShadowAtlas = world.device.createTexture({
        label: "GI V3/world lighting empty VSM atlas",
        size: [1, 1],
        format: "depth32float",
        usage: GPUTextureUsage.TEXTURE_BINDING
      });
      const atlas = this.emptyShadowAtlas;
      this.releases.push(() => atlas.destroy());
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  static async create(input: {
    world: GiVoxelWorld;
    lighting: GiWorldLightingCapture;
    policy?: Partial<GiWorldLightingPolicy>;
    accounting?: ResourceAccounting;
  }): Promise<GiWorldLighting> {
    const { world, lighting } = input;
    const policy = Object.freeze({ ...DEFAULT_POLICY, ...input.policy });
    if (
      !world.valid ||
      ![lighting.lightEpoch, lighting.environmentEpoch].every((value) => Number.isSafeInteger(value) && value >= 0) ||
      ![...lighting.sunDirection, ...lighting.sunIrradiance].every(Number.isFinite) ||
      Math.abs(Math.hypot(...lighting.sunDirection) - 1) > 1e-5 ||
      lighting.sunIrradiance.some((value) => value < 0) ||
      !(policy.alphaFloor > 0 && policy.alphaFloor <= 1) ||
      !(policy.originOffset >= 0) ||
      !(policy.maximumDistance > 0)
    ) {
      throw new RangeError("GI world lighting requires a live world and finite lighting capture");
    }
    const owner = new GiWorldLighting(world, lighting, policy, input.accounting);
    try {
      await owner.prepare();
      if (!owner.valid) {
        throw new Error("GI world lighting device lost during preparation");
      }
      return owner;
    } catch (error) {
      await owner.retire();
      throw error;
    }
  }

  private async prepare(): Promise<void> {
    const device = this.device;
    const physical = this.lighting.physical;
    const clouds = physical?.clouds != null;
    const worldEntries = [uniform(B.world.params), storage(B.world.bricks), storage(B.world.voxels, true),
      storage(B.world.control, true), storage(B.world.cache, true), storage(B.world.cacheAccumulate, true)];
    const workEntries = [uniform(B.work.frame), storage(B.work.items, true)];
    const lightingEntries: GPUBindGroupLayoutEntry[] = [
      storage(B.lighting.lights),
      storage(B.lighting.localLights),
      { binding: B.lighting.environment, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
      ...(physical === undefined
        ? []
        : [
            uniform(B.lighting.atmosphere),
            { binding: B.lighting.transmittance, visibility: GPUShaderStage.COMPUTE,
              texture: { sampleType: "float" as const, viewDimension: "2d" as const } },
            { binding: B.lighting.scattering, visibility: GPUShaderStage.COMPUTE,
              texture: { sampleType: "float" as const, viewDimension: "3d" as const } },
            { binding: B.lighting.higherOrder, visibility: GPUShaderStage.COMPUTE,
              texture: { sampleType: "float" as const, viewDimension: "3d" as const } },
            { binding: B.lighting.atmosphereSampler, visibility: GPUShaderStage.COMPUTE,
              sampler: { type: "filtering" as const } }
          ]),
      ...(clouds ? cloudLayoutEntries(B.lighting.clouds, GPUShaderStage.COMPUTE) : [])
    ];
    const shadowEntries: GPUBindGroupLayoutEntry[] = [
      uniform(B.shadow.constants),
      storage(B.shadow.descriptors),
      { binding: B.shadow.atlas, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } }
    ];
    const groups = [worldEntries, workEntries, lightingEntries, shadowEntries];
    const cache = geometryQueryPipelines(device);
    const layouts = groups.map((entries) => cache.layouts.obtainBindGroupLayout({ entries: [...entries] }));
    const module = { label: "GI V3/world lighting", code: giWorldLightingWgsl(physical !== undefined, clouds) };
    for (const stage of GI_WORLD_LIGHTING_STAGES) {
      this.pipelines.set(
        stage,
        await cache.prepare({
          label: `GI V3/world lighting ${stage}`,
          layout: { bindGroupLayouts: groups.map((entries) => ({ entries: [...entries] })) },
          compute: { module, entryPoint: stage }
        })
      );
    }
    this.worldLayout = layouts[0]!;
    this.worldGroup = device.createBindGroup({
      label: "GI V3/world lighting store",
      layout: layouts[0]!,
      entries: [
        { binding: B.world.params, resource: { buffer: this.world.params } },
        { binding: B.world.bricks, resource: { buffer: this.world.bricks } },
        { binding: B.world.voxels, resource: { buffer: this.world.voxels } },
        { binding: B.world.control, resource: { buffer: this.world.control } },
        { binding: B.world.cache, resource: { buffer: this.world.cache } },
        { binding: B.world.cacheAccumulate, resource: { buffer: this.world.cacheAccumulate } }
      ]
    });
    this.workGroup = device.createBindGroup({
      label: "GI V3/world lighting work",
      layout: layouts[1]!,
      entries: [
        { binding: B.work.frame, resource: { buffer: this.frame } },
        { binding: B.work.items, resource: { buffer: this.work } }
      ]
    });
    this.lightingLayout = layouts[2]!;
    this.createLightingGroup = () => device.createBindGroup({
      label: "GI V3/world lighting capture",
      layout: layouts[2]!,
      entries: [
        { binding: B.lighting.lights, resource: { buffer: this.lighting.lights.buffer_data } },
        { binding: B.lighting.localLights, resource: { buffer: this.localLights } },
        { binding: B.lighting.environment, resource: this.lighting.environment },
        ...(physical === undefined
          ? []
          : [
              { binding: B.lighting.atmosphere, resource: { buffer: this.capturedPhysical! } },
              { binding: B.lighting.transmittance, resource: physical.luts.views.transmittance },
              { binding: B.lighting.scattering, resource: physical.luts.views.scattering },
              { binding: B.lighting.higherOrder, resource: physical.luts.views.higherOrderScattering },
              { binding: B.lighting.atmosphereSampler, resource: physical.luts.sampler }
            ]),
        ...(clouds ? cloudEntries({ ...physical!.clouds!, parameters: this.capturedCloud! }, B.lighting.clouds) : [])
      ]
    });
    this.lightingGroup = this.createLightingGroup();
    this.boundLights = this.lighting.lights.buffer_data;
    this.shadowLayout = layouts[3]!;
    this.emptyShadowGroup = device.createBindGroup({
      label: "GI V3/world lighting no VSM",
      layout: this.shadowLayout,
      entries: [
        { binding: B.shadow.constants, resource: { buffer: this.emptyShadowConstants } },
        { binding: B.shadow.descriptors, resource: { buffer: this.emptyShadowDescriptors } },
        { binding: B.shadow.atlas, resource: this.emptyShadowAtlas.createView() }
      ]
    });
  }

  private scalars: {
    lightEpoch: number;
    environmentEpoch: number;
    sunDirection: readonly [number, number, number];
    sunIrradiance: readonly [number, number, number];
  } | null = null;

  /** Per-frame scalars of a capture whose resources match this owner's. */
  updateScalars(lighting: GiWorldLightingCapture): void {
    if (
      ![lighting.lightEpoch, lighting.environmentEpoch].every((value) => Number.isSafeInteger(value) && value >= 0) ||
      ![...lighting.sunDirection, ...lighting.sunIrradiance].every(Number.isFinite) ||
      Math.abs(Math.hypot(...lighting.sunDirection) - 1) > 1e-5 ||
      lighting.sunIrradiance.some((value) => value < 0)
    ) {
      throw new RangeError("GI world lighting scalars must be finite");
    }
    this.scalars = {
      lightEpoch: lighting.lightEpoch,
      environmentEpoch: lighting.environmentEpoch,
      sunDirection: [...lighting.sunDirection] as [number, number, number],
      sunIrradiance: [...lighting.sunIrradiance] as [number, number, number]
    };
  }

  private shadowLayout!: GPUBindGroupLayout;
  private lightingLayout!: GPUBindGroupLayout;
  private worldLayout!: GPUBindGroupLayout;

  /** Screen probe consumers bind the same world store group (group 1 there)
   * and the same captured environment group (group 2) through these layouts. */
  get screenLayouts(): { readonly world: GPUBindGroupLayout; readonly capture: GPUBindGroupLayout } {
    return { world: this.worldLayout, capture: this.lightingLayout };
  }

  get worldBindGroup(): GPUBindGroup {
    return this.worldGroup;
  }

  /** Current capture group; the light database may have reallocated its storage. */
  get captureBindGroup(): GPUBindGroup {
    if (this.boundLights !== this.lighting.lights.buffer_data) {
      this.lightingGroup = this.createLightingGroup();
      this.boundLights = this.lighting.lights.buffer_data;
    }
    return this.lightingGroup;
  }

  /** Shader variant of the captured environment (physical sky, clouds). */
  get environmentVariant(): { readonly physical: boolean; readonly clouds: boolean } {
    return { physical: this.lighting.physical !== undefined, clouds: this.lighting.physical?.clouds != null };
  }
  private createLightingGroup!: () => GPUBindGroup;
  private boundLights: GPUBuffer | null = null;

  private shadowGroup(shadow: GiWorldShadowSource | undefined): GPUBindGroup {
    if (shadow === undefined) {
      return this.emptyShadowGroup;
    }
    // Keyed by resource identity: a frame passes fresh binding records.
    const cached = this.shadowGroups.get(shadow.constants.buffer);
    if (
      cached !== undefined &&
      cached.descriptors === shadow.descriptors.buffer &&
      cached.offset === (shadow.descriptors.offset ?? 0) &&
      cached.atlas === shadow.atlas
    ) {
      return cached.group;
    }
    const group = this.device.createBindGroup({
      label: "GI V3/world lighting VSM",
      layout: this.shadowLayout,
      entries: [
        { binding: B.shadow.constants, resource: shadow.constants },
        { binding: B.shadow.descriptors, resource: shadow.descriptors },
        { binding: B.shadow.atlas, resource: shadow.atlas }
      ]
    });
    this.shadowGroups.set(shadow.constants.buffer, {
      descriptors: shadow.descriptors.buffer,
      offset: shadow.descriptors.offset ?? 0,
      atlas: shadow.atlas,
      group
    });
    return group;
  }

  private refreshLocalLights(): void {
    const lights = this.lighting.lights;
    if (lights.publicationRevision === this.localRevision) {
      return;
    }
    const publication = localLightPublication(lights);
    if (publication.ids.byteLength > this.localLights.size) {
      throw new RangeError("GI world local light list exceeds its admitted capture; recreate the lighting owner");
    }
    if (publication.ids.length > 0) {
      this.device.queue.writeBuffer(this.localLights, 0, new Uint32Array(publication.ids));
    }
    this.localCount = publication.ids.length;
    this.localRevision = lights.publicationRevision;
  }

  /** Four fixed passes. Encode after the world's build/bind in the same command;
   * screen consumers of the trace product are encoded afterwards. */
  encode(command: GPUCommandContext, input: GiWorldLightingFrame): void {
    if (!this.valid || !this.world.valid || !this.lease.valid || command.closed) {
      throw new Error("GI world lighting is unavailable for this command");
    }
    this.world.observe(command);
    this.observe(command);
    this.refreshLocalLights();
    // The light database may reallocate its storage when it grows.
    if (this.boundLights !== this.lighting.lights.buffer_data) {
      this.lightingGroup = this.createLightingGroup();
      this.boundLights = this.lighting.lights.buffer_data;
    }
    this.world.publishFrame(input.serial);
    const settings = this.world.settings;
    const profile = this.world.capacity.profile;
    const lighting = this.lighting;
    const scalars = this.scalars ?? lighting;
    const words = this.frameWords;
    const floats = new Float32Array(words.buffer);
    const epoch = (scalars.lightEpoch * 31 + scalars.environmentEpoch) & 0xffff;
    const sunEnabled = lighting.physical !== undefined || scalars.sunIrradiance.some((value) => value > 0);
    words.set([profile.updatesPerFrame, profile.gatherRays, input.serial >>> 0, epoch], 0);
    words.set([lighting.lights.directionalLights.count > 0 ? 1 : 0, this.localCount, profile.localLightsPerVoxel,
      sunEnabled ? 1 : 0], 4);
    // shadow.y (W8): lighting event response; direct-light increases are immediate then.
    words.set([input.shadow === undefined ? 0 : 1, input.response ? 1 : 0, 0, 0], 8);
    const alphaFloor = input.response ? Math.max(this.policy.alphaFloor, RESPONSE_ALPHA_FLOOR) : this.policy.alphaFloor;
    floats.set([alphaFloor, settings.refreshFrames, this.policy.originOffset, this.policy.maximumDistance], 12);
    floats.set([...scalars.sunDirection, 0], 16);
    floats.set([...scalars.sunIrradiance, 0], 20);
    this.device.queue.writeBuffer(this.frame, 0, words);
    if (this.capturedPhysical !== undefined) {
      command.copyBufferToBuffer(lighting.physical!.parameters, 0, this.capturedPhysical, 0, 64);
    }
    if (this.capturedCloud !== undefined) {
      command.copyBufferToBuffer(lighting.physical!.clouds!.parameters, 0, this.capturedCloud, 0,
        this.capturedCloud.size);
    }
    const groups = [this.worldGroup, this.workGroup, this.lightingGroup, this.shadowGroup(input.shadow)];
    const counts: Record<GiWorldLightingStage, number> = {
      // schedule also resolves the brick radiance cache (one lane per ring row).
      schedule: Math.ceil(Math.max(profile.updatesPerFrame, this.world.capacity.ringCount) / 64),
      direct: Math.ceil(profile.updatesPerFrame / 64),
      gather: Math.ceil((profile.updatesPerFrame * profile.gatherRays) / 64),
      publish: Math.ceil(profile.updatesPerFrame / 64)
    };
    GI_WORLD_LIGHTING_STAGES.forEach((stage, index) => {
      const timing = input.timing;
      const pass = timing === undefined
        ? beginNativeComputePass(command, GI_WORLD_LIGHTING_SCOPES[stage], { label: `GI V3/world lighting ${stage}` })
        : command.gpu_encoder.beginComputePass({
              label: `GI V3/world lighting ${stage}`,
              timestampWrites: {
                querySet: timing.querySet,
                beginningOfPassWriteIndex: timing.first + index * 2,
                endOfPassWriteIndex: timing.first + index * 2 + 1
              }
            });
      pass.setPipeline(this.pipelines.get(stage)!);
      for (let group = 0; group < groups.length; group++) {
        pass.setBindGroup(group, groups[group]!);
      }
      pass.dispatchWorkgroups(counts[stage]);
      pass.end();
    });
  }

  /**
   * FrameGraph product for W4b screen consumers (readers of the committed world
   * after this frame's update). The world store remains owned by GiWorld; the
   * imported resources only order the reader after the four update passes.
   */
  addToGraph(
    graph: FrameGraph,
    command: GPUCommandContext,
    input: GiWorldLightingFrame,
    dependencies: readonly ResourceId[] = []
  ): GiWorldTraceProduct {
    const pass = graph.add("GI V3/world lighting update", {}, () => {
      this.encode(command, input);
    });
    for (const resource of dependencies) {
      pass.read(resource);
    }
    const imported = (name: string, resource: GPUBuffer) =>
      graph.import_resource(`GI V3/${name}`, { kind: "imported", domain: "internal-full" }, resource);
    const params = pass.write(imported("world parameters", this.world.params));
    const bricks = pass.write(imported("world bricks", this.world.bricks));
    const voxels = pass.write(imported("world voxels", this.world.voxels));
    const control = pass.write(imported("world control", this.world.control));
    const cache = pass.write(imported("world radiance cache", this.world.cache));
    const cacheAccumulate = pass.write(imported("world radiance cache accumulator", this.world.cacheAccumulate));
    pass.make_side_effect();
    return Object.freeze({ params, bricks, voxels, control, cache, cacheAccumulate, profile: this.world.capacity.profile.faces });
  }
}

/** Resource handles a screen-probe pass reads (bricks/voxels/params/cache) and, for
 * the one-frame-late visibility bucket and the cache samples, writes (control, cache
 * accumulator). Bind with giWorldBindingsWgsl. */
export interface GiWorldTraceProduct {
  readonly params: ResourceId;
  readonly bricks: ResourceId;
  readonly voxels: ResourceId;
  readonly control: ResourceId;
  readonly cache: ResourceId;
  readonly cacheAccumulate: ResourceId;
  readonly profile: 3 | 6;
}
