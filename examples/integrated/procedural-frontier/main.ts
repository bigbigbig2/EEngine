/**
 * Procedural Frontier · 方案 A+B 混合 AAA 林地工业前哨站与高山针叶林
 *
 * True AAA Hybrid Pipeline (Scheme A Compact Instanced Photogrammetry + Scheme B Procedural Ecology):
 * - Offline Cook (`npm --prefix examples run prepare:procedural-frontier`):
 *   2.44 GiB raw Poly Haven CC0 studio photogrammetry (modular brick factory facade, fire escape,
 *   gantry crane, chainlink fence, utility poles, vehicles, machinery, alpine firs, mossy cliffs &
 *   boulders, 3D ferns/moss/bark) -> Blender 5.2 instanced assembly -> native EEngine `OEGPACK V5`
 *   Virtual Geometry + Resident BC7/BC5 + SVT terrain + 6 whole-tree `8×8 @ 128px` 64-ray AO
 *   Octahedral Impostors + Channel-B 3D PBR GroundCover pack.
 * - Live Runtime:
 *   - 4K/2K SVT macro terrain + 3×2K BC7/BC5 height-blended detail splat via Native `AppearanceGraph`
 *   - Lockstep `ImpostorProxyFollower` across 800+ instanced photogrammetry alpine firs
 *   - Dense 5-segment curved meadow grass + 8 real scanned 3D PBR understory layers with live browser
 *     ecological re-scatter
 *   - Physically motivated local `SpotLight` / `PointLight` fixtures at exact Blender-exported anchors
 *   - Full EEngine AAA Stack: Surface Cache GI, XeGTAO, SSSR, VSM, Bend Contact Shadows, Hillaire
 *     atmosphere, 64³ clouds, Godot 4 Froxel mist & light shafts, W7 surface wetness/puddles/snow, AgX
 */

import {
  AppearanceGraphBuilder,
  AppearanceMaterialDefinition,
  type AppearanceRef,
  type CookedModelImpostorBinding,
  type CoverageMipLevel,
  FirstPersonControls,
  GroundCoverLayer,
  type GroundCoverMeshPrototype,
  GroundCoverSurface,
  OrbitControls,
  PerspectiveCamera,
  PointLight,
  type PrebakedOctahedralImpostorLayer,
  type RenderDebugView,
  Renderer,
  Scene,
  SpotLight,
  type StandardMaterial,
  WEATHER_AUTO_EXPOSURE_SETTINGS,
  type WeatherPresetId,
  snapshotAppearanceTexture
} from "../../../engine/src/index.ts";
import { loadAssetRelease } from "../../../engine/src/loaders/loadAssetRelease.ts";
import { globalIlluminationSettings } from "../../../engine/src/render/gi/GlobalIlluminationSettings.ts";
import { loadCookedScene } from "../../lib/cooked-scene.ts";
import { AO_DEMO_PRESET } from "../../shared/ao-preset.ts";
import { ExampleDebugPanel } from "../../shared/debug-panel.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import { ExampleFramePacing } from "../../shared/frame-pacing.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { mountLibraryPanel } from "../../shared/panel-runtime.ts";
import { createPerformanceCapture } from "../../shared/performance-capture.ts";
import type { WeatherPanelController } from "../../shared/weather-controls.ts";
import { computeFrontierGroundCoverDensityRgba } from "./frontier-world.mjs";

type ViewpointId = "hero-outpost" | "wet-apron" | "forest-canopy" | "tower-macro" | "aerial-valley";
type FrontierWeatherId =
  | "morningMist"
  | "fairCumulus"
  | "goldenDusk"
  | "lightRain"
  | "storm"
  | "moonlitNight"
  | "heavySnow";
type FrontierQualityTier = "balanced" | "ultra";
type FrontierLightMode = "auto" | "on" | "off";
type NavMode = "orbit" | "walk";
type GroundCoverGroupKey = "meadow" | "fern" | "moss" | "litter";

interface ViewpointSpec {
  readonly id: ViewpointId;
  readonly label: string;
  readonly eye: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly fov: number;
}

interface LightAnchorSpec {
  readonly id: string;
  readonly type: "spot" | "point";
  readonly pos: readonly [number, number, number];
  readonly target?: readonly [number, number, number];
  readonly color: readonly [number, number, number];
  readonly intensity: number;
  readonly range: number;
  readonly angleDeg?: number;
  readonly castShadow?: boolean;
}

interface FrontierOfflineMeta {
  readonly schema: string;
  readonly seed: number;
  readonly releaseId: string;
  readonly foliageMaterialIndices: readonly number[];
  readonly firMaterialIndices?: readonly number[];
  readonly glassMaterialIndices?: readonly number[];
  readonly terrainMaterialIndices?: {
    readonly main?: number;
    readonly detailMeadow?: number;
    readonly detailForest?: number;
    readonly detailTrail?: number;
  };
  readonly impostorByModel: Readonly<Record<string, CookedModelImpostorBinding>>;
  readonly terrainDetailMeans?: {
    readonly meadow: readonly [number, number, number];
    readonly forest: readonly [number, number, number];
    readonly trail: readonly [number, number, number];
  };
  readonly lightAnchors: readonly LightAnchorSpec[];
  readonly viewpoints: readonly ViewpointSpec[];
  readonly stats: {
    readonly worldSizeMeters: number;
    readonly terrainGridRes: number;
    readonly models: number;
    readonly placements: number;
    readonly impostorSpecies: number;
    readonly groundCoverMeshes: number;
    readonly totalUniqueTriangles: number;
    readonly trees: number;
    readonly shrubs: number;
    readonly boulders: number;
    readonly cliffs: number;
    readonly deadwood: number;
    readonly rawSourceMiB: number;
    readonly cookedReleaseMiB: number;
    readonly compressionRatio: number;
  };
}

interface PrebakedImpostorAtlasMeta {
  readonly schema?: string;
  readonly encoding?: "webp-opaque-rgb" | "raw";
  readonly gridSize: number;
  readonly cellSize: number;
  readonly atlasSize: number;
  readonly layers: readonly {
    readonly layerIndex: number;
    readonly name: string;
    readonly center: readonly [number, number, number];
    readonly radius: number;
    readonly alphaCutoff: number;
    readonly subsurfaceColor: readonly [number, number, number];
    readonly subsurfaceWeight: number;
    readonly subsurfacePower: number;
    readonly subsurfaceThickness: number;
    readonly depthScale: number;
    readonly albedoRgbOffset?: number;
    readonly albedoRgbBytes?: number;
    readonly normalRgbOffset?: number;
    readonly normalRgbBytes?: number;
    readonly ormRgbOffset?: number;
    readonly ormRgbBytes?: number;
    readonly canopyVisRgbOffset?: number;
    readonly canopyVisRgbBytes?: number;
    readonly alphaPack1Offset?: number;
    readonly alphaPack1Bytes?: number;
    readonly alphaPack2Offset?: number;
    readonly alphaPack2Bytes?: number;
    readonly canopyVolumeOffset?: number;
    readonly canopyVolumeBytes?: number;
    readonly planeBytes: number;
  }[];
}

interface BakedGroundCoverTextureSetMeta {
  readonly width: number;
  readonly height: number;
  readonly alphaCutoff: number;
  readonly albedoOffset: number;
  readonly albedoBytes: number;
  readonly alphaOffset: number | null;
  readonly alphaBytes: number;
  readonly normalOffset: number | null;
  readonly normalBytes: number;
}

interface BakedGroundCoverMeta {
  readonly schema?: string;
  readonly geomGzipOffset: number;
  readonly geomGzipBytes: number;
  readonly terrain: {
    readonly originX: number;
    readonly originZ: number;
    readonly sizeX: number;
    readonly sizeZ: number;
    readonly gridRes: number;
    readonly minHeight: number;
    readonly maxHeight: number;
    readonly heightOffset: number;
    readonly heightBytes: number;
    readonly densityWidth: number;
    readonly densityHeight: number;
    readonly densityOffset: number;
    readonly densityBytes: number;
    readonly albedoWidth: number;
    readonly albedoHeight: number;
    readonly albedoWebpOffset: number;
    readonly albedoWebpBytes: number;
    readonly liveRegionsOffset: number;
    readonly liveRegionsBytes: number;
    readonly liveRoadOffset: number;
    readonly liveRoadBytes: number;
    readonly liveCreekOffset: number;
    readonly liveCreekBytes: number;
    readonly livePadOffset: number;
    readonly livePadBytes: number;
  };
  readonly textureSets: readonly BakedGroundCoverTextureSetMeta[];
  readonly meshes: readonly {
    readonly key: string;
    readonly name: string;
    readonly alphaCutoff: number;
    readonly textureSetIndex: number;
    readonly posOffset: number;
    readonly posBytes: number;
    readonly normOffset: number;
    readonly normBytes: number;
    readonly uvOffset: number;
    readonly uvBytes: number;
    readonly idxOffset: number;
    readonly idxBytes: number;
  }[];
}

interface WeatherMeta {
  readonly id: FrontierWeatherId;
  readonly label: string;
  readonly timeOfDay: number;
  readonly cloudCoverage?: number;
  readonly cloudsEnabled: boolean;
  readonly fogEnabled: boolean;
  readonly lightShaftsEnabled: boolean;
  readonly wetnessOverride?: number;
  readonly puddleOverride?: number;
  readonly snowOverride?: number;
  readonly lightScale: number;
}

const FRONTIER_WEATHERS: Readonly<Record<FrontierWeatherId, WeatherMeta>> = {
  fairCumulus: {
    id: "fairCumulus",
    label: "1 · 高山斜阳林谷（默认）",
    timeOfDay: 16.75,
    cloudCoverage: 0.28,
    cloudsEnabled: true,
    fogEnabled: false,
    lightShaftsEnabled: false,
    wetnessOverride: 0.14,
    puddleOverride: 0.0,
    lightScale: 0.25
  },
  morningMist: {
    id: "morningMist",
    label: "2 · 太平洋西北破晓金雾",
    timeOfDay: 7.45,
    cloudsEnabled: true,
    fogEnabled: true,
    lightShaftsEnabled: true,
    wetnessOverride: 0.36,
    puddleOverride: 0.04,
    lightScale: 0.68
  },
  goldenDusk: {
    id: "goldenDusk",
    label: "3 · 暮光林谷与前哨暖灯",
    timeOfDay: 18.08,
    cloudsEnabled: true,
    fogEnabled: true,
    lightShaftsEnabled: true,
    wetnessOverride: 0.32,
    puddleOverride: 0.06,
    lightScale: 0.95
  },
  lightRain: {
    id: "lightRain",
    label: "4 · 细雨湿润镜面反射",
    timeOfDay: 14.0,
    cloudsEnabled: true,
    fogEnabled: true,
    lightShaftsEnabled: false,
    wetnessOverride: 0.90,
    puddleOverride: 0.62,
    lightScale: 0.90
  },
  storm: {
    id: "storm",
    label: "5 · 林海雷暴警戒",
    timeOfDay: 17.2,
    cloudsEnabled: true,
    fogEnabled: true,
    lightShaftsEnabled: false,
    wetnessOverride: 1.0,
    puddleOverride: 0.78,
    lightScale: 1.2
  },
  moonlitNight: {
    id: "moonlitNight",
    label: "6 · 深夜探照灯警戒",
    timeOfDay: 22.8,
    cloudsEnabled: true,
    fogEnabled: true,
    lightShaftsEnabled: false,
    wetnessOverride: 0.45,
    puddleOverride: 0.20,
    lightScale: 1.45
  },
  heavySnow: {
    id: "heavySnow",
    label: "7 · 高山暴雪银装",
    timeOfDay: 13.5,
    cloudsEnabled: true,
    fogEnabled: true,
    lightShaftsEnabled: false,
    wetnessOverride: 0.20,
    puddleOverride: 0.0,
    snowOverride: 0.85,
    lightScale: 0.85
  }
};

