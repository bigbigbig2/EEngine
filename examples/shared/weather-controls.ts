import {
  WEATHER_PRESETS,
  type CloudQuality,
  type HeightFogSettings,
  type PhysicalWeatherSnapshot,
  type PrecipitationQuality,
  type PrecipitationType,
  type Renderer,
  type Scene,
  type WeatherPhysicalOverrides,
  type WeatherPresetId,
  type WeatherSurfaceTuning
} from "../../engine/src/index.ts";
import type { ExampleDebugPanel } from "./debug-panel.ts";

type FroxelFogQuality = "performance" | "balanced" | "quality";

export interface WeatherPanelOptions {
  panel: ExampleDebugPanel;
  renderer: () => Renderer | undefined;
  scene: () => Scene | undefined;
  onWeatherChange?: () => void;
  /** Optional host hook when user picks a weather preset from the shared dropdown. */
  onPresetSelect?: (preset: WeatherPresetId) => void;
  /** Optional host hook when user clicks reset current weather preset. */
  onResetPreset?: () => void;
  /** Optional host hook when user disables the weather system. */
  onDisableWeather?: () => void;
  /** Optional base fog overrides merged underneath user overrides (e.g. scene local lanterns). */
  baseFogOverrides?: () => Partial<HeightFogSettings> | undefined;
  /** Hide redundant weather-preset dropdown when host provides a single top-level Director Preset. */
  hidePresetDropdown?: boolean;
}

