import { runRangeApp } from "../../shared/range-app.ts";
import {
  createM3GiAoScene,
  M3_VIEWS,
  type M3DynamicState,
  type M3ViewId
} from "./scene.ts";

runRangeApp<M3ViewId, M3DynamicState>({
  id: "range-gi-ao",
  hookName: "giAoLab",
  badge: "M3 靶场",
  title: "近场 VBAO 与多跳 GI",
  caseId: "pg-range-gi-ao",
  views: M3_VIEWS,
  defaultView: "cornell-slit",
  defaultFixedExposure: 1.6,
  defaultFlags: { ssr: false },
  applyDefaultViewPresetOnBoot: true,
  respectEcpPresetGuard: true,
  presets: [
    { id: "sun-gi", label: "阳光色溢 GI" },
    { id: "cornell-lamp", label: "Cornell 室内暖灯" },
    { id: "offscreen-sun", label: "屏外红墙强阳光" },
    { id: "furnace", label: "T3 封闭腔多跳白炉" },
    { id: "dynamic-gi", label: "动态推拉门+天窗" }
  ],
  createDynamics: () => ({
    shutterAuto: false,
    movingBox: false,
    alcoveLightOrbit: false,
    specularRibbonSweep: false
  }),
  hudDynamicsKeys: ["shutterAuto", "movingBox", "alcoveLightOrbit"],
  build: ({ flags, getRenderer, invalidate }) => {
    const {
      scene,
      meshCount,
      furnaceSpheres,
      bounds,
      getSunDir,
      getPreset,
      setSun,
      setLampPower,
      setLightPreset,
      updateDynamic
    } = createM3GiAoScene();
    if (flags.fog) {
      scene.volumetrics.configureHeight({ enabled: true, froxelEnabled: true, shadows: true });
    }
    let lampOn = false;
    return {
      scene,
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
          label: "室内点光 (L)",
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
          ambientOcclusionSettings?: unknown;
        };
        return {
          furnaceSpheres,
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
