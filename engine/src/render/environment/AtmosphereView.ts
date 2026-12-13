import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import {
  HILLAIRE_AERIAL_PERSPECTIVE_WGSL,
  HILLAIRE_SKY_VIEW_WGSL,
} from "../../shaders/atmosphere/hillaire_lut.js";
import type { AtmosphereLutResources } from "./AtmosphereLutResources.js";
import {
  resolveAtmosphereCelestialState,
  resolveAtmosphereOpticalProfile,
  type PhysicalEnvironmentSnapshot,
} from "./PhysicalEnvironmentState.js";

export const VIEW_ATMOSPHERE_LUT_SIZES = Object.freeze({
  skyView: [192, 108, 1],
  aerialPerspective: [32, 32, 32],
} as const);

/** Total byte footprint per View for SkyView (192x108) + AerialPerspective (32x32x32) in rgba16float (~418 KiB). */
export const VIEW_ATMOSPHERE_LUT_BYTES = (192 * 108 + 32 * 32 * 32) * 8;

export interface AtmosphereViewEncodeInput {
  readonly parameters: GPUBuffer;
  readonly luts: AtmosphereLutResources;
  readonly snapshot: Omit<PhysicalEnvironmentSnapshot, "generation">;
  readonly cameraPosition: readonly [number, number, number];
  readonly inverseViewProjection: ArrayLike<number>;
  readonly environmentGeneration: number;
  readonly skipAerial?: boolean;
}

/**
 * View-owned per-View Hillaire atmosphere products:
 * - SkyView LUT (192x108 rgba16float, 2D): updated when environment generation or camera altitude changes.
 * - AerialPerspective LUT (32x32x32 rgba16float, 3D): updated per View frustum for opaque aerial perspective.
 *
 * Strictly isolated per View so multi-View rendering with distinct camera altitudes and frustums never cross-talks.
 */
export class AtmosphereView {
  private readonly skyViewPipeline: PreparedComputePipeline;
  private readonly aerialPipeline: PreparedComputePipeline;
  private readonly skyViewTexture: GPUTexture;
  private readonly aerialTexture: GPUTexture;
  readonly skyView: GPUTextureView;
  readonly aerialPerspective: GPUTextureView;

  private readonly skyViewUniform: GPUBuffer;
  private readonly aerialUniform: GPUBuffer;
  private skyViewGroup: GPUBindGroup | null = null;
  private aerialGroup: GPUBindGroup | null = null;
  private boundKey: {
    params: GPUBuffer;
    trans: GPUTextureView;
    ms: GPUTextureView;
    sampler: GPUSampler;
  } | null = null;

