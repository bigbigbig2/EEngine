import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import {
  HILLAIRE_MULTI_SCATTERING_WGSL,
  HILLAIRE_SKY_IRRADIANCE_WGSL,
  HILLAIRE_SKY_VIEW_WGSL,
  HILLAIRE_TRANSMITTANCE_WGSL,
} from "../../shaders/atmosphere/hillaire_lut.js";
import {
  DEFAULT_ATMOSPHERE_OPTICAL_PROFILE,
  packPhysicalAtmosphereUniform,
  PHYSICAL_ATMOSPHERE_UNIFORM_BYTES,
  type PhysicalEnvironmentSnapshot,
} from "./PhysicalEnvironmentState.js";

export type AtmosphereLutName =
  | "transmittance"
  | "multiScattering"
  | "worldSkyView"
  | "irradiance";

export const ATMOSPHERE_LUT_SIZES = Object.freeze({
  transmittance: [256, 64, 1],
  multiScattering: [32, 32, 1],
  worldSkyView: [192, 108, 1],
  irradiance: [64, 16, 1],
} as const);

/** Total steady-state byte footprint of World-owned Hillaire LUTs (rgba16float = 8 B/texel). */
export const WORLD_ATMOSPHERE_LUT_BYTES =
  (256 * 64 + 32 * 32 + 192 * 108 + 64 * 16) * 8;

type LutSet = {
  readonly views: Readonly<Record<AtmosphereLutName, GPUTextureView>>;
  readonly sampler: GPUSampler;
  readonly textures: readonly GPUTexture[];
  readonly sourceTextures: Readonly<Record<AtmosphereLutName, GPUTexture>>;
  readonly skyViewUniform: GPUBuffer;
  transmittanceGroup?: GPUBindGroup;
  multiScatteringGroup?: GPUBindGroup;
  skyViewGroup?: GPUBindGroup;
  irradianceGroup?: GPUBindGroup;
  boundParameters?: GPUBuffer;
};

export interface AtmosphereLutRecordOptions {
  /** Replace the underlying texture set (retires prior set on fence). */
  readonly replace?: boolean;
  /** Recompute Transmittance + MultiScattering + SkyIrradiance (optical profile changed). */
  readonly rebuildOptical?: boolean;
  /** Recompute WorldSkyView + SkyIrradiance (sun/celestial direction or irradiance changed). */
  readonly rebuildSkyView?: boolean;
  /** Shared PhysicalEnvironmentParameters uniform buffer (208 B). */
  readonly parameters?: GPUBuffer;
  /** World SkyView reference altitude in km above planet bottom radius (default 0.05 km). */
  readonly referenceAltitudeKm?: number;
  /** Sun zenith cosine at reference point (default sunDirectionWorld.y). */
  readonly sunZenithCos?: number;
  /** Moon zenith cosine at reference point (default -sunZenithCos). */
  readonly moonZenithCos?: number;
  /** Planet bottom radius in km (default 6360.0). */
  readonly bottomRadiusKm?: number;
  /** Encoder-ordered uniform writer (falls back to device.queue.writeBuffer). */
  readonly writeBuffer?: (buffer: GPUBuffer, data: ArrayBuffer) => void;
}

const DEFAULT_SNAPSHOT: Omit<PhysicalEnvironmentSnapshot, "generation"> = Object.freeze({
  solarEnabled: true,
  source: "physical",
  timeSeconds: 0,
  lutGeneration: 1,
  opticalRevision: 0,
  celestialRevision: 0,
  windRevision: 0,
  optical: DEFAULT_ATMOSPHERE_OPTICAL_PROFILE,
  worldToUnit: 0.001,
  sunDirectionWorld: [0.39036003, 0.8922514, 0.22306285] as const,
  sunIrradiance: [1.474, 1.8504, 1.91198] as const,
  skyLuminanceScale: 1,
  skyIblScale: 1,
  lightingDiagnostic: "all",
  aerialPerspectiveEnabled: true,
  shadowLength: [0, 0] as const,
});

