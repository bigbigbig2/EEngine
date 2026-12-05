import { FogView } from "./environment/FogView.js";
import { LightShaftsPass } from "./environment/LightShaftsPass.js";
import { AtmosphereView } from "./environment/AtmosphereView.js";
import { PrecipitationOcclusionPass } from "./environment/PrecipitationOcclusionPass.js";
import { PrecipitationPass } from "./environment/PrecipitationPass.js";
import { LightningBoltPass } from "./environment/LightningBoltPass.js";
import { NearestDepthPyramid } from "./depth/NearestDepthPyramid.js";
import { CloudView } from "./environment/CloudView.js";
import { NativeTransparency } from "./surface/NativeTransparency.js";
import { XeGtaoTemporal } from "./ao/XeGtaoTemporal.js";
import { FinalPixelLightingPublication } from "./lighting/FinalPixelLightingPublication.js";
import { LocalLightWorkGenerator } from "./lighting/LocalLightWorkGenerator.js";
import { PerspectiveCamera } from "../camera/PerspectiveCamera.js";
import type { GraphicsContext } from "../gpu/GraphicsContext.js";
import {
  estimateTextureBytes,
  type ResourceAccounting,
  type ResourceHandle,
} from "../gpu/ResourceAccounting.js";
import type { GpuRenderWorldRuntime } from "../gpu/GpuRenderWorld.js";
import type { RendererConfig } from "./RendererConfig.js";
import { TemporalFabric } from "./TemporalFabric.js";
import { RadiometryRuntime } from "./RadiometryContract.js";
import { RenderTargets } from "./RenderTargets.js";
import { NativeTemporalSeed } from "./temporal/NativeTemporalSeed.js";
import { NativeTaaRuntime } from "./temporal/NativeTaaRuntime.js";
import { GpuRadiometryPass } from "./temporal/GpuRadiometryPass.js";
import { Fsr3UpscalerRuntime } from "./passes/fsr3/Fsr3UpscalerRuntime.js";
import { NativeSurface } from "./surface/NativeSurface.js";
import type { SssrRuntime } from "./reflections/SssrRuntime.js";
import type { View } from "./View.js";

let nextStateIdentity = 1;

/** Private mutable observation state. Programs/layouts are borrowed from the
 * device's first state, while histories, uniforms and attachments never alias. */
export class ViewRenderState {
  readonly identity = nextStateIdentity++;
  readonly camera = new PerspectiveCamera();
  readonly temporal = new TemporalFabric();
  readonly radiometry = new RadiometryRuntime();
  readonly targets = new RenderTargets();
  readonly seed: NativeTemporalSeed;
  readonly ao: XeGtaoTemporal;
  readonly exposure: GpuRadiometryPass;
  readonly nativeTaa: NativeTaaRuntime;
  readonly fsr3: Fsr3UpscalerRuntime;
  readonly surface: NativeSurface;
  readonly transparency: NativeTransparency;
  readonly clouds: CloudView;
  readonly fog: FogView;
  readonly lightShafts: LightShaftsPass;
  readonly atmosphereView: AtmosphereView;
  readonly precipitationOcclusion: PrecipitationOcclusionPass;
  readonly precipitation: PrecipitationPass;
  readonly lightningBolt: LightningBoltPass;
  readonly lighting: FinalPixelLightingPublication;
  readonly localLights: LocalLightWorkGenerator;
  reflection: SssrRuntime | null = null;
  /** Shared `nearest-depth` producer for SSSR and GI screen probes. */
  nearestDepth: NearestDepthPyramid | null = null;
  reflectionReady: Promise<void> | null = null;
  reflectionInitialization = 0;
  reflectionRetirement: Promise<void> | null = null;
  reflectionError: unknown;
  reflectionColorKey: string | null = null;
  bootstrapShading = false;
  aoKey: string | null = null;
  environmentSourceKey: string | null = null;
  temporalPolicy: "native" | "upscale" | "bypass" | null = null;
  historyRuntime: GpuRenderWorldRuntime | null = null;
  sceneEpoch = 0;
  cameraRevision = 0;
  authoredCamera: PerspectiveCamera | null = null;
  resetPending = true;
  cutRevision = -1;
  descriptorRevision = -1;
  frameCount = 0;
  worldBaseline = -1;
  lastFence: Promise<void> = Promise.resolve();
  output: GPUTexture | null = null;
  readonly retiredOutputs = new Set<GPUTexture>();
  private readonly outputHandles = new Map<GPUTexture, ResourceHandle>();
  private readonly accounting: ResourceAccounting;
  width = 1;
  height = 1;
  outputWidth = 1;
  outputHeight = 1;
  scratchExtent = "";
  extentRetirement: Promise<void> | null = null;
  format: GPUTextureFormat = "bgra8unorm";
  renderScale = 1;
  temporalEnabled = true;
  stopped = false;