export interface WeatherPanelController {
  tick(dtSeconds: number): void;
  applyPreset(
    preset: WeatherPresetId,
    options?: {
      syncTimeOfDay?: boolean;
      timeOfDay?: number;
      sunOverride?: { sunAzimuthDeg?: number; sunElevationDeg?: number } | null;
      northAzimuthDeg?: number;
      controls?: Partial<{
        cloudsEnabled: boolean;
        cloudQuality: CloudQuality;
        fogEnabled: boolean;
        froxelEnabled: boolean;
        fogQuality: FroxelFogQuality;
        lightShaftsEnabled: boolean;
        precipitationEnabled: boolean;
        precipitationQuality: PrecipitationQuality;
        precipitationType: PrecipitationType;
        precipitationIntensity: number;
        dropletSize: number;
        streakLength: number;
        surfaceWeatherEnabled: boolean;
        lightningEnabled: boolean;
        lightningFrequency: number;
        exposureHoldEnabled: boolean;
        cloudCoverage: number;
        cloudType: number;
        cirrusCoverage: number;
        fogDensity: number;
        windSpeed: number;
        windDirectionDeg: number;
        hazeTurbidity: number;
      }>;
      surface?: Partial<{ wetness: number; puddleLevel: number; snowAccumulation: number }>;
      overrides?: WeatherPhysicalOverrides;
    }
  ): void;
  /** Merge programmatic physical overrides into the same override layer used by panel sliders. */
  mergeOverrides(
    patch: WeatherPhysicalOverrides & {
      fogVisibilityKm?: number;
      fogColor?: readonly [number, number, number];
    }
  ): void;
  /** Republish current overrides (for example after host scene local-lantern state changes). */
  republishOverrides(): void;
  /** Clear all UI slider overrides back to active preset defaults. */
  clearOverrides(): void;
  disableWeather(): void;
  setDayCycle(enabled: boolean): void;
  isDayCycle(): boolean;
  setTimeOfDay(hour: number): void;
  /** Read-only snapshot of active panel weather overrides for preset export. */
  snapshotOverrides(): {
    dayCycle: boolean;
    overrides: WeatherPhysicalOverrides;
    fogVisibilityKm?: number;
    fogColor?: readonly [number, number, number];
  };
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

interface MutableOverrides {
  atmosphere: Mutable<NonNullable<WeatherPhysicalOverrides["atmosphere"]>>;
  clouds: Mutable<Partial<Omit<PhysicalWeatherSnapshot, "revision" | "field">>>;
  fog: Mutable<Partial<HeightFogSettings>>;
  lightShafts: Mutable<NonNullable<WeatherPhysicalOverrides["lightShafts"]>>;
  wind: Mutable<NonNullable<WeatherPhysicalOverrides["wind"]>>;
  surface: Mutable<Partial<WeatherSurfaceTuning>>;
  sunStrength?: number;
  skyLuminanceScale?: number;
}

const BASE_RAYLEIGH: readonly [number, number, number] = [0.005802, 0.013558, 0.0331];
const BASE_OZONE: readonly [number, number, number] = [0.00065, 0.001881, 0.000085];
const FOG_EMISSIVE_UI_SCALE = 0.35;

function emptyOverrides(): MutableOverrides {
  return { atmosphere: {}, clouds: {}, fog: {}, lightShafts: {}, wind: {}, surface: {} };
}

function srgbByteToLinear(byte: number): number {
  const c = Math.max(0, Math.min(1, byte / 255));
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToSrgbByte(linear: number): number {
  const c = Math.max(0, Math.min(1, linear));
  const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.round(Math.max(0, Math.min(1, s)) * 255);
}

function hexToLinearRgb(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length !== 6) return [1, 1, 1];
  const n = Number.parseInt(clean, 16);
  if (!Number.isFinite(n)) return [1, 1, 1];
  return [
    srgbByteToLinear((n >>> 16) & 0xff),
    srgbByteToLinear((n >>> 8) & 0xff),
    srgbByteToLinear(n & 0xff)
  ];
}

function linearRgbToHex(rgb: readonly [number, number, number]): string {
  const r = linearToSrgbByte(rgb[0]).toString(16).padStart(2, "0");
  const g = linearToSrgbByte(rgb[1]).toString(16).padStart(2, "0");
  const b = linearToSrgbByte(rgb[2]).toString(16).padStart(2, "0");
  return `#${r}${g}${b}`;
}

/**
 * Shared full Dynamic Sky & Weather panel module under `"环境"`.
 * Layered into high-frequency core controls + collapsed advanced physics sub-folders.
 * Strictly A5-compliant: stays 0 MiB / 0 Pass until enabled by user or scene preset.
 */
export function mountWeatherControls(options: WeatherPanelOptions): WeatherPanelController {
  const { panel, renderer, scene, onWeatherChange } = options;
  const envDir = panel.directory("环境");
  let dayCycle = false;
  let overrides = emptyOverrides();
  let fogColorOverride: readonly [number, number, number] | undefined;
  let fogVisKmOverride: number | undefined;
  let rayleighScaleOverride: number | undefined;
  let ozoneScaleOverride: number | undefined;

  const ensureEnabled = (): Scene | undefined => {
    const s = scene();
    if (!s) return undefined;
    if (!s.weather.snapshot().enabled) {
      s.weather.enable(s.weather.snapshot().preset, { syncTimeOfDay: false });
    }
    return s;
  };

  const publishOverrides = (autoEnable = true) => {
    const s = autoEnable ? ensureEnabled() : scene();
    if (!s) return;
    const baseFog = options.baseFogOverrides?.();
    const mergedFog: Partial<HeightFogSettings> = {
      ...(baseFog ?? {}),
      ...overrides.fog
    };
    const next: WeatherPhysicalOverrides = {
      ...(Object.keys(overrides.atmosphere).length > 0 ? { atmosphere: overrides.atmosphere } : {}),
      ...(Object.keys(overrides.clouds).length > 0 ? { clouds: overrides.clouds } : {}),
      ...(Object.keys(mergedFog).length > 0 ? { fog: mergedFog } : {}),
      ...(Object.keys(overrides.lightShafts).length > 0 ? { lightShafts: overrides.lightShafts } : {}),
      ...(Object.keys(overrides.wind).length > 0 ? { wind: overrides.wind } : {}),
      ...(Object.keys(overrides.surface).length > 0 ? { surface: overrides.surface } : {}),
      ...(overrides.sunStrength !== undefined ? { sunStrength: overrides.sunStrength } : {}),
      ...(overrides.skyLuminanceScale !== undefined ? { skyLuminanceScale: overrides.skyLuminanceScale } : {})
    };
    s.weather.setOverrides(Object.keys(next).length > 0 ? next : null);
    onWeatherChange?.();
    panel.invalidate();
  };

  const clearOverrides = () => {
    overrides = emptyOverrides();
    fogColorOverride = undefined;
    fogVisKmOverride = undefined;
    rayleighScaleOverride = undefined;
    ozoneScaleOverride = undefined;
  };

  const syncFogScattering = (autoEnable = true) => {
    const s = autoEnable ? ensureEnabled() : scene();
    if (!s) return;
    const snap = s.weather.snapshot();
    const defFog = WEATHER_PRESETS[snap.preset].fog;
    const fogSnap = s.volumetrics.heightFog;
    const visKm =
      fogVisKmOverride ??
      (fogSnap.extinction[0] > 1e-7 ? 3.912 / (fogSnap.extinction[0] * 1000) : defFog.visibilityKm);
    const fc = fogColorOverride ?? defFog.fogColor;
    const sigmaT = 3.912 / (Math.max(0.2, visKm) * 1000);
    const sigmaS = sigmaT * 0.96;
    overrides.fog.scattering = [
      Math.min(sigmaS * Math.max(0, Math.min(1.03, fc[0])), sigmaT * 0.99),
      Math.min(sigmaS * Math.max(0, Math.min(1.03, fc[1])), sigmaT * 0.99),
      Math.min(sigmaS * Math.max(0, Math.min(1.03, fc[2])), sigmaT * 0.99)
    ];
    overrides.fog.extinction = [sigmaT, sigmaT, sigmaT];
    publishOverrides(autoEnable);
  };

  const applyPreset: WeatherPanelController["applyPreset"] = (preset, opts) => {
    const s = scene();
    if (!s) return;
    clearOverrides();
    s.weather.clearSliderOverrides();
    s.weather.setOverrides(null);
    s.weather.setAstronomy({
      ...(opts?.northAzimuthDeg !== undefined ? { northAzimuthDeg: opts.northAzimuthDeg } : {}),
      override: opts?.sunOverride ?? null
    });
    s.weather.configure({
      cloudsEnabled: true,
      fogEnabled: true,
      froxelEnabled: true,
      lightShaftsEnabled: true,
      precipitationEnabled: true,
      surfaceWeatherEnabled: true,
      lightningEnabled: true,
      exposureHoldEnabled: true,
      ...(opts?.controls ?? {})
    });
    s.weather.resetLightning();
    if (!s.weather.snapshot().enabled) {
      s.weather.enable(preset, { syncTimeOfDay: opts?.syncTimeOfDay ?? true });
    } else {
      s.weather.setPreset(preset, { syncTimeOfDay: opts?.syncTimeOfDay ?? true, syncSurface: true });
    }
    if (opts?.timeOfDay !== undefined) {
      s.weather.setTimeOfDay(opts.timeOfDay);
    }
    if (opts?.surface) {
      s.weather.setInertiaState(opts.surface);
    }
    if (opts?.overrides) {
      if (opts.overrides.atmosphere) Object.assign(overrides.atmosphere, opts.overrides.atmosphere);
      if (opts.overrides.clouds) Object.assign(overrides.clouds, opts.overrides.clouds);
      if (opts.overrides.fog) Object.assign(overrides.fog, opts.overrides.fog);
      if (opts.overrides.lightShafts) Object.assign(overrides.lightShafts, opts.overrides.lightShafts);
      if (opts.overrides.wind) Object.assign(overrides.wind, opts.overrides.wind);
      if (opts.overrides.surface) Object.assign(overrides.surface, opts.overrides.surface);
      if (opts.overrides.sunStrength !== undefined) overrides.sunStrength = opts.overrides.sunStrength;
      if (opts.overrides.skyLuminanceScale !== undefined) {
        overrides.skyLuminanceScale = opts.overrides.skyLuminanceScale;
      }
    }
    publishOverrides(false);
    renderer()?.invalidateTemporalHistory();
    onWeatherChange?.();
    panel.invalidate();
  };

  const disableWeather = (): void => {
    const s = scene();
    if (!s) return;
    dayCycle = false;
    clearOverrides();
    s.weather.clearSliderOverrides();
    s.weather.setOverrides(null);
    s.weather.disable();
    options.onDisableWeather?.();
    renderer()?.invalidateTemporalHistory();
    onWeatherChange?.();
    panel.invalidate();
  };

  // --- 1. 天气总控与昼夜 ---
  const initialWeatherOn = Boolean(scene()?.weather.snapshot().enabled);
  const stateFolder = panel.group("环境", "天气总控与昼夜", initialWeatherOn);

  const syncStateBadge = () => {
    const on = Boolean(scene()?.weather.snapshot().enabled);
    stateFolder.setBadge?.(on ? "开" : "关", on ? "on" : "off");
  };
  syncStateBadge();
  panel.onRefresh(syncStateBadge, { folder: envDir });

  panel.bind(stateFolder, {
    label: "启用动态天气系统",
    read: () => scene()?.weather.snapshot().enabled ?? false,
    write: (v) => {
      const s = scene();
      if (!s) return;
      if (v) {
        applyPreset(s.weather.snapshot().preset, { syncTimeOfDay: false });
      } else {
        disableWeather();
      }
      syncStateBadge();
    }
  });

  if (!options.hidePresetDropdown) {
    panel.bind(stateFolder, {
      label: "天气预设",
      read: () => scene()?.weather.snapshot().preset ?? "partlyCloudy",
      write: (v) => {
        const presetId = v as WeatherPresetId;
        if (options.onPresetSelect) {
          dayCycle = false;
          options.onPresetSelect(presetId);
        } else {
          applyPreset(presetId, { syncTimeOfDay: true });
        }
        syncStateBadge();
      },
      options: {
        options: {
          "银边云海 · 晴间多云": "partlyCloudy",
          "午后 · 蓬松积云": "fairCumulus",
          "清晨 · 晨雾体积光": "morningMist",
          "黄昏 · 柱廊体积光": "goldenDusk",
          厚云阴天: "overcast",
          "月夜 · 繁星流云": "moonlitNight",
          细雨蒙蒙: "lightRain",
          雷暴大雨: "storm",
          静谧降雪: "snowfall",
          暴风雪: "blizzard",
          晴空万里: "clear"
        }
      }
    });
  }

  panel.bind(stateFolder, {
    label: "时间 (0–24h)",
    read: () => Number((scene()?.weather.snapshot().astronomy.timeOfDay ?? 13).toFixed(2)),
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.setAstronomy({ override: null });
      s.weather.setTimeOfDay(v);
      publishOverrides(false);
    },
    options: { min: 0, max: 23.95, step: 0.05 }
  });

