import { FogView } from "./environment/FogView.js";
import { AtmosphereView } from "./environment/AtmosphereView.js";
import { PrecipitationOcclusionPass } from "./environment/PrecipitationOcclusionPass.js";
import { PrecipitationPass } from "./environment/PrecipitationPass.js";
import { LightningBoltPass } from "./environment/LightningBoltPass.js";
import { CloudView } from "./environment/CloudView.js";
import { NativeTransparency } from "./surface/NativeTransparency.js";
import { SecondaryTransport } from "./gi/SecondaryTransport.js";
import { FinalPixelLightingPublication } from "./lighting/FinalPixelLightingPublication.js";
import { LocalLightWorkGenerator } from "./lighting/LocalLightWorkGenerator.js";
import { SharedShadowVolumePass } from "./lighting/SharedShadowVolumePass.js";
import { SolidGlassRefractionPass } from "./lighting/SolidGlassRefractionPass.js";
import { RefractiveCausticsPass } from "./lighting/RefractiveCausticsPass.js";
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
import { NativeSurface } from "./surface/NativeSurface.js";
import { PrevLitHistory } from "./PrevLitHistory.js";
import type { HybridReflectionsRuntime } from "./reflections/HybridReflectionsRuntime.js";
import type { View } from "./View.js";
import type { RenderDebugView } from "../debug/RenderDebugView.js";

let nextStateIdentity = 1;

/** Snapshot of the last hot-toggle configuration whose pipelines & material publication
 * were completely ready on this View, allowing zero-freeze fallback rendering while a
 * toggled feature compiles new PSOs asynchronously. */
export interface ReadyHotToggleSnapshot {
  readonly runtimeHandle: unknown;
  readonly worldIdentity: number;
  readonly format: GPUTextureFormat;
  readonly debug: RenderDebugView;
  readonly cloudsEnabled: boolean;
  readonly fogEnabled: boolean;
  readonly froxelFogActive: boolean;
  readonly fogShadows: boolean;
  readonly fogLocalLighting: boolean;
  readonly reflectionEnabled: boolean;
  readonly surfaceDiagnostic: boolean;
  readonly surfaceWeather: boolean;
  readonly ambientOcclusion: string;
  readonly vsmFilter: string;
}

/** Private mutable observation state. Programs/layouts are borrowed from the
 * device's first state, while histories, uniforms and attachments never alias. */
export class ViewRenderState {
  readonly identity = nextStateIdentity++;
  readonly camera = new PerspectiveCamera();
  readonly temporal = new TemporalFabric();
  readonly radiometry = new RadiometryRuntime();
  readonly targets = new RenderTargets();
  readonly seed: NativeTemporalSeed;
  readonly exposure: GpuRadiometryPass;
  readonly nativeTaa: NativeTaaRuntime;
  readonly surface: NativeSurface;
  readonly transparency: NativeTransparency;
  /** One lazy per-View world transport owner, reused by sequential optical products. */
  readonly secondaryTransport: SecondaryTransport;
  clouds: CloudView;
  fog: FogView;
  atmosphereView: AtmosphereView;
  readonly precipitationOcclusion: PrecipitationOcclusionPass;
  readonly precipitation: PrecipitationPass;
  readonly lightningBolt: LightningBoltPass;
  readonly lighting: FinalPixelLightingPublication;
  readonly localLights: LocalLightWorkGenerator;
  readonly sharedShadowVolume: SharedShadowVolumePass;
  readonly solidGlassRefraction: SolidGlassRefractionPass;
  readonly refractiveCaustics: RefractiveCausticsPass;
  readonly prevLit: PrevLitHistory;
  reflection: HybridReflectionsRuntime | null = null;
  reflectionReady: Promise<void> | null = null;
  reflectionInitialization = 0;
  reflectionRetirement: Promise<void> | null = null;
  reflectionError: unknown;
  reflectionColorKey: string | null = null;
  reflectionAdmission: Readonly<{ width: number; height: number; requested: string; overrideRevision: number; rate: 1 | 2 | 4 }> | null = null;
  bootstrapShading = false;
  lastLightningFlashActive = false;
  lightningEpoch = 0;
  aoKey: string | null = null;
  environmentSourceKey: string | null = null;
  temporalPolicy: "native" | "upscale" | "bypass" | null = null;
  historyRuntime: GpuRenderWorldRuntime | null = null;
  sceneEpoch = 0;
  cameraRevision = 0;
  authoredCamera: PerspectiveCamera | null = null;
  lastJitteredProjection: Float32Array | null = null;
  resetPending = true;
  cutRevision = -1;
  descriptorRevision = -1;
  frameCount = 0;
  samplePhaseBase = 0;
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
  lastReadyHotToggles: ReadyHotToggleSnapshot | null = null;
  activeFallbackHotToggles: ReadyHotToggleSnapshot | null = null;

