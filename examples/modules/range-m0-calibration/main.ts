import { runRangeApp } from "../../shared/range-app.ts";
import {
  createM0CalibrationScene,
  M0_VIEWS,
  type M0DynamicState,
  type M0ViewId
} from "./scene.ts";

runRangeApp<M0ViewId, M0DynamicState>({
  id: "range-m0-calibration",
  hookName: "m0CalibrationLab",
  badge: "M0 靶场",
  title: "真值标尺与动态校准",
  caseId: "pg-m0-calibration",
  views: M0_VIEWS,
  defaultView: "calibration",
  defaultFixedExposure: 2.4,
  defaultProfile: "quality",
  cameraFovDegrees: 52,
  cameraFar: 200,
  movementSpeed: 3.2,
  applyPresetOnDigitKey: false,
  presets: [
    { id: "physical", label: "物理天空 + 太阳" },
    { id: "authored", label: "手写环境光" },
    { id: "furnace", label: "T3 均匀白炉 (L=1)" }
  ],
  extraCommands: [
    { label: "60 FPS 动态序列对账 (M0)", command: "node tools/diagnostics/dynamic-t1.mjs --case pg-m0-calibration" }
  ],
  createDynamics: () => ({
    shutterAuto: false,
    movingBox: false,
    alcoveLightOrbit: false,
    specularRibbonSweep: false
  }),
  hudDynamicsKeys: ["movingBox", "alcoveLightOrbit"],
  build: ({ query, invalidate }) => {
    const { scene, meshCount, bounds, textures, getSunDir, setSun, setLightPreset, updateDynamic } =
      createM0CalibrationScene();
    let currentPreset = "physical";
    const applyPreset = (preset: string): void => {
      currentPreset = preset;
      setLightPreset(preset);
    };
    return {
      scene,
      meshCount,
      bounds,
      textures,
      getSunDir,
      getPreset: () => currentPreset,
      setLightPreset: applyPreset,
      setSun,
      updateDynamic,
      onBootPreset: (initialView, initialPreset) => {
        currentPreset =
          initialPreset ?? (initialView === "furnace" && query.get("ecp") !== "1" ? "furnace" : "physical");
        if (query.get("ecp") !== "1") applyPreset(currentPreset);
      },
      onSelectView: (id, apply) => {
        if (apply) {
          applyPreset(id === "furnace" ? "furnace" : "physical");
          invalidate();
        }
      }
    };
  }
});
