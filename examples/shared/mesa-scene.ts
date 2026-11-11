import { Scene, StandardMaterial, Texture, TextureImage } from "../../engine/src/index.ts";
import { Sampler2D } from "../../engine/src/texture/Sampler2D.ts";
import { TextureFilterType } from "../../engine/src/texture/TextureFilterType.ts";

export const GROUND_HALF_EXTENT = 15_000;
const GROUND_SIZE = GROUND_HALF_EXTENT * 2;
const GROUND_GRID_TILE_CELLS = 10;
const GROUND_GRID_TILE_PIXELS = 1_280;
// Balance the Takram solar photometric weights at this scene's sun elevation.
// The atmosphere LUT keeps its physical sky tint; this input neutralizes the
// direct-sun contribution so white materials do not turn pink.
export const SUN_IRRADIANCE = [1.04, 1.48, 1.6] as const;

export const MESA_CAMERA = Object.freeze({
  position: Object.freeze({ x: 4.4, y: 2.6, z: 7.2 }),
  target: Object.freeze({ x: 0, y: 0.5, z: 0.25 }),
  fovDegrees: 60,
  near: 0.1,
  far: 500
});

export const MESA_RENDER_SETTINGS = Object.freeze({
  fixedExposure: 3.2,
  renderScale: 0.7,
  hzb: true,
  sse: 0.5,
  antiAliasing: true,
  cameraJitter: true,
  dynamicClearSkyIblUpdates: true,
  clearSkyProbeHorizontalStepMeters: 400,
  clearSkyProbeVerticalStepMeters: 20
});

export type LightingDiagnostic =
  "all" | "background-only" | "diffuse-only" | "specular-only" | "direct-only" | "aerial-only";

export type GroundGridSpacingMeters = 1 | 10;

export interface GroundSceneSettings {
  baseColor: string;
  roughness: number;
  metallic: number;
  gridBackgroundColor: string;
  gridMinorColor: string;
  gridMajorColor: string;
}

export const GROUND_SCENE_DEFAULTS: Readonly<GroundSceneSettings> = Object.freeze({
  baseColor: "#d8d8ce",
  roughness: 0.87,
  metallic: 0.07,
  gridBackgroundColor: "#fcfdfe",
  gridMinorColor: "#c9c9c9",
  gridMajorColor: "#000000"
});

export interface SkySceneSettings {
  sunAzimuth: number;
  sunElevation: number;
  sunScale: number;
  skyScale: number;
  aerial: boolean;
  lightingView: LightingDiagnostic;
}

export const SKY_SCENE_DEFAULTS: Readonly<SkySceneSettings> = Object.freeze({
  sunAzimuth: 125,
  sunElevation: 42,
  sunScale: 2,
  skyScale: 2.5,
  aerial: true,
  lightingView: "all"
});

function srgbToLinear(value: number): number {
  const normalized = value / 255;
  return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
}

function setMaterialColor(value: StandardMaterial, hex: number): void {
  value.diffuse_color.set(
    srgbToLinear((hex >>> 16) & 0xff),
    srgbToLinear((hex >>> 8) & 0xff),
    srgbToLinear(hex & 0xff),
    1
  );
}

function parseHexColor(value: string): readonly [number, number, number] {
  const match = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (!match) throw new RangeError(`Expected #rrggbb color, received '${value}'`);
  const hex = Number.parseInt(match[1]!, 16);
  return [(hex >>> 16) & 0xff, (hex >>> 8) & 0xff, hex & 0xff];
}

function parseHexNumber(value: string): number {
  const [red, green, blue] = parseHexColor(value);
  return (red << 16) | (green << 8) | blue;
}

export function createGroundGridPreviewTexture(settings: GroundSceneSettings): Texture {
  const sampler = Sampler2D.uint8(4, GROUND_GRID_TILE_PIXELS, GROUND_GRID_TILE_PIXELS);
  const pixelsPerCell = GROUND_GRID_TILE_PIXELS / GROUND_GRID_TILE_CELLS;
  const background = [...parseHexColor(settings.gridBackgroundColor), 255] as const;
  const minorLine = [...parseHexColor(settings.gridMinorColor), 255] as const;
  const majorLine = [...parseHexColor(settings.gridMajorColor), 255] as const;
  for (let y = 0; y < GROUND_GRID_TILE_PIXELS; y++) {
    for (let x = 0; x < GROUND_GRID_TILE_PIXELS; x++) {
      const onMajorLine = x < 1 || y < 1;
      const onMinorLine = x % pixelsPerCell < 1 || y % pixelsPerCell < 1;
      const color = onMajorLine ? majorLine : onMinorLine ? minorLine : background;
      const offset = (y * GROUND_GRID_TILE_PIXELS + x) * 4;
      sampler.data[offset] = color[0];
      sampler.data[offset + 1] = color[1];
      sampler.data[offset + 2] = color[2];
      sampler.data[offset + 3] = color[3];
    }
  }
  const image = TextureImage.fromSampler2D(sampler);
  image.color_space = 1;
  const texture = Texture.from(image);
  texture.label = "Runtime ground grid preview";
  texture.wrapS = 1;
  texture.wrapT = 1;
  texture.minFilter = TextureFilterType.Linear;
  texture.magFilter = TextureFilterType.Linear;
  texture.mipmapFilter = TextureFilterType.Linear;
  return texture;
}

