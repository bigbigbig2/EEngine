import {
  WEATHER_PRESETS,
  type CloudQuality,
  type HeightFogSettings,
  type PrecipitationQuality,
  type PrecipitationType,
  type Renderer,
  type Scene,
  type WeatherPhysicalOverrides,
  type WeatherPresetId
} from "../../engine/src/index.ts";
import type { ExampleDebugPanel } from "./debug-panel.ts";

type FroxelFogQuality = "performance" | "balanced" | "quality";

export interface WeatherPanelOptions {
  panel: ExampleDebugPanel;
  renderer: () => Renderer | undefined;
  scene: () => Scene | undefined;
  onWeatherChange?: () => void;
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
  disableWeather(): void;
  setDayCycle(enabled: boolean): void;
  isDayCycle(): boolean;
  setTimeOfDay(hour: number): void;
}

interface MutableOverrides {
  atmosphere: Record<string, number>;
  clouds: Record<string, number>;
  fog: Partial<HeightFogSettings>;
  lightShafts: Record<string, number>;
  wind: Record<string, number>;
  surface: Record<string, number>;
  sunStrength?: number;
  skyLuminanceScale?: number;
}

function emptyOverrides(): MutableOverrides {
  return { atmosphere: {}, clouds: {}, fog: {}, lightShafts: {}, wind: {}, surface: {} };
}

const FOG_EMISSIVE_UI_SCALE = 0.35;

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
 * Shared full Dynamic Sky & Weather panel module.
 * Binds directly to `scene.weather` (`WeatherController`) under `"光照与环境"`.
 * Strictly A5-compliant: stays 0 MiB / 0 Pass until enabled by user or scene preset.
 */
