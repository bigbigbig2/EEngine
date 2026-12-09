import type { PerspectiveCamera } from "../camera/PerspectiveCamera.js";
import type { Renderer } from "../render/pipeline/RendererCore.js";
import type { HeightFogSettings, LightShaftSettings, Scene } from "../scene/Scene.js";
import type { Light } from "../light/Light.js";
import { DirectionalLight } from "../light/DirectionalLight.js";
import { PointLight } from "../light/PointLight.js";
import { SpotLight } from "../light/SpotLight.js";
import { RectAreaLight } from "../light/RectAreaLight.js";
import type { StandardMaterial } from "../material/StandardMaterial.js";
import type { RenderDebugView } from "../debug/RenderDebugView.js";
import type { ToneMappingMode, PostProcessSettingsUpdate } from "../render/post/PostProcessSettings.js";
import type {
  AtmosphereOpticalProfile,
  EnvironmentSource,
  PhysicalLightingDiagnostic
} from "../render/environment/PhysicalEnvironmentState.js";
import type { WeatherPresetId } from "../render/environment/WeatherPresets.js";
import type {
  WeatherAstronomyConfig,
  WeatherCoreControls,
  WeatherSurfaceState
} from "../render/environment/WeatherController.js";
import type { VsmSettings } from "../render/vsm/VsmSettings.js";
import type { AmbientOcclusionSettings } from "../render/ao/AmbientOcclusionSettings.js";
import type { ScreenSpaceReflectionsSettings } from "../render/reflections/ScreenSpaceReflectionsSettings.js";
import type { GlobalIlluminationSettings } from "../render/gi/GlobalIlluminationSettings.js";
import type { ExposureSettings } from "../render/temporal/ExposureSettings.js";
import type { BendContactShadowSettings } from "../render/lighting/BendScreenSpaceShadowsPass.js";
import type { Mesh } from "../scene/Mesh.js";

export type Vec3Tuple = readonly [number, number, number];

export interface OrbitControlsLike {
  enabled?: boolean;
  target: { x: number; y: number; z: number; set(x: number, y: number, z: number): unknown };
  enableDamping: boolean;
  dampingFactor: number;
  rotateSpeed: number;
  update?: (deltaSeconds?: number) => void;
}

export interface FirstPersonControlsLike {
  enabled?: boolean;
  movementSpeed: number;
  lookSpeed: number;
  dampingFactor: number;
  autoForward: boolean;
  setOrientation?: () => void;
  stop?: () => void;
}

export type CameraControlsLike = OrbitControlsLike | FirstPersonControlsLike;

export interface CameraPresetV2 {
  readonly position: Vec3Tuple;
  readonly target: Vec3Tuple;
  readonly forward: Vec3Tuple;
  readonly fovDegrees: number;
  readonly near: number;
  readonly far: number;
  readonly controlsType: "orbit" | "first-person" | "none";
  readonly controls?: Record<string, number | boolean>;
}

export type LightKindV2 = "directional" | "point" | "spot" | "rectArea";

export interface LightPresetV2 {
  readonly name: string;
  readonly kind: LightKindV2;
  readonly castsShadow?: boolean;
  readonly position: Vec3Tuple;
  readonly target: Vec3Tuple;
  readonly color: Vec3Tuple;
  readonly intensity: number;
  readonly distance?: number;
  readonly angle?: number;
  readonly penumbra?: number;
  readonly width?: number;
  readonly height?: number;
  readonly twoSided?: boolean;
  readonly managedByEcp?: boolean;
}

export interface MaterialOverrideV2 {
  readonly name: string;
  readonly diffuse_color?: readonly [number, number, number, number];
  readonly roughness_factor?: number;
  readonly metallic_factor?: number;
  readonly emissive_factor?: Vec3Tuple;
  readonly normal_scale?: number;
  readonly clearcoat_factor?: number;
  readonly clearcoat_roughness_factor?: number;
  readonly alpha_cutoff?: number;
  readonly is_unlit?: boolean;
}