  constructor(
    graphics: GraphicsContext,
    config: RendererConfig,
    programs?: ViewRenderState,
    view?: View,
    deviceEpoch = 1,
  ) {
    const device = graphics.device!;
    this.accounting = graphics.resource_accounting;
    this.ao = new XeGtaoTemporal(device, graphics.resource_accounting, programs?.ao);
    this.seed = new NativeTemporalSeed(device, graphics.resource_accounting, programs?.seed);
    this.exposure = new GpuRadiometryPass(
      device,
      view?.options.fixedExposure === undefined
        ? (programs?.exposure.autoExposure ?? config.autoExposure)
        : false,
      view?.options.fixedExposure ?? programs?.exposure.fixedExposure ?? config.fixedExposure,
      // Runtime metering policy (Renderer.setExposureSettings) survives into
      // new Views and device-epoch rebuilds through the source state.
      programs?.exposure.settings ?? config.exposure,
      programs?.exposure,
    );
    this.nativeTaa = new NativeTaaRuntime(device, graphics.resource_accounting, programs?.nativeTaa);
    this.fsr3 = new Fsr3UpscalerRuntime(device, graphics.resource_accounting, programs?.fsr3,
      graphics.foliage.historyProtection);
    this.surface = new NativeSurface(device, true, graphics, true, programs?.surface);
    this.transparency = new NativeTransparency(graphics);
    this.clouds = new CloudView(device);
    this.fog = new FogView(device, graphics.resource_accounting);
    this.lightShafts = new LightShaftsPass(device, graphics.resource_accounting);
    this.atmosphereView = new AtmosphereView(device);
    this.precipitationOcclusion = new PrecipitationOcclusionPass(graphics);
    this.precipitation = new PrecipitationPass(device, graphics.resource_accounting);
    this.lightningBolt = new LightningBoltPass(device, graphics.resource_accounting);
    this.lighting = new FinalPixelLightingPublication(device, graphics);
    this.localLights = new LocalLightWorkGenerator(device, deviceEpoch, graphics, programs?.localLights);
    this.targets.initializeDepth(graphics.textures, 1, 1);
  }

  invalidate(): void {
    this.resetPending = true;
    this.temporal.invalidate();
    this.nativeTaa.invalidate();
    this.fsr3.invalidate();
    this.seed.invalidate();
    this.ao.invalidate();
    this.precipitationOcclusion.invalidate();
    this.precipitation.invalidate();
    this.lightningBolt.invalidate();
  }

  trackOutput(texture: GPUTexture): void {
    this.outputHandles.set(
      texture,
      this.accounting.created(
        {
          owner: "View/output",
          kind: "texture",
          category: "transient",
          bytes: estimateTextureBytes({
            width: texture.width,
            height: texture.height,
            format: texture.format,
          }),
        },
        texture,
      ),
    );
  }

  destroyOutput(texture: GPUTexture): void {
    const handle = this.outputHandles.get(texture);
    if (handle) {
      this.outputHandles.delete(texture);
      this.accounting.destroyed(handle);
    }
    texture.destroy();
  }

  destroy(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.nativeTaa.destroy();
    this.fsr3.destroy();
    this.seed.destroy();
    this.ao.destroy();
    this.surface.destroy();
    this.transparency.destroy();
    this.clouds.destroy();
    this.fog.destroy();
    this.lightShafts.destroy();
    this.atmosphereView.destroy();
    this.precipitationOcclusion.destroy();
    this.precipitation.destroy();
    this.lightningBolt.destroy();
    this.exposure.destroy();
    this.lighting.destroy();
    this.localLights.destroy();
    this.reflection?.destroy();
    this.nearestDepth?.retire(this.lastFence);
    this.nearestDepth = null;
    this.targets.destroy();
    for (const output of this.retiredOutputs) {
      this.destroyOutput(output);
    }
    this.retiredOutputs.clear();
    if (this.output) {
      this.destroyOutput(this.output);
    }
    this.output = null;
  }
}