  constructor(
    graphics: GraphicsContext,
    config: RendererConfig,
    programs?: ViewRenderState,
    view?: View,
    deviceEpoch = 1,
  ) {
    const device = graphics.device!;
    this.accounting = graphics.resource_accounting;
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
      graphics.resource_accounting
    );
    this.nativeTaa = new NativeTaaRuntime(device, graphics.resource_accounting, programs?.nativeTaa);
    this.surface = new NativeSurface(device, true, graphics, true, programs?.surface);
    this.secondaryTransport = new SecondaryTransport(graphics);
    this.transparency = new NativeTransparency(graphics,this.secondaryTransport);
    this.clouds = new CloudView(device, graphics.resource_accounting);
    this.fog = new FogView(device, graphics.resource_accounting);
    this.atmosphereView = new AtmosphereView(device, graphics.resource_accounting);
    this.precipitationOcclusion = new PrecipitationOcclusionPass(graphics);
    this.precipitation = new PrecipitationPass(device, graphics.resource_accounting);
    this.lightningBolt = new LightningBoltPass(device, graphics.resource_accounting);
    this.lighting = new FinalPixelLightingPublication(device, graphics);
    this.localLights = new LocalLightWorkGenerator(device, deviceEpoch, graphics, programs?.localLights);
    this.sharedShadowVolume = new SharedShadowVolumePass(device, graphics.resource_accounting);
    this.solidGlassRefraction = new SolidGlassRefractionPass(device, graphics.resource_accounting);
    this.refractiveCaustics = new RefractiveCausticsPass(device, graphics.resource_accounting);
    this.prevLit = new PrevLitHistory(device, graphics.resource_accounting);
    this.targets.initializeDepth(graphics.textures, 1, 1);
  }

  invalidate(): void {
    this.resetPending = true;
    this.samplePhaseBase = this.frameCount;
    this.temporal.invalidate();
    this.nativeTaa.invalidate();
    this.seed.invalidate();
    this.reflection?.invalidate();
    this.fog.resetHistory();
    this.sharedShadowVolume.invalidate();
    this.precipitationOcclusion.invalidate();
    this.precipitation.invalidate();
    this.lightningBolt.invalidate();
    this.prevLit.invalidate();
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
    this.lastReadyHotToggles = null;
    this.activeFallbackHotToggles = null;
    this.nativeTaa.destroy();
    this.seed.destroy();
    this.surface.destroy();
    this.transparency.destroy();
    this.secondaryTransport.retire();
    this.clouds.destroy();
    this.fog.destroy();
    this.atmosphereView.destroy();
    this.precipitationOcclusion.destroy();
    this.precipitation.destroy();
    this.lightningBolt.destroy();
    this.exposure.destroy();
    this.lighting.destroy();
    this.localLights.destroy();
    this.sharedShadowVolume.destroy();
    this.solidGlassRefraction.destroy();
    this.refractiveCaustics.destroy();
    this.prevLit.destroy();
    this.reflection?.destroy();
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
