import { runRangeApp } from "../../shared/range-app.ts";
import {
  createM6TemporalTsrScene,
  M6_VIEWS,
  type M6DynamicState,
  type M6ViewId
} from "./scene.ts";

runRangeApp<M6ViewId, M6DynamicState>({
  id: "range-temporal-tsr",
  hookName: "temporalTsrLab",
  badge: "M6 靶场",
  title: "统一时域超分、光学视差与独立透明",
  caseId: "pg-range-temporal-tsr",
  views: M6_VIEWS,
  defaultView: "m6-sweep-start",
  defaultFixedExposure: 1.0,
  cameraFar: 300,
  weatherContext: true,
  alwaysUpdateDynamic: true,
  applyDefaultViewPresetOnBoot: true,
  builtins: { fog: false, clouds: true },
  presets: [
    { id: "daylight-sweep", label: "晴朗四分区扫镜" },
    { id: "optical-rain", label: "光学视差 + Post-TSR 雨丝" },
    { id: "lighting-flash", label: "Z5 零 MV 动态光照突变" },
    { id: "zero-tax-off", label: "无玻璃无透明 Zero-Tax 基准" }
  ],
  extraCommands: [
    { label: "L1 T0 解析信号场门禁", command: "npm run gpu-oracle -- m6-temporal-l1-signal-field" },
    {
      label: "L2 0.67x 四分区视频对标",
      command: "node tools/diagnostics/video-parity.mjs --case pg-range-temporal-tsr --render-scale 0.67"
    }
  ],
  createDynamics: () => ({
    shutterAuto: false,
    movingBox: false,
    alcoveLightOrbit: false
  }),
  build: () => {
    const { scene, textures, meshCount, bounds, getSunDir, getPreset, setSun, setLightPreset, updateDynamic } =
      createM6TemporalTsrScene();
    return {
      scene,
      textures,
      meshCount,
      bounds,
      getSunDir,
      getPreset,
      setSun,
      setLightPreset,
      updateDynamic
    };
  }
});