export interface ScenePresetV2 {
  readonly schema: "eengine-scene-preset-v2";
  readonly example: string;
  readonly title?: string;
  readonly url?: string;
  readonly exportedAt: string;
  readonly camera?: CameraPresetV2;
  readonly output?: {
    readonly fsr3Enabled?: boolean;
    readonly internalResolutionScale?: number;
    readonly temporalJitterEnabled?: boolean;
    readonly bloomEnabled?: boolean;
    readonly autoExposureEnabled?: boolean;
    readonly fixedExposure?: number;
    readonly toneMapping?: ToneMappingMode;
    readonly presentationExposure?: number;
    readonly debugView?: RenderDebugView;
  };
  readonly geometry?: {
    readonly sseThreshold?: number;
    readonly hzbEnabled?: boolean;
    readonly currentHzbLateRecheck?: boolean;
    readonly motionSseScale?: number;
    readonly peripherySseBoost?: number;
    readonly impostorSwitchPixels?: number;
    readonly impostorHysteresis?: number;
    readonly minInstancePixels?: number;
  };
  readonly lighting?: {
    readonly shadowVisibilityEnabled?: boolean;
    readonly vsm?: Partial<VsmSettings>;
    readonly ao?: Partial<AmbientOcclusionSettings>;
    readonly sssr?: Partial<ScreenSpaceReflectionsSettings>;
    readonly gi?: Partial<GlobalIlluminationSettings>;
    readonly contactShadows?: Partial<BendContactShadowSettings>;
    readonly lights?: readonly LightPresetV2[];
  };
  readonly exposure?: Partial<ExposureSettings>;
  readonly postProcess?: PostProcessSettingsUpdate;
  readonly environment?: {
    readonly physicalEnvironment?: {
      readonly source?: EnvironmentSource;
      readonly solarEnabled?: boolean;
      readonly sunDirectionWorld?: Vec3Tuple;
      readonly sunIrradiance?: Vec3Tuple;
      readonly skyLuminanceScale?: number;
      readonly skyIblScale?: number;
      readonly aerialPerspectiveEnabled?: boolean;
      readonly lightingDiagnostic?: PhysicalLightingDiagnostic;
      readonly optical?: Partial<AtmosphereOpticalProfile>;
    };
    readonly volumetrics?: {
      readonly heightFog?: Partial<HeightFogSettings>;
      readonly lightShafts?: Partial<LightShaftSettings>;
    };
    readonly weather?: {
      readonly enabled?: boolean;
      readonly preset?: WeatherPresetId;
      readonly timeOfDay?: number;
      readonly astronomyConfig?: Partial<WeatherAstronomyConfig>;
      readonly controls?: Partial<WeatherCoreControls>;
      readonly surface?: Partial<WeatherSurfaceState>;
    };
  };
  readonly materialOverrides?: readonly MaterialOverrideV2[];
}

export interface ScenePresetV2ExportInput {
  readonly example?: string;
  readonly title?: string;
  readonly url?: string;
  readonly now?: Date;
  readonly renderer?: Renderer;
  readonly scene?: Scene;
  readonly camera?: PerspectiveCamera;
  readonly controls?: CameraControlsLike;
  readonly materialOverrides?: readonly MaterialOverrideV2[];
  readonly managedLightNames?: ReadonlySet<string>;
}

export interface ScenePresetV2ApplyTarget {
  readonly renderer?: Renderer;
  readonly scene?: Scene;
  readonly camera?: PerspectiveCamera;
  readonly controls?: CameraControlsLike;
  readonly managedLightNames?: Set<string>;
  readonly recordMaterialOverride?: (override: MaterialOverrideV2) => void;
}

export interface ScenePresetV2ApplyReport {
  readonly schema: string;
  readonly appliedSections: readonly string[];
  readonly warnings: readonly string[];
}

function roundNum(value: number, digits = 5): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function roundVec3(x: number, y: number, z: number, digits = 4): Vec3Tuple {
  return [roundNum(x, digits), roundNum(y, digits), roundNum(z, digits)];
}

function cloneJsonSafe<T>(value: T): T {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "number") {
    return (Number.isFinite(value) ? value : 0) as T;
  }
  if (typeof value !== "object") {
    return value;
  }
  if (ArrayBuffer.isView(value)) {
    return Array.from(value as unknown as ArrayLike<number>, (n) => roundNum(Number(n), 5)) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => cloneJsonSafe(item)) as unknown as T;
  }
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "function" || entry === undefined) {
      continue;
    }
    result[key] = cloneJsonSafe(entry);
  }
  return result as T;
}

export function classifyLightKind(light: Light): LightKindV2 {
  const flagged = light as Light & {
    isRectAreaLight?: boolean;
    isSpotLight?: boolean;
    isPointLight?: boolean;
    isDirectionalLight?: boolean;
  };
  if (flagged.isRectAreaLight || light instanceof RectAreaLight) {
    return "rectArea";
  }
  if (flagged.isSpotLight || light instanceof SpotLight) {
    return "spot";
  }
  if (flagged.isPointLight || light instanceof PointLight) {
    return "point";
  }
  return "directional";
}

function forwardFromWorldMatrix(matrix: ArrayLike<number>): Vec3Tuple {
  let fx = matrix[8] ?? 0;
  let fy = matrix[9] ?? 0;
  let fz = matrix[10] ?? 1;
  const len = Math.hypot(fx, fy, fz);
  if (len > 1e-6) {
    fx /= len;
    fy /= len;
    fz /= len;
  } else {
    fx = 0;
    fy = 0;
    fz = 1;
  }
  return roundVec3(fx, fy, fz, 5);
}