/**
 * World-owned Hillaire EGSR 2020 atmosphere LUT owner.
 * Owns Transmittance (256x64), MultiScattering (32x32), WorldSkyView (192x108),
 * and SkyIrradiance (64x16) in rgba16float (~306 KiB total) with active/pending/retired
 * generation replacement and fence-based reclamation. Never calls queue.submit().
 */
export class AtmosphereLutResources {
  private readonly transmittancePipeline: PreparedComputePipeline;
  private readonly multiScatteringPipeline: PreparedComputePipeline;
  private readonly skyViewPipeline: PreparedComputePipeline;
  private readonly irradiancePipeline: PreparedComputePipeline;
  private readonly defaultParameters: GPUBuffer;

  private active: LutSet;
  private pending: LutSet | null = null;
  private state: "empty" | "recorded" | "ready" | "destroyed" = "empty";
  private wasReady = false;
  private ticket = 0;
  private pendingTicket = 0;
  private retired: LutSet[] = [];

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    const limits = device.limits;
    if (
      limits.maxTextureDimension2D < 256 ||
      limits.maxStorageTexturesPerShaderStage < 1 ||
      limits.maxComputeInvocationsPerWorkgroup < 64 ||
      limits.maxComputeWorkgroupSizeZ < 64 ||
      limits.maxComputeWorkgroupStorageSize < 2048
    ) {
      throw new Error("Device limits do not support the Hillaire 2020 atmosphere LUT profile");
    }

