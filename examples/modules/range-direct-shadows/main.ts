import { runRangeApp } from "../../shared/range-app.ts";
import {
  createM2DirectShadowsScene,
  M2_VIEWS,
  type M2DynamicState,
  type M2ViewId
} from "./scene.ts";

runRangeApp<M2ViewId, M2DynamicState>({
  id: "range-direct-shadows",
  hookName: "directShadowsLab",
  badge: "M2 靶场",
  title: "直接光照与阴影",
  caseId: "pg-range-direct-shadows",
  views: M2_VIEWS,
  defaultView: "sun-contact",
  defaultFixedExposure: 1.6,
  defaultProfile: "quality",
  defaultFlags: { gi: false, ao: false, ssr: false },
  builtins: { fog: true },
  applyDefaultViewPresetOnBoot: true,
  respectEcpPresetGuard: true,
  presets: [
    { id: "sun-only", label: "纯太阳接触影" },
    { id: "area-lights", label: "MegaLights 面光" },
    { id: "local-vsm-8", label: "8灯 LocalVSM 面缝" },
    { id: "stress-64", label: "64灯重叠压测" },
    { id: "dynamic-all", label: "全动态综合" },
    { id: "white-local-soft", label: "白板 Local 软影" },
    { id: "white-mega-soft", label: "白板 Mega 软影" },
    { id: "white-sun-slanted", label: "白板斜切太阳" }
  ],
  extraCommands: [
    {
      label: "60 FPS 动态软影对账 (M2f)",
      command: "node tools/diagnostics/dynamic-t1.mjs --scenario direct-shadows-local-soft"
    }
  ],
  createDynamics: () => ({
    shutterAuto: false,
    movingBox: false,
    alcoveLightOrbit: false,
    specularRibbonSweep: false
  }),
  hudDynamicsKeys: ["shutterAuto", "movingBox", "alcoveLightOrbit"],
  build: ({ flags, getRenderer, invalidate }) => {
    const { scene, meshCount, glassPanelsMeta, bounds, getSunDir, getPreset, setSun, setLightPreset, updateDynamic } =
      createM2DirectShadowsScene();
    if (flags.fog) {
      scene.volumetrics.configureHeight({ enabled: true, froxelEnabled: true, shadows: true });
    }
    return {
      scene,
      meshCount,
      bounds,
      getSunDir,
      getPreset,
      setSun,
      setLightPreset,
      updateDynamic,
      extraHook: () => ({
        setSunLightSize: (lightSize: number) => {
          const r = getRenderer();
          if (r) {
            r.setVsmSettings({ ...r.vsmSettings, lightSize });
            invalidate();
          }
        },
        setFogEnabled: (enabled: boolean) => {
          scene.volumetrics.configureHeight({ enabled, froxelEnabled: enabled, shadows: enabled });
          invalidate();
        }
      }),
      extraReport: () => {
        const r = getRenderer() as unknown as {
          vsmDiagnostics?: () => unknown;
          _defaultViewState?: { sharedShadowVolume?: { allocatedBytes: number; currentView: unknown } };
        };
        return {
          glassPanelsMeta,
          fogEnabled: scene.volumetrics.enabled,
          sharedShadowVolumeBytes: r?._defaultViewState?.sharedShadowVolume?.allocatedBytes ?? 0,
          sharedShadowVolumeActive: r?._defaultViewState?.sharedShadowVolume?.currentView !== null,
          vsm: r?.vsmDiagnostics?.() ?? null
        };
      }
    };
  }
});
