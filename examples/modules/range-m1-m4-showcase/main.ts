import { runRangeApp } from "../../shared/range-app.ts";
import {
  createM1M4ShowcaseScene,
  SHOWCASE_VIEWS,
  type ShowcaseDynamicState,
  type ShowcaseViewId
} from "./scene.ts";

runRangeApp<ShowcaseViewId, ShowcaseDynamicState>({
  id: "range-m1-m4-showcase",
  hookName: "m1m4ShowcaseLab",
  badge: "M1–M4 联调",
  title: "阳光画廊与动力学雕塑综合靶场",
  caseId: "pg-range-m1-m4-showcase",
  views: SHOWCASE_VIEWS,
  defaultView: "atrium-overview",
  defaultFixedExposure: 1.1,
  cameraFovDegrees: 52,
  applyDefaultViewPresetOnBoot: true,
  applyPresetOnDigitKey: false,
  respectEcpPresetGuard: true,
  viewShortcuts: [
    "atrium-overview",
    "alcove-gi-mirror",
    "openpbr-kinetic-closeup",
    "gallery-corridor"
  ],
  presets: [
    { id: "golden-gallery", label: "黄金斜阳 + 18 局部光" },
    { id: "dusk-megalights", label: "暮色室内 18 局部光" }
  ],
  createDynamics: () => ({
    shutterAuto: false,
    movingBox: false,
    alcoveLightOrbit: false,
    specularRibbonSweep: false
  }),
  build: ({ getRenderer, invalidate }) => {
    const {
      scene,
      textures,
      meshCount,
      lightCount,
      bounds,
      getSunDir,
      getPreset,
      setSun,
      setLampPower,
      setLightPreset,
      updateDynamic
    } = createM1M4ShowcaseScene();
    let lampOn = true;
    return {
      scene,
      textures,
      meshCount,
      bounds,
      getSunDir,
      getPreset,
      setSun,
      setLightPreset,
      updateDynamic,
      extraToggles: [
        {
          id: "lamp",
          label: "画廊重点灯 (L)",
          read: () => lampOn,
          write: (on) => {
            lampOn = on;
            setLampPower(on ? 18 : 0);
            invalidate();
          }
        }
      ],
      extraHook: () => ({
        setLampPower: (power: number) => {
          lampOn = power > 0;
          setLampPower(power);
        }
      }),
      extraReport: () => {
        const r = getRenderer() as unknown as {
          globalIlluminationCost?: (s: typeof scene) => unknown;
          screenSpaceReflectionsSettings?: unknown;
          ambientOcclusionSettings?: unknown;
        };
        return {
          lightCount,
          sssr: r?.screenSpaceReflectionsSettings ?? null,
          gi: r?.globalIlluminationCost?.(scene) ?? null,
          ao: r?.ambientOcclusionSettings ?? null
        };
      },
      onKeyDown: (event) => {
        if (event.code === "KeyL" && !event.repeat) {
          lampOn = !lampOn;
          setLampPower(lampOn ? 18 : 0);
        }
      }
    };
  }
});