export function extractCameraPresetV2(
  camera: PerspectiveCamera,
  controls?: CameraControlsLike
): CameraPresetV2 {
  const pos = roundVec3(camera.position.x, camera.position.y, camera.position.z, 4);
  const forward = forwardFromWorldMatrix(camera.worldMatrix);
  if (controls && "target" in controls) {
    const t = controls.target;
    return {
      position: pos,
      target: roundVec3(t.x, t.y, t.z, 4),
      forward,
      fovDegrees: roundNum(camera.fovDegrees, 2),
      near: roundNum(camera.near, 4),
      far: roundNum(camera.far, 2),
      controlsType: "orbit",
      controls: {
        enableDamping: controls.enableDamping,
        dampingFactor: roundNum(controls.dampingFactor, 4),
        rotateSpeed: roundNum(controls.rotateSpeed, 3)
      }
    };
  }
  const defaultDist = 10;
  const target = roundVec3(
    camera.position.x + forward[0] * defaultDist,
    camera.position.y + forward[1] * defaultDist,
    camera.position.z + forward[2] * defaultDist,
    4
  );
  if (controls) {
    return {
      position: pos,
      target,
      forward,
      fovDegrees: roundNum(camera.fovDegrees, 2),
      near: roundNum(camera.near, 4),
      far: roundNum(camera.far, 2),
      controlsType: "first-person",
      controls: {
        movementSpeed: roundNum(controls.movementSpeed, 3),
        lookSpeed: roundNum(controls.lookSpeed, 3),
        dampingFactor: roundNum(controls.dampingFactor, 4),
        autoForward: controls.autoForward
      }
    };
  }
  return {
    position: pos,
    target,
    forward,
    fovDegrees: roundNum(camera.fovDegrees, 2),
    near: roundNum(camera.near, 4),
    far: roundNum(camera.far, 2),
    controlsType: "none"
  };
}

export function serializeLightV2(
  light: Light,
  index: number,
  managedLightNames?: ReadonlySet<string>
): LightPresetV2 {
  const kind = classifyLightKind(light);
  light.updateMatrices();
  const forward = forwardFromWorldMatrix(light.worldMatrix);
  const name = light.name || `${kind}-${index}`;
  const base = {
    name,
    kind,
    castsShadow: light.casts_shadow,
    position: roundVec3(light.position.x, light.position.y, light.position.z, 4),
    target: roundVec3(
      light.position.x + forward[0] * 5,
      light.position.y + forward[1] * 5,
      light.position.z + forward[2] * 5,
      4
    ),
    color: roundVec3(light.color.r, light.color.g, light.color.b, 4),
    intensity: roundNum(light.intensity, 4),
    ...(managedLightNames?.has(name) ? { managedByEcp: true } : {})
  };
  if (kind === "rectArea") {
    const rect = light as RectAreaLight;
    return {
      ...base,
      width: roundNum(rect.width, 4),
      height: roundNum(rect.height, 4),
      distance: roundNum(rect.distance, 4),
      twoSided: rect.twoSided
    };
  }
  if (kind === "spot") {
    const spot = light as SpotLight;
    return {
      ...base,
      distance: roundNum(spot.distance, 4),
      angle: roundNum(spot.angle, 4),
      penumbra: roundNum(spot.penumbra, 4)
    };
  }
  if (kind === "point") {
    const point = light as PointLight;
    return {
      ...base,
      distance: roundNum(point.distance, 4)
    };
  }
  return base;
}

export function collectSceneMaterials(scene: Scene, renderer?: Renderer): StandardMaterial[] {
  const seen = new Set<StandardMaterial>();
  const addMat = (mat: unknown): void => {
    if (mat && typeof mat === "object" && "diffuse_color" in mat && "roughness_factor" in mat) {
      seen.add(mat as StandardMaterial);
    }
  };
  const visit = (node: { children?: readonly unknown[]; material?: unknown }): void => {
    addMat(node.material);
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        if (child && typeof child === "object") {
          visit(child as { children?: readonly unknown[]; material?: unknown });
        }
      }
    }
  };
  for (const node of scene.root.children) {
    visit(node as unknown as { children?: readonly unknown[]; material?: unknown });
  }
  const runtime = renderer?.graphics?.render_world_if_created?.runtime(scene);
  if (runtime) {
    for (const mat of runtime.materials) {
      addMat(mat);
    }
  }
  return [...seen];
}

