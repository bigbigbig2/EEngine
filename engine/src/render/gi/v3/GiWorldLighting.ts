import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../../gpu/ResourceAccounting.js";
import type { GPULightCollection } from "../../../gpu/LightDatabase.js";
import { geometryQueryPipelines } from "../../../gpu/GeometryQueryPipelines.js";
import type { PhysicalEnvironmentView } from "../../environment/PhysicalEnvironmentRuntime.js";
import { cloudEntries, cloudLayoutEntries } from "../../environment/CloudResources.js";
import {
  GI_WORLD_LIGHTING_BINDINGS as B,
  GI_WORLD_LIGHTING_STAGES,
  giWorldLightingWgsl,
  type GiWorldLightingStage
} from "../../../shaders/gi_world_lighting.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import { beginNativeComputePass } from "../../../devtools/NativeScopes.js";
import type { GiSdfClipmap } from "./GiSdfClipmap.js";

/** Devtools scope ids of the world lighting pass (NativeScopeCatalog). */
export const GI_WORLD_LIGHTING_SCOPES: Readonly<Record<GiWorldLightingStage, number>> = Object.freeze({
  cache_resolve: 228
});

/** Captured lighting of the GI world. Live environment views are bound directly;
 * physical/cloud parameters are copied into owned uniforms. */
export interface GiWorldLightingCapture {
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
  return [lighting.environment, lighting.physical?.parameters, lighting.physical?.luts, lighting.physical?.clouds ?? null];
}

export function sameGiLightingCapture(a: GiWorldLightingCapture, b: GiWorldLightingCapture): boolean {
  const left = giLightingCaptureKey(a);
  const right = giLightingCaptureKey(b);
  return left.every((value, index) => value === right[index]);
}

export interface GiWorldLightingFrame {
  readonly serial: number;
  /** Lighting event response (W6 S6): the brick radiance cache follows faster. */
  readonly response?: boolean;
  /** Optional begin/end timestamps per pass: 2 query slots from `first`. */
  readonly timing?: { readonly querySet: GPUQuerySet; readonly first: number };
}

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
 * World lighting owner (P2-3). The world store is the composed clipmap (GiSdfClipmap);
 * the owner binds it once (group 1 of the screen passes), binds the captured
 * environment (group 2) and runs one fixed pass per frame: the brick radiance cache
 * resolve. World ray hits are lit by the screen passes from the previous frame.
 */
export class GiWorldLighting extends GiGpuOwner {
  readonly frame: GPUBuffer;
  private readonly capturedPhysical: GPUBuffer | undefined;
  private readonly capturedCloud: GPUBuffer | undefined;
  private readonly pipelines = new Map<GiWorldLightingStage, GPUComputePipeline>();
  private worldGroup!: GPUBindGroup;
  private workGroup!: GPUBindGroup;
  private lightingGroup!: GPUBindGroup;
  private worldLayout!: GPUBindGroupLayout;
  private lightingLayout!: GPUBindGroupLayout;
  private readonly frameWords = new Uint32Array(4);
  private readonly lease: { readonly valid: boolean; release(): void };

