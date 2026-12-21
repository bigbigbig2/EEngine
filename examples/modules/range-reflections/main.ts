import { runRangeApp } from "../../shared/range-app.ts";
import {
  createM4ReflectionsScene,
  M4_ROUGHNESS_STOPS,
  M4_VIEWS,
  type M4DynamicState,
  type M4ViewId
} from "./scene.ts";

runRangeApp<M4ViewId, M4DynamicState>({
  id: "range-reflections",
  hookName: "reflectionsLab",
  badge: "M4 靶场",
  title: "混合镜面反射与粗糙度连续",
  caseId: "pg-range-reflections",
  views: M4_VIEWS,
  defaultView: "roughness-ramp",
  defaultFixedExposure: 1.2,
  applyDefaultViewPresetOnBoot: true,
  respectEcpPresetGuard: true,
  viewShortcuts: [
    "roughness-ramp",
    "offscreen-hitlight",
    "clearcoat-curved-extreme",
    "overflow-hall",
    "dynamic-mirror-cross",
    "closed-furnace"
  ],
  presets: [
    { id: "sun-refl", label: "阳光粗糙度/清漆" },
    { id: "offscreen-sun", label: "100% 屏外红墙强光" },
    { id: "overflow-sun", label: "满屏镜面溢出走廊" },
    { id: "dynamic-cross", label: "动态横穿镜面" },
    { id: "furnace", label: "T3 14球封闭白炉" }
  ],
  extraCommands: [
    { label: "M4 反射连续性与溢出专项门禁", command: "node tools/diagnostics/m4-reflection-stress.mjs" }
  ],
  createDynamics: () => ({
    shutterAuto: false,
    movingBox: false,
    alcoveLightOrbit: false,
    specularRibbonSweep: false
  }),
  hudDynamicsKeys: ["movingBox", "specularRibbonSweep", "alcoveLightOrbit"],
  build: ({ flags, getRenderer, invalidate }) => {
    const {
      scene,
      meshCount,
      furnaceSpheres,
      rampStrips,
      bounds,
      getSunDir,
      getPreset,
      setSun,
      setLampPower,
      setLightPreset,
      updateDynamic
    } = createM4ReflectionsScene();
    if (flags.fog) {
      scene.volumetrics.configureHeight({ enabled: true, froxelEnabled: true, shadows: true });
    }
    let lampOn = true;
    // Official EEngine T3 White Furnace protocol: disable screen-space VBAO during closed-cavity furnace validation.
    const syncFurnaceAo = (preset: string): void => {
      const r = getRenderer();
      if (!r) return;
      const curAo = r.ambientOcclusionSettings;
      r.setAmbientOcclusionSettings({ ...curAo, enabled: preset === "furnace" ? false : flags.ao });
      r.invalidateTemporalHistory();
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
      onAfterPreset: syncFurnaceAo,
      extraToggles: [
        {
          id: "lamp",
          label: "局部点光 (L)",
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
          furnaceSpheres,
          rampStrips,
          roughnessStops: M4_ROUGHNESS_STOPS,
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