  panel.bind(stateFolder, {
    label: "24h 自动昼夜循环",
    read: () => dayCycle,
    write: (v) => {
      if (v) {
        const s = ensureEnabled();
        s?.weather.setAstronomy({ override: null });
      }
      dayCycle = v;
      panel.invalidate();
    }
  });

  if (!options.hidePresetDropdown) {
    panel.action(stateFolder, "恢复当前天气预设默认", () => {
      const s = scene();
      if (!s) return;
      if (options.onResetPreset) {
        options.onResetPreset();
      } else {
        applyPreset(s.weather.snapshot().preset, { syncTimeOfDay: true });
      }
    });
  }
  panel.note(stateFolder, "关闭总开关时严格执行 A5 零开销，立即释放云/Froxel/光束/降水显存。");

  // --- 2. 太阳与大气光学 ---
  const atmoFolder = panel.group("环境", "太阳与大气光学", true);
  const syncSunBadge = () => {
    const s = scene();
    if (!s) return;
    if (!s.physical_environment.solarEnabled) {
      atmoFolder.setBadge?.("关", "off");
      return;
    }
    const snap = s.weather.snapshot();
    const az = Math.round(snap.astronomy.sunAzimuthDeg);
    const el = Math.round(snap.astronomy.sunElevationDeg);
    const isManual = s.weather.astronomyConfigSnapshot.override !== null;
    atmoFolder.setBadge?.(isManual ? `手动 ${az}° / ${el}°` : `天文 ${az}° / ${el}°`, isManual ? "auto" : "on");
  };
  syncSunBadge();
  panel.onRefresh(syncSunBadge, { folder: envDir });

  panel.bind(atmoFolder, {
    label: "启用物理太阳",
    read: () => scene()?.physical_environment.solarEnabled ?? true,
    write: (v) => {
      const s = scene();
      if (!s) return;
      s.physical_environment.setSolarEnabled(v);
      syncSunBadge();
      renderer()?.invalidateTemporalHistory();
      onWeatherChange?.();
      panel.invalidate();
    }
  });