  private constructor(
    readonly world: GiSdfClipmap,
    readonly lighting: GiWorldLightingCapture,
    accounting?: ResourceAccounting
  ) {
    super(world.device, "GI V3/world lighting", 1024 * 1024, accounting);
    const lease = lighting.retain();
    this.lease = lease;
    this.releases.push(() => lease.release());
    try {
      if (!lease.valid) {
        throw new Error("GI world lighting capture lease is not valid");
      }
      this.frame = this.allocate("frame", 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      this.capturedPhysical =
        lighting.physical === undefined
          ? undefined
          : this.allocate("physical environment", 64, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      this.capturedCloud =
        lighting.physical?.clouds == null
          ? undefined
          : this.allocate("clouds", lighting.physical.clouds.parameters.size, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  static async create(input: {
    world: GiSdfClipmap;
    lighting: GiWorldLightingCapture;
    accounting?: ResourceAccounting;
  }): Promise<GiWorldLighting> {
    const { world, lighting } = input;
    if (
      !world.valid ||
      ![lighting.lightEpoch, lighting.environmentEpoch].every((value) => Number.isSafeInteger(value) && value >= 0) ||
      ![...lighting.sunDirection, ...lighting.sunIrradiance].every(Number.isFinite) ||
      Math.abs(Math.hypot(...lighting.sunDirection) - 1) > 1e-5 ||
      lighting.sunIrradiance.some((value) => value < 0)
    ) {
      throw new RangeError("GI world lighting requires a live world and finite lighting capture");
    }
    const owner = new GiWorldLighting(world, lighting, input.accounting);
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
    const worldEntries = [
      uniform(B.world.params),
      storage(B.world.field),
      storage(B.world.rows),
      storage(B.world.cache, true),
      storage(B.world.cacheAccumulate, true)
    ];
    const workEntries = [uniform(B.work.frame)];
    const lightingEntries: GPUBindGroupLayoutEntry[] = [
      { binding: B.lighting.environment, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
      ...(physical === undefined
        ? []
        : [
            uniform(B.lighting.atmosphere),
            {
              binding: B.lighting.transmittance,
              visibility: GPUShaderStage.COMPUTE,
              texture: { sampleType: "float" as const, viewDimension: "2d" as const }
            },
            {
              binding: B.lighting.scattering,
              visibility: GPUShaderStage.COMPUTE,
              texture: { sampleType: "float" as const, viewDimension: "3d" as const }
            },
            {
              binding: B.lighting.higherOrder,
              visibility: GPUShaderStage.COMPUTE,
              texture: { sampleType: "float" as const, viewDimension: "3d" as const }
            },
            { binding: B.lighting.atmosphereSampler, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" as const } }
          ]),
      ...(clouds ? cloudLayoutEntries(B.lighting.clouds, GPUShaderStage.COMPUTE) : [])
    ];
    const cache = geometryQueryPipelines(device);
    const layouts = [worldEntries, workEntries, lightingEntries].map((entries) =>
      cache.layouts.obtainBindGroupLayout({ entries: [...entries] })
    );
    const module = { label: "GI V3/world lighting", code: giWorldLightingWgsl() };
    for (const stage of GI_WORLD_LIGHTING_STAGES) {
      this.pipelines.set(
        stage,
        await cache.prepare({
          label: `GI V3/world lighting ${stage}`,
          layout: { bindGroupLayouts: [worldEntries, workEntries].map((entries) => ({ entries: [...entries] })) },
          compute: { module, entryPoint: stage }
        })
      );
    }
    this.worldLayout = layouts[0]!;
    this.worldGroup = device.createBindGroup({
      label: "GI V3/world store",
      layout: layouts[0]!,
      entries: [
        { binding: B.world.params, resource: { buffer: this.world.params } },
        { binding: B.world.field, resource: { buffer: this.world.field } },
        { binding: B.world.rows, resource: { buffer: this.world.rows } },
        { binding: B.world.cache, resource: { buffer: this.world.cache } },
        { binding: B.world.cacheAccumulate, resource: { buffer: this.world.cacheAccumulate } }
      ]
    });
    this.workGroup = device.createBindGroup({
      label: "GI V3/world lighting frame",
      layout: layouts[1]!,
      entries: [{ binding: B.work.frame, resource: { buffer: this.frame } }]
    });
    this.lightingLayout = layouts[2]!;
    this.lightingGroup = device.createBindGroup({
      label: "GI V3/world lighting capture",
      layout: layouts[2]!,
      entries: [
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
  }

  /** Per-frame scalars of a capture whose resources match this owner's (nothing to keep). */
  updateScalars(lighting: GiWorldLightingCapture): void {
    if (
      ![lighting.lightEpoch, lighting.environmentEpoch].every((value) => Number.isSafeInteger(value) && value >= 0) ||
      ![...lighting.sunDirection, ...lighting.sunIrradiance].every(Number.isFinite)
    ) {
      throw new RangeError("GI world lighting scalars must be finite");
    }
  }

  /** Screen probe consumers bind the same world store group (group 1 there)
   * and the same captured environment group (group 2) through these layouts. */
  get screenLayouts(): { readonly world: GPUBindGroupLayout; readonly capture: GPUBindGroupLayout } {
    return { world: this.worldLayout, capture: this.lightingLayout };
  }

  get worldBindGroup(): GPUBindGroup {
    return this.worldGroup;
  }

  get captureBindGroup(): GPUBindGroup {
    return this.lightingGroup;
  }

  /** Shader variant of the captured environment (physical sky, clouds). */
  get environmentVariant(): { readonly physical: boolean; readonly clouds: boolean } {
    return { physical: this.lighting.physical !== undefined, clouds: this.lighting.physical?.clouds != null };
  }

  /** One fixed pass. Encode after the clipmap composition of the same command;
   * screen consumers are encoded afterwards. */
  encode(command: GPUCommandContext, input: GiWorldLightingFrame): void {
    if (!this.valid || !this.world.valid || !this.lease.valid || command.closed) {
      throw new Error("GI world lighting is unavailable for this command");
    }
    this.world.observe(command);
    this.observe(command);
    const lighting = this.lighting;
    this.frameWords.set([input.response ? 1 : 0, input.serial >>> 0, 0, 0]);
    this.device.queue.writeBuffer(this.frame, 0, this.frameWords);
    if (this.capturedPhysical !== undefined) {
      command.copyBufferToBuffer(lighting.physical!.parameters, 0, this.capturedPhysical, 0, 64);
    }
    if (this.capturedCloud !== undefined) {
      command.copyBufferToBuffer(lighting.physical!.clouds!.parameters, 0, this.capturedCloud, 0, this.capturedCloud.size);
    }
    const counts: Record<GiWorldLightingStage, number> = {
      cache_resolve: Math.ceil(this.world.ringCount / 64)
    };
    GI_WORLD_LIGHTING_STAGES.forEach((stage, index) => {
      const timing = input.timing;
      const pass =
        timing === undefined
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
      pass.setBindGroup(0, this.worldGroup);
      pass.setBindGroup(1, this.workGroup);
      pass.dispatchWorkgroups(counts[stage]);
      pass.end();
    });
  }
}
