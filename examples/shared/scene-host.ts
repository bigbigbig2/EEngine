import type { PerspectiveCamera, Renderer, Scene } from "../../engine/src/index.ts";
import type { RendererConfig } from "../../engine/src/render/RendererConfig.ts";
import { resolveExampleRendererConfig } from "./example-config.ts";

export interface SceneSample {
  position: readonly [number, number, number];
  target: readonly [number, number, number];
  fov?: number;
  shift?: readonly [number, number];
  sun?: readonly [number, number];
  animT?: number;
}

export function createSceneHost(
  id: string,
  query: URLSearchParams,
  camera: PerspectiveCamera,
  scene: () => Scene,
  renderer: () => Renderer | undefined,
  setCamera: (position: SceneSample["position"], target: SceneSample["target"], cut: boolean) => void,
  setWorld?: (sample: SceneSample) => void
) {
  const overrides = Object.fromEntries([...query].filter(([key]) =>
    ["preset", "quality", "renderScale", "vsm", "ao", "ssr", "gi", "sky", "core8", "exposure", "fixedExposure"].includes(key)));
  let requested: RendererConfig | undefined;
  let event = 0;
  let previousFrame = 0;
  const host = {
    id,
    configure(base?: RendererConfig) {
      requested = resolveExampleRendererConfig(base, new URLSearchParams(overrides));
      return requested;
    },
    apply(sample: SceneSample, cut: boolean) {
      const active = renderer();
      if (!active || !requested) throw new Error("scene host not initialized");
      if (sample.fov !== undefined) camera.fovDegrees = sample.fov;
      if (sample.shift !== undefined) {
        camera.shiftX = sample.shift[0]!;
        camera.shiftY = sample.shift[1]!;
      }
      previousFrame = active.inspectAuditProducts()?.frameIndex ?? 0;
      setCamera(sample.position, sample.target, cut);
      if (sample.sun || sample.animT !== undefined) {
        if (!setWorld) throw new Error("scene does not support the requested world event");
        setWorld(sample);
      }
      scene().root.updateMatrices();
      return ++event;
    },
    evidence() {
      const active = renderer();
      const products = active?.inspectAuditProducts();
      if (!active || !requested || !products || products.frameIndex <= previousFrame) return null;
      const world = scene();
      const environment = world.physical_environment.snapshot();
      return {
        id, event, viewFrame: products.frameIndex, overrides, preset: requested.preset,
        resolution: active.resolutionEvidence(),
        camera: { position: [camera.position.x, camera.position.y, camera.position.z], view: Array.from(camera.viewMatrix),
          fov: camera.fovDegrees, shift: [camera.shiftX ?? 0, camera.shiftY ?? 0], aspect: camera.aspect, near: camera.near, far: camera.far },
        lighting: { sun: environment.sunDirectionWorld, irradiance: environment.sunIrradiance,
          enabled: environment.solarEnabled, sky: environment.skyLuminanceScale, source: environment.source,
          local: world.lights.elements.map((light) => ({ name: light.name, intensity: light.intensity,
            color: [light.color.r, light.color.g, light.color.b], position: [light.position.x, light.position.y, light.position.z],
            castsShadow: light.casts_shadow })) },
        photography: { auto: active.autoExposureEnabled, fixed: active.fixedExposure, display: active.displayExposure, tone: active.displayToneMapping },
        effects: { gi: active.globalIlluminationSettings.enabled, ao: active.ambientOcclusionSettings.enabled,
          reflections: active.screenSpaceReflectionsSettings.enabled, shadow: active.shadowVisibilityEnabled }
      };
    },
    attach() {
      const target = window as Window & { eengineSceneHost?: object };
      if (target.eengineSceneHost && target.eengineSceneHost !== host) throw new Error("scene host already mounted");
      target.eengineSceneHost = host;
      return () => {
        if (target.eengineSceneHost === host) delete target.eengineSceneHost;
      };
    }
  };
  return host;
}