  panel.bind(atmoFolder, {
    label: "太阳方位角 (°)",
    read: () => {
      const snap = scene()?.weather.snapshot();
      return snap ? Number(snap.astronomy.sunAzimuthDeg.toFixed(1)) : 180;
    },
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      dayCycle = false;
      const snap = s.weather.snapshot();
      const prev = s.weather.astronomyConfigSnapshot.override;
      s.weather.setAstronomy({
        override: {
          ...(prev ?? {}),
          sunAzimuthDeg: v,
          sunElevationDeg: prev?.sunElevationDeg ?? snap.astronomy.sunElevationDeg
        }
      });
      syncSunBadge();
      publishOverrides(false);
    },
    options: { min: 0, max: 360, step: 1 }
  });

  panel.bind(atmoFolder, {
    label: "太阳高度角 (°)",
    read: () => {
      const snap = scene()?.weather.snapshot();
      return snap ? Number(snap.astronomy.sunElevationDeg.toFixed(1)) : 30;
    },
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      dayCycle = false;
      const snap = s.weather.snapshot();
      const prev = s.weather.astronomyConfigSnapshot.override;
      s.weather.setAstronomy({
        override: {
          ...(prev ?? {}),
          sunAzimuthDeg: prev?.sunAzimuthDeg ?? snap.astronomy.sunAzimuthDeg,
          sunElevationDeg: v
        }
      });
      syncSunBadge();
      publishOverrides(false);
    },
    options: { min: -20, max: 90, step: 0.5 }
  });

  panel.action(
    atmoFolder,
    "切回天文历法太阳方向",
    () => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.setAstronomy({ override: null });
      syncSunBadge();
      publishOverrides(false);
    },
    () => scene()?.weather.astronomyConfigSnapshot.override === null
  );

  panel.bind(atmoFolder, {
    label: "太阳辐照强度",
    read: () => {
      const preset = scene()?.weather.snapshot().preset ?? "clear";
      return overrides.sunStrength ?? WEATHER_PRESETS[preset].sunStrength;
    },
    write: (v) => {
      overrides.sunStrength = v;
      publishOverrides();
    },
    options: { min: 0, max: 8.0, step: 0.05 }
  });

  panel.bind(atmoFolder, {
    label: "天空亮度倍率",
    read: () => {
      const preset = scene()?.weather.snapshot().preset ?? "clear";
      return overrides.skyLuminanceScale ?? WEATHER_PRESETS[preset].skyLuminanceScale;
    },
    write: (v) => {
      overrides.skyLuminanceScale = v;
      publishOverrides();
    },
    options: { min: 0, max: 20.0, step: 0.05 }
  });

  panel.bind(atmoFolder, {
    label: "天空 IBL 强度",
    read: () => Number((scene()?.physical_environment.skyIblScale ?? 1).toFixed(2)),
    write: (v) => {
      scene()?.physical_environment.setSkyIblScale(v);
      renderer()?.invalidateTemporalHistory();
      panel.invalidate();
    },
    options: { min: 0, max: 4, step: 0.05 }
  });

  panel.bind(atmoFolder, {
    label: "空气透视",
    read: () => scene()?.physical_environment.aerialPerspectiveEnabled ?? true,
    write: (v) => {
      const env = scene()?.physical_environment;
      if (!env) return;
      env.setLightingDiagnostic(env.lightingDiagnostic, v);
      panel.invalidate();
    }
  });

  panel.bind(atmoFolder, {
    label: "Mie 浑浊度",
    read: () => {
      const snap = scene()?.weather.snapshot();
      return snap?.controls.hazeTurbidity ?? WEATHER_PRESETS[snap?.preset ?? "clear"].atmosphere.hazeTurbidity;
    },
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ hazeTurbidity: v });
      onWeatherChange?.();
      panel.invalidate();
    },
    options: { min: 0.2, max: 4.0, step: 0.05 }
  });

  const opticsSub = panel.folder("散射与吸收系数", false, atmoFolder);
  panel.bind(opticsSub, {
    label: "Rayleigh 瑞利散射",
    read: () => {
      const preset = scene()?.weather.snapshot().preset ?? "clear";
      return rayleighScaleOverride ?? WEATHER_PRESETS[preset].atmosphere.rayleighScale;
    },
    write: (v) => {
      rayleighScaleOverride = v;
      overrides.atmosphere.rayleighScattering = [
        BASE_RAYLEIGH[0] * v,
        BASE_RAYLEIGH[1] * v,
        BASE_RAYLEIGH[2] * v
      ];
      publishOverrides();
    },
    options: { min: 0.2, max: 2.5, step: 0.05 }
  });

  panel.bind(opticsSub, {
    label: "Ozone 臭氧吸收",
    read: () => {
      const preset = scene()?.weather.snapshot().preset ?? "clear";
      return ozoneScaleOverride ?? WEATHER_PRESETS[preset].atmosphere.ozoneScale;
    },
    write: (v) => {
      ozoneScaleOverride = v;
      overrides.atmosphere.ozoneAbsorption = [
        BASE_OZONE[0] * v,
        BASE_OZONE[1] * v,
        BASE_OZONE[2] * v
      ];
      publishOverrides();
    },
    options: { min: 0.0, max: 3.0, step: 0.05 }
  });

  const astroSub = panel.folder("天文历与晴空 IBL", false, atmoFolder);
  panel.bind(astroSub, {
    label: "观测纬度 (°)",
    read: () => scene()?.weather.astronomyConfigSnapshot.latitudeDeg ?? 35,
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.setAstronomy({ latitudeDeg: v, override: null });
      publishOverrides(false);
    },
    options: { min: -89, max: 89, step: 1 }
  });

  panel.bind(astroSub, {
    label: "年积日 (Day of Year)",
    read: () => scene()?.weather.astronomyConfigSnapshot.dayOfYear ?? 172,
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.setAstronomy({ dayOfYear: Math.round(v), override: null });
      publishOverrides(false);
    },
    options: { min: 1, max: 365, step: 1 }
  });

  panel.bind(astroSub, {
    label: "正北世界方位 (°)",
    read: () => scene()?.weather.astronomyConfigSnapshot.northAzimuthDeg ?? 180,
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.setAstronomy({ northAzimuthDeg: v, override: null });
      publishOverrides(false);
    },
    options: { min: 0, max: 360, step: 5 }
  });

  panel.bind(astroSub, {
    label: "月相照明度",
    read: () => scene()?.weather.astronomyConfigSnapshot.moonPhase ?? 0.78,
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.setAstronomy({ moonPhase: v });
      publishOverrides(false);
    },
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(astroSub, {
    label: "月轨时差 (h)",
    read: () => scene()?.weather.astronomyConfigSnapshot.moonOrbitalOffsetHours ?? 12.2,
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.setAstronomy({ moonOrbitalOffsetHours: v });
      publishOverrides(false);
    },
    options: { min: 0, max: 23.8, step: 0.2 }
  });

  panel.bind(astroSub, {
    label: "动态晴空 IBL 更新",
    read: () => renderer()?.physical_clear_sky_ibl_updates_enabled ?? true,
    write: (v) => {
      const r = renderer();
      if (r) r.physical_clear_sky_ibl_updates_enabled = v;
    }
  });

  panel.bind(astroSub, {
    label: "IBL 水平探针步距 (m)",
    read: () => renderer()?.physical_clear_sky_probe_spacing_meters[0] ?? 500,
    write: (v) => {
      const r = renderer();
      if (!r) return;
      r.setPhysicalClearSkyProbeSpacingMeters(v, r.physical_clear_sky_probe_spacing_meters[1]!);
    },
    options: { min: 100, max: 2000, step: 50 }
  });

  panel.bind(astroSub, {
    label: "IBL 垂直探针步距 (m)",
    read: () => renderer()?.physical_clear_sky_probe_spacing_meters[1] ?? 50,
    write: (v) => {
      const r = renderer();
      if (!r) return;
      r.setPhysicalClearSkyProbeSpacingMeters(r.physical_clear_sky_probe_spacing_meters[0]!, v);
    },
    options: { min: 5, max: 200, step: 5 }
  });

  // --- 3. 体积云与高层卷云 ---
  const cloudFolder = panel.group("环境", "体积云与高层卷云", false);
  const isCloudsActive = () =>
    Boolean(scene()?.weather.snapshot().enabled && scene()?.weather.snapshot().controls.cloudsEnabled);
  const syncCloudBadge = () => {
    const on = isCloudsActive();
    cloudFolder.setBadge?.(on ? "开" : "关", on ? "on" : "off");
  };
  syncCloudBadge();
  panel.onRefresh(syncCloudBadge, { folder: envDir });

  panel.bind(cloudFolder, {
    label: "启用体积云",
    read: () => isCloudsActive(),
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ cloudsEnabled: v });
      syncCloudBadge();
      onWeatherChange?.();
      panel.invalidate();
    }
  });

  panel.bind(cloudFolder, {
    label: "云质量档位",
    read: () => scene()?.weather.snapshot().controls.cloudQuality ?? "balanced",
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ cloudQuality: v as CloudQuality });
      onWeatherChange?.();
      panel.invalidate();
    },
    disabled: () => !isCloudsActive(),
    options: {
      options: {
        "Performance (1/4 2×2)": "performance",
        "Balanced (1/2 2×2)": "balanced",
        "Quality (1/2 全速)": "quality"
      }
    }
  });

  panel.bind(cloudFolder, {
    label: "云覆盖率",
    read: () => {
      const snap = scene()?.weather.snapshot();
      return snap?.controls.cloudCoverage ?? WEATHER_PRESETS[snap?.preset ?? "partlyCloudy"].clouds.coverage;
    },
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ cloudCoverage: v });
      onWeatherChange?.();
      panel.invalidate();
    },
    disabled: () => !isCloudsActive(),
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(cloudFolder, {
    label: "云型 (层云→积云)",
    read: () => {
      const snap = scene()?.weather.snapshot();
      return snap?.controls.cloudType ?? WEATHER_PRESETS[snap?.preset ?? "partlyCloudy"].clouds.cloudType;
    },
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ cloudType: v });
      onWeatherChange?.();
      panel.invalidate();
    },
    disabled: () => !isCloudsActive(),
    options: { min: 0, max: 1, step: 0.02 }
  });

  const readCloudField = <K extends keyof Omit<PhysicalWeatherSnapshot, "revision" | "field">>(
    key: K,
    fallback: number
  ): number => {
    const ov = overrides.clouds[key];
    if (typeof ov === "number") return ov;
    const live = scene()?.physical_environment.snapshot().weather?.[key];
    if (typeof live === "number") return live;
    const preset = scene()?.weather.snapshot().preset ?? "partlyCloudy";
    const defVal = (WEATHER_PRESETS[preset].clouds as unknown as Record<string, unknown>)[key as string];
    return typeof defVal === "number" ? defVal : fallback;
  };

  panel.bind(cloudFolder, {
    label: "云底高度 (m)",
    read: () => Math.round(readCloudField("cloudBaseAltitude", 1480)),
    write: (v) => {
      overrides.clouds.cloudBaseAltitude = v;
      publishOverrides();
    },
    disabled: () => !isCloudsActive(),
    options: { min: 400, max: 4500, step: 50 }
  });

  panel.bind(cloudFolder, {
    label: "云层厚度 (m)",
    read: () => Math.round(readCloudField("cloudThickness", 3100)),
    write: (v) => {
      overrides.clouds.cloudThickness = v;
      publishOverrides();
    },
    disabled: () => !isCloudsActive(),
    options: { min: 600, max: 8000, step: 100 }
  });

  panel.bind(cloudFolder, {
    label: "云密度倍率",
    read: () => Number(readCloudField("densityScale", 0.072).toFixed(3)),
    write: (v) => {
      overrides.clouds.densityScale = v;
      publishOverrides();
    },
    disabled: () => !isCloudsActive(),
    options: { min: 0.005, max: 0.14, step: 0.002 }
  });

  panel.bind(cloudFolder, {
    label: "高层卷云覆盖率",
    read: () => {
      const snap = scene()?.weather.snapshot();
      return snap?.controls.cirrusCoverage ?? WEATHER_PRESETS[snap?.preset ?? "partlyCloudy"].clouds.cirrusCoverage;
    },
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ cirrusCoverage: v });
      onWeatherChange?.();
      panel.invalidate();
    },
    disabled: () => !isCloudsActive(),
    options: { min: 0, max: 1, step: 0.02 }
  });

  const cloudAdv = panel.folder("云形细节与多散射", false, cloudFolder);
  for (const [key, label, min, max, step, fallback] of [
    ["shapeScale", "基础形状平铺 (m)", 1000, 8000, 100, 2400],
    ["detailScale", "细节侵蚀平铺 (m)", 250, 2000, 20, 450],
    ["erosionStrength", "边缘侵蚀强度", 0, 1.2, 0.02, 0.76],
    ["curlStrength", "Curl 涡旋强度", 0, 1.5, 0.02, 0.58],
    ["phaseG", "银边相函数 g", 0.3, 0.92, 0.02, 0.78],
    ["multiScatterBoost", "多散射强度 a", 0.1, 0.82, 0.02, 0.78],
    ["multiScatterExtinction", "多散射消光 b", 0.15, 0.85, 0.02, 0.32],
    ["ambientGroundMultiplier", "云底环境光系数", 0, 0.85, 0.02, 0.46],
    ["groundBounceScale", "地面反光系数", 0, 2.0, 0.05, 0.62],
    ["selfShadowDistance", "自阴影步进距 (m)", 800, 8000, 100, 3200],
    ["weatherTileMeters", "天气图平铺 (m)", 15000, 100000, 1000, 48000],
    ["cirrusAltitude", "高层卷云高度 (m)", 6000, 18000, 200, 10200]
  ] as const) {
    panel.bind(cloudAdv, {
      label,
      read: () => readCloudField(key, fallback),
      write: (v) => {
        overrides.clouds[key] = v;
        publishOverrides();
      },
      disabled: () => !isCloudsActive(),
      options: { min, max, step }
    });
  }

  // --- 4. 高度雾、Froxel 与太阳光束 ---
  const fogFolder = panel.group("环境", "高度雾、Froxel 与太阳光束", false);
  const isFogActive = () =>
    Boolean(scene()?.weather.snapshot().enabled && scene()?.weather.snapshot().controls.fogEnabled);
  const isFroxelActive = () =>
    isFogActive() && Boolean(scene()?.weather.snapshot().controls.froxelEnabled);
  const isShaftsActive = () =>
    Boolean(scene()?.weather.snapshot().enabled && scene()?.weather.snapshot().controls.lightShaftsEnabled);

  const syncFogBadge = () => {
    const fOn = isFogActive();
    const xOn = isFroxelActive();
    fogFolder.setBadge?.(xOn ? "Froxel 开" : fOn ? "高度雾" : "关", fOn ? "on" : "off");
  };
  syncFogBadge();
  panel.onRefresh(syncFogBadge, { folder: envDir });

  panel.bind(fogFolder, {
    label: "启用指数高度雾",
    read: () => isFogActive(),
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ fogEnabled: v });
      syncFogBadge();
      onWeatherChange?.();
      panel.invalidate();
    }
  });

  panel.bind(fogFolder, {
    label: "主雾能见度 (km)",
    read: () => {
      const fogSnap = scene()?.volumetrics.heightFog;
      if (fogVisKmOverride !== undefined) return fogVisKmOverride;
      return fogSnap && fogSnap.extinction[0] > 1e-7
        ? Number((3.912 / (fogSnap.extinction[0] * 1000)).toFixed(2))
        : 16;
    },
    write: (v) => {
      fogVisKmOverride = v;
      syncFogScattering();
    },
    disabled: () => !isFogActive(),
    options: { min: 0.3, max: 60, step: 0.2 }
  });

  panel.bind(fogFolder, {
    label: "主层基准高度 (m)",
    read: () => Number((scene()?.volumetrics.heightFog.baseHeight ?? 30).toFixed(1)),
    write: (v) => {
      overrides.fog.baseHeight = v;
      publishOverrides();
    },
    disabled: () => !isFogActive(),
    options: { min: -50, max: 300, step: 2 }
  });

  panel.bind(fogFolder, {
    label: "主层高度衰减",
    read: () => Number((scene()?.volumetrics.heightFog.heightFalloff ?? 0.015).toFixed(4)),
    write: (v) => {
      overrides.fog.heightFalloff = v;
      publishOverrides();
    },
    disabled: () => !isFogActive(),
    options: { min: 0.001, max: 0.2, step: 0.002 }
  });

  panel.bind(fogFolder, {
    label: "启用 3D Froxel 体积雾",
    read: () => isFroxelActive(),
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ froxelEnabled: v });
      syncFogBadge();
      onWeatherChange?.();
      panel.invalidate();
    },
    disabled: () => !isFogActive()
  });

  panel.bind(fogFolder, {
    label: "Froxel 分辨率档位",
    read: () => scene()?.weather.snapshot().controls.fogQuality ?? "balanced",
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ fogQuality: v as FroxelFogQuality });
      onWeatherChange?.();
      panel.invalidate();
    },
    disabled: () => !isFroxelActive(),
    options: {
      options: {
        "Performance (128×72×64)": "performance",
        "Balanced (160×90×64)": "balanced",
        "Quality (160×90×96)": "quality"
      }
    }
  });

  panel.bind(fogFolder, {
    label: "Froxel 最大距离 (m)",
    read: () => Math.round(scene()?.volumetrics.heightFog.froxelMaxDistance ?? 240),
    write: (v) => {
      overrides.fog.froxelMaxDistance = v;
      publishOverrides();
    },
    disabled: () => !isFroxelActive(),
    options: { min: 30, max: 400, step: 10 }
  });

  panel.bind(fogFolder, {
    label: "VSM 体积光阴影",
    read: () => scene()?.volumetrics.heightFog.shadows ?? true,
    write: (v) => {
      overrides.fog.shadows = v;
      publishOverrides();
    },
    disabled: () => !isFroxelActive()
  });

  panel.bind(fogFolder, {
    label: "局部灯体积散射",
    read: () => scene()?.volumetrics.heightFog.localLighting ?? false,
    write: (v) => {
      overrides.fog.localLighting = v;
      publishOverrides();
    },
    disabled: () => !isFroxelActive()
  });

  panel.bind(fogFolder, {
    label: "启用屏幕太阳光束",
    read: () => isShaftsActive(),
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ lightShaftsEnabled: v });
      onWeatherChange?.();
      panel.invalidate();
    }
  });

  panel.bind(fogFolder, {
    label: "光束强度",
    read: () => Number((scene()?.volumetrics.lightShafts.intensity ?? 0.22).toFixed(2)),
    write: (v) => {
      overrides.lightShafts.intensity = v;
      publishOverrides();
    },
    disabled: () => !isShaftsActive(),
    options: { min: 0, max: 2, step: 0.02 }
  });

  const fogColorSub = panel.folder("高度雾颜色与次层", false, fogFolder);
  panel.bind(fogColorSub, {
    label: "雾基础颜色 (Albedo)",
    read: () => {
      const fogSnap = scene()?.volumetrics.heightFog;
      if (fogColorOverride) return linearRgbToHex(fogColorOverride);
      if (!fogSnap) return "#f5f8ff";
      const ext0 = Math.max(fogSnap.extinction[0], 1e-7);
      return linearRgbToHex([
        Math.min(1, fogSnap.scattering[0] / (ext0 * 0.96)),
        Math.min(1, fogSnap.scattering[1] / (ext0 * 0.96)),
        Math.min(1, fogSnap.scattering[2] / (ext0 * 0.96))
      ]);
    },
    write: (hex) => {
      fogColorOverride = hexToLinearRgb(hex);
      syncFogScattering();
    },
    disabled: () => !isFogActive(),
    options: { view: "color" }
  });

  panel.bind(fogColorSub, {
    label: "太阳前向散射色",
    read: () => linearRgbToHex(scene()?.volumetrics.heightFog.inscatterColor ?? [1, 0.97, 0.92]),
    write: (hex) => {
      overrides.fog.inscatterColor = hexToLinearRgb(hex);
      publishOverrides();
    },
    disabled: () => !isFogActive(),
    options: { view: "color" }
  });

  panel.bind(fogColorSub, {
    label: "雾自发光底色",
    read: () => {
      const e = scene()?.volumetrics.heightFog.emissiveColor ?? [0, 0, 0];
      return linearRgbToHex([
        e[0] / FOG_EMISSIVE_UI_SCALE,
        e[1] / FOG_EMISSIVE_UI_SCALE,
        e[2] / FOG_EMISSIVE_UI_SCALE
      ]);
    },
    write: (hex) => {
      const rgb = hexToLinearRgb(hex);
      overrides.fog.emissiveColor = [
        rgb[0] * FOG_EMISSIVE_UI_SCALE,
        rgb[1] * FOG_EMISSIVE_UI_SCALE,
        rgb[2] * FOG_EMISSIVE_UI_SCALE
      ];
      publishOverrides();
    },
    disabled: () => !isFogActive(),
    options: { view: "color" }
  });

  panel.bind(fogColorSub, {
    label: "次层低空雾倍率",
    read: () => Number((scene()?.volumetrics.heightFog.secondDensity ?? 0.75).toFixed(2)),
    write: (v) => {
      overrides.fog.secondDensity = v;
      publishOverrides();
    },
    disabled: () => !isFogActive(),
    options: { min: 0, max: 8, step: 0.1 }
  });

  panel.bind(fogColorSub, {
    label: "次层基准高度 (m)",
    read: () => Number((scene()?.volumetrics.heightFog.secondBaseHeight ?? 5).toFixed(1)),
    write: (v) => {
      overrides.fog.secondBaseHeight = v;
      publishOverrides();
    },
    disabled: () => !isFogActive(),
    options: { min: -20, max: 100, step: 1 }
  });

  panel.bind(fogColorSub, {
    label: "次层高度衰减",
    read: () => Number((scene()?.volumetrics.heightFog.secondHeightFalloff ?? 0.05).toFixed(4)),
    write: (v) => {
      overrides.fog.secondHeightFalloff = v;
      publishOverrides();
    },
    disabled: () => !isFogActive(),
    options: { min: 0.005, max: 0.4, step: 0.005 }
  });

  panel.bind(fogColorSub, {
    label: "起雾距离 (m)",
    read: () => Number((scene()?.volumetrics.heightFog.startDistance ?? 0).toFixed(1)),
    write: (v) => {
      overrides.fog.startDistance = v;
      publishOverrides();
    },
    disabled: () => !isFogActive(),
    options: { min: 0, max: 500, step: 5 }
  });

  panel.bind(fogColorSub, {
    label: "最远积分距离 (km)",
    read: () => Number(((scene()?.volumetrics.heightFog.maxDistance ?? 100000) / 1000).toFixed(1)),
    write: (v) => {
      overrides.fog.maxDistance = Math.max(500, v * 1000);
      publishOverrides();
    },
    disabled: () => !isFogActive(),
    options: { min: 0.5, max: 100, step: 0.5 }
  });

  panel.bind(fogColorSub, {
    label: "最大不透明度",
    read: () => Number((scene()?.volumetrics.heightFog.maxOpacity ?? 1).toFixed(2)),
    write: (v) => {
      overrides.fog.maxOpacity = v;
      publishOverrides();
    },
    disabled: () => !isFogActive(),
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(fogColorSub, {
    label: "散射相函数 g",
    read: () => Number((scene()?.volumetrics.heightFog.g ?? 0.68).toFixed(2)),
    write: (v) => {
      overrides.fog.g = v;
      publishOverrides();
    },
    disabled: () => !isFogActive(),
    options: { min: -0.5, max: 0.92, step: 0.02 }
  });

  panel.bind(fogColorSub, {
    label: "太阳前向锥指数",
    read: () => Number((scene()?.volumetrics.heightFog.inscatterExponent ?? 6).toFixed(1)),
    write: (v) => {
      overrides.fog.inscatterExponent = v;
      publishOverrides();
    },
    disabled: () => !isFogActive(),
    options: { min: 0, max: 24, step: 0.5 }
  });

  panel.bind(fogColorSub, {
    label: "天空环境光贡献",
    read: () => Number((scene()?.volumetrics.heightFog.skyContribution ?? 1).toFixed(2)),
    write: (v) => {
      overrides.fog.skyContribution = v;
      publishOverrides();
    },
    disabled: () => !isFogActive(),
    options: { min: 0, max: 2, step: 0.05 }
  });

  const froxelAdv = panel.folder("Froxel 与光束细参", false, fogFolder);
  panel.bind(froxelAdv, {
    label: "Froxel 近距 (m)",
    read: () => Number((scene()?.volumetrics.heightFog.froxelNear ?? 0.5).toFixed(2)),
    write: (v) => {
      overrides.fog.froxelNear = v;
      publishOverrides();
    },
    disabled: () => !isFroxelActive(),
    options: { min: 0.2, max: 10, step: 0.1 }
  });

  panel.bind(froxelAdv, {
    label: "时域混合权",
    read: () => Number((scene()?.volumetrics.heightFog.temporalBlend ?? 0.9).toFixed(2)),
    write: (v) => {
      overrides.fog.temporalBlend = v;
      publishOverrides();
    },
    disabled: () => !isFroxelActive(),
    options: { min: 0, max: 0.95, step: 0.02 }
  });

  panel.bind(froxelAdv, {
    label: "3D 晨雾噪声强度",
    read: () => Number((scene()?.volumetrics.heightFog.noiseStrength ?? 0.18).toFixed(2)),
    write: (v) => {
      overrides.fog.noiseStrength = v;
      publishOverrides();
    },
    disabled: () => !isFroxelActive(),
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(froxelAdv, {
    label: "3D 晨雾噪声尺度",
    read: () => Number((scene()?.volumetrics.heightFog.noiseScale ?? 0.018).toFixed(4)),
    write: (v) => {
      overrides.fog.noiseScale = v;
      publishOverrides();
    },
    disabled: () => !isFroxelActive(),
    options: { min: 0.002, max: 0.1, step: 0.002 }
  });

  panel.bind(froxelAdv, {
    label: "XY 空间滤波",
    read: () => scene()?.volumetrics.heightFog.spatialFilter ?? true,
    write: (v) => {
      overrides.fog.spatialFilter = v;
      publishOverrides();
    },
    disabled: () => !isFroxelActive()
  });

  panel.bind(froxelAdv, {
    label: "光束径向衰减 (decay)",
    read: () => Number((scene()?.volumetrics.lightShafts.decay ?? 0.94).toFixed(3)),
    write: (v) => {
      overrides.lightShafts.decay = v;
      publishOverrides();
    },
    disabled: () => !isShaftsActive(),
    options: { min: 0.75, max: 0.99, step: 0.005 }
  });

  panel.bind(froxelAdv, {
    label: "光束步进密度 (density)",
    read: () => Number((scene()?.volumetrics.lightShafts.density ?? 0.82).toFixed(2)),
    write: (v) => {
      overrides.lightShafts.density = v;
      publishOverrides();
    },
    disabled: () => !isShaftsActive(),
    options: { min: 0.2, max: 1.4, step: 0.04 }
  });

  panel.bind(froxelAdv, {
    label: "光束采样权重 (weight)",
    read: () => Number((scene()?.volumetrics.lightShafts.weight ?? 0.35).toFixed(2)),
    write: (v) => {
      overrides.lightShafts.weight = v;
      publishOverrides();
    },
    disabled: () => !isShaftsActive(),
    options: { min: 0.05, max: 1.0, step: 0.02 }
  });

  // --- 5. 降水与地表响应 ---
  const precipFolder = panel.group("环境", "降水与地表响应", false);
  const isPrecipActive = () =>
    Boolean(scene()?.weather.snapshot().enabled && scene()?.weather.snapshot().controls.precipitationEnabled);
  const isSurfaceActive = () =>
    Boolean(scene()?.weather.snapshot().enabled && scene()?.weather.snapshot().controls.surfaceWeatherEnabled);

  const syncPrecipBadge = () => {
    const snap = scene()?.weather.snapshot();
    if (!snap?.enabled) {
      precipFolder.setBadge?.("关", "off");
      return;
    }
    const rainOn = snap.controls.precipitationEnabled && snap.precipitation.intensity > 0.01;
    const wetOrSnow =
      snap.controls.surfaceWeatherEnabled &&
      (snap.surface.wetness > 0.02 || snap.surface.snowAccumulation > 0.02);
    if (rainOn) {
      precipFolder.setBadge?.(snap.precipitation.type === "snow" ? "降雪" : "降雨", "on");
    } else if (wetOrSnow) {
      precipFolder.setBadge?.("地表响应", "on");
    } else {
      precipFolder.setBadge?.(snap.controls.precipitationEnabled ? "待命" : "关", "off");
    }
  };
  syncPrecipBadge();
  panel.onRefresh(syncPrecipBadge, { folder: envDir });

  panel.bind(precipFolder, {
    label: "启用 GPU 3D 环绕降水",
    read: () => isPrecipActive(),
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ precipitationEnabled: v });
      syncPrecipBadge();
      onWeatherChange?.();
      panel.invalidate();
    }
  });

  panel.bind(precipFolder, {
    label: "降水粒子档位",
    read: () => scene()?.weather.snapshot().controls.precipitationQuality ?? "balanced",
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ precipitationQuality: v as PrecipitationQuality });
      onWeatherChange?.();
      panel.invalidate();
    },
    disabled: () => !isPrecipActive(),
    options: {
      options: {
        "Performance (16k 3D粒子)": "performance",
        "Balanced (32k 3D粒子)": "balanced",
        "Quality (64k 3D粒子)": "quality"
      }
    }
  });

  panel.bind(precipFolder, {
    label: "降水类型",
    read: () => scene()?.weather.snapshot().controls.precipitationType ?? "preset",
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({
        precipitationType: v === "preset" ? undefined : (v as PrecipitationType)
      });
      syncPrecipBadge();
      onWeatherChange?.();
      panel.invalidate();
    },
    disabled: () => !isPrecipActive(),
    options: {
      options: {
        跟随天气预设: "preset",
        无降水: "none",
        "降雨 (Rain)": "rain",
        "降雪 (Snow)": "snow"
      }
    }
  });

  panel.bind(precipFolder, {
    label: "降水强度",
    read: () => Number((scene()?.weather.snapshot().precipitation.intensity ?? 0).toFixed(2)),
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ precipitationIntensity: v });
      syncPrecipBadge();
      onWeatherChange?.();
      panel.invalidate();
    },
    disabled: () => !isPrecipActive(),
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(precipFolder, {
    label: "启用地表潮湿与积雪",
    read: () => isSurfaceActive(),
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ surfaceWeatherEnabled: v });
      syncPrecipBadge();
      onWeatherChange?.();
      panel.invalidate();
    }
  });

  panel.bind(precipFolder, {
    label: "潮湿程度 (Wetness)",
    read: () => Number((scene()?.weather.snapshot().surface.wetness ?? 0).toFixed(2)),
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.setInertiaState({ wetness: v });
      syncPrecipBadge();
      onWeatherChange?.();
      panel.invalidate();
    },
    disabled: () => !isSurfaceActive(),
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(precipFolder, {
    label: "水平面积水 (Puddle)",
    read: () => Number((scene()?.weather.snapshot().surface.puddleLevel ?? 0).toFixed(2)),
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.setInertiaState({ puddleLevel: v });
      onWeatherChange?.();
      panel.invalidate();
    },
    disabled: () => !isSurfaceActive(),
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(precipFolder, {
    label: "坡度积雪厚度 (Snow)",
    read: () => Number((scene()?.weather.snapshot().surface.snowAccumulation ?? 0).toFixed(2)),
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.setInertiaState({ snowAccumulation: v });
      syncPrecipBadge();
      onWeatherChange?.();
      panel.invalidate();
    },
    disabled: () => !isSurfaceActive(),
    options: { min: 0, max: 1, step: 0.02 }
  });

  const precipAdv = panel.folder("粒子形态与地表物理", false, precipFolder);
  panel.bind(precipAdv, {
    label: "雨滴/雪花尺寸",
    read: () => Number((scene()?.weather.snapshot().precipitation.dropletSize ?? 1).toFixed(2)),
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ dropletSize: v });
      onWeatherChange?.();
      panel.invalidate();
    },
    disabled: () => !isPrecipActive(),
    options: { min: 0.4, max: 2.5, step: 0.05 }
  });

  panel.bind(precipAdv, {
    label: "雨丝拉伸倍率",
    read: () => Number((scene()?.weather.snapshot().precipitation.streakLength ?? 1).toFixed(2)),
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ streakLength: v });
      onWeatherChange?.();
      panel.invalidate();
    },
    disabled: () => !isPrecipActive(),
    options: { min: 0.4, max: 2.5, step: 0.05 }
  });

  panel.bind(precipAdv, {
    label: "雨滴涟漪强度",
    read: () => {
      const snap = scene()?.weather.snapshot();
      return Number(
        (
          overrides.surface.rippleIntensity ??
          snap?.surfaceTuning.rippleIntensity ??
          (snap?.precipitation.type === "rain" ? snap.precipitation.intensity : 0)
        ).toFixed(2)
      );
    },
    write: (v) => {
      overrides.surface.rippleIntensity = v;
      publishOverrides();
    },
    disabled: () => !isSurfaceActive(),
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(precipAdv, {
    label: "积雪坡度阈值 (N.y)",
    read: () => Number((scene()?.weather.snapshot().surfaceTuning.snowSlopeThreshold ?? 0.62).toFixed(2)),
    write: (v) => {
      overrides.surface.snowSlopeThreshold = v;
      publishOverrides();
    },
    disabled: () => !isSurfaceActive(),
    options: { min: 0.35, max: 0.92, step: 0.02 }
  });

  panel.bind(precipAdv, {
    label: "多孔吸水压暗系数",
    read: () => Number((scene()?.weather.snapshot().surfaceTuning.porosityDefault ?? 0.65).toFixed(2)),
    write: (v) => {
      overrides.surface.porosityDefault = v;
      publishOverrides();
    },
    disabled: () => !isSurfaceActive(),
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(precipAdv, {
    label: "积雪冰晶闪点",
    read: () => Number((scene()?.weather.snapshot().surfaceTuning.sparkleIntensity ?? 0.65).toFixed(2)),
    write: (v) => {
      overrides.surface.sparkleIntensity = v;
      publishOverrides();
    },
    disabled: () => !isSurfaceActive(),
    options: { min: 0, max: 1, step: 0.02 }
  });

  // --- 6. 雷暴闪电与全局风场 ---
  const stormFolder = panel.group("环境", "雷暴闪电与全局风场", false);
  const isLightningActive = () =>
    Boolean(scene()?.weather.snapshot().enabled && scene()?.weather.snapshot().controls.lightningEnabled);

  const syncStormBadge = () => {
    const snap = scene()?.weather.snapshot();
    if (!snap?.enabled || !snap.controls.lightningEnabled) {
      stormFolder.setBadge?.("关", "off");
      return;
    }
    stormFolder.setBadge?.(snap.lightning.frequency > 0.01 ? "活跃" : "待命", snap.lightning.frequency > 0.01 ? "on" : "off");
  };
  syncStormBadge();
  panel.onRefresh(syncStormBadge, { folder: envDir });

  panel.bind(stormFolder, {
    label: "启用雷暴闪电",
    read: () => isLightningActive(),
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ lightningEnabled: v });
      syncStormBadge();
      onWeatherChange?.();
      panel.invalidate();
    }
  });

  panel.bind(stormFolder, {
    label: "闪电发生频率",
    read: () => Number((scene()?.weather.snapshot().lightning.frequency ?? 0).toFixed(2)),
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ lightningFrequency: v });
      syncStormBadge();
      onWeatherChange?.();
      panel.invalidate();
    },
    disabled: () => !isLightningActive(),
    options: { min: 0, max: 3, step: 0.05 }
  });

  panel.bind(stormFolder, {
    label: "A7 防黑屏曝光冻结",
    read: () => scene()?.weather.snapshot().controls.exposureHoldEnabled ?? true,
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ exposureHoldEnabled: v });
      onWeatherChange?.();
      panel.invalidate();
    },
    disabled: () => !isLightningActive()
  });

  panel.action(
    stormFolder,
    "触发云内闪 (Sheet)",
    () => {
      const s = ensureEnabled();
      s?.weather.triggerLightning({ type: "sheet" });
    },
    () => !isLightningActive()
  );

  panel.action(
    stormFolder,
    "触发云地分叉闪电 (Bolt)",
    () => {
      const s = ensureEnabled();
      s?.weather.triggerLightning({ type: "cloud-to-ground" });
    },
    () => !isLightningActive()
  );

  panel.bind(stormFolder, {
    label: "风速 (m/s)",
    read: () => {
      const snap = scene()?.weather.snapshot();
      return snap?.controls.windSpeed ?? WEATHER_PRESETS[snap?.preset ?? "partlyCloudy"].wind.speedMetersPerSecond;
    },
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ windSpeed: v });
      onWeatherChange?.();
      panel.invalidate();
    },
    options: { min: 0, max: 30, step: 0.5 }
  });

  panel.bind(stormFolder, {
    label: "风向 (°)",
    read: () => {
      const snap = scene()?.weather.snapshot();
      return snap?.controls.windDirectionDeg ?? WEATHER_PRESETS[snap?.preset ?? "partlyCloudy"].wind.directionDeg;
    },
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ windDirectionDeg: v });
      onWeatherChange?.();
      panel.invalidate();
    },
    options: { min: 0, max: 360, step: 5 }
  });

  panel.bind(stormFolder, {
    label: "阵风强度",
    read: () => {
      const preset = scene()?.weather.snapshot().preset ?? "partlyCloudy";
      return overrides.wind.gustStrength ?? WEATHER_PRESETS[preset].wind.gustStrength;
    },
    write: (v) => {
      overrides.wind.gustStrength = v;
      publishOverrides();
    },
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(stormFolder, {
    label: "阵风频率 (Hz)",
    read: () => {
      const preset = scene()?.weather.snapshot().preset ?? "partlyCloudy";
      return overrides.wind.gustFrequencyHz ?? WEATHER_PRESETS[preset].wind.gustFrequencyHz;
    },
    write: (v) => {
      overrides.wind.gustFrequencyHz = v;
      publishOverrides();
    },
    options: { min: 0.02, max: 1.0, step: 0.02 }
  });

  return {
    tick(dtSeconds: number) {
      const s = scene();
      if (!s) return;
      const snap = s.weather.snapshot();
      if (!snap.enabled) return;
      if (dayCycle) {
        const nextHour = (snap.astronomy.timeOfDay + dtSeconds * 0.45) % 24;
        s.weather.setTimeOfDay(nextHour);
        onWeatherChange?.();
      }
      s.weather.update(dtSeconds);
    },
    applyPreset,
    mergeOverrides(patch) {
      if (patch.atmosphere) Object.assign(overrides.atmosphere, patch.atmosphere);
      if (patch.clouds) Object.assign(overrides.clouds, patch.clouds);
      if (patch.fog) Object.assign(overrides.fog, patch.fog);
      if (patch.lightShafts) Object.assign(overrides.lightShafts, patch.lightShafts);
      if (patch.wind) Object.assign(overrides.wind, patch.wind);
      if (patch.surface) Object.assign(overrides.surface, patch.surface);
      if (patch.sunStrength !== undefined) overrides.sunStrength = patch.sunStrength;
      if (patch.skyLuminanceScale !== undefined) overrides.skyLuminanceScale = patch.skyLuminanceScale;
      if (patch.fogVisibilityKm !== undefined) fogVisKmOverride = Math.max(0.2, patch.fogVisibilityKm);
      if (patch.fogColor !== undefined) fogColorOverride = [...patch.fogColor] as readonly [number, number, number];
      if (patch.fogVisibilityKm !== undefined || patch.fogColor !== undefined) {
        syncFogScattering(false);
      } else {
        publishOverrides(false);
      }
    },
    republishOverrides() {
      publishOverrides(false);
    },
    clearOverrides,
    disableWeather,
    setDayCycle(enabled: boolean) {
      if (enabled) {
        const s = ensureEnabled();
        s?.weather.setAstronomy({ override: null });
      }
      dayCycle = enabled;
      panel.invalidate();
    },
    isDayCycle() {
      return dayCycle;
    },
    setTimeOfDay(hour: number) {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.setAstronomy({ override: null });
      s.weather.setTimeOfDay(hour);
      publishOverrides(false);
    },
    snapshotOverrides() {
      return {
        dayCycle,
        overrides: {
          atmosphere: { ...overrides.atmosphere },
          clouds: { ...overrides.clouds },
          fog: { ...overrides.fog },
          lightShafts: { ...overrides.lightShafts },
          wind: { ...overrides.wind },
          surface: { ...overrides.surface },
          ...(overrides.sunStrength !== undefined ? { sunStrength: overrides.sunStrength } : {}),
          ...(overrides.skyLuminanceScale !== undefined
            ? { skyLuminanceScale: overrides.skyLuminanceScale }
            : {})
        },
        ...(fogVisKmOverride !== undefined ? { fogVisibilityKm: fogVisKmOverride } : {}),
        ...(fogColorOverride !== undefined
          ? { fogColor: [...fogColorOverride] as readonly [number, number, number] }
          : {})
      };
    }
  };
}