    this.transmittancePipeline = new PreparedComputePipeline(device, {
      label: "Atmosphere/Transmittance",
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code: HILLAIRE_TRANSMITTANCE_WGSL }),
        entryPoint: "main",
      },
    });
    this.multiScatteringPipeline = new PreparedComputePipeline(device, {
      label: "Atmosphere/MultiScattering",
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code: HILLAIRE_MULTI_SCATTERING_WGSL }),
        entryPoint: "main",
      },
    });
    this.skyViewPipeline = new PreparedComputePipeline(device, {
      label: "Atmosphere/WorldSkyView",
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code: HILLAIRE_SKY_VIEW_WGSL }),
        entryPoint: "main",
      },
    });
    this.irradiancePipeline = new PreparedComputePipeline(device, {
      label: "Atmosphere/SkyIrradiance",
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code: HILLAIRE_SKY_IRRADIANCE_WGSL }),
        entryPoint: "main",
      },
    });

    this.defaultParameters = device.createBuffer({
      label: "Atmosphere/defaultParameters",
      size: PHYSICAL_ATMOSPHERE_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      mappedAtCreation: true,
    });
    this.accounting?.trackBuffer(this.defaultParameters, "AtmosphereLutResources", "resident");
    new Uint8Array(this.defaultParameters.getMappedRange()).set(
      new Uint8Array(packPhysicalAtmosphereUniform(DEFAULT_SNAPSHOT, 1))
    );
    this.defaultParameters.unmap();

    this.active = this.createSet();
  }

  async preparePipelines(): Promise<void> {
    await Promise.all([
      this.transmittancePipeline.prepare(),
      this.multiScatteringPipeline.prepare(),
      this.skyViewPipeline.prepare(),
      this.irradiancePipeline.prepare(),
    ]);
  }

  get ready(): boolean {
    return this.state === "ready";
  }

  get hasRetired(): boolean {
    return this.retired.length > 0;
  }

  get views(): Readonly<Record<AtmosphereLutName, GPUTextureView>> {
    return (this.pending ?? this.active).views;
  }

  /** Original transmittance texture for Final Pixel publication; ownership stays here. */
  get transmittanceTexture(): GPUTexture {
    return (this.pending ?? this.active).sourceTextures.transmittance;
  }

  get sampler(): GPUSampler {
    return (this.pending ?? this.active).sampler;
  }

  record(
    encoder: GPUCommandEncoder,
    replaceOrOptions: boolean | AtmosphereLutRecordOptions = false
  ): number | null {
    if (this.state === "destroyed") {
      throw new Error("Atmosphere LUT resources are destroyed");
    }
    if (this.pending !== null) {
      throw new Error("Atmosphere LUT replacement is already recorded");
    }

    const options: AtmosphereLutRecordOptions =
      typeof replaceOrOptions === "boolean"
        ? { replace: replaceOrOptions, rebuildOptical: replaceOrOptions, rebuildSkyView: replaceOrOptions }
        : replaceOrOptions;

    const initial = this.state !== "ready";
    this.wasReady = this.state === "ready";
    const replace = Boolean(options.replace) && !initial;
    const rebuildOptical = initial || replace || Boolean(options.rebuildOptical);
    const rebuildSkyView = initial || replace || rebuildOptical || Boolean(options.rebuildSkyView);

    if (!rebuildOptical && !rebuildSkyView) {
      return null;
    }

    const next = replace ? this.createSet() : this.active;
    const paramsBuffer = options.parameters ?? this.defaultParameters;

    if (next.boundParameters !== paramsBuffer) {
      next.transmittanceGroup = undefined;
      next.multiScatteringGroup = undefined;
      next.skyViewGroup = undefined;
      next.irradianceGroup = undefined;
      next.boundParameters = paramsBuffer;
    }

    const bottomRadiusKm = options.bottomRadiusKm ?? DEFAULT_ATMOSPHERE_OPTICAL_PROFILE.bottomRadiusKm;
    const referenceAltitudeKm = options.referenceAltitudeKm ?? 0.05;
    const sunZenithCos = options.sunZenithCos ?? DEFAULT_SNAPSHOT.sunDirectionWorld[1];
    const moonZenithCos = options.moonZenithCos ?? -sunZenithCos;
    const skyViewData = new Float32Array([
      bottomRadiusKm + Math.max(referenceAltitudeKm, 0.001),
      sunZenithCos,
      moonZenithCos,
      0,
    ]).buffer;

    if (options.writeBuffer) {
      options.writeBuffer(next.skyViewUniform, skyViewData);
    } else if (typeof this.device.queue?.writeBuffer === "function") {
      this.device.queue.writeBuffer(next.skyViewUniform, 0, skyViewData);
    }

    if (rebuildOptical) {
      const transPipe = this.transmittancePipeline.requirePrepared();
      next.transmittanceGroup ??= this.device.createBindGroup({
        layout: transPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: paramsBuffer } },
          { binding: 1, resource: next.views.transmittance },
        ],
      });
      const transPass = beginNativeComputePass(encoder, 135, { label: "Atmosphere/Transmittance" });
      transPass.setPipeline(transPipe);
      transPass.setBindGroup(0, next.transmittanceGroup);
      transPass.dispatchWorkgroups(32, 8, 1);
      transPass.end();

      const msPipe = this.multiScatteringPipeline.requirePrepared();
      next.multiScatteringGroup ??= this.device.createBindGroup({
        layout: msPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: paramsBuffer } },
          { binding: 1, resource: next.views.transmittance },
          { binding: 2, resource: next.sampler },
          { binding: 3, resource: next.views.multiScattering },
        ],
      });
      const msPass = beginNativeComputePass(encoder, 135, { label: "Atmosphere/MultiScattering" });
      msPass.setPipeline(msPipe);
      msPass.setBindGroup(0, next.multiScatteringGroup);
      msPass.dispatchWorkgroups(32, 32, 1);
      msPass.end();
    }

    if (rebuildSkyView) {
      const skyPipe = this.skyViewPipeline.requirePrepared();
      next.skyViewGroup ??= this.device.createBindGroup({
        layout: skyPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: paramsBuffer } },
          { binding: 1, resource: { buffer: next.skyViewUniform } },
          { binding: 2, resource: next.views.transmittance },
          { binding: 3, resource: next.views.multiScattering },
          { binding: 4, resource: next.sampler },
          { binding: 5, resource: next.views.worldSkyView },
        ],
      });
      const skyPass = beginNativeComputePass(encoder, 135, { label: "Atmosphere/WorldSkyView" });
      skyPass.setPipeline(skyPipe);
      skyPass.setBindGroup(0, next.skyViewGroup);
      skyPass.dispatchWorkgroups(24, 14, 1);
      skyPass.end();

      const irrPipe = this.irradiancePipeline.requirePrepared();
      next.irradianceGroup ??= this.device.createBindGroup({
        layout: irrPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: paramsBuffer } },
          { binding: 1, resource: next.views.transmittance },
          { binding: 2, resource: next.views.multiScattering },
          { binding: 3, resource: next.sampler },
          { binding: 4, resource: next.views.irradiance },
        ],
      });
      const irrPass = beginNativeComputePass(encoder, 135, { label: "Atmosphere/SkyIrradiance" });
      irrPass.setPipeline(irrPipe);
      irrPass.setBindGroup(0, next.irradianceGroup);
      irrPass.dispatchWorkgroups(8, 2, 1);
      irrPass.end();
    }

    this.pending = next;
    this.state = "recorded";
    this.pendingTicket = ++this.ticket;
    return this.pendingTicket;
  }

  commit(ticket: number): void {
    if (this.state !== "recorded" || this.pending === null || ticket !== this.pendingTicket) {
      throw new Error("Stale or unrecorded atmosphere LUT submission");
    }
    if (this.active !== this.pending) {
      for (const tex of this.active.textures) {
        this.accounting?.retirePhysical(tex);
      }
      this.accounting?.retirePhysical(this.active.skyViewUniform);
      this.retired.push(this.active);
    }
    this.active = this.pending;
    this.pending = null;
    this.state = "ready";
  }

  abort(ticket: number): void {
    if (this.state !== "recorded" || this.pending === null || ticket !== this.pendingTicket) {
      throw new Error("Stale or unrecorded atmosphere LUT submission");
    }
    const inPlace = this.pending === this.active;
    if (!inPlace) {
      this.destroySet(this.pending);
    }
    this.pending = null;
    this.state = this.wasReady ? "ready" : "empty";
  }

  retireCompleted(done: Promise<unknown>): void {
    const retired = this.retired.splice(0);
    void done.then(() => retired.forEach((set) => this.destroySet(set))).catch(() => undefined);
  }

  destroy(): void {
    if (this.state === "destroyed") {
      return;
    }
    if (this.pending && this.pending !== this.active) {
      this.destroySet(this.pending);
    }
    this.destroySet(this.active);
    this.retired.forEach((set) => this.destroySet(set));
    this.retired = [];
    this.pending = null;
    this.accounting?.destroyedPhysical(this.defaultParameters);
    this.defaultParameters.destroy();
    this.state = "destroyed";
  }

  private createSet(): LutSet {
    const views = {} as Record<AtmosphereLutName, GPUTextureView>;
    const textures: GPUTexture[] = [];
    const sourceTextures = {} as Record<AtmosphereLutName, GPUTexture>;
    for (const name of Object.keys(ATMOSPHERE_LUT_SIZES) as AtmosphereLutName[]) {
      const size = ATMOSPHERE_LUT_SIZES[name];
      const texture = this.device.createTexture({
        label: `Atmosphere/${name}`,
        size: [size[0], size[1], size[2]],
        dimension: "2d",
        format: "rgba16float",
        usage:
          GPUTextureUsage.STORAGE_BINDING |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_SRC,
      });
      this.accounting?.trackTexture(
        texture,
        size[0] * size[1] * size[2] * 8,
        "AtmosphereLutResources",
        "work-cache"
      );
      textures.push(texture);
      sourceTextures[name] = texture;
      views[name] = texture.createView({ dimension: "2d" });
    }
    const sampler = this.device.createSampler({
      label: "Atmosphere/LUT linear clamp",
      minFilter: "linear",
      magFilter: "linear",
      mipmapFilter: "nearest",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
      addressModeW: "clamp-to-edge",
    });
    const skyViewUniform = this.device.createBuffer({
      label: "Atmosphere/worldSkyViewUniform",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.accounting?.trackBuffer(skyViewUniform, "AtmosphereLutResources", "resident");
    return {
      views: Object.freeze(views),
      sampler,
      textures: Object.freeze(textures),
      sourceTextures: Object.freeze(sourceTextures),
      skyViewUniform,
    };
  }

  private destroySet(set: LutSet): void {
    for (const texture of set.textures) {
      this.accounting?.destroyedPhysical(texture);
      texture.destroy();
    }
    this.accounting?.destroyedPhysical(set.skyViewUniform);
    set.skyViewUniform.destroy();
  }
}