export function mountWeatherControls(options: WeatherPanelOptions): WeatherPanelController {
  const { panel, renderer, scene, onWeatherChange } = options;
  let dayCycle = false;
  let overrides = emptyOverrides();
  let fogColorOverride: readonly [number, number, number] | undefined;
  let fogVisKmOverride: number | undefined;

  const ensureEnabled = (): Scene | undefined => {
    const s = scene();
    if (!s) return undefined;
    if (!s.weather.snapshot().enabled) {
      s.weather.enable(s.weather.snapshot().preset, { syncTimeOfDay: false });
    }
    return s;
  };

  const publishOverrides = () => {
    const s = ensureEnabled();
    if (!s) return;
    const next: WeatherPhysicalOverrides = {
      ...(Object.keys(overrides.atmosphere).length > 0 ? { atmosphere: overrides.atmosphere } : {}),
      ...(Object.keys(overrides.clouds).length > 0 ? { clouds: overrides.clouds } : {}),
      ...(Object.keys(overrides.fog).length > 0 ? { fog: overrides.fog } : {}),
      ...(Object.keys(overrides.lightShafts).length > 0 ? { lightShafts: overrides.lightShafts } : {}),
      ...(Object.keys(overrides.wind).length > 0 ? { wind: overrides.wind } : {}),
      ...(Object.keys(overrides.surface).length > 0 ? { surface: overrides.surface } : {}),
      ...(overrides.sunStrength !== undefined ? { sunStrength: overrides.sunStrength } : {}),
      ...(overrides.skyLuminanceScale !== undefined ? { skyLuminanceScale: overrides.skyLuminanceScale } : {})
    };
    s.weather.setOverrides(next);
    onWeatherChange?.();
    panel.invalidate();
  };

  const syncFogScattering = () => {
    const s = ensureEnabled();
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
    publishOverrides();
  };

  const applyPreset: WeatherPanelController["applyPreset"] = (preset, opts) => {
    const s = scene();
    if (!s) return;
    overrides = emptyOverrides();
    fogColorOverride = undefined;
    fogVisKmOverride = undefined;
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
      s.weather.setOverrides(opts.overrides);
    }
    renderer()?.invalidateTemporalHistory();
    onWeatherChange?.();
    panel.invalidate();
  };

  const disableWeather = (): void => {
    const s = scene();
    if (!s) return;
    dayCycle = false;
    overrides = emptyOverrides();
    fogColorOverride = undefined;
    fogVisKmOverride = undefined;
    s.weather.clearSliderOverrides();
    s.weather.setOverrides(null);
    s.weather.disable();
    renderer()?.invalidateTemporalHistory();
    onWeatherChange?.();
    panel.invalidate();
  };

  // --- 1. 天气总控与昼夜 ---
  const stateFolder = panel.group("光照与环境", "天气总控与昼夜", false);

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
    }
  });

  if (!options.hidePresetDropdown) {
    panel.bind(stateFolder, {
      label: "天气预设",
      read: () => scene()?.weather.snapshot().preset ?? "partlyCloudy",
      write: (v) => {
        applyPreset(v as WeatherPresetId, { syncTimeOfDay: true });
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
      onWeatherChange?.();
      panel.invalidate();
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
      applyPreset(s.weather.snapshot().preset, { syncTimeOfDay: true });
    });
  }

  panel.action(stateFolder, "A5 一键关闭全部天气 (0 MiB)", () => {
    disableWeather();
  });

  // --- 2. 大气光学与 IBL ---
  const atmoFolder = panel.group("光照与环境", "大气光学与天空 IBL", false);

  panel.bind(atmoFolder, {
    label: "天空 IBL 强度",
    read: () => Number((scene()?.physical_environment.skyIblScale ?? 1).toFixed(2)),
    write: (v) => {
      scene()?.physical_environment.setSkyIblScale(v);
      panel.invalidate();
    },
    options: { min: 0, max: 3, step: 0.05 }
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
    label: "Rayleigh 瑞利散射",
    read: () => {
      const s = scene();
      const preset = s?.weather.snapshot().preset ?? "clear";
      return overrides.atmosphere.rayleighScale ?? WEATHER_PRESETS[preset].atmosphere.rayleighScale;
    },
    write: (v) => {
      overrides.atmosphere.rayleighScale = v;
      publishOverrides();
    },
    options: { min: 0.2, max: 2.5, step: 0.05 }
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

  panel.bind(atmoFolder, {
    label: "Ozone 臭氧吸收",
    read: () => {
      const preset = scene()?.weather.snapshot().preset ?? "clear";
      return overrides.atmosphere.ozoneScale ?? WEATHER_PRESETS[preset].atmosphere.ozoneScale;
    },
    write: (v) => {
      overrides.atmosphere.ozoneScale = v;
      publishOverrides();
    },
    options: { min: 0.0, max: 3.0, step: 0.05 }
  });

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
    options: { min: 0.2, max: 4.0, step: 0.05 }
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
    options: { min: 0.2, max: 4.0, step: 0.05 }
  });

  // --- 3. 体积云与高层薄云 ---
  const cloudFolder = panel.group("光照与环境", "体积云与高层卷云", false);

  panel.bind(cloudFolder, {
    label: "启用体积云",
    read: () => scene()?.weather.snapshot().controls.cloudsEnabled ?? false,
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ cloudsEnabled: v });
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
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(cloudFolder, {
    label: "云底高度 (m)",
    read: () => {
      const preset = scene()?.weather.snapshot().preset ?? "partlyCloudy";
      return overrides.clouds.cloudBaseAltitude ?? WEATHER_PRESETS[preset].clouds.cloudBaseAltitude;
    },
    write: (v) => {
      overrides.clouds.cloudBaseAltitude = v;
      publishOverrides();
    },
    options: { min: 400, max: 4500, step: 50 }
  });

  panel.bind(cloudFolder, {
    label: "云层厚度 (m)",
    read: () => {
      const preset = scene()?.weather.snapshot().preset ?? "partlyCloudy";
      return overrides.clouds.cloudThickness ?? WEATHER_PRESETS[preset].clouds.cloudThickness;
    },
    write: (v) => {
      overrides.clouds.cloudThickness = v;
      publishOverrides();
    },
    options: { min: 600, max: 8000, step: 100 }
  });

  panel.bind(cloudFolder, {
    label: "云密度倍率",
    read: () => {
      const preset = scene()?.weather.snapshot().preset ?? "partlyCloudy";
      return overrides.clouds.densityScale ?? WEATHER_PRESETS[preset].clouds.densityScale;
    },
    write: (v) => {
      overrides.clouds.densityScale = v;
      publishOverrides();
    },
    options: { min: 0.005, max: 0.14, step: 0.002 }
  });

  panel.bind(cloudFolder, {
    label: "边缘侵蚀强度",
    read: () => {
      const preset = scene()?.weather.snapshot().preset ?? "partlyCloudy";
      return overrides.clouds.erosionStrength ?? WEATHER_PRESETS[preset].clouds.erosionStrength;
    },
    write: (v) => {
      overrides.clouds.erosionStrength = v;
      publishOverrides();
    },
    options: { min: 0, max: 1.2, step: 0.02 }
  });

  panel.bind(cloudFolder, {
    label: "Curl 涡旋强度",
    read: () => {
      const preset = scene()?.weather.snapshot().preset ?? "partlyCloudy";
      return overrides.clouds.curlStrength ?? WEATHER_PRESETS[preset].clouds.curlStrength;
    },
    write: (v) => {
      overrides.clouds.curlStrength = v;
      publishOverrides();
    },
    options: { min: 0, max: 1.5, step: 0.02 }
  });

  panel.bind(cloudFolder, {
    label: "银边相函数 g",
    read: () => {
      const preset = scene()?.weather.snapshot().preset ?? "partlyCloudy";
      return overrides.clouds.phaseG ?? WEATHER_PRESETS[preset].clouds.phaseG;
    },
    write: (v) => {
      overrides.clouds.phaseG = v;
      publishOverrides();
    },
    options: { min: 0.3, max: 0.92, step: 0.02 }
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
    options: { min: 0, max: 1, step: 0.02 }
  });

  // --- 4. 指数高度雾 ---
  const fogFolder = panel.group("光照与环境", "指数高度雾", false);

  panel.bind(fogFolder, {
    label: "启用指数高度雾",
    read: () => scene()?.weather.snapshot().controls.fogEnabled ?? false,
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ fogEnabled: v });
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
    options: { min: 0.3, max: 60, step: 0.2 }
  });

  panel.bind(fogFolder, {
    label: "主层基准高度 (m)",
    read: () => Number((scene()?.volumetrics.heightFog.baseHeight ?? 30).toFixed(1)),
    write: (v) => {
      overrides.fog.baseHeight = v;
      publishOverrides();
    },
    options: { min: -50, max: 300, step: 2 }
  });

  panel.bind(fogFolder, {
    label: "主层高度衰减",
    read: () => Number((scene()?.volumetrics.heightFog.heightFalloff ?? 0.015).toFixed(4)),
    write: (v) => {
      overrides.fog.heightFalloff = v;
      publishOverrides();
    },
    options: { min: 0.001, max: 0.2, step: 0.002 }
  });

  panel.bind(fogFolder, {
    label: "次层低空雾倍率",
    read: () => Number((scene()?.volumetrics.heightFog.secondDensity ?? 0.75).toFixed(2)),
    write: (v) => {
      overrides.fog.secondDensity = v;
      publishOverrides();
    },
    options: { min: 0, max: 8, step: 0.1 }
  });

  panel.bind(fogFolder, {
    label: "起雾距离 (m)",
    read: () => Number((scene()?.volumetrics.heightFog.startDistance ?? 0).toFixed(1)),
    write: (v) => {
      overrides.fog.startDistance = v;
      publishOverrides();
    },
    options: { min: 0, max: 500, step: 5 }
  });

  panel.bind(fogFolder, {
    label: "最大不透明度",
    read: () => Number((scene()?.volumetrics.heightFog.maxOpacity ?? 1).toFixed(2)),
    write: (v) => {
      overrides.fog.maxOpacity = v;
      publishOverrides();
    },
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(fogFolder, {
    label: "散射相函数 g",
    read: () => Number((scene()?.volumetrics.heightFog.g ?? 0.68).toFixed(2)),
    write: (v) => {
      overrides.fog.g = v;
      publishOverrides();
    },
    options: { min: -0.5, max: 0.92, step: 0.02 }
  });

  panel.bind(fogFolder, {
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
    }
  });

  panel.bind(fogFolder, {
    label: "太阳前向散射色",
    read: () => linearRgbToHex(scene()?.volumetrics.heightFog.inscatterColor ?? [1, 0.97, 0.92]),
    write: (hex) => {
      overrides.fog.inscatterColor = hexToLinearRgb(hex);
      publishOverrides();
    }
  });

  panel.bind(fogFolder, {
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
    }
  });

  // --- 5. 3D Froxel 体积雾与太阳光束 ---
  const froxelFolder = panel.group("光照与环境", "3D Froxel 体积雾与太阳光束", false);

  panel.bind(froxelFolder, {
    label: "启用 3D Froxel 体积雾",
    read: () => scene()?.weather.snapshot().controls.froxelEnabled ?? false,
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ froxelEnabled: v });
      onWeatherChange?.();
      panel.invalidate();
    }
  });

  panel.bind(froxelFolder, {
    label: "Froxel 分辨率档位",
    read: () => scene()?.weather.snapshot().controls.fogQuality ?? "balanced",
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ fogQuality: v as FroxelFogQuality });
      onWeatherChange?.();
      panel.invalidate();
    },
    options: {
      options: {
        "Performance (128×72×64)": "performance",
        "Balanced (160×90×64)": "balanced",
        "Quality (160×90×96)": "quality"
      }
    }
  });

  panel.bind(froxelFolder, {
    label: "Froxel 最大距离 (m)",
    read: () => Math.round(scene()?.volumetrics.heightFog.froxelMaxDistance ?? 240),
    write: (v) => {
      overrides.fog.froxelMaxDistance = v;
      publishOverrides();
    },
    options: { min: 30, max: 400, step: 10 }
  });

  panel.bind(froxelFolder, {
    label: "3D 晨雾噪声强度",
    read: () => Number((scene()?.volumetrics.heightFog.noiseStrength ?? 0.18).toFixed(2)),
    write: (v) => {
      overrides.fog.noiseStrength = v;
      publishOverrides();
    },
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(froxelFolder, {
    label: "VSM 体积光阴影",
    read: () => scene()?.volumetrics.heightFog.shadows ?? true,
    write: (v) => {
      overrides.fog.shadows = v;
      publishOverrides();
    }
  });

  panel.bind(froxelFolder, {
    label: "局部灯体积散射",
    read: () => scene()?.volumetrics.heightFog.localLighting ?? false,
    write: (v) => {
      overrides.fog.localLighting = v;
      publishOverrides();
    }
  });

  panel.bind(froxelFolder, {
    label: "启用屏幕太阳光束",
    read: () => scene()?.weather.snapshot().controls.lightShaftsEnabled ?? false,
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ lightShaftsEnabled: v });
      onWeatherChange?.();
      panel.invalidate();
    }
  });

  panel.bind(froxelFolder, {
    label: "光束强度",
    read: () => Number((scene()?.volumetrics.lightShafts.intensity ?? 0.22).toFixed(2)),
    write: (v) => {
      overrides.lightShafts.intensity = v;
      publishOverrides();
    },
    options: { min: 0, max: 2, step: 0.02 }
  });

  panel.bind(froxelFolder, {
    label: "光束径向衰减",
    read: () => Number((scene()?.volumetrics.lightShafts.decay ?? 0.94).toFixed(3)),
    write: (v) => {
      overrides.lightShafts.decay = v;
      publishOverrides();
    },
    options: { min: 0.75, max: 0.99, step: 0.005 }
  });

  // --- 6. 3D 粒子雨雪与地表湿滑积雪 ---
  const precipFolder = panel.group("光照与环境", "3D 粒子雨雪与地表响应", false);

  panel.bind(precipFolder, {
    label: "启用 GPU 3D 环绕降水",
    read: () => scene()?.weather.snapshot().controls.precipitationEnabled ?? false,
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ precipitationEnabled: v });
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
      onWeatherChange?.();
      panel.invalidate();
    },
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
      onWeatherChange?.();
      panel.invalidate();
    },
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(precipFolder, {
    label: "雨滴/雪花尺寸",
    read: () => Number((scene()?.weather.snapshot().controls.dropletSize ?? 1).toFixed(2)),
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ dropletSize: v });
      onWeatherChange?.();
      panel.invalidate();
    },
    options: { min: 0.4, max: 2.5, step: 0.05 }
  });

  panel.bind(precipFolder, {
    label: "雨丝拉伸倍率",
    read: () => Number((scene()?.weather.snapshot().controls.streakLength ?? 1).toFixed(2)),
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ streakLength: v });
      onWeatherChange?.();
      panel.invalidate();
    },
    options: { min: 0.4, max: 2.5, step: 0.05 }
  });

  panel.bind(precipFolder, {
    label: "启用地表潮湿与积雪",
    read: () => scene()?.weather.snapshot().controls.surfaceWeatherEnabled ?? false,
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ surfaceWeatherEnabled: v });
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
      onWeatherChange?.();
      panel.invalidate();
    },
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
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(precipFolder, {
    label: "雨滴涟漪强度",
    read: () => Number((overrides.surface.rippleIntensity ?? 0.65).toFixed(2)),
    write: (v) => {
      overrides.surface.rippleIntensity = v;
      publishOverrides();
    },
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(precipFolder, {
    label: "坡度积雪厚度 (Snow)",
    read: () => Number((scene()?.weather.snapshot().surface.snowAccumulation ?? 0).toFixed(2)),
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.setInertiaState({ snowAccumulation: v });
      onWeatherChange?.();
      panel.invalidate();
    },
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(precipFolder, {
    label: "积雪坡度阈值 (N.y)",
    read: () => Number((scene()?.weather.snapshot().surfaceTuning.snowSlopeThreshold ?? 0.62).toFixed(2)),
    write: (v) => {
      overrides.surface.snowSlopeThreshold = v;
      publishOverrides();
    },
    options: { min: 0.35, max: 0.92, step: 0.02 }
  });

  panel.bind(precipFolder, {
    label: "积雪冰晶闪点",
    read: () => Number((scene()?.weather.snapshot().surfaceTuning.sparkleIntensity ?? 0.65).toFixed(2)),
    write: (v) => {
      overrides.surface.sparkleIntensity = v;
      publishOverrides();
    },
    options: { min: 0, max: 1, step: 0.02 }
  });

  // --- 7. 雷暴闪电与全局风场 ---
  const stormFolder = panel.group("光照与环境", "雷暴闪电与全局风场", false);

  panel.bind(stormFolder, {
    label: "启用雷暴闪电",
    read: () => scene()?.weather.snapshot().controls.lightningEnabled ?? false,
    write: (v) => {
      const s = ensureEnabled();
      if (!s) return;
      s.weather.configure({ lightningEnabled: v });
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
      onWeatherChange?.();
      panel.invalidate();
    },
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
    }
  });

  panel.action(stormFolder, "触发云内闪 (Sheet)", () => {
    const s = ensureEnabled();
    s?.weather.triggerLightning({ type: "sheet" });
  });

  panel.action(stormFolder, "触发云地分叉闪电 (Bolt)", () => {
    const s = ensureEnabled();
    s?.weather.triggerLightning({ type: "cloud-to-ground" });
  });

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
      onWeatherChange?.();
      panel.invalidate();
    }
  };
}
