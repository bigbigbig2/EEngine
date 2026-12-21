import { runRangeApp } from "../../shared/range-app.ts";
import {
  createM1SurfaceVtScene,
  M1_VIEWS,
  type M1DynamicState,
  type M1ViewId
} from "./scene.ts";

runRangeApp<M1ViewId, M1DynamicState>({
  id: "range-surface-vt",
  hookName: "surfaceVtLab",
  badge: "M1 靶场",
  title: "表面着色与虚拟纹理",
  caseId: "pg-range-surface-vt",
  views: M1_VIEWS,
  defaultView: "openpbr",
  defaultFixedExposure: 1.8,
  defaultProfile: "quality",
  cameraFar: 350,
  movementSpeed: 4.2,
  applyPresetOnDigitKey: false,
  presets: [
    { id: "physical", label: "物理天空 + 太阳" },
    { id: "authored", label: "手写环境光" },
    { id: "furnace", label: "T3 16球白炉 (L=1)" }
  ],
  createDynamics: () => ({
    shutterAuto: false,
    movingBox: false,
    alcoveLightOrbit: false,
    specularRibbonSweep: false
  }),
  hudDynamicsKeys: ["movingBox", "alcoveLightOrbit"],
  build: ({ query, getRenderer, invalidate }) => {
    const {
      scene,
      meshCount,
      foliageMeshCount,
      foliageOmm,
      wallMaterialCount,
      bounds,
      textures,
      getSunDir,
      setSun,
      setLightPreset,
      toggleMaterialWall,
      updateDynamic
    } = createM1SurfaceVtScene();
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
      },
      extraActions: [
        {
          label: "翻转 64 材质墙粗糙度",
          run: () => {
            toggleMaterialWall();
            invalidate();
          }
        }
      ],
      extraHook: () => ({ toggleMaterialWall }),
      extraReport: () => {
        const r = getRenderer() as unknown as {
          _graphics?: { vram_governor?: { evidence(): unknown } };
        };
        return {
          foliageMeshCount,
          wallMaterialCount,
          foliageOmm: {
            triangleCount: foliageOmm.triangleCount,
            mixedBlockCount: foliageOmm.mixedBlockCount,
            theoreticalSkipRate: foliageOmm.theoreticalSkipRate
          },
          vramGovernor: r?._graphics?.vram_governor?.evidence() ?? null
        };
      },
      onKeyDown: (event) => {
        if (event.code === "KeyM" && !event.repeat) toggleMaterialWall();
      }
    };
  }
});