const COOKED_BASE = new URL("/__proc-frontier-cooked/", window.location.origin).href;
const query = new URLSearchParams(window.location.search);

const canvasElement = document.querySelector<HTMLCanvasElement>("#viewport");
if (!canvasElement) throw new Error("Missing #viewport canvas");
const canvas: HTMLCanvasElement = canvasElement;

const scene = new Scene();
const camera = new PerspectiveCamera({
  fovDegrees: 46,
  near: 0.22,
  far: 1600,
  aspect: Math.max(1, window.innerWidth) / Math.max(1, window.innerHeight)
});
const orbit = new OrbitControls(camera, canvas);
const walk = new FirstPersonControls(camera, canvas);
orbit.enabled = false;
orbit.minDistance = 0.6;
orbit.maxDistance = 260;
walk.enabled = true;
walk.movementSpeed = 7.5;
walk.lookSpeed = 0.16;
walk.dampingFactor = 0.35;
walk.enableSpeedWheel = true;

const panel = new ExampleDebugPanel({
  title: "Procedural Frontier",
  subtitle: "方案 A+B 混合 AAA · 摄影测量 + 实时程序化生态"
});
panel.setEnabled(false);

const loader = new ExampleLoadingScreen({
  name: document.title,
  mode: "cooked",
  scene: () => scene
});

let renderer: Renderer | undefined;
let cooked: Awaited<ReturnType<typeof loadCookedScene>> | undefined;
let pacing: ExampleFramePacing | undefined;
let disposeDevTools: (() => void) | undefined;
let weatherPanelCtrl: WeatherPanelController | undefined;

const abort = new AbortController();
const errors: string[] = [];
const foliageMaterials = new Set<StandardMaterial>();
const mountedLights: { light: PointLight | SpotLight; baseIntensity: number; baseShadow: boolean }[] = [];

const gcGroups: Record<
  GroundCoverGroupKey,
  { layer: GroundCoverLayer; baseCellSize: number; baseMaxDistance: number; baseFadeStart: number }[]
> = {
  meadow: [],
  fern: [],
  moss: [],
  litter: []
};
const gcGroupEnabled: Record<GroundCoverGroupKey, boolean> = {
  meadow: true,
  fern: true,
  moss: true,
  litter: true
};
let gcMasterEnabled = true;

interface LiveBiomeSource {
  readonly originX: number;
  readonly originZ: number;
  readonly sizeX: number;
  readonly sizeZ: number;
  readonly gridRes: number;
  readonly worldHeights: Float32Array;
  readonly terrainAlbedo: Uint8Array;
  readonly albedoWidth: number;
  readonly albedoHeight: number;
  readonly regions: Uint8Array;
  readonly roadMask: Uint8Array;
  readonly creekMask: Uint8Array;
  readonly padMask: Uint8Array;
}

let liveBiomeSource: LiveBiomeSource | null = null;
let frontierMeta: FrontierOfflineMeta | null = null;
let viewpoints: readonly ViewpointSpec[] = [];
let selectedViewpoint: ViewpointId = "hero-outpost";
let selectedWeather: FrontierWeatherId = "fairCumulus";
let activeQualityTier: FrontierQualityTier = "balanced";
let localLightMode: FrontierLightMode = "auto";
let localLightMultiplier = 1.0;
let localLightShadowsEnabled = true;
let navMode: NavMode = "walk";
let weatherPlaying = query.get("play") !== "0";
let liveGrassSeed = 7429;
let liveMeadowDensity = 1.0;
let liveFernDensity = 1.0;
let liveMossDensity = 1.0;
let needleTranslucencyWeight = 0.54;
let gcDistanceScale = 1.0;
let gcDensityScale = 1.0;

let ready = false;
let closed = false;
let failure: string | null = null;
const startedAt = performance.now();
let firstFrameMs: number | null = null;
let bootMs: number | null = null;
let impostorUploadMs = 0;
let groundCoverSetupMs = 0;
let lastRescatterMs = 0;
let bakedImpostorCount = 0;
let terrainSplatApplied = false;
let smoothedFps = 0;
let lastFrameAt = 0;
let statusPre: HTMLPreElement | null = null;

function fail(err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  if (!errors.includes(msg)) errors.push(msg);
  if (!failure) failure = msg;
  console.error("[procedural-frontier]", err);
  loader.fail(err);
  panel.invalidate();
}

async function gunzipSlice(buf: ArrayBuffer, offset: number, bytes: number): Promise<ArrayBuffer> {
  const slice = new Uint8Array(buf, offset, bytes);
  const stream = new Blob([slice]).stream().pipeThrough(new DecompressionStream("gzip"));
  return await new Response(stream).arrayBuffer();
}

/** Decodes an opaque (A=255) WebP slice to raw RGBA8 without any Canvas 2D alpha premultiplication loss. */
async function decodeOpaqueWebpRgba(
  buf: ArrayBuffer,
  offset: number,
  bytes: number
): Promise<{ readonly width: number; readonly height: number; readonly data: Uint8Array }> {
  const blob = new Blob([new Uint8Array(buf, offset, bytes)], { type: "image/webp" });
  const bmp = await createImageBitmap(blob);
  const width = bmp.width;
  const height = bmp.height;
  const off = new OffscreenCanvas(width, height);
  const ctx = off.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(bmp, 0, 0);
  const imgData = ctx.getImageData(0, 0, width, height);
  bmp.close();
  return {
    width,
    height,
    data: new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength)
  };
}

function buildCoverageMipChainFast(
  rgba: Uint8Array,
  width: number,
  height: number,
  alphaCutoff: number,
  maxAlphaBoost = 2.4
): CoverageMipLevel[] {
  const levels: CoverageMipLevel[] = [{ width, height, data: rgba }];
  const cutoff255 = Math.max(1, Math.min(254, Math.round(alphaCutoff * 255)));
  const measureCoverage = (buf: Uint8Array, scale: number): number => {
    const px = buf.length >> 2;
    let covered = 0;
    for (let i = 3; i < buf.length; i += 4) {
      if (Math.min(255, buf[i]! * scale) >= cutoff255) covered++;
    }
    return covered / Math.max(1, px);
  };
  const targetCoverage = alphaCutoff > 0 ? measureCoverage(rgba, 1.0) : 1.0;

  let prevW = width;
  let prevH = height;
  let prev = rgba;
  while (prevW > 1 || prevH > 1) {
    const nextW = Math.max(1, prevW >> 1);
    const nextH = Math.max(1, prevH >> 1);
    const next = new Uint8Array(nextW * nextH * 4);
    for (let y = 0; y < nextH; y++) {
      const sy0 = Math.min(prevH - 1, y * 2);
      const sy1 = Math.min(prevH - 1, sy0 + 1);
      for (let x = 0; x < nextW; x++) {
        const sx0 = Math.min(prevW - 1, x * 2);
        const sx1 = Math.min(prevW - 1, sx0 + 1);
        const o00 = (sy0 * prevW + sx0) * 4;
        const o10 = (sy0 * prevW + sx1) * 4;
        const o01 = (sy1 * prevW + sx0) * 4;
        const o11 = (sy1 * prevW + sx1) * 4;
        const a00 = prev[o00 + 3]!;
        const a10 = prev[o10 + 3]!;
        const a01 = prev[o01 + 3]!;
        const a11 = prev[o11 + 3]!;
        const aSum = a00 + a10 + a01 + a11;
        const dst = (y * nextW + x) * 4;
        if (aSum > 0) {
          const inv = 1 / aSum;
          next[dst] = Math.round((prev[o00]! * a00 + prev[o10]! * a10 + prev[o01]! * a01 + prev[o11]! * a11) * inv);
          next[dst + 1] = Math.round((prev[o00 + 1]! * a00 + prev[o10 + 1]! * a10 + prev[o01 + 1]! * a01 + prev[o11 + 1]! * a11) * inv);
          next[dst + 2] = Math.round((prev[o00 + 2]! * a00 + prev[o10 + 2]! * a10 + prev[o01 + 2]! * a01 + prev[o11 + 2]! * a11) * inv);
        } else {
          next[dst] = (prev[o00]! + prev[o10]! + prev[o01]! + prev[o11]!) >> 2;
          next[dst + 1] = (prev[o00 + 1]! + prev[o10 + 1]! + prev[o01 + 1]! + prev[o11 + 1]!) >> 2;
          next[dst + 2] = (prev[o00 + 2]! + prev[o10 + 2]! + prev[o01 + 2]! + prev[o11 + 2]!) >> 2;
        }
        next[dst + 3] = (aSum + 2) >> 2;
      }
    }
    if (alphaCutoff > 0 && targetCoverage > 0.005 && targetCoverage < 0.995 && nextW >= 4 && nextH >= 4) {
      let lo = 0.65;
      let hi = maxAlphaBoost;
      for (let iter = 0; iter < 6; iter++) {
        const mid = 0.5 * (lo + hi);
        if (measureCoverage(next, mid) < targetCoverage) lo = mid;
        else hi = mid;
      }
      const boost = 0.5 * (lo + hi);
      for (let i = 3; i < next.length; i += 4) {
        next[i] = Math.min(255, Math.round(next[i]! * boost));
      }
    }
    levels.push({ width: nextW, height: nextH, data: next });
    prevW = nextW;
    prevH = nextH;
    prev = next;
  }
  return levels;
}