export function exportScenePresetV2(input: ScenePresetV2ExportInput): ScenePresetV2 {
  const { renderer, scene, camera, controls } = input;
  const now = input.now ?? new Date();

  const output = renderer
    ? {
        fsr3Enabled: renderer.fsr3_enabled,
        internalResolutionScale: roundNum(renderer.internal_resolution_scale, 3),
        temporalJitterEnabled: renderer.temporal_jitter_enabled,
        bloomEnabled: renderer.bloom_enabled,
        autoExposureEnabled: renderer.autoExposureEnabled,
        fixedExposure: roundNum(renderer.fixedExposure, 4),
        toneMapping: renderer.displayToneMapping,
        presentationExposure: roundNum(renderer.displayExposure, 4),
        debugView: renderer.render_debug_view
      }
    : undefined;

  const geometry = renderer
    ? {
        sseThreshold: roundNum(renderer.packed_visibility_sse_threshold, 3),
        hzbEnabled: renderer.packed_visibility_hzb_enabled,
        currentHzbLateRecheck: renderer.packed_visibility_current_hzb_late_recheck_enabled,
        motionSseScale: roundNum(renderer.packed_visibility_motion_sse_scale, 3),
        peripherySseBoost: roundNum(renderer.packed_visibility_periphery_sse_boost, 3),
        ...(scene
          ? {
              impostorSwitchPixels: roundNum(scene.impostorSwitchPixels, 2),
              impostorHysteresis: roundNum(scene.impostorHysteresis, 3),
              minInstancePixels: roundNum(scene.minInstancePixels, 2)
            }
          : {})
      }
    : undefined;

  const lights = scene?.lights?.elements.map((light, index) =>
    serializeLightV2(light, index, input.managedLightNames)
  );

  const lighting =
    renderer || scene
      ? {
          ...(renderer
            ? {
                shadowVisibilityEnabled: renderer.shadowVisibilityEnabled,
                vsm: cloneJsonSafe(renderer.vsmSettings),
                ao: cloneJsonSafe(renderer.ambientOcclusionSettings),
                sssr: cloneJsonSafe(renderer.screenSpaceReflectionsSettings),
                gi: cloneJsonSafe(renderer.globalIlluminationSettings)
              }
            : {}),
          ...(scene?.contactShadows ? { contactShadows: cloneJsonSafe(scene.contactShadows) } : {}),
          ...(lights !== undefined ? { lights } : {})
        }
      : undefined;

  const exposure = renderer ? cloneJsonSafe(renderer.exposureSettings) : undefined;
  const postProcess = scene?.postProcess ? cloneJsonSafe(scene.postProcess.snapshot) : undefined;

  let environment: ScenePresetV2["environment"];
  if (scene) {
    const env = scene.physical_environment;
    const vol = scene.volumetrics;
    const weatherSnap = scene.weather?.snapshot();
    environment = {
      ...(env
        ? {
            physicalEnvironment: {
              source: env.source,
              solarEnabled: env.solarEnabled,
              sunDirectionWorld: cloneJsonSafe(env.sunDirectionWorld) as Vec3Tuple,
              sunIrradiance: cloneJsonSafe(env.sunIrradiance) as Vec3Tuple,
              skyLuminanceScale: roundNum(env.skyLuminanceScale, 4),
              skyIblScale: roundNum(env.skyIblScale, 4),
              aerialPerspectiveEnabled: env.aerialPerspectiveEnabled,
              lightingDiagnostic: env.lightingDiagnostic,
              optical: cloneJsonSafe(env.optical)
            }
          }
        : {}),
      ...(vol
        ? {
            volumetrics: {
              heightFog: cloneJsonSafe(vol.heightFog),
              lightShafts: cloneJsonSafe(vol.lightShafts)
            }
          }
        : {}),
      ...(weatherSnap
        ? {
            weather: {
              enabled: weatherSnap.enabled,
              preset: weatherSnap.preset,
              timeOfDay: roundNum(weatherSnap.astronomy.timeOfDay, 4),
              astronomyConfig: cloneJsonSafe(scene.weather.astronomyConfigSnapshot),
              controls: cloneJsonSafe(weatherSnap.controls),
              surface: cloneJsonSafe(weatherSnap.surface)
            }
          }
        : {})
    };
  }

  return {
    schema: "eengine-scene-preset-v2",
    example: input.example ?? "unknown",
    ...(input.title ? { title: input.title } : {}),
    ...(input.url ? { url: input.url } : {}),
    exportedAt: now.toISOString(),
    ...(camera ? { camera: extractCameraPresetV2(camera, controls) } : {}),
    ...(output ? { output } : {}),
    ...(geometry ? { geometry } : {}),
    ...(lighting ? { lighting } : {}),
    ...(exposure ? { exposure } : {}),
    ...(postProcess ? { postProcess } : {}),
    ...(environment ? { environment } : {}),
    ...(input.materialOverrides && input.materialOverrides.length > 0
      ? { materialOverrides: cloneJsonSafe(input.materialOverrides) }
      : {})
  };
}

function normalizePresetInput(raw: Record<string, unknown>): Partial<ScenePresetV2> {
  if (raw.schema === "eengine-scene-preset-v1" && raw.engine && typeof raw.engine === "object") {
    const engine = raw.engine as Record<string, unknown>;
    return {
      schema: "eengine-scene-preset-v2",
      example: typeof raw.example === "string" ? raw.example : "unknown",
      camera: raw.camera as CameraPresetV2 | undefined,
      output: engine.output as ScenePresetV2["output"],
      geometry: engine.geometry as ScenePresetV2["geometry"],
      lighting: engine.lighting as ScenePresetV2["lighting"],
      exposure: engine.exposure as ScenePresetV2["exposure"],
      postProcess: engine.postProcess as ScenePresetV2["postProcess"],
      environment: {
        ...(engine.environment && typeof engine.environment === "object"
          ? (engine.environment as Record<string, unknown>)
          : {}),
        ...(engine.weather ? { weather: engine.weather as NonNullable<ScenePresetV2["environment"]>["weather"] } : {})
      } as ScenePresetV2["environment"]
    };
  }
  return raw as Partial<ScenePresetV2>;
}