  private committedSkyKey: string | null = null;
  private stagedSkyKey: string | null = null;
  private committedAerialGen: number | null = null;
  private committedAerialData: Float32Array | null = null;
  private stagedAerialGen: number | null = null;
  private stagedAerialData: Float32Array | null = null;
  private readonly aerialScratch = new Float32Array(20);
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    this.skyViewPipeline = new PreparedComputePipeline(device, {
      label: "AtmosphereView/SkyView",
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code: HILLAIRE_SKY_VIEW_WGSL }),
        entryPoint: "main",
      },
    });
    this.aerialPipeline = new PreparedComputePipeline(device, {
      label: "AtmosphereView/AerialPerspective",
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code: HILLAIRE_AERIAL_PERSPECTIVE_WGSL }),
        entryPoint: "main",
      },
    });

    this.skyViewTexture = device.createTexture({
      label: "AtmosphereView/skyView",
      size: [192, 108, 1],
      dimension: "2d",
      format: "rgba16float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    this.accounting?.trackTexture(this.skyViewTexture, 192 * 108 * 8, "AtmosphereView", "work-cache");
    this.aerialTexture = device.createTexture({
      label: "AtmosphereView/aerialPerspective",
      size: [32, 32, 32],
      dimension: "3d",
      format: "rgba16float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    this.accounting?.trackTexture(this.aerialTexture, 32 * 32 * 32 * 8, "AtmosphereView", "work-cache");

    this.skyView = this.skyViewTexture.createView({ dimension: "2d" });
    this.aerialPerspective = this.aerialTexture.createView({ dimension: "3d" });

    this.skyViewUniform = device.createBuffer({
      label: "AtmosphereView/skyViewUniform",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.accounting?.trackBuffer(this.skyViewUniform, "AtmosphereView", "resident");
    this.aerialUniform = device.createBuffer({
      label: "AtmosphereView/aerialUniform",
      size: 80,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.accounting?.trackBuffer(this.aerialUniform, "AtmosphereView", "resident");
  }

  async preparePipelines(): Promise<void> {
    await Promise.all([this.skyViewPipeline.prepare(), this.aerialPipeline.prepare()]);
  }

  encode(command: GPUCommandContext, input: AtmosphereViewEncodeInput): void {
    if (this.destroyed) {
      throw new Error("AtmosphereView is destroyed");
    }
    const views = input.luts.views;
    const sampler = input.luts.sampler;
    if (
      this.boundKey === null ||
      this.boundKey.params !== input.parameters ||
      this.boundKey.trans !== views.transmittance ||
      this.boundKey.ms !== views.multiScattering ||
      this.boundKey.sampler !== sampler
    ) {
      this.skyViewGroup = null;
      this.aerialGroup = null;
      this.committedSkyKey = null;
      this.committedAerialGen = null;
      this.committedAerialData = null;
      this.boundKey = {
        params: input.parameters,
        trans: views.transmittance,
        ms: views.multiScattering,
        sampler,
      };
    }

    const optical = resolveAtmosphereOpticalProfile(input.snapshot);
    const celestial = resolveAtmosphereCelestialState(input.snapshot);
    const scale = input.snapshot.worldToUnit;
    const px = input.cameraPosition[0] * scale;
    const py = input.cameraPosition[1] * scale + optical.bottomRadiusKm;
    const pz = input.cameraPosition[2] * scale;
    const planetHeightKm = Math.max(Math.hypot(px, py, pz), optical.bottomRadiusKm + 0.0005);
    const invLen = 1 / Math.max(Math.hypot(px, py, pz), 1e-6);
    const sunDir = input.snapshot.sunDirectionWorld;
    const sunZenithCos = (px * sunDir[0] + py * sunDir[1] + pz * sunDir[2]) * invLen;
    const moonDir = celestial.moonDirectionWorld;
    const moonZenithCos = (px * moonDir[0] + py * moonDir[1] + pz * moonDir[2]) * invLen;

    // Quantize height to 10 m steps to avoid re-dispatching SkyView on sub-meter camera jitter.
    const heightBucket = Math.round((planetHeightKm - optical.bottomRadiusKm) * 100);
    const skyKey = `${input.environmentGeneration}:${heightBucket}:${Math.round(sunZenithCos * 1e4)}:${Math.round(moonZenithCos * 1e4)}`;

    if (this.committedSkyKey !== skyKey) {
      const skyData = new Float32Array([planetHeightKm, sunZenithCos, moonZenithCos, 0]).buffer;
      command.writeBuffer(this.skyViewUniform, 0, skyData, 0, 16);

      const skyPipe = this.skyViewPipeline.requirePrepared();
      this.skyViewGroup ??= this.device.createBindGroup({
        layout: skyPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: input.parameters } },
          { binding: 1, resource: { buffer: this.skyViewUniform } },
          { binding: 2, resource: views.transmittance },
          { binding: 3, resource: views.multiScattering },
          { binding: 4, resource: sampler },
          { binding: 5, resource: this.skyView },
        ],
      });
      const pass = beginNativeComputePass(command, 135, { label: "AtmosphereView/SkyView" });
      pass.setPipeline(skyPipe);
      pass.setBindGroup(0, this.skyViewGroup);
      pass.dispatchWorkgroups(24, 14, 1);
      pass.end();
      this.stagedSkyKey = skyKey;
    }

    if (!input.skipAerial && input.snapshot.source === "physical" && input.snapshot.aerialPerspectiveEnabled) {
      const aerialData = this.aerialScratch;
      for (let i = 0; i < 16; i++) {
        aerialData[i] = input.inverseViewProjection[i] ?? 0;
      }
      aerialData[16] = input.cameraPosition[0];
      aerialData[17] = input.cameraPosition[1];
      aerialData[18] = input.cameraPosition[2];
      aerialData[19] = 1.0;

      let aerialDirty = this.committedAerialGen !== input.environmentGeneration || this.committedAerialData === null;
      if (!aerialDirty) {
        const prev = this.committedAerialData!;
        // Tolerate sub-pixel TAA/FSR3 Halton camera jitter (32x32x32 LUT covers 32 km, so <0.1% invVP jitter is invisible).
        for (let i = 0; i < 16; i++) {
          if (Math.abs(prev[i]! - aerialData[i]!) > 2e-3 * Math.max(1, Math.abs(prev[i]!))) {
            aerialDirty = true;
            break;
          }
        }
        if (!aerialDirty) {
          for (let i = 16; i < 20; i++) {
            if (Math.abs(prev[i]! - aerialData[i]!) > 1e-3) {
              aerialDirty = true;
              break;
            }
          }
        }
      }

      if (aerialDirty) {
        const stagedCopy = new Float32Array(aerialData);
        command.writeBuffer(this.aerialUniform, 0, stagedCopy.buffer, 0, 80);

        const aerialPipe = this.aerialPipeline.requirePrepared();
        this.aerialGroup ??= this.device.createBindGroup({
          layout: aerialPipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: input.parameters } },
            { binding: 1, resource: { buffer: this.aerialUniform } },
            { binding: 2, resource: views.transmittance },
            { binding: 3, resource: views.multiScattering },
            { binding: 4, resource: sampler },
            { binding: 5, resource: this.aerialPerspective },
          ],
        });
        const pass = beginNativeComputePass(command, 135, { label: "AtmosphereView/AerialPerspective" });
        pass.setPipeline(aerialPipe);
        pass.setBindGroup(0, this.aerialGroup);
        pass.dispatchWorkgroups(4, 8, 1);
        pass.end();
        this.stagedAerialGen = input.environmentGeneration;
        this.stagedAerialData = stagedCopy;
      }
    }
  }

  commit(): void {
    if (this.stagedSkyKey !== null) {
      this.committedSkyKey = this.stagedSkyKey;
      this.stagedSkyKey = null;
    }
    if (this.stagedAerialData !== null) {
      this.committedAerialGen = this.stagedAerialGen;
      this.committedAerialData = this.stagedAerialData;
      this.stagedAerialGen = null;
      this.stagedAerialData = null;
    }
  }

  abort(): void {
    this.stagedSkyKey = null;
    this.stagedAerialGen = null;
    this.stagedAerialData = null;
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.accounting?.destroyedPhysical(this.skyViewTexture);
    this.skyViewTexture.destroy();
    this.accounting?.destroyedPhysical(this.aerialTexture);
    this.aerialTexture.destroy();
    this.accounting?.destroyedPhysical(this.skyViewUniform);
    this.skyViewUniform.destroy();
    this.accounting?.destroyedPhysical(this.aerialUniform);
    this.aerialUniform.destroy();
    this.skyViewGroup = null;
    this.aerialGroup = null;
    this.boundKey = null;
  }
}