function buildNormalMipChainFast(rgba: Uint8Array, width: number, height: number): CoverageMipLevel[] {
  const levels: CoverageMipLevel[] = [{ width, height, data: rgba }];
  let prevW = width;
  let prevH = height;
  let prev = rgba;
  while (prevW > 1 || prevH > 1) {
    const nextW = Math.max(1, prevW >> 1);
    const nextH = Math.max(1, prevH >> 1);
    const next = new Uint8Array(nextW * nextH * 4);
    for (let y = 0; y < nextH; y++) {
      const sy0 = Math.min(prevH - 1, y * 2);
      const sy1 = Math.min(prevH - 1, sy0 + 1);
      for (let x = 0; x < nextW; x++) {
        const sx0 = Math.min(prevW - 1, x * 2);
        const sx1 = Math.min(prevW - 1, sx0 + 1);
        const o00 = (sy0 * prevW + sx0) * 4;
        const o10 = (sy0 * prevW + sx1) * 4;
        const o01 = (sy1 * prevW + sx0) * 4;
        const o11 = (sy1 * prevW + sx1) * 4;
        const nx = (prev[o00]! + prev[o10]! + prev[o01]! + prev[o11]!) / 510 - 1;
        const ny = (prev[o00 + 1]! + prev[o10 + 1]! + prev[o01 + 1]! + prev[o11 + 1]!) / 510 - 1;
        const nz = (prev[o00 + 2]! + prev[o10 + 2]! + prev[o01 + 2]! + prev[o11 + 2]!) / 510 - 1;
        const inv = 1 / Math.max(1e-5, Math.hypot(nx, ny, nz));
        const dst = (y * nextW + x) * 4;
        next[dst] = Math.round((nx * inv * 0.5 + 0.5) * 255);
        next[dst + 1] = Math.round((ny * inv * 0.5 + 0.5) * 255);
        next[dst + 2] = Math.round((nz * inv * 0.5 + 0.5) * 255);
        next[dst + 3] = 255;
      }
    }
    levels.push({ width: nextW, height: nextH, data: next });
    prevW = nextW;
    prevH = nextH;
    prev = next;
  }
  return levels;
}