export function applyCameraPose(
  camera: PerspectiveCamera,
  pose: {
    position?: Vec3Tuple;
    target?: Vec3Tuple;
    fovDegrees?: number;
    near?: number;
    far?: number;
  },
  controls?: CameraControlsLike,
  renderer?: Renderer,
  cut = true
): void {
  if (pose.fovDegrees !== undefined && Number.isFinite(pose.fovDegrees)) {
    camera.fovDegrees = pose.fovDegrees;
  }
  if (pose.near !== undefined && Number.isFinite(pose.near) && pose.near > 0) {
    camera.near = pose.near;
  }
  if (pose.far !== undefined && Number.isFinite(pose.far) && pose.far > camera.near) {
    camera.far = pose.far;
  }
  if (pose.position) {
    camera.position.set(pose.position[0], pose.position[1], pose.position[2]);
  }
  if (pose.target) {
    camera.lookAt({ x: pose.target[0], y: pose.target[1], z: pose.target[2] });
    if (controls && "target" in controls) {
      controls.target.set(pose.target[0], pose.target[1], pose.target[2]);
      if (typeof controls.update === "function") {
        const prevDamping = controls.enableDamping;
        controls.enableDamping = false;
        try {
          controls.update(0);
        } finally {
          controls.enableDamping = prevDamping;
        }
      }
    } else if (controls && typeof controls.setOrientation === "function") {
      if (cut && typeof controls.stop === "function") {
        controls.stop();
      }
      controls.setOrientation();
    }
  }
  camera.update();
  if (cut) {
    renderer?.invalidateTemporalHistory();
    if (renderer?.autoExposureEnabled) {
      try {
        renderer.resetExposure();
      } catch {
        // View may not have rendered its first frame yet.
      }
    }
  }
}

function createLightByKind(kind: LightKindV2): Light {
  switch (kind) {
    case "rectArea":
      return new RectAreaLight();
    case "spot":
      return new SpotLight();
    case "point":
      return new PointLight();
    case "directional":
      return new DirectionalLight();
  }
}

export function applyLightSpecToInstance(light: Light, spec: Partial<LightPresetV2>): void {
  if (spec.name !== undefined) {
    light.name = spec.name;
  }
  if (spec.castsShadow !== undefined) {
    light.casts_shadow = spec.castsShadow;
  }
  if (spec.color) {
    light.color.set(spec.color[0], spec.color[1], spec.color[2]);
  }
  if (spec.intensity !== undefined && Number.isFinite(spec.intensity)) {
    light.intensity = spec.intensity;
  }
  if (spec.position) {
    light.position.set(spec.position[0], spec.position[1], spec.position[2]);
  }
  if (spec.target) {
    light.lookAt({ x: spec.target[0], y: spec.target[1], z: spec.target[2] });
  }
  const kind = classifyLightKind(light);
  if (kind === "rectArea") {
    const rect = light as RectAreaLight;
    if (spec.width !== undefined && Number.isFinite(spec.width)) {
      rect.width = spec.width;
    }
    if (spec.height !== undefined && Number.isFinite(spec.height)) {
      rect.height = spec.height;
    }
    if (spec.distance !== undefined && Number.isFinite(spec.distance)) {
      rect.distance = spec.distance;
    }
    if (spec.twoSided !== undefined) {
      rect.twoSided = spec.twoSided;
    }
  } else if (kind === "spot") {
    const spot = light as SpotLight;
    if (spec.distance !== undefined && Number.isFinite(spec.distance)) {
      spot.distance = spec.distance;
    }
    if (spec.angle !== undefined && Number.isFinite(spec.angle)) {
      spot.angle = spec.angle;
    }
    if (spec.penumbra !== undefined && Number.isFinite(spec.penumbra)) {
      spot.penumbra = spec.penumbra;
    }
  } else if (kind === "point") {
    const point = light as PointLight;
    if (spec.distance !== undefined && Number.isFinite(spec.distance)) {
      point.distance = spec.distance;
    }
  }
  light.updateMatrices();
  light.notifyChanged();
}

export function applyMaterialOverrideToMaterial(
  material: StandardMaterial,
  patch: MaterialOverrideV2
): void {
  if (patch.diffuse_color) {
    material.diffuse_color.set(
      patch.diffuse_color[0],
      patch.diffuse_color[1],
      patch.diffuse_color[2],
      patch.diffuse_color[3]
    );
  }
  if (patch.roughness_factor !== undefined && Number.isFinite(patch.roughness_factor)) {
    material.roughness_factor = patch.roughness_factor;
  }
  if (patch.metallic_factor !== undefined && Number.isFinite(patch.metallic_factor)) {
    material.metallic_factor = patch.metallic_factor;
  }
  if (patch.emissive_factor) {
    material.emissive_factor.set(
      patch.emissive_factor[0],
      patch.emissive_factor[1],
      patch.emissive_factor[2]
    );
  }
  if (patch.normal_scale !== undefined && Number.isFinite(patch.normal_scale)) {
    material.normal_scale = patch.normal_scale;
  }
  if (patch.clearcoat_factor !== undefined && Number.isFinite(patch.clearcoat_factor)) {
    material.clearcoat_factor = patch.clearcoat_factor;
  }
  if (
    patch.clearcoat_roughness_factor !== undefined &&
    Number.isFinite(patch.clearcoat_roughness_factor)
  ) {
    material.clearcoat_roughness_factor = patch.clearcoat_roughness_factor;
  }
  if (patch.alpha_cutoff !== undefined && Number.isFinite(patch.alpha_cutoff)) {
    material.alpha_cutoff = patch.alpha_cutoff;
  }
  if (patch.is_unlit !== undefined) {
    material.is_unlit = patch.is_unlit;
  }
  material.onChanged.dispatch();
}

