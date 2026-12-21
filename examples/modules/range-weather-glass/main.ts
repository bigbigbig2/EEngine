import { runRangeApp } from "../../shared/range-app.ts";
import {
  createM5WeatherGlassScene,
  M5_VIEWS,
  type M5DynamicState,
  type M5ViewId
} from "./scene.ts";

runRangeApp<M5ViewId, M5DynamicState>({
  id: "range-weather-glass",
  hookName: "weatherGlassLab",
  badge: "M5 靶场",
  title: "大气、云雾、天气与折射焦散",
  caseId: "pg-range-weather-glass",
  views: M5_VIEWS,
  defaultView: "glass-caustics-optical",
  defaultFixedExposure: 1.0,
  cameraFar: 300,
  weatherContext: true,
  updateWeatherWhenIdle: true,
  advanceFirstDynamicTick: true,
  applyDefaultViewPresetOnBoot: true,
  builtins: { fog: true, clouds: true },
  viewShortcuts: [
    "glass-caustics-optical",
    "glass-thin-nested-interior",
    "weather-eave-puddle",
    "fog-crepuscular-indoor",
    "glass-fog-corridor-start",
    "glass-fog-corridor-end"
  ],
  presets: [
    { id: "optical-bench", label: "光学台折射+焦散" },
    { id: "optical-dispersion-beer", label: "高色散 Beer 透射" },
    { id: "interior-optical", label: "室内屏外折射 (无雾)" },
    { id: "interior-fog", label: "室内折射 + 单段雾" },
    { id: "rain-eave", label: "屋檐暴雨 + 水洼清漆" },
    { id: "dry-eave", label: "屋檐晴干对照" },
    { id: "snow-eave", label: "屋檐积雪覆盖" },
    { id: "froxel-shafts", label: "云隙 Froxel 丁达尔" },
    { id: "storm-cycle-start", label: "24h 雷暴闪电循环" },
    { id: "zero-tax-off", label: "全关 Zero-Tax 基准" }
  ],
  extraCommands: [
    { label: "运行 M5 物理不变量七大门禁 (G1–G7)", command: "node tools/diagnostics/m5-physical-gates.mjs" },
    {
      label: "运行 4-Seed T1_JUDGE 焦散真值对账",
      command: "node tools/diagnostics/compare-renderers.mjs --case pg-range-weather-glass --reference --seed-count 4"
    }
  ],
  createDynamics: () => ({
    shutterAuto: false,
    movingBox: false,
    alcoveLightOrbit: false,
    specularRibbonSweep: false
  }),
  build: ({ query, flags, getRenderer }) => {
    const { scene, meshCount, bounds, getSunDir, getPreset, setSun, setLightPreset, updateDynamic } =
      createM5WeatherGlassScene();
    const glassRaw = query.get("glass");
    const glassEnabled = glassRaw === null ? true : glassRaw !== "0" && glassRaw.toLowerCase() !== "false";
    if (!glassEnabled) {
      for (const inst of [...scene.instances.instances]) {
        const mat = inst.material as { transmission_factor?: number } | undefined;
        if (mat && Number(mat.transmission_factor) > 0) scene.remove(inst);
      }
    }
    const fogQueryOverride = query.get("fog");
    const cloudsQueryOverride = query.get("clouds");
    const applyQueryEnv = (): void => {
      if (fogQueryOverride === "1" || fogQueryOverride === "true") {
        scene.volumetrics.configureHeight({ enabled: true, froxelEnabled: true, shadows: true, localLighting: true });
      } else if (
        fogQueryOverride === "0" &&
        getPreset() !== "interior-fog" &&
        getPreset() !== "froxel-shafts" &&
        !scene.weather.enabled
      ) {
        scene.volumetrics.configureHeight({ enabled: false, froxelEnabled: false });
      }
      if (cloudsQueryOverride === "0" || cloudsQueryOverride === "false") {
        scene.physical_environment.weather.configure({ enabled: false });
      } else if (cloudsQueryOverride === "1" || cloudsQueryOverride === "true") {
        scene.physical_environment.weather.configure({ enabled: true, coverage: 0.48, quality: "balanced" });
      }
    };
    return {
      scene,
      meshCount,
      bounds,
      getSunDir,
      getPreset,
      setSun,
      setLightPreset,
      updateDynamic,
      onAfterPreset: applyQueryEnv,
      extraReport: () => {
        const r = getRenderer() as unknown as {
          globalIlluminationCost?: (s: typeof scene) => unknown;
        };
        return {
          core8Limits: flags.core8Limits,
          giEnabled: flags.gi,
          weather: scene.weather.snapshot(),
          fog: scene.volumetrics.snapshot(),
          gi: r?.globalIlluminationCost?.(scene) ?? null
        };
      }
    };
  }
});