function groundGridUvScale(spacingMeters: GroundGridSpacingMeters): number {
  return GROUND_SIZE / (spacingMeters * GROUND_GRID_TILE_CELLS);
}

function applyEnvironment(scene: Scene, settings: SkySceneSettings): void {
  const elevation = (settings.sunElevation * Math.PI) / 180;
  const azimuth = (settings.sunAzimuth * Math.PI) / 180;
  scene.physical_environment.setSun(
    [Math.sin(azimuth) * Math.cos(elevation), Math.sin(elevation), Math.cos(azimuth) * Math.cos(elevation)],
    [
      SUN_IRRADIANCE[0] * settings.sunScale,
      SUN_IRRADIANCE[1] * settings.sunScale,
      SUN_IRRADIANCE[2] * settings.sunScale
    ]
  );
  scene.physical_environment.setSkyLuminanceScale(settings.skyScale);
  scene.physical_environment.setLightingDiagnostic(settings.lightingView, settings.aerial);
}

export function createSkyScene() {
  const scene = new Scene();
  let groundMaterial: StandardMaterial | undefined;
  let groundSettings: GroundSceneSettings = { ...GROUND_SCENE_DEFAULTS };
  let groundGridSpacingMeters: GroundGridSpacingMeters = 1;
  const metadata = {
    sceneName: "Mesa Commons",
    units: "metres",
    groundHalfExtentMetres: GROUND_HALF_EXTENT,
    sceneScale: 1,
    instances: 0,
    triangles: 0,
    offlineCooked: true
  };

  const setGroundMaterial = (
    settings: Pick<GroundSceneSettings, "baseColor" | "roughness" | "metallic">
  ): void => {
    groundSettings = {
      ...groundSettings,
      baseColor: settings.baseColor,
      roughness: settings.roughness,
      metallic: settings.metallic
    };
    if (!groundMaterial) return;
    setMaterialColor(groundMaterial, parseHexNumber(settings.baseColor));
    groundMaterial.roughness_factor = settings.roughness;
    groundMaterial.metallic_factor = settings.metallic;
  };

  const setGroundGridColors = (
    settings: Pick<GroundSceneSettings, "gridBackgroundColor" | "gridMinorColor" | "gridMajorColor">
  ): void => {
    if (
      groundSettings.gridBackgroundColor === settings.gridBackgroundColor &&
      groundSettings.gridMinorColor === settings.gridMinorColor &&
      groundSettings.gridMajorColor === settings.gridMajorColor
    ) {
      return;
    }
    groundSettings = {
      ...groundSettings,
      gridBackgroundColor: settings.gridBackgroundColor,
      gridMinorColor: settings.gridMinorColor,
      gridMajorColor: settings.gridMajorColor
    };
    if (groundMaterial) {
      groundMaterial.texture_albedo = createGroundGridPreviewTexture(groundSettings);
    }
  };

  const setGroundGridSpacing = (spacingMeters: GroundGridSpacingMeters): void => {
    if (spacingMeters !== 1 && spacingMeters !== 10) {
      throw new RangeError("Ground grid spacing must be 1 or 10 metres");
    }
    groundGridSpacingMeters = spacingMeters;
    const uvScale = groundGridUvScale(spacingMeters);
    if (groundMaterial) groundMaterial.base_color_uv_scale = [uvScale, uvScale];
  };
  const attachMaterials = (materials: readonly StandardMaterial[]): void => {
    const offlineGround = materials[0];
    if (!offlineGround?.texture_albedo) {
      throw new Error("Offline scene is missing its textured ground material");
    }
    groundMaterial = offlineGround;
    groundMaterial.name = "Editable offline ground";
    setGroundMaterial(groundSettings);
    setGroundGridSpacing(groundGridSpacingMeters);
  };

  const setOfflineMetadata = (value: { instances: number; triangles: number }): void => {
    metadata.instances = value.instances;
    metadata.triangles = value.triangles;
  };

  let applied: SkySceneSettings | undefined;
  const apply = (settings: SkySceneSettings): void => {
    if (
      !applied ||
      applied.sunAzimuth !== settings.sunAzimuth ||
      applied.sunElevation !== settings.sunElevation ||
      applied.sunScale !== settings.sunScale ||
      applied.skyScale !== settings.skyScale ||
      applied.aerial !== settings.aerial ||
      applied.lightingView !== settings.lightingView
    ) {
      applyEnvironment(scene, settings);
    }
    applied = { ...settings };
  };
  apply({ ...SKY_SCENE_DEFAULTS });

  return {
    scene,
    apply,
    attachMaterials,
    setOfflineMetadata,
    setGroundMaterial,
    setGroundGridColors,
    setGroundGridSpacing,
    get groundGridSpacingMeters(): GroundGridSpacingMeters {
      return groundGridSpacingMeters;
    },
    metadata
  };
}