export function applyScenePresetV2(
  rawPreset: Partial<ScenePresetV2> | Record<string, unknown>,
  target: ScenePresetV2ApplyTarget
): ScenePresetV2ApplyReport {
  const preset = normalizePresetInput(rawPreset as Record<string, unknown>);
  const appliedSections: string[] = [];
  const warnings: string[] = [];
  const { renderer, scene, camera, controls } = target;

  if (preset.camera && camera) {
    applyCameraPose(camera, preset.camera, controls, renderer, true);
    appliedSections.push("camera");
  }

  if (preset.output && renderer) {
    const out = preset.output;
    if (out.fsr3Enabled !== undefined) {
      renderer.fsr3_enabled = out.fsr3Enabled;
    }
    if (out.internalResolutionScale !== undefined) {
      renderer.setResolutionScale(out.internalResolutionScale);
    }
    if (out.temporalJitterEnabled !== undefined) {
      renderer.temporal_jitter_enabled = out.temporalJitterEnabled;
    }
    if (out.bloomEnabled !== undefined) {
      renderer.bloom_enabled = out.bloomEnabled;
    }
    if (out.autoExposureEnabled !== undefined) {
      renderer.setAutoExposure(out.autoExposureEnabled, out.fixedExposure);
    } else if (out.fixedExposure !== undefined) {
      renderer.setFixedExposure(out.fixedExposure);
    }
    if (out.toneMapping !== undefined) {
      renderer.setToneMapping(out.toneMapping);
    }
    if (out.presentationExposure !== undefined) {
      renderer.setPresentationExposure(out.presentationExposure);
    }
    if (out.debugView !== undefined) {
      renderer.render_debug_view = out.debugView;
    }
    appliedSections.push("output");
  }

  if (preset.geometry) {
    const geom = preset.geometry;
    if (renderer) {
      if (geom.sseThreshold !== undefined) {
        renderer.packed_visibility_sse_threshold = geom.sseThreshold;
      }
      if (geom.hzbEnabled !== undefined) {
        renderer.packed_visibility_hzb_enabled = geom.hzbEnabled;
      }
      if (geom.currentHzbLateRecheck !== undefined) {
        renderer.packed_visibility_current_hzb_late_recheck_enabled = geom.currentHzbLateRecheck;
      }
      if (geom.motionSseScale !== undefined) {
        renderer.packed_visibility_motion_sse_scale = geom.motionSseScale;
      }
      if (geom.peripherySseBoost !== undefined) {
        renderer.packed_visibility_periphery_sse_boost = Math.max(0, geom.peripherySseBoost);
      }
    }
    if (scene) {
      if (geom.impostorSwitchPixels !== undefined) {
        scene.impostorSwitchPixels = geom.impostorSwitchPixels;
      }
      if (geom.impostorHysteresis !== undefined) {
        scene.impostorHysteresis = geom.impostorHysteresis;
      }
      if (geom.minInstancePixels !== undefined) {
        scene.minInstancePixels = geom.minInstancePixels;
      }
    }
    appliedSections.push("geometry");
  }

  if (preset.lighting) {
    const lit = preset.lighting;
    if (renderer) {
      if (lit.shadowVisibilityEnabled !== undefined) {
        renderer.shadowVisibilityEnabled = lit.shadowVisibilityEnabled;
      }
      if (lit.vsm) {
        renderer.setVsmSettings(lit.vsm);
      }
      if (lit.ao) {
        renderer.setAmbientOcclusionSettings(lit.ao);
      }
      if (lit.sssr) {
        renderer.setScreenSpaceReflectionsSettings(lit.sssr);
      }
      if (lit.gi) {
        renderer.setGlobalIlluminationSettings(lit.gi);
      }
    }
    if (scene && lit.contactShadows && scene.contactShadows) {
      Object.assign(scene.contactShadows, lit.contactShadows);
    }
    if (scene && lit.lights) {
      const existingByName = new Map<string, Light>();
      for (const light of scene.lights.elements) {
        if (light.name) {
          existingByName.set(light.name, light);
        }
      }
      const keepManagedNames = new Set<string>();
      for (const spec of lit.lights) {
        let light = existingByName.get(spec.name);
        if (light && classifyLightKind(light) !== spec.kind) {
          scene.remove(light);
          light = undefined;
        }
        if (!light) {
          light = createLightByKind(spec.kind);
          light.name = spec.name;
          scene.add(light);
          if (spec.managedByEcp) {
            target.managedLightNames?.add(spec.name);
          }
        }
        if (spec.managedByEcp) {
          keepManagedNames.add(spec.name);
        }
        applyLightSpecToInstance(light, spec);
      }
      if (target.managedLightNames) {
        for (const managedName of [...target.managedLightNames]) {
          if (!keepManagedNames.has(managedName)) {
            const stale = existingByName.get(managedName);
            if (stale) {
              scene.remove(stale);
            }
            target.managedLightNames.delete(managedName);
          }
        }
      }
    }
    appliedSections.push("lighting");
  }

  if (preset.exposure && renderer) {
    renderer.setExposureSettings(preset.exposure);
    appliedSections.push("exposure");
  }

  if (preset.postProcess && scene?.postProcess) {
    scene.postProcess.set(preset.postProcess);
    appliedSections.push("postProcess");
  }

  if (preset.environment && scene) {
    const envBlock = preset.environment;
    if (envBlock.physicalEnvironment && scene.physical_environment) {
      const pe = envBlock.physicalEnvironment;
      const dest = scene.physical_environment;
      if (pe.source !== undefined) {
        dest.setSource(pe.source);
      }
      if (pe.solarEnabled !== undefined) {
        dest.setSolarEnabled(pe.solarEnabled);
      }
      if (pe.sunDirectionWorld !== undefined) {
        dest.setSun(pe.sunDirectionWorld, pe.sunIrradiance ?? dest.sunIrradiance);
      }
      if (pe.skyLuminanceScale !== undefined) {
        dest.setSkyLuminanceScale(pe.skyLuminanceScale);
      }
      if (pe.skyIblScale !== undefined) {
        dest.setSkyIblScale(pe.skyIblScale);
      }
      if (pe.optical) {
        dest.setOpticalProfile(pe.optical);
      }
      if (pe.lightingDiagnostic !== undefined || pe.aerialPerspectiveEnabled !== undefined) {
        dest.setLightingDiagnostic(
          pe.lightingDiagnostic ?? dest.lightingDiagnostic,
          pe.aerialPerspectiveEnabled ?? dest.aerialPerspectiveEnabled
        );
      }
    }
    if (envBlock.volumetrics && scene.volumetrics) {
      if (envBlock.volumetrics.heightFog) {
        scene.volumetrics.configureHeight(envBlock.volumetrics.heightFog);
      }
      if (envBlock.volumetrics.lightShafts) {
        scene.volumetrics.configureLightShafts(envBlock.volumetrics.lightShafts);
      }
    }
    if (envBlock.weather && scene.weather) {
      const w = envBlock.weather;
      if (w.enabled === false) {
        scene.weather.disable();
      } else if (w.enabled === true) {
        scene.weather.enable(w.preset);
      }
      if (w.enabled !== false) {
        if (w.preset) {
          scene.weather.setPreset(w.preset);
        }
        if (w.astronomyConfig) {
          scene.weather.setAstronomy(w.astronomyConfig);
        }
        if (w.timeOfDay !== undefined && Number.isFinite(w.timeOfDay)) {
          scene.weather.setTimeOfDay(w.timeOfDay);
        }
        if (w.controls) {
          scene.weather.configure(w.controls);
        }
        if (w.surface) {
          scene.weather.setInertiaState(w.surface);
        }
      }
    }
    appliedSections.push("environment");
  }

  if (preset.materialOverrides && preset.materialOverrides.length > 0 && scene) {
    const materials = collectSceneMaterials(scene, renderer);
    const byName = new Map<string, StandardMaterial[]>();
    for (let i = 0; i < materials.length; i++) {
      const mat = materials[i]!;
      const canonical = mat.name && mat.name.trim().length > 0 ? mat.name : `Material#${i}`;
      const list = byName.get(canonical) ?? [];
      list.push(mat);
      byName.set(canonical, list);
      if (canonical !== `Material#${i}`) {
        const idxList = byName.get(`Material#${i}`) ?? [];
        idxList.push(mat);
        byName.set(`Material#${i}`, idxList);
      }
    }
    for (const override of preset.materialOverrides) {
      const matches = byName.get(override.name);
      if (!matches || matches.length === 0) {
        warnings.push(`Material override target '${override.name}' was not found in scene`);
        continue;
      }
      for (const mat of matches) {
        applyMaterialOverrideToMaterial(mat, override);
      }
      target.recordMaterialOverride?.(override);
    }
    appliedSections.push("materialOverrides");
  }

  renderer?.invalidateTemporalHistory();
  return {
    schema: typeof rawPreset.schema === "string" ? rawPreset.schema : "eengine-scene-preset-v2",
    appliedSections,
    warnings
  };
}