function updateViewportSize(): void {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(1, Math.round(window.innerWidth * dpr));
  const h = Math.max(1, Math.round(window.innerHeight * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  camera.aspect = w / h;
  camera.update();
  renderer?.resize(w, h);
}

function syncLocalLightsWithWeather(): void {
  const meta = FRONTIER_WEATHERS[selectedWeather];
  let scale = 0;
  if (localLightMode === "off") {
    scale = 0;
  } else if (localLightMode === "on") {
    scale = Math.max(1.0, meta.lightScale) * localLightMultiplier;
  } else {
    const snap = scene.weather.snapshot();
    const elev = snap.astronomy.sunElevationDeg;
    const autoBase =
      elev < 2 ? 1.45 : elev < 10 ? 1.05 : elev < 22 ? 0.55 : meta.lightScale;
    scale = autoBase * localLightMultiplier;
  }
  for (const item of mountedLights) {
    item.light.intensity = item.baseIntensity * scale;
    item.light.casts_shadow = localLightShadowsEnabled && item.baseShadow && scale > 0.01;
  }
}

function syncGroundCoverVisibility(): void {
  for (const [key, entries] of Object.entries(gcGroups) as [
    GroundCoverGroupKey,
    { layer: GroundCoverLayer; baseCellSize: number; baseMaxDistance: number; baseFadeStart: number }[]
  ][]) {
    const on = gcMasterEnabled && gcGroupEnabled[key];
    for (const entry of entries) {
      entry.layer.enabled = on;
    }
  }
}

function setNavMode(mode: NavMode): void {
  navMode = mode;
  orbit.enabled = mode === "orbit";
  walk.enabled = mode === "walk";
  if (mode === "walk") {
    walk.setOrientation();
    walk.stop();
  } else {
    const fwd = camera.forward;
    orbit.target.set(
      camera.position.x + fwd.x * 16,
      camera.position.y + fwd.y * 16,
      camera.position.z + fwd.z * 16
    );
    orbit.reset();
  }
  const hint = document.querySelector<HTMLElement>("#hint");
  if (hint) {
    hint.textContent =
      mode === "walk"
        ? "WASD 穿行 · Q/E 升降 · Shift 冲刺 · 鼠标左键拖拽环视 · 1–5 切机位 · Space 暂停风场 · H 隐藏 HUD"
        : "鼠标拖拽环绕 · 滚轮缩放 · 右键平移 · 1–5 切机位 · Space 暂停风场 · H 隐藏 HUD";
  }
  panel.invalidate();
}

function applyQualityTier(tier: FrontierQualityTier): void {
  activeQualityTier = tier;
  if (!renderer) return;
  const isUltra = tier === "ultra";
  const scale = isUltra ? 1.0 : 0.85;
  renderer.fsr3_enabled = true;
  renderer.temporal_jitter_enabled = true;
  renderer.setResolutionScale(scale);
  renderer.packed_visibility_sse_threshold = isUltra ? 1.5 : 2.4;
  renderer.setVsmSettings({
    filterMode: isUltra ? "soft-pcss" : "stable-pcf",
    localShadowFilterMode: isUltra ? "soft-pcss" : "stable-pcf",
    shadowLodErrorTexels: isUltra ? 2.0 : 3.5,
    dirtyPageBudget: isUltra ? 48 : 32
  });
  renderer.setScreenSpaceReflectionsSettings({
    enabled: true,
    reflectionResolution: isUltra ? "full-rate" : "low-rate",
    strength: 0.78,
    maxRoughness: 0.48
  });
  renderer.setGlobalIlluminationSettings({
    enabled: isUltra,
    profile: isUltra ? "quality" : "performance"
  });
  renderer.invalidateTemporalHistory();
  panel.invalidate();
}

function resolveWeatherId(raw: string | null): FrontierWeatherId {
  if (!raw) return "fairCumulus";
  if (raw in FRONTIER_WEATHERS) return raw as FrontierWeatherId;
  const alias: Record<string, FrontierWeatherId> = {
    mist: "morningMist",
    dawn: "morningMist",
    sun: "fairCumulus",
    day: "fairCumulus",
    dusk: "goldenDusk",
    rain: "lightRain",
    night: "moonlitNight",
    snow: "heavySnow"
  };
  return alias[raw.toLowerCase()] ?? "morningMist";
}

function setWeather(id: FrontierWeatherId): void {
  selectedWeather = id;
  const meta = FRONTIER_WEATHERS[id];
  const fogOverride = query.get("fog");
  const cloudsOverride = query.get("clouds");
  const fogEnabled = fogOverride === "1" ? true : fogOverride === "0" ? false : meta.fogEnabled;
  const cloudsEnabled = cloudsOverride === "1" ? true : cloudsOverride === "0" ? false : meta.cloudsEnabled;
  const isSnow = id === "heavySnow";
  const isRain = id === "lightRain" || id === "storm";

  // Pacific Northwest Cascade latitude (~47°N), dramatic oblique side-key lighting across station & fir ridges
  scene.weather.setAstronomy({
    latitudeDeg: 47,
    dayOfYear: 268,
    northAzimuthDeg: 28
  });
  const controlsPatch = {
    cloudsEnabled,
    cloudQuality: "balanced" as const,
    fogEnabled,
    froxelEnabled: fogEnabled,
    fogQuality: "balanced" as const,
    lightShaftsEnabled: fogEnabled && meta.lightShaftsEnabled,
    precipitationEnabled: isRain || isSnow,
    precipitationQuality: "balanced" as const,
    precipitationType: (isSnow ? "snow" : "rain") as "rain" | "snow",
    surfaceWeatherEnabled: true,
    lightningEnabled: id === "storm",
    exposureHoldEnabled: true,
    ...(meta.cloudCoverage !== undefined ? { cloudCoverage: meta.cloudCoverage } : {})
  };
  const surfacePatch =
    meta.wetnessOverride !== undefined || meta.puddleOverride !== undefined || meta.snowOverride !== undefined
      ? {
          wetness: meta.wetnessOverride ?? 0,
          puddleLevel: meta.puddleOverride ?? 0,
          snowAccumulation: meta.snowOverride ?? 0
        }
      : undefined;

  if (weatherPanelCtrl) {
    weatherPanelCtrl.applyPreset(id as WeatherPresetId, {
      syncTimeOfDay: true,
      timeOfDay: meta.timeOfDay,
      northAzimuthDeg: 28,
      controls: controlsPatch,
      surface: surfacePatch
    });
    scene.weather.configure({ syncFoliageWind: true, timeSpeed: 0 });
  } else {
    scene.weather.clearSliderOverrides();
    scene.weather.configure({
      ...controlsPatch,
      syncFoliageWind: true,
      timeSpeed: 0
    });
    scene.weather.resetLightning();
    scene.weather.setPreset(id as WeatherPresetId, { syncTimeOfDay: true, syncSurface: true });
    scene.weather.setTimeOfDay(meta.timeOfDay);
    if (surfacePatch) {
      scene.weather.setInertiaState(surfacePatch);
    }
  }
  syncLocalLightsWithWeather();
  renderer?.resetExposure();
  renderer?.invalidateTemporalHistory();
  panel.invalidate();
}

function setCameraPose(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  fov?: number
): void {
  if (fov !== undefined) camera.fovDegrees = fov;
  camera.position.set(eye[0], eye[1], eye[2]);
  orbit.target.set(target[0], target[1], target[2]);
  camera.lookAt(orbit.target);
  camera.update();
  orbit.reset();
  walk.lookAt(orbit.target);
  walk.saveState();
  walk.stop();
  renderer?.invalidateTemporalHistory();
  panel.invalidate();
}

function setViewpoint(id: ViewpointId): void {
  const spec = viewpoints.find((v) => v.id === id) ?? viewpoints[0];
  if (!spec) return;
  selectedViewpoint = spec.id;
  setCameraPose(spec.eye, spec.target, spec.fov);
}

/**
 * Compiles 4K/2K SVT macro terrain + 3x 2K BC7/BC5 scanned Poly Haven Detail PBR layers
 * (`aerial_grass_rock`, `forest_ground_04`, `bicolour_gravel`) via Native `AppearanceGraph`
 * with height-modulated splat blending, energy-neutral high-pass albedo, UDN detail normals,
 * and crevice micro-AO.
 */
function applyTerrainDetailSplatGraph(
  terrainMat: StandardMaterial,
  detailMeadow: StandardMaterial,
  detailForest: StandardMaterial,
  detailTrail: StandardMaterial,
  means?: FrontierOfflineMeta["terrainDetailMeans"]
): boolean {
  const macroAlbTex = terrainMat.texture_albedo;
  const splatTex = terrainMat.texture_orm;
  const mAlb = detailMeadow.texture_albedo;
  const mNorm = detailMeadow.texture_normal;
  const fAlb = detailForest.texture_albedo;
  const fNorm = detailForest.texture_normal;
  const tAlb = detailTrail.texture_albedo;
  const tNorm = detailTrail.texture_normal;
  if (!macroAlbTex || !splatTex || !mAlb || !mNorm || !fAlb || !fNorm || !tAlb || !tNorm) {
    return false;
  }

  const g = new AppearanceGraphBuilder();
  const uv0 = g.input("uv0", 2, "surface", undefined, "uv0");
  const zero = g.constant(0);
  const one = g.constant(1);
  const ch = (ref: AppearanceRef, idx: number) => g.swizzle(ref, [idx]);
  const rgb = (ref: AppearanceRef) => g.swizzle(ref, [0, 1, 2]);
  const xy = (ref: AppearanceRef) => g.swizzle(ref, [0, 1]);
  const add = (a: AppearanceRef, b: AppearanceRef) => g.operation("add", a, b);
  const sub = (a: AppearanceRef, b: AppearanceRef) => g.operation("subtract", a, b);
  const mul = (a: AppearanceRef, b: AppearanceRef) => g.operation("multiply", a, b);
  const clamp01 = (a: AppearanceRef) => g.operation("clamp", a, zero, one);

  const macroAlb = rgb(g.texture(snapshotAppearanceTexture(macroAlbTex, "srgb-rgb", [0, 0], [1, 1]), uv0));
  const splat = g.texture(snapshotAppearanceTexture(splatTex, "linear-rgb", [0, 0], [1, 1]), uv0);

  const dMAlb = rgb(g.texture(snapshotAppearanceTexture(mAlb, "srgb-rgb", [0, 0], [58, 58]), uv0));
  const dFAlb = rgb(g.texture(snapshotAppearanceTexture(fAlb, "srgb-rgb", [0, 0], [52, 52]), uv0));
  const dTAlb = rgb(g.texture(snapshotAppearanceTexture(tAlb, "srgb-rgb", [0, 0], [64, 64]), uv0));

  const dMNorm = rgb(
    g.texture(snapshotAppearanceTexture(mNorm, "linear-rgb", [0, 0], [58, 58], 0, undefined, [0.5, 0.5, 1, 1]), uv0)
  );
  const dFNorm = rgb(
    g.texture(snapshotAppearanceTexture(fNorm, "linear-rgb", [0, 0], [52, 52], 0, undefined, [0.5, 0.5, 1, 1]), uv0)
  );
  const dTNorm = rgb(
    g.texture(snapshotAppearanceTexture(tNorm, "linear-rgb", [0, 0], [64, 64], 0, undefined, [0.5, 0.5, 1, 1]), uv0)
  );

  const invVec = (m: readonly [number, number, number] | undefined) => {
    const [r, gr, b] = m ?? [0.16, 0.14, 0.10];
    return g.constant([1 / Math.max(0.02, r), 1 / Math.max(0.02, gr), 1 / Math.max(0.02, b)]);
  };
  const ratioMin = g.constant([0.46, 0.46, 0.46]);
  const ratioMax = g.constant([1.58, 1.58, 1.58]);
  const ratioM = g.operation("clamp", mul(dMAlb, invVec(means?.meadow)), ratioMin, ratioMax);
  const ratioF = g.operation("clamp", mul(dFAlb, invVec(means?.forest)), ratioMin, ratioMax);
  const ratioT = g.operation("clamp", mul(dTAlb, invVec(means?.trail)), ratioMin, ratioMax);

  const heightFromG = (r: AppearanceRef) => clamp01(mul(sub(ch(r, 1), g.constant(0.46)), g.constant(1 / 1.12)));
  const hM = heightFromG(ratioM);
  const hF = heightFromG(ratioF);
  const hT = heightFromG(ratioT);

  const wT = clamp01(ch(splat, 0));
  const wF = clamp01(ch(splat, 1));
  const wM = clamp01(sub(sub(one, wT), wF));

  const boost = (w: AppearanceRef, h: AppearanceRef) => mul(w, add(g.constant(0.38), mul(h, g.constant(1.24))));
  const bM = boost(wM, hM);
  const bF = boost(wF, hF);
  const bT = boost(wT, hT);
  const invSum = g.operation("divide", one, g.operation("max", add(add(bM, bF), bT), g.constant(1e-4)));
  const hwM = mul(bM, invSum);
  const hwF = mul(bF, invSum);
  const hwT = mul(bT, invSum);

  const splat3 = (vM: AppearanceRef, vF: AppearanceRef, vT: AppearanceRef) =>
    add(add(mul(vM, g.combine(hwM, hwM, hwM)), mul(vF, g.combine(hwF, hwF, hwF))), mul(vT, g.combine(hwT, hwT, hwT)));
  const splat2 = (vM: AppearanceRef, vF: AppearanceRef, vT: AppearanceRef) =>
    add(add(mul(vM, g.combine(hwM, hwM)), mul(vF, g.combine(hwF, hwF))), mul(vT, g.combine(hwT, hwT)));

  const detailRatio = splat3(ratioM, ratioF, ratioT);
  const detailMod = g.operation("mix", g.constant([1, 1, 1]), detailRatio, g.constant([0.85, 0.85, 0.85]));
  g.output("baseColor", mul(macroAlb, detailMod));
  g.output("alpha", one);

  const decodeXY = (n: AppearanceRef, strength: number) =>
    sub(mul(xy(n), g.constant([2 * strength, 2 * strength])), g.constant([strength, strength]));
  const detXY = splat2(decodeXY(dMNorm, 1.05), decodeXY(dFNorm, 1.18), decodeXY(dTNorm, 1.35));
  g.output("normalTS", g.combine(detXY, one));

  const hBlend = add(add(mul(hM, hwM), mul(hF, hwF)), mul(hT, hwT));
  const macroRough = add(
    add(mul(wM, g.constant(0.88)), mul(wF, g.constant(0.85))),
    mul(wT, g.constant(0.92))
  );
  const roughDelta = mul(sub(g.constant(0.50), hBlend), g.constant(0.14));
  g.output("roughness", g.operation("clamp", add(macroRough, roughDelta), g.constant(0.68), g.constant(0.98)));
  g.output("occlusion", g.operation("clamp", add(g.constant(0.72), mul(hBlend, g.constant(0.32))), g.constant(0.66), one));

  g.output("metallic", zero);
  g.output("emissive", g.constant([0, 0, 0]));
  g.output("translucencyColor", g.constant([0, 0, 0]));
  g.output("translucencyWeight", zero);
  g.output("subsurfacePower", g.constant(12));
  g.output("subsurfaceThickness", g.constant(0.35));
  g.output("ior", g.constant(1.5));
  g.output("specularWeight", one);
  g.output("specularColor", g.constant([1, 1, 1]));
  g.output("coatWeight", zero);
  g.output("coatRoughness", one);
  g.output("coatNormalTS", g.constant([0, 0, 1]));

  terrainMat.texture_normal = undefined;
  terrainMat.appearance_definition = new AppearanceMaterialDefinition(g.build());
  return true;
}

function rebuildLiveGroundCoverSurface(resolution = 256): number {
  if (!liveBiomeSource) return 0;
  const t0 = performance.now();
  const s = liveBiomeSource;
  const densityRgba = computeFrontierGroundCoverDensityRgba({
    width: resolution,
    height: resolution,
    originX: s.originX,
    originZ: s.originZ,
    sizeX: s.sizeX,
    sizeZ: s.sizeZ,
    gridRes: s.gridRes,
    regions: s.regions,
    roadMask: s.roadMask,
    creekMask: s.creekMask,
    padMask: s.padMask,
    grassSeed: liveGrassSeed,
    meadowDensity: liveMeadowDensity,
    fernDensity: liveFernDensity,
    mossDensity: liveMossDensity,
    litterDensity: 1.0
  });

  scene.groundCoverSurface = GroundCoverSurface.fromHeightfield({
    originX: s.originX,
    originZ: s.originZ,
    sizeX: s.sizeX,
    sizeZ: s.sizeZ,
    width: s.gridRes,
    height: s.gridRes,
    worldHeights: s.worldHeights,
    densityMap: { width: resolution, height: resolution, data: densityRgba },
    albedoMap: { width: s.albedoWidth, height: s.albedoHeight, data: s.terrainAlbedo },
    flatGroundColor: [0.08, 0.11, 0.05]
  });
  lastRescatterMs = performance.now() - t0;
  panel.invalidate();
  return lastRescatterMs;
}

async function mountPrebakedGroundCover(gcMeta: BakedGroundCoverMeta, gcBuf: ArrayBuffer): Promise<void> {
  const t = gcMeta.terrain;
  const [geomBuf, rootAlbImg, decodedTexSets] = await Promise.all([
    gunzipSlice(gcBuf, gcMeta.geomGzipOffset, gcMeta.geomGzipBytes),
    decodeOpaqueWebpRgba(gcBuf, t.albedoWebpOffset, t.albedoWebpBytes),
    Promise.all(
      gcMeta.textureSets.map(async (ts) => {
        const [albImg, alphaImg, normImg] = await Promise.all([
          decodeOpaqueWebpRgba(gcBuf, ts.albedoOffset, ts.albedoBytes),
          ts.alphaOffset !== null && ts.alphaBytes > 0
            ? decodeOpaqueWebpRgba(gcBuf, ts.alphaOffset, ts.alphaBytes)
            : Promise.resolve(null),
          ts.normalOffset !== null && ts.normalBytes > 0
            ? decodeOpaqueWebpRgba(gcBuf, ts.normalOffset, ts.normalBytes)
            : Promise.resolve(null)
        ]);
        const albRgba = albImg.data;
        if (alphaImg) {
          const aData = alphaImg.data;
          const px = ts.width * ts.height;
          for (let p = 0; p < px; p++) {
            albRgba[p * 4 + 3] = aData[p * 4]!;
          }
        }
        const albMips = buildCoverageMipChainFast(albRgba, ts.width, ts.height, ts.alphaCutoff, 2.4);
        const normMips = normImg ? buildNormalMipChainFast(normImg.data, ts.width, ts.height) : undefined;
        return { width: ts.width, height: ts.height, albMips, normMips };
      })
    )
  ]);

  const worldHeights = new Float32Array(geomBuf, t.heightOffset, t.heightBytes / 4);
  const densityData = new Uint8Array(geomBuf, t.densityOffset, t.densityBytes);
  const albedoData = rootAlbImg.data;

  liveBiomeSource = {
    originX: t.originX,
    originZ: t.originZ,
    sizeX: t.sizeX,
    sizeZ: t.sizeZ,
    gridRes: t.gridRes,
    worldHeights,
    terrainAlbedo: albedoData,
    albedoWidth: t.albedoWidth,
    albedoHeight: t.albedoHeight,
    regions: new Uint8Array(geomBuf, t.liveRegionsOffset, t.liveRegionsBytes),
    roadMask: new Uint8Array(geomBuf, t.liveRoadOffset, t.liveRoadBytes),
    creekMask: new Uint8Array(geomBuf, t.liveCreekOffset, t.liveCreekBytes),
    padMask: new Uint8Array(geomBuf, t.livePadOffset, t.livePadBytes)
  };

  scene.groundCoverSurface = GroundCoverSurface.fromHeightfield({
    originX: t.originX,
    originZ: t.originZ,
    sizeX: t.sizeX,
    sizeZ: t.sizeZ,
    width: t.gridRes,
    height: t.gridRes,
    worldHeights,
    densityMap: { width: t.densityWidth, height: t.densityHeight, data: densityData },
    albedoMap: { width: t.albedoWidth, height: t.albedoHeight, data: albedoData },
    flatGroundColor: [0.08, 0.11, 0.05]
  });

  const registerLayer = (group: GroundCoverGroupKey, layer: GroundCoverLayer) => {
    scene.addGroundCoverLayer(layer);
    gcGroups[group].push({
      layer,
      baseCellSize: layer.cellSize,
      baseMaxDistance: layer.maxDistance,
      baseFadeStart: layer.fadeStartDistance
    });
  };

  // Channel R (0): Lush wild Pacific Northwest knee-high curved meadow grass blades
  registerLayer(
    "meadow",
    new GroundCoverLayer({
      name: "pnw_meadow_tall_grass",
      densityChannel: 0,
      cellSize: 0.12,
      bladesPerCell: 4,
      maxDistance: 42,
      fadeStartDistance: 28,
      lodDistance: 16,
      bladeWidth: 0.024,
      bladeHeight: 0.46,
      heightRandomness: 0.48,
      leanMin: 0.16,
      leanMax: 0.50,
      curveFactor: 0.68,
      clumpScale: 2.2,
      clumpStrength: 0.65,
      distanceWidening: 1.85,
      minSlopeCos: 0.42,
      minDensity: 0.06,
      seed: 109,
      baseColor: [0.016, 0.032, 0.008],
      tipColor: [0.088, 0.128, 0.026],
      clumpColor: [0.185, 0.152, 0.052],
      subsurfaceColor: [0.32, 0.54, 0.08],
      subsurfaceWeight: 0.42,
      subsurfacePower: 7.5,
      subsurfaceThickness: 0.30,
      roughness: 0.48,
      windStrength: 0.10,
      windFlutter: 0.20,
      rootAo: 0.22,
      rootColorBlend: 0.34,
      rootNormalBlend: 0.52
    })
  );

  // Shorter feathery grass hugging the gravel road & concrete retaining wall verges
  registerLayer(
    "meadow",
    new GroundCoverLayer({
      name: "pnw_verge_grass",
      densityChannel: 0,
      cellSize: 0.16,
      bladesPerCell: 2,
      maxDistance: 30,
      fadeStartDistance: 20,
      lodDistance: 12,
      bladeWidth: 0.022,
      bladeHeight: 0.23,
      heightRandomness: 0.44,
      leanMin: 0.12,
      leanMax: 0.42,
      curveFactor: 0.58,
      clumpScale: 1.6,
      clumpStrength: 0.52,
      distanceWidening: 1.70,
      minSlopeCos: 0.30,
      minDensity: 0.03,
      seed: 211,
      baseColor: [0.022, 0.042, 0.010],
      tipColor: [0.102, 0.142, 0.032],
      clumpColor: [0.195, 0.160, 0.058],
      subsurfaceColor: [0.34, 0.56, 0.09],
      subsurfaceWeight: 0.38,
      subsurfacePower: 8.0,
      subsurfaceThickness: 0.32,
      roughness: 0.52,
      windStrength: 0.08,
      windFlutter: 0.16,
      rootAo: 0.26,
      rootColorBlend: 0.42,
      rootNormalBlend: 0.56
    })
  );

  // Channels R / G / B / A: 8 Real Poly Haven Photogrammetry 3D PBR Understory Meshes!
  const meshByKey = new Map(gcMeta.meshes.map((m) => [m.key, m]));
  const addMeshSpec = (
    key: string,
    group: GroundCoverGroupKey,
    spec: {
      readonly densityChannel: 0 | 1 | 2 | 3;
      readonly cellSize: number;
      readonly maxDistance: number;
      readonly fadeStartDistance: number;
      readonly scale: number;
      readonly heightRandomness: number;
      readonly slopeAlign: number;
      readonly minDensity: number;
      readonly seed: number;
      readonly roughness: number;
      readonly sssWeight: number;
      readonly sssColor: readonly [number, number, number];
      readonly windStrength: number;
      readonly windFlutter: number;
      readonly rootAo: number;
      readonly rootColorBlend: number;
      readonly rootNormalBlend: number;
      readonly baseTint?: readonly [number, number, number];
    }
  ) => {
    const gm = meshByKey.get(key);
    if (!gm) return;
    const ts = decodedTexSets[gm.textureSetIndex]!;
    const positions = new Float32Array(geomBuf, gm.posOffset, gm.posBytes / 4);
    const normals = new Float32Array(geomBuf, gm.normOffset, gm.normBytes / 4);
    const uvs = new Float32Array(geomBuf, gm.uvOffset, gm.uvBytes / 4);
    const indices = new Uint32Array(geomBuf, gm.idxOffset, gm.idxBytes / 4);

    const proto: GroundCoverMeshPrototype = {
      name: gm.name,
      positions,
      normals,
      uvs,
      indices,
      albedoMap: { width: ts.width, height: ts.height, data: ts.albMips[0]!.data, mips: ts.albMips },
      normalMap: ts.normMips
        ? { width: ts.width, height: ts.height, data: ts.normMips[0]!.data, mips: ts.normMips }
        : undefined,
      alphaCutoff: gm.alphaCutoff,
      baseScale: spec.scale,
      slopeAlign: spec.slopeAlign
    };

    registerLayer(
      group,
      new GroundCoverLayer({
        name: gm.key,
        mesh: proto,
        densityChannel: spec.densityChannel,
        cellSize: spec.cellSize,
        bladesPerCell: 1,
        maxDistance: spec.maxDistance,
        fadeStartDistance: spec.fadeStartDistance,
        heightRandomness: spec.heightRandomness,
        minSlopeCos: group === "moss" || group === "fern" ? 0.22 : 0.38,
        minDensity: spec.minDensity,
        seed: spec.seed,
        baseColor: spec.baseTint ?? [1.0, 1.0, 1.0],
        subsurfaceColor: spec.sssColor,
        subsurfaceWeight: spec.sssWeight,
        subsurfacePower: 7.5,
        subsurfaceThickness: 0.34,
        roughness: spec.roughness,
        windStrength: spec.windStrength,
        windFlutter: spec.windFlutter,
        rootAo: spec.rootAo,
        rootColorBlend: spec.rootColorBlend,
        rootNormalBlend: spec.rootNormalBlend,
        slopeAlign: spec.slopeAlign
      })
    );
  };

  // Channel G (1): Lush real scanned Pacific Northwest sword ferns (`fern_02_a/b/c`)
  addMeshSpec("fern_b", "fern", {
    densityChannel: 1, cellSize: 0.88, maxDistance: 42, fadeStartDistance: 30,
    scale: 1.45, heightRandomness: 0.42, slopeAlign: 0.35, minDensity: 0.08, seed: 307,
    roughness: 0.48, sssWeight: 0.54, sssColor: [0.36, 0.64, 0.11],
    windStrength: 0.14, windFlutter: 0.20, rootAo: 0.26, rootColorBlend: 0.20, rootNormalBlend: 0.24,
    baseTint: [0.84, 0.94, 0.72]
  });
  addMeshSpec("fern_c", "fern", {
    densityChannel: 1, cellSize: 1.02, maxDistance: 38, fadeStartDistance: 26,
    scale: 1.55, heightRandomness: 0.44, slopeAlign: 0.35, minDensity: 0.10, seed: 353,
    roughness: 0.48, sssWeight: 0.54, sssColor: [0.36, 0.64, 0.11],
    windStrength: 0.14, windFlutter: 0.18, rootAo: 0.26, rootColorBlend: 0.20, rootNormalBlend: 0.24,
    baseTint: [0.80, 0.92, 0.68]
  });
  addMeshSpec("fern_a", "fern", {
    densityChannel: 1, cellSize: 1.15, maxDistance: 34, fadeStartDistance: 24,
    scale: 1.35, heightRandomness: 0.40, slopeAlign: 0.38, minDensity: 0.12, seed: 397,
    roughness: 0.48, sssWeight: 0.52, sssColor: [0.38, 0.66, 0.12],
    windStrength: 0.12, windFlutter: 0.18, rootAo: 0.28, rootColorBlend: 0.22, rootNormalBlend: 0.26,
    baseTint: [0.82, 0.94, 0.70]
  });

  // Channel R (0): Real 3D meadow grass tufts (`grass_medium_01`) mixing into the procedural blade sea
  addMeshSpec("grass_tuft_mid", "meadow", {
    densityChannel: 0, cellSize: 0.64, maxDistance: 32, fadeStartDistance: 22,
    scale: 1.85, heightRandomness: 0.44, slopeAlign: 0.42, minDensity: 0.12, seed: 443,
    roughness: 0.48, sssWeight: 0.50, sssColor: [0.36, 0.62, 0.10],
    windStrength: 0.14, windFlutter: 0.22, rootAo: 0.28, rootColorBlend: 0.26, rootNormalBlend: 0.30,
    baseTint: [0.86, 0.95, 0.70]
  });
  addMeshSpec("grass_tuft_tall", "meadow", {
    densityChannel: 0, cellSize: 0.78, maxDistance: 30, fadeStartDistance: 20,
    scale: 1.65, heightRandomness: 0.45, slopeAlign: 0.38, minDensity: 0.14, seed: 491,
    roughness: 0.48, sssWeight: 0.50, sssColor: [0.38, 0.64, 0.10],
    windStrength: 0.16, windFlutter: 0.24, rootAo: 0.26, rootColorBlend: 0.26, rootNormalBlend: 0.28,
    baseTint: [0.88, 0.96, 0.72]
  });

  // Channel B (2): Damp creek-bank & forest floor mossy carpets (`moss_01`)
  addMeshSpec("moss_patch", "moss", {
    densityChannel: 2, cellSize: 0.48, maxDistance: 30, fadeStartDistance: 22,
    scale: 1.35, heightRandomness: 0.36, slopeAlign: 0.90, minDensity: 0.10, seed: 547,
    roughness: 0.86, sssWeight: 0.26, sssColor: [0.24, 0.46, 0.09],
    windStrength: 0.0, windFlutter: 0.0, rootAo: 0.38, rootColorBlend: 0.26, rootNormalBlend: 0.50,
    baseTint: [0.68, 0.82, 0.48]
  });

  // Channel A (3): Fallen dry conifer branches & shed pine bark (`dry_branches_medium_01`, `bark_debris_01`)
  addMeshSpec("dry_branch", "litter", {
    densityChannel: 3, cellSize: 1.55, maxDistance: 34, fadeStartDistance: 24,
    scale: 0.85, heightRandomness: 0.42, slopeAlign: 0.88, minDensity: 0.14, seed: 613,
    roughness: 0.90, sssWeight: 0.0, sssColor: [0.20, 0.15, 0.10],
    windStrength: 0.0, windFlutter: 0.0, rootAo: 0.46, rootColorBlend: 0.16, rootNormalBlend: 0.35
  });
  addMeshSpec("bark_debris", "litter", {
    densityChannel: 3, cellSize: 0.95, maxDistance: 28, fadeStartDistance: 20,
    scale: 1.05, heightRandomness: 0.38, slopeAlign: 0.92, minDensity: 0.12, seed: 677,
    roughness: 0.90, sssWeight: 0.0, sssColor: [0.22, 0.16, 0.10],
    windStrength: 0.0, windFlutter: 0.0, rootAo: 0.44, rootColorBlend: 0.20, rootNormalBlend: 0.42
  });
}

function mountPhysicalLights(anchors: readonly LightAnchorSpec[]): void {
  for (const a of anchors) {
    if (a.type === "spot") {
      const spot = new SpotLight();
      spot.name = a.id;
      spot.position.set(a.pos[0], a.pos[1], a.pos[2]);
      if (a.target) {
        spot.lookAt({ x: a.target[0], y: a.target[1], z: a.target[2] });
      }
      spot.color.set(a.color[0], a.color[1], a.color[2], 1.0);
      spot.intensity = a.intensity;
      spot.distance = a.range;
      spot.angle = ((a.angleDeg ?? 55) * Math.PI) / 180;
      spot.penumbra = 0.48;
      spot.casts_shadow = Boolean(a.castShadow);
      spot.updateMatrices();
      scene.add(spot);
      mountedLights.push({ light: spot, baseIntensity: a.intensity, baseShadow: Boolean(a.castShadow) });
    } else {
      const pt = new PointLight();
      pt.name = a.id;
      const wallOffsetZ = a.id === "entry_wall_lamp" ? 0.55 : a.id === "garage_security_light" ? 0.35 : 0;
      const gainTrim = a.id === "entry_wall_lamp" ? 0.42 : a.id === "garage_security_light" ? 0.58 : 1.0;
      const finalBase = a.intensity * gainTrim;
      pt.position.set(a.pos[0], a.pos[1], a.pos[2] + wallOffsetZ);
      pt.color.set(a.color[0], a.color[1], a.color[2], 1.0);
      pt.intensity = finalBase;
      pt.distance = a.range;
      pt.casts_shadow = Boolean(a.castShadow);
      pt.updateMatrices();
      scene.add(pt);
      mountedLights.push({ light: pt, baseIntensity: finalBase, baseShadow: Boolean(a.castShadow) });
    }
  }
}

function report(): Record<string, unknown> {
  const wSnap = scene.weather.snapshot();
  const st = frontierMeta?.stats;
  const initEv = renderer?.device ? renderer.initializationEvidence(scene) : null;
  const pipeEv = renderer?.device ? renderer.pipelinePreparationEvidence() : null;
  return {
    schema: "procedural-frontier-hybrid-v3",
    mode: "scheme-a-plus-b-hybrid-tier1-fastboot",
    seed: frontierMeta?.seed ?? liveGrassSeed,
    releaseId: frontierMeta?.releaseId ?? "",
    ready,
    closed,
    failure,
    errors: [...errors],
    elapsedMs: Number((performance.now() - startedAt).toFixed(1)),
    firstFrameMs: firstFrameMs !== null ? Number(firstFrameMs.toFixed(1)) : null,
    firstFullMaterialCompletedAtMs: initEv?.firstFullMaterialCompletedAtMs ?? null,
    bootMs: bootMs !== null ? Number(bootMs.toFixed(1)) : null,
    impostorUploadMs: Number(impostorUploadMs.toFixed(1)),
    groundCoverSetupMs: Number(groundCoverSetupMs.toFixed(1)),
    lastRescatterMs: Number(lastRescatterMs.toFixed(1)),
    fps: Number(smoothedFps.toFixed(1)),
    frameCount: renderer?.frame_count ?? 0,
    viewpoint: selectedViewpoint,
    weather: wSnap.preset,
    timeOfDay: Number(wSnap.astronomy.timeOfDay.toFixed(2)),
    models: st?.models ?? 0,
    placements: st?.placements ?? 0,
    trees: st?.trees ?? 0,
    shrubs: st?.shrubs ?? 0,
    boulders: st?.boulders ?? 0,
    cliffs: st?.cliffs ?? 0,
    bakedImpostors: bakedImpostorCount,
    groundCoverLayers: scene.groundCoverLayers.filter((l) => l.enabled).length,
    rawSourceMiB: st?.rawSourceMiB ?? 0,
    cookedReleaseMiB: st?.cookedReleaseMiB ?? 0,
    compressionRatio: st?.compressionRatio ?? 1,
    terrainSplatApplied,
    localLights: mountedLights.length,
    bootstrapShading: initEv?.bootstrapShading ?? true,
    streaming: initEv?.streaming ?? null,
    pipelines: pipeEv
      ? {
          completed: pipeEv.completed,
          active: pipeEv.active,
          queued: pipeEv.queued,
          concurrency: pipeEv.concurrency,
          activeLabel: pipeEv.activeLabel,
          activeElapsedMs: Number(pipeEv.activeElapsedMs.toFixed(0)),
          compileMs: Number(pipeEv.compileMs.toFixed(1)),
          slowest: [...pipeEv.compilations]
            .sort((a, b) => b.durationMs - a.durationMs)
            .slice(0, 10)
            .map((c) => ({ label: c.label, ms: Number(c.durationMs.toFixed(0)) }))
        }
      : null
  };
}

const performanceCapture = createPerformanceCapture({
  getRenderer: () => renderer,
  isReady: () => ready,
  isDisposed: () => closed,
  hasFailed: () => failure !== null,
  report,
  isPlaying: () => weatherPlaying,
  timeSeconds: () => scene.weather.snapshot().timeSeconds,
  cloudsEnabled: () => scene.weather.snapshot().controls.cloudsEnabled
});

async function releaseScene(): Promise<void> {
  if (closed) return;
  closed = true;
  abort.abort();
  cancelAnimationFrame(frameId);
  loader.cancel();
  disposeDevTools?.();
  await cooked?.dispose();
  renderer?.destroy();
  renderer = undefined;
}

function setupPanel(): void {
  // 1. Mount the canonical 8-category Bistro-parity EEngine library panel:
  //    场景 / 相机 / 环境 / 光照(VSM·XeGTAO·SSSR·GI·BendSSS) / 后处理(输出·曝光·L0-L3含GT7) / 几何(LOD·HZB·Impostor) / 性能 / 诊断
  //    Every effect — including initially OFF effects like GI, Froxel Fog, Light Shafts, Rain/Snow, DoF, Motion Blur, Lens Flare —
  //    is exposed with full live toggles & sliders.
  mountLibraryPanel({
    id: "procedural-frontier",
    panel,
    renderer: () => renderer,
    scene: () => scene,
    camera,
    controls: () => (navMode === "walk" ? walk : orbit),
    canvas,
    modules: ["vsm", "ao", "sssr", "gi"],
    physicalSky: true,
    nativeBaseline: false,
    toneMapping: "engine",
    cameraPresets: {
      label: "精选电影机位",
      choices: viewpoints.map((v) => ({ value: v.id, label: v.label })),
      read: () => selectedViewpoint,
      write: (v) => setViewpoint(v as ViewpointId)
    },
    postProcess: {
      onControllerReady: (ctrl) => {
        ctrl.setPresetId("default");
      }
    },
    weather: {
      onWeatherChange: () => {
        syncLocalLightsWithWeather();
      },
      onPresetSelect: (preset) => {
        if (preset in FRONTIER_WEATHERS) {
          selectedWeather = preset as FrontierWeatherId;
        }
        syncLocalLightsWithWeather();
      },
      onResetPreset: () => {
        setWeather(selectedWeather);
      },
      onControllerReady: (ctrl) => {
        weatherPanelCtrl = ctrl;
      }
    },
    resetCamera: () => setViewpoint(selectedViewpoint),
    release: releaseScene,
    report,
    framing: () => ({ center: [0, 8, 0], radius: 115 })
  });

  panel.metric("FPS", () => (smoothedFps > 0 ? smoothedFps.toFixed(1) : "—"));
  panel.metric("资产压缩", () =>
    frontierMeta ? `${frontierMeta.stats.cookedReleaseMiB} MiB (${frontierMeta.stats.compressionRatio}×)` : "—"
  );
  panel.metric("实例数量", () => (frontierMeta ? String(frontierMeta.stats.placements) : "—"));
  panel.metric("整树Impostor", () => `${bakedImpostorCount} 树种`);

  panel.headerAction("截图 PNG", () => {
    canvas.toBlob((blob) => {
      if (!blob) return;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `procedural-frontier-${selectedViewpoint}-${selectedWeather}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1500);
    });
  });

  // ── 场景 → 导演台（与 Bistro 酒馆对齐） ──
  const directorFolder = panel.group("场景", "导演台", true);
  const wOpts: Record<string, string> = {};
  for (const w of Object.values(FRONTIER_WEATHERS)) wOpts[w.label] = w.id;
  panel.bind(directorFolder, {
    label: "林地气象预设",
    read: () => selectedWeather,
    write: (v) => setWeather(v as FrontierWeatherId),
    options: { options: wOpts }
  });
  panel.bind(directorFolder, {
    label: "画质档位",
    read: () => activeQualityTier,
    write: (v) => applyQualityTier(v as FrontierQualityTier),
    options: {
      options: {
        "流畅高帧 (0.85× FSR3 · 默认)": "balanced",
        "极清全特效 (1.0× FSR3 · 开启 GI · Full SSSR)": "ultra"
      }
    }
  });
  panel.bind(directorFolder, {
    label: "漫游方式",
    read: () => navMode,
    write: (v) => setNavMode(v as NavMode),
    options: { options: { "自由穿行 (WASD 默认)": "walk", "环绕观察 (Orbit)": "orbit" } }
  });
  panel.bind(directorFolder, {
    label: "天气风场播放",
    read: () => weatherPlaying,
    write: (v) => {
      weatherPlaying = Boolean(v);
    }
  });

  // ── 相机 → 漫游模式切换（紧跟在自由穿行滑块下方） ──
  const navFolder = panel.group("相机", "导航与机位", true);
  panel.bind(navFolder, {
    label: "漫游方式",
    read: () => navMode,
    write: (v) => setNavMode(v as NavMode),
    options: { options: { "自由穿行 (WASD)": "walk", "环绕观察 (Orbit)": "orbit" } }
  });

  // ── 光照 → 前哨站局部灯具（与 Bistro 巴黎街灯对齐） ──
  const lightsFolder = panel.group("光照", "前哨站局部灯具", false);
  panel.bind(lightsFolder, {
    label: "灯具开关策略",
    read: () => localLightMode,
    write: (v) => {
      localLightMode = v as FrontierLightMode;
      syncLocalLightsWithWeather();
      panel.invalidate();
    },
    options: {
      options: {
        "自动随昼夜点亮": "auto",
        "常开 (On)": "on",
        "常关 (Off)": "off"
      }
    }
  });
  panel.bind(lightsFolder, {
    label: "灯具亮度倍率",
    read: () => localLightMultiplier,
    write: (v) => {
      localLightMultiplier = v;
      syncLocalLightsWithWeather();
    },
    options: { min: 0, max: 3.0, step: 0.05 }
  });
  panel.bind(lightsFolder, {
    label: "局部灯具投影",
    read: () => localLightShadowsEnabled,
    write: (v) => {
      localLightShadowsEnabled = Boolean(v);
      syncLocalLightsWithWeather();
    }
  });

  // ── 场景 → 通道 B 实时程序化地被（总开关 + 4 分组开关 + 密度/视距/重算） ──
  const ecoFolder = panel.group("场景", "通道 B 实时程序化地被", true);
  panel.bind(ecoFolder, {
    label: "启用程序化 3D 地被",
    read: () => gcMasterEnabled,
    write: (v) => {
      gcMasterEnabled = Boolean(v);
      syncGroundCoverVisibility();
      panel.invalidate();
    }
  });
  for (const [key, label] of [
    ["meadow", "草甸曲叶草海"],
    ["fern", "林缘 3D 蕨类"],
    ["moss", "苔藓地被"],
    ["litter", "枯枝落叶碎屑"]
  ] as const) {
    panel.bind(ecoFolder, {
      label,
      read: () => gcGroupEnabled[key],
      write: (v) => {
        gcGroupEnabled[key] = Boolean(v);
        syncGroundCoverVisibility();
      },
      disabled: () => !gcMasterEnabled
    });
  }
  panel.bind(ecoFolder, {
    label: "草甸密度",
    read: () => liveMeadowDensity,
    write: (v) => {
      liveMeadowDensity = v;
      rebuildLiveGroundCoverSurface(256);
    },
    disabled: () => !gcMasterEnabled,
    options: { min: 0, max: 1.5, step: 0.05 }
  });
  panel.bind(ecoFolder, {
    label: "林缘蕨类密度",
    read: () => liveFernDensity,
    write: (v) => {
      liveFernDensity = v;
      rebuildLiveGroundCoverSurface(256);
    },
    disabled: () => !gcMasterEnabled,
    options: { min: 0, max: 1.5, step: 0.05 }
  });
  panel.bind(ecoFolder, {
    label: "苔藓密度",
    read: () => liveMossDensity,
    write: (v) => {
      liveMossDensity = v;
      rebuildLiveGroundCoverSurface(256);
    },
    disabled: () => !gcMasterEnabled,
    options: { min: 0, max: 1.5, step: 0.05 }
  });
  panel.bind(ecoFolder, {
    label: "针叶次表面透射",
    read: () => needleTranslucencyWeight,
    write: (v) => {
      needleTranslucencyWeight = v;
      for (const m of foliageMaterials) m.translucency_weight = v;
    },
    options: { min: 0, max: 1, step: 0.05 }
  });
  panel.bind(ecoFolder, {
    label: "地被视距倍率",
    read: () => gcDistanceScale,
    write: (v) => {
      gcDistanceScale = v;
      for (const entries of Object.values(gcGroups)) {
        for (const e of entries) {
          e.layer.maxDistance = Math.max(10, e.baseMaxDistance * v);
          e.layer.fadeStartDistance = Math.max(6, e.baseFadeStart * v);
        }
      }
    },
    disabled: () => !gcMasterEnabled,
    options: { min: 0.5, max: 1.5, step: 0.05 }
  });
  panel.bind(ecoFolder, {
    label: "地被密度倍率",
    read: () => gcDensityScale,
    write: (v) => {
      gcDensityScale = v;
      const invSqrt = 1 / Math.sqrt(Math.max(0.25, v));
      for (const entries of Object.values(gcGroups)) {
        for (const e of entries) e.layer.cellSize = Math.max(0.11, e.baseCellSize * invSqrt);
      }
    },
    disabled: () => !gcMasterEnabled,
    options: { min: 0.5, max: 1.5, step: 0.05 }
  });
  panel.action(ecoFolder, "随机新种子重算地被分布", () => {
    liveGrassSeed = 1 + Math.floor(Math.random() * 9998);
    rebuildLiveGroundCoverSurface(256);
  });

  // ── 诊断 → 方案 A+B 管线指标 ──
  const diagFolder = panel.group("诊断", "方案 A+B 管线指标", false);
  statusPre = document.createElement("pre");
  statusPre.className = "pf-status-pre";
  statusPre.textContent = "等待资产加载…";
  panel.content(diagFolder, statusPre);
  panel.onRefresh(
    () => {
      if (statusPre) statusPre.textContent = JSON.stringify(report(), null, 2);
    },
    { folder: diagFolder, intervalMs: 1000 }
  );

  // Open on "场景 -> 导演台" matching Bistro's smoked-glass director deck
  panel.open(directorFolder);
}

async function boot(): Promise<void> {
  const initialAo = query.get("ao") !== "0";
  const initialSssr = query.get("sssr") !== "0";
  const initialGi = query.get("gi") === "1";
  const initialFsr3 = query.get("fsr3") !== "0";
  const initialSse = Number(query.get("sse") ?? "2.4") || 2.4;

  const rawScale = Number(query.get("scale") ?? "0.85");
  const initialRenderScale = Number.isFinite(rawScale) && rawScale > 0.4 && rawScale <= 1 ? rawScale : 0.85;

  renderer = new Renderer({
    autoExposure: true,
    exposure: WEATHER_AUTO_EXPOSURE_SETTINGS,
    renderScale: initialRenderScale,
    enableVsm: true,
    imageTextureKernels: await exampleImageKernels(),
    enablePhysicalEnvironment: true,
    geometryResidency: {
      maxResidentBytes: 384 * 1024 * 1024,
      maxUploadBytes: 64 * 1024 * 1024
    },
    geometryProducts: {
      residency: {
        configuredCapacityBytes: 384 * 1024 * 1024,
        configuredBankBytes: 96 * 1024 * 1024
      }
    },
    ambientOcclusion: {
      ...AO_DEMO_PRESET,
      enabled: initialAo,
      strength: 1.0,
      radiusMeters: 1.25
    },
    screenSpaceReflections: { enabled: initialSssr, strength: 0.78, maxRoughness: 0.48 },
    globalIllumination: {
      ...globalIlluminationSettings,
      enabled: initialGi
    },
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
  });

  // Kick off ALL network fetches + AssetRelease catalog parsing immediately in parallel with WebGPU device init!
  const fetchJson = async <T>(file: string): Promise<T> => {
    const res = await fetch(new URL(file, COOKED_BASE), { signal: abort.signal });
    if (!res.ok) {
      throw new Error(
        `未找到离线烹饪资产 ${file} (HTTP ${res.status})，请先执行 npm --prefix examples run prepare:procedural-frontier`
      );
    }
    return (await res.json()) as T;
  };
  const fetchBin = async (file: string): Promise<ArrayBuffer> => {
    const res = await fetch(new URL(file, COOKED_BASE), { signal: abort.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${file}`);
    return await res.arrayBuffer();
  };
  const preloadedRelease = loadAssetRelease(new URL("release.json", COOKED_BASE).href, abort.signal, undefined, {
    rangeConcurrency: 8,
    geometryMetadataBytes: 192 * 1024 * 1024
  });
  void preloadedRelease.catch(() => undefined);
  const offlineAssetsPromise = Promise.all([
    fetchJson<FrontierOfflineMeta>("frontier-offline-meta.json"),
    fetchJson<PrebakedImpostorAtlasMeta>("impostors-meta.json"),
    fetchBin("impostors-atlas.bin"),
    fetchJson<BakedGroundCoverMeta>("ground-cover-baked.json"),
    fetchBin("ground-cover-baked.bin")
  ]);
  void offlineAssetsPromise.catch(() => undefined);

  await loader.initialize(renderer, { context: canvas.getContext("webgpu")! });
  renderer.device.addEventListener("uncapturederror", (e) => fail(e.error));
  void renderer.device.lost.then((info) => {
    if (!closed) fail(new Error(`WebGPU 设备丢失：${info.message}`));
  });

  updateViewportSize();

  // Filmic AAA Pacific Northwest color grading (EEngine GT7 Filmic + Local Exposure + subtle scatter Bloom)
  scene.postProcess.set({
    colorGrading: {
      toneMapping: "engine",
      contrast: 1.04,
      saturation: 1.06,
      vibrance: 0.10,
      temperature: 0.02
    },
    filmFinish: {
      vignetteIntensity: 0.14,
      dithering: true
    },
    localExposure: {
      enabled: query.get("localExposure") !== "0",
      highlightContrast: 0.84,
      shadowContrast: 0.88,
      detailStrength: 1.12
    },
    bloom: {
      enabled: query.get("bloom") !== "0",
      mode: "scatter",
      intensity: 0.05,
      threshold: 1.25
    }
  });
  renderer.fsr3_enabled = initialFsr3;
  renderer.temporal_jitter_enabled = initialFsr3;
  renderer.bloom_enabled = scene.postProcess.bloom.enabled;
  renderer.lens_flare_enabled = scene.postProcess.lensFlare.enabled;
  renderer.setVsmSettings({
    dirtyPageBudget: 32,
    shadowLodErrorTexels: 3.5,
    clipSelectionBias: 1.5,
    wpoDisableDistance: 0,
    separateStaticDynamicCache: true,
    alphaTestedShadowMaxDistance: 85,
    alphaTestedLodErrorScale: 3.5
  });
  renderer.packed_visibility_sse_threshold = initialSse;
  renderer.packed_visibility_motion_sse_scale = 1.4;

  // Optional PBR debug visualization override via `?debug=base-color|shading-normal|roughness`
  const debugMode = query.get("debug");
  if (debugMode && debugMode !== "none") {
    renderer.render_debug_view = debugMode as RenderDebugView;
  }

  disposeDevTools = await mountDemoDevTools(renderer);

  const [meta, impostorMeta, impostorBuf, gcMeta, gcBuf] = await loader.task(
    "assets",
    "并行拉取档位一极限资产目录、3 树种 WebP Impostor 与 3D 地被包",
    () => offlineAssetsPromise
  );
  if (closed) return;

  frontierMeta = meta;
  liveGrassSeed = meta.seed;
  viewpoints = meta.viewpoints.map((vp) =>
    vp.id === "wet-apron" ? { ...vp, eye: [-7.4, 4.85, 8.6] as const } : vp
  );

  mountPhysicalLights(meta.lightAnchors);
  setupPanel();

  const initialWeather = resolveWeatherId(query.get("weather"));
  const initialCam = (query.get("camera") ?? query.get("view") ?? "hero-outpost") as ViewpointId;
  setWeather(initialWeather);
  setViewpoint(viewpoints.some((v) => v.id === initialCam) ? initialCam : "hero-outpost");

  await loader.task("materials", "并行解码 WebP 整树 Impostor 并挂载 8 层 3D PBR 地被", async () => {
    const tImp0 = performance.now();
    const px = impostorMeta.atlasSize * impostorMeta.atlasSize;
    const layers: PrebakedOctahedralImpostorLayer[] = await Promise.all(
      impostorMeta.layers.map(async (l) => {
        const [albImg, ndImg, ormImg, visImg, a1Img, a2Img] = await Promise.all([
          decodeOpaqueWebpRgba(impostorBuf, l.albedoRgbOffset!, l.albedoRgbBytes!),
          decodeOpaqueWebpRgba(impostorBuf, l.normalRgbOffset!, l.normalRgbBytes!),
          decodeOpaqueWebpRgba(impostorBuf, l.ormRgbOffset!, l.ormRgbBytes!),
          decodeOpaqueWebpRgba(impostorBuf, l.canopyVisRgbOffset!, l.canopyVisRgbBytes!),
          decodeOpaqueWebpRgba(impostorBuf, l.alphaPack1Offset!, l.alphaPack1Bytes!),
          decodeOpaqueWebpRgba(impostorBuf, l.alphaPack2Offset!, l.alphaPack2Bytes!)
        ]);
        const a1 = a1Img.data;
        const a2 = a2Img.data;
        for (let p = 0; p < px; p++) {
          const o = p * 4;
          albImg.data[o + 3] = a1[o]!;
          ndImg.data[o + 3] = a1[o + 1]!;
          ormImg.data[o + 3] = a1[o + 2]!;
          visImg.data[o + 3] = a2[o]!;
        }
        return {
          center: l.center,
          radius: l.radius,
          alphaCutoff: l.alphaCutoff,
          subsurfaceColor: l.subsurfaceColor,
          subsurfaceWeight: l.subsurfaceWeight,
          subsurfacePower: l.subsurfacePower,
          subsurfaceThickness: l.subsurfaceThickness,
          depthScale: l.depthScale,
          albedoAlphaMip0: albImg.data,
          normalDepthMip0: ndImg.data,
          ormSssMip0: ormImg.data,
          canopyVisMip0: visImg.data,
          ...(l.canopyVolumeOffset !== undefined && l.canopyVolumeBytes !== undefined
            ? { canopyVolumeWords: new Uint32Array(impostorBuf, l.canopyVolumeOffset, l.canopyVolumeBytes / 4) }
            : {})
        };
      })
    );
    const handles = renderer!.uploadPrebakedOctahedralImpostors({
      gridSize: impostorMeta.gridSize,
      cellSize: impostorMeta.cellSize,
      layers
    });
    bakedImpostorCount = handles.length;
    impostorUploadMs = performance.now() - tImp0;

    const tGc0 = performance.now();
    await mountPrebakedGroundCover(gcMeta, gcBuf);
    groundCoverSetupMs = performance.now() - tGc0;

    scene.impostorSwitchPixels = 250;
    scene.impostorHysteresis = 0.16;
    scene.minInstancePixels = 1.5;
    scene.contactShadows.enabled = "auto";
  });
  if (closed) return;

  const foliageMatSet = new Set<number>(meta.foliageMaterialIndices);
  const firMatSet = new Set<number>(meta.firMaterialIndices ?? []);
  const tIdx = meta.terrainMaterialIndices;
  const impostorByModel = new Map<number, CookedModelImpostorBinding>(
    Object.entries(meta.impostorByModel).map(([k, v]) => [Number(k), v])
  );
  const terrainMatsByKey = new Map<string, StandardMaterial>();
  const tryWireTerrainDetailSplat = () => {
    if (terrainSplatApplied) return;
    const mainTerrainMat = terrainMatsByKey.get("main_terrain");
    const detMeadowMat = terrainMatsByKey.get("terrain_detail_meadow");
    const detForestMat = terrainMatsByKey.get("terrain_detail_forest");
    const detTrailMat = terrainMatsByKey.get("terrain_detail_trail");
    if (mainTerrainMat && detMeadowMat && detForestMat && detTrailMat) {
      terrainSplatApplied = applyTerrainDetailSplatGraph(
        mainTerrainMat,
        detMeadowMat,
        detForestMat,
        detTrailMat,
        meta.terrainDetailMeans
      );
    }
  };

  cooked = await loadCookedScene(
    renderer,
    scene,
    COOKED_BASE,
    abort.signal,
    () => {},
    256 * 1024 * 1024,
    (materials, materialIndex) => {
      for (const mat of materials) {
        let terrainKey: string | null = null;
        if (materialIndex !== undefined && tIdx) {
          if (materialIndex === tIdx.main) terrainKey = "main_terrain";
          else if (materialIndex === tIdx.detailMeadow) terrainKey = "terrain_detail_meadow";
          else if (materialIndex === tIdx.detailForest) terrainKey = "terrain_detail_forest";
          else if (materialIndex === tIdx.detailTrail) terrainKey = "terrain_detail_trail";
        } else if (
          mat.name === "main_terrain" ||
          mat.name === "terrain_detail_meadow" ||
          mat.name === "terrain_detail_forest" ||
          mat.name === "terrain_detail_trail"
        ) {
          terrainKey = mat.name;
        }
        if (terrainKey) terrainMatsByKey.set(terrainKey, mat);
      }
      tryWireTerrainDetailSplat();

      if (materialIndex === undefined || !foliageMatSet.has(materialIndex)) return;
      for (const mat of materials) {
        mat.translucency_color.set(0.42, 0.72, 0.14, 1);
        mat.translucency_weight = needleTranslucencyWeight;
        mat.subsurface_power = 7.5;
        mat.subsurface_thickness = 0.28;
        mat.wind_strength = 0.56;
        mat.wind_flutter = 0.36;
        if (firMatSet.has(materialIndex) || /fir/i.test(mat.name)) {
          mat.roughness_factor = 0.72;
        }
        foliageMaterials.add(mat);
      }
    },
    undefined,
    camera,
    impostorByModel,
    { geometryMetadataBytes: 192 * 1024 * 1024 },
    preloadedRelease
  );
  if (closed) {
    await cooked.dispose();
    return;
  }
  tryWireTerrainDetailSplat();
  const hudHidden = query.get("hud") === "0";
  document.body.classList.toggle("pf-hud-hidden", hudHidden);
  if (hudHidden) {
    panel.setCollapsed(true);
  }
  panel.setEnabled(!hudHidden);

  pacing = new ExampleFramePacing(
    "interactive",
    (delta) => {
      if (walk.enabled) walk.update(delta);
      else orbit.update(delta);
      camera.update();
      if (weatherPlaying) {
        weatherPanelCtrl?.tick(delta);
        scene.weather.update(delta);
      }
    },
    (now, delta) => {
      if (!renderer || closed || failure) return false;
      const before = renderer.frame_count;
      const at = performance.now();
      renderer.render(scene, camera, delta);
      performanceCapture.record(now, at, performance.now() - at, before, renderer.frame_count);
      return renderer.frame_count > before;
    }
  );

  renderer.onFrameAvailable.add(() => {
    try { pacing?.ready(performance.now()); } catch (e) { fail(e); }
  });
  renderer.onFrameFinished.add(() => {
    const now = performance.now();
    pacing?.submitted(now);
    if (firstFrameMs === null) {
      firstFrameMs = now - startedAt;
      panel.invalidate();
    }
    if (lastFrameAt > 0) {
      const dt = Math.max(0.5, now - lastFrameAt);
      const instant = 1000 / dt;
      smoothedFps = smoothedFps > 0 ? smoothedFps * 0.9 + instant * 0.1 : instant;
    }
    lastFrameAt = now;
    if (
      !ready &&
      renderer?.device &&
      renderer.initializationEvidence(scene).firstFullMaterialCompletedAtMs != null &&
      (renderer.initializationEvidence(scene).streaming?.remainingModels ?? 0) === 0
    ) {
      ready = true;
      bootMs = now - startedAt;
      panel.invalidate();
    }
  });

  updateViewportSize();
  const animate = (now: number) => {
    if (closed) return;
    try { pacing?.raf(now); } catch (e) { fail(e); }
    frameId = requestAnimationFrame(animate);
  };
  frameId = requestAnimationFrame(animate);
}

let frameId = 0;

window.addEventListener("resize", updateViewportSize);
window.addEventListener("keydown", (e) => {
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
  const idx = Number(e.key);
  if (idx >= 1 && idx <= viewpoints.length) {
    setViewpoint(viewpoints[idx - 1]!.id);
    return;
  }
  if (e.code === "Space") {
    e.preventDefault();
    weatherPlaying = !weatherPlaying;
    panel.invalidate();
  } else if (e.key === "h" || e.key === "H") {
    document.body.classList.toggle("pf-hud-hidden");
  }
});

window.addEventListener("beforeunload", () => {
  closed = true;
  abort.abort();
  cancelAnimationFrame(frameId);
  loader.cancel();
  disposeDevTools?.();
  void cooked?.dispose();
  renderer?.destroy();
});

Object.assign(window, {
  __proceduralFrontier: {
    report,
    setViewpoint,
    setWeather,
    setCameraPose,
    setDebugMode: (mode: string) => {
      if (renderer) {
        renderer.render_debug_view = mode as RenderDebugView;
        renderer.invalidateTemporalHistory();
      }
    },
    hideHud: (hide: boolean) => {
      document.body.classList.toggle("pf-hud-hidden", hide);
      panel.setCollapsed(true);
      panel.setEnabled(!hide);
    },
    performanceCapture
  },
  __examplePerformance: performanceCapture
});

boot().catch(fail);
