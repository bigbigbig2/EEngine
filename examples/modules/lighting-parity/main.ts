import { runRangeApp } from "../../shared/range-app.ts";
import { createLightingParityScene, PARITY_VIEWS, type ParityViewId } from "./scene.ts";

runRangeApp<ParityViewId>({
  id: "lighting-parity",
  hookName: "parityLab",
  badge: "T1 对标",
  title: "Lighting Parity · Cycles 观感对标厅",
  caseId: "pg-lighting-parity",
  views: PARITY_VIEWS,
  defaultView: "hall",
  defaultFixedExposure: 3.2,
  defaultProfile: "quality",
  cameraFovDegrees: 55,
  cameraFar: 200,
  movementSpeed: 3.0,
  applyPresetOnDigitKey: false,
  build: () => {
    const { scene, meshCount, bounds, sunDir, textures } = createLightingParityScene();
    return {
      scene,
      meshCount,
      bounds,
      textures,
      getSunDir: () => sunDir
    };
  }
});