export function computeSceneWorldBounds(
  scene: Scene,
  nodeFilter?: string,
  renderer?: Renderer
): { min: Vec3Tuple; max: Vec3Tuple; center: Vec3Tuple; radius: number; meshCount: number; source: "scene-graph" | "cooked-virtual-geometry" } | null {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let meshCount = 0;

  const filterLower = nodeFilter ? nodeFilter.toLowerCase() : null;
  const visit = (node: Mesh & { children?: readonly unknown[]; bounding_box?: { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } } }): void => {
    const isMesh = (node as unknown as { isMesh?: boolean }).isMesh === true;
    const matches = !filterLower || (node.name && node.name.toLowerCase().includes(filterLower));
    if (isMesh && matches) {
      const aabb = (node as unknown as { aabb?: { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } } }).aabb ?? node.bounding_box;
      if (aabb && Number.isFinite(aabb.min.x) && Number.isFinite(aabb.max.x)) {
        minX = Math.min(minX, aabb.min.x);
        minY = Math.min(minY, aabb.min.y);
        minZ = Math.min(minZ, aabb.min.z);
        maxX = Math.max(maxX, aabb.max.x);
        maxY = Math.max(maxY, aabb.max.y);
        maxZ = Math.max(maxZ, aabb.max.z);
        meshCount++;
      } else {
        const m = node.worldMatrix;
        if (m && m.length >= 16 && Number.isFinite(m[12]!)) {
          minX = Math.min(minX, m[12]! - 0.5);
          minY = Math.min(minY, m[13]! - 0.5);
          minZ = Math.min(minZ, m[14]! - 0.5);
          maxX = Math.max(maxX, m[12]! + 0.5);
          maxY = Math.max(maxY, m[13]! + 0.5);
          maxZ = Math.max(maxZ, m[14]! + 0.5);
          meshCount++;
        }
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        if (child && typeof child === "object") {
          visit(child as typeof node);
        }
      }
    }
  };
  for (const root of scene.root.children) {
    visit(root as unknown as Parameters<typeof visit>[0]);
  }
  let boundsSource: "scene-graph" | "cooked-virtual-geometry" = "scene-graph";
  if (meshCount === 0 && renderer) {
    const pubSource = renderer.graphics.render_world_if_created?.publicationSource(scene);
    if (pubSource && pubSource.count > 0) {
      boundsSource = "cooked-virtual-geometry";
      const hasAabb =
        pubSource.boundsMin !== undefined &&
        pubSource.boundsMax !== undefined &&
        pubSource.boundsMin.length >= pubSource.count * 3 &&
        pubSource.boundsMax.length >= pubSource.count * 3;
      for (let i = 0; i < pubSource.count; i++) {
        if (filterLower) {
          const matIdx = pubSource.materialIndices[i];
          const matName = matIdx !== undefined ? (pubSource.materials[matIdx]?.name ?? "") : "";
          const instName = `cookedinstance#${i}`;
          if (!instName.includes(filterLower) && !matName.toLowerCase().includes(filterLower)) {
            continue;
          }
        }
        if (hasAabb) {
          const o = i * 3;
          const x0 = pubSource.boundsMin![o]!;
          const y0 = pubSource.boundsMin![o + 1]!;
          const z0 = pubSource.boundsMin![o + 2]!;
          const x1 = pubSource.boundsMax![o]!;
          const y1 = pubSource.boundsMax![o + 1]!;
          const z1 = pubSource.boundsMax![o + 2]!;
          if (Number.isFinite(x0) && Number.isFinite(x1)) {
            minX = Math.min(minX, x0);
            minY = Math.min(minY, y0);
            minZ = Math.min(minZ, z0);
            maxX = Math.max(maxX, x1);
            maxY = Math.max(maxY, y1);
            maxZ = Math.max(maxZ, z1);
            meshCount++;
          }
        } else if (pubSource.boundsSpheres.length >= (i + 1) * 4) {
          const o = i * 4;
          const sx = pubSource.boundsSpheres[o]!;
          const sy = pubSource.boundsSpheres[o + 1]!;
          const sz = pubSource.boundsSpheres[o + 2]!;
          const sr = Math.max(0, pubSource.boundsSpheres[o + 3]!);
          if (Number.isFinite(sx) && Number.isFinite(sr)) {
            minX = Math.min(minX, sx - sr);
            minY = Math.min(minY, sy - sr);
            minZ = Math.min(minZ, sz - sr);
            maxX = Math.max(maxX, sx + sr);
            maxY = Math.max(maxY, sy + sr);
            maxZ = Math.max(maxZ, sz + sr);
            meshCount++;
          }
        }
      }
    }
  }
  if (meshCount === 0 || !Number.isFinite(minX)) {
    return null;
  }
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const radius = Math.max(1e-3, Math.hypot(maxX - cx, maxY - cy, maxZ - cz));
  return {
    min: roundVec3(minX, minY, minZ, 4),
    max: roundVec3(maxX, maxY, maxZ, 4),
    center: roundVec3(cx, cy, cz, 4),
    radius: roundNum(radius, 4),
    meshCount,
    source: boundsSource
  };
}
