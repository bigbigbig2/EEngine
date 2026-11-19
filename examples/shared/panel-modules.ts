import type {
  Renderer,
  VsmSettings,
  AmbientOcclusionSettings,
  ScreenSpaceReflectionsSettings,
  SurfelGiSettings
} from "../../engine/src/index.ts";
import type { ExampleDebugPanel } from "./debug-panel.ts";
import type { ExampleControls, ControlValue } from "./example-controls.ts";
import { resolveAmbientOcclusionSettings } from "../../engine/src/render/ao/AmbientOcclusionSettings.ts";
import { resolveScreenSpaceReflectionsSettings } from "../../engine/src/render/reflections/ScreenSpaceReflectionsSettings.ts";
import { resolveVsmSettings } from "../../engine/src/render/vsm/VsmSettings.ts";
import { surfelGiSettings } from "../../engine/src/render/gi/surfel/SurfelGiSettings.ts";

export type EffectModule = "vsm" | "ao" | "sssr" | "gi";
export const EFFECT_FIELDS = {
  vsm: [
    [
      "filterMode",
      "过滤模式",
      { options: { Point: "point", "Stable PCF": "stable-pcf", "Soft PCSS": "soft-pcss" } }
    ],
    ["lightSize", "PCSS 光源大小（世界单位）", { min: 0, max: 16, step: 0.1 }],
    ["depthBiasTexels", "深度偏移（texel）", { min: 0, max: 16, step: 0.05 }],
    ["angularBiasTexels", "角度偏移（texel）", { min: 0, max: 16, step: 0.05 }],
    ["clipExtentScale", "Clip 范围倍数", { min: 0.25, max: 4, step: 0.05 }],
    ["clipSelectionBias", "Clip 选择倍数", { min: 1, max: 8, step: 0.1 }],
    ["clipTransitionRatio", "Clip 过渡比例", { min: 0, max: 0.35, step: 0.01 }],
    ["shadowLodErrorTexels", "阴影 LOD 误差（texel）", { min: 0.01, max: 8, step: 0.1 }],
    ["dirtyPageBudget", "每帧脏页预算", { min: 1, max: 2048, step: 1 }]
  ],
  ao: [
    [
      "mode",
      "模式",
      {
        options: {
          Performance: "performance",
          Fast: "fast",
          Directional: "directional",
          Reference: "reference"
        }
      }
    ],
    ["radiusMeters", "半径（m）", { min: 0.000001 }],
    ["strength", "强度", { min: 0, max: 1, step: 0.05 }],
    ["finalValuePower", "最终幂", { min: 0.5, max: 5, step: 0.1 }],
    ["metersPerWorldUnit", "米 / 世界单位", { min: 0.000001 }]
  ],
  sssr: [
    [
      "reflectionResolution",
      "反射分辨率",
      { options: { "性能（宽高各四分之一）": "quarter-rate", "低率（宽高各半）": "low-rate", 全率: "full-rate" } }
    ],
    ["strength", "强度", { min: 0, max: 1, step: 0.05 }],
    ["maxRoughness", "最大感知粗糙度", { min: 0.000001, max: 1 }],
    ["roughnessFadeEnd", "粗糙度淡出上限", { min: 0.000001, max: 1 }],
    ["thicknessMeters", "命中厚度（m）", { min: 0.000001 }],
    ["metersPerWorldUnit", "米 / 世界单位", { min: 0.000001 }],
    ["temporalStability", "历史稳定性", { min: 0, max: 1, step: 0.05 }]
  ],
  gi: [
    ["multiBounce", "多次反弹", {}],
    ["baseSamples", "基础样本数", { min: 1, max: 32, step: 1 }],
    ["guiding", "Guiding", {}],
    ["guidingStrength", "Guiding 概率", { min: 0, max: 0.9, step: 0.01 }],
    ["radialDepth", "Radial visibility", {}],
    ["environmentScale", "环境倍率", { min: 0, step: 0.1 }],
    ["directScale", "直射倍率", { min: 0, step: 0.1 }],
    ["indirectScale", "间接倍率", { min: 0, step: 0.1 }],
    ["albedoBoost", "供体反照率增强", { min: 0, step: 0.1 }],
    ["diagnostics", "GPU 诊断计数", {}]
  ]
} as const;

export const MODULE_LEGACY_KEYS: Record<EffectModule, Record<string, string[]>> = {
  vsm: {
    enabled: ["vsm"],
    filterMode: ["vsm-filter"],
    lightSize: [],
    depthBiasTexels: ["vsm-depth-bias"],
    angularBiasTexels: ["vsm-angular-bias"],
    clipExtentScale: ["vsm-coverage"],
    clipTransitionRatio: ["vsm-transition"],
    dirtyPageBudget: ["vsm-dirty-budget"],
    filterRadiusTexels: ["vsm-radius"]
  },
  ao: {
    enabled: ["xegtao", "enabled"],
    mode: ["ao-mode"],
    radiusMeters: ["ao-radius", "radius"],
    metersPerWorldUnit: ["ao-world-scale", "scale"],
    strength: ["ao-strength", "strength"],
    finalValuePower: ["ao-power", "power"]
  },
  sssr: {
    enabled: ["ssr", "enabled"],
    reflectionResolution: ["ssr-resolution"],
    maxRoughness: ["ssr-roughness", "roughness"],
    strength: ["ssr-strength", "strength"],
    thicknessMeters: ["ssr-thickness", "thickness"],
    metersPerWorldUnit: ["ssr-world-scale"],
    temporalStability: ["ssr-stability", "stability"]
  },
  gi: {
    enabled: ["gi"],
    capacity: ["gi-capacity"],
    cascades: ["gi-cascades"],
    multiBounce: ["gi-multi-bounce"],
    baseSamples: ["gi-samples"],
    guiding: ["gi-guiding"],
    guidingStrength: ["gi-guiding-strength"],
    radialDepth: ["gi-radial-depth"],
    environmentScale: ["gi-environment"],
    directScale: ["gi-direct"],
    indirectScale: ["gi-indirect"],
    albedoBoost: ["gi-albedo-boost"],
    diagnostics: ["gi-diagnostics"]
  }
};

const sharedKeys = new Set([
  ...Object.values(MODULE_LEGACY_KEYS).flatMap((fields) => Object.values(fields).flat()),
  "vsm-rebuild",
  "vsm-reset",
  "ao-reset",
  "ssr-reset",
  "gi-reset",
  "gi-profile",
  "gi-capacity",
  "gi-cascades",
  "view",
  "debug-view",
  "vt-view",
  "reset-camera",
  "frame-scene",
  "pause",
  "step",
  "fullscreen",
  "dispose",
  "release",
  "reload",
  "move-speed",
  "look-speed",
  "damping-factor",
  "fov",
  "auto-forward",
  "vsm-debug-view",
  "gi-debug",
  "ssr-debug-view",
  "ssr-lobe",
  "lobe",
  "fsr3",
  "temporal",
  "render-scale",
  "jitter",
  "bloom",
  "tone-mapping",
  "exposure",
  "fixed-exposure",
  "display-exposure",
  "hzb",
  "sse",
  "sun-azimuth",
  "sun-elevation",
  "sun",
  "sky",
  "aerial-perspective",
  "ibl-updates",
  "ibl-horizontal-step",
  "ibl-vertical-step"
]);
export function isSharedModuleField(key: string): boolean {
  return sharedKeys.has(key) || key.startsWith("view-") || key.startsWith("ao-view-");
}

export function mountEffectModules(
  panel: ExampleDebugPanel,
  renderer: () => Renderer | undefined,
  modules: readonly EffectModule[],
  ui?: ExampleControls
) {
  const folders = new Map<EffectModule, ReturnType<ExampleDebugPanel["folder"]>>();
  for (const module of modules) {
    const folder = panel.group(
      "渲染效果",
      { vsm: "VSM", ao: "XeGTAO", sssr: "SSSR", gi: "Surfel GI" }[module]
    );
    folders.set(module, folder);
    const settings = () => {
      const r = renderer();
      return r
        ? module === "vsm"
          ? { ...r.vsmSettings, enabled: r.shadowVisibilityEnabled }
          : module === "ao"
            ? r.ambientOcclusionSettings
            : module === "sssr"
              ? r.screenSpaceReflectionsSettings
              : r.surfelGiSettings
        : undefined;
    };
    const startup = { ...settings() };
    const apply = (patch: Record<string, ControlValue>) => {
      const r = renderer();
      if (!r) throw new Error("Renderer 未就绪");
      // Validate the entire patch before touching scene callbacks or resources.
      if (module === "vsm") {
        const { enabled, ...fields } = patch;
        resolveVsmSettings(r.vsmSettings, fields as Partial<VsmSettings>);
      } else if (module === "ao") resolveAmbientOcclusionSettings(r.ambientOcclusionSettings, patch);
      else if (module === "sssr")
        resolveScreenSpaceReflectionsSettings(r.screenSpaceReflectionsSettings, patch);
      else surfelGiSettings(patch, r.surfelGiSettings);
      if (module === "vsm") {
        const { enabled, ...fields } = patch;
        if (enabled !== undefined) r.shadowVisibilityEnabled = Boolean(enabled);
        if (Object.keys(fields).length) r.setVsmSettings(fields as Partial<VsmSettings>);
      } else if (module === "ao") r.setAmbientOcclusionSettings(patch as Partial<AmbientOcclusionSettings>);
      else if (module === "sssr")
        r.setScreenSpaceReflectionsSettings(patch as Partial<ScreenSpaceReflectionsSettings>);
      else r.setSurfelGiSettings(patch as Partial<SurfelGiSettings>);
    };
    // Old scene actions now use the same direct field port. No whole-preset
    // callback runs when editing a shared effect, and refresh remains read-only.
    for (const [property, keys] of Object.entries(MODULE_LEGACY_KEYS[module])) {
      for (const key of keys) {
        if (!ui?.has(key)) continue;
        if (
          module === "sssr" &&
          ["enabled", "roughness", "strength", "thickness", "stability"].includes(key) &&
          !ui.has("ssr-resolution")
        )
          continue;
        ui.connect(key, {
          read: () => (settings() as unknown as Record<string, ControlValue>)[property]!,
          write: (value) => apply({ [property]: value })
        });
        ui.place(key, folder);
      }
    }
    panel.bind(folder, {
      label: "启用",
      read: () => Boolean(settings()?.enabled),
      write: (value) => apply({ enabled: value })
    });
    for (const [property, label, options] of EFFECT_FIELDS[module]) {
      panel.bind(folder, {
        label,
        read: () =>
          (settings() as unknown as Record<string, ControlValue>)?.[property] ??
          (property === "mode"
            ? "fast"
            : property === "filterMode"
              ? "stable-pcf"
              : property === "reflectionResolution"
                ? "low-rate"
                : 0),
        write: (value) => apply({ [property]: value }),
        options,
        disabled: () =>
          !renderer() || (property === "lightSize" && renderer()?.vsmSettings.filterMode !== "soft-pcss")
      });
    }
    if (module === "gi") {
      const capacity = {
        capacity: renderer()!.surfelGiSettings.capacity,
        cascades: renderer()!.surfelGiSettings.cascades
      };
      const allocation = panel.folder("容量（应用后重建）", false, folder);
      for (const [key, label, max] of [
        ["capacity", "Surfel 容量", 262144],
        ["cascades", "Grid cascades", 8]
      ] as const)
        panel.bind(allocation, {
          label,
          read: () => capacity[key],
          write: (value) => {
            capacity[key] = value;
          },
          options: { min: 1, max, step: 1 }
        });
      panel.action(allocation, "应用容量修改", () => apply(capacity));
    }
    if (module === "vsm") {
      panel.action(folder, "重建阴影页", () => renderer()?.invalidateVsmPages());
      const legacy = panel.note(folder, "");
      panel.onRefresh(
        () => {
          legacy.textContent = `PCSS 大小使用世界单位；旧半径 ${renderer()?.vsmSettings.filterRadiusTexels ?? "—"} texel 只读。页尺寸与容量由设备协商。`;
        },
        { folder }
      );
    }
    if (module === "ao") panel.note(folder, "AO 独立历史与 FSR3 颜色重建分开；模式决定采样与过滤配置。");
    if (module === "sssr") {
      const note = panel.note(folder, "");
      panel.onRefresh(
        () => {
          const s = renderer()?.screenSpaceReflectionsSettings;
          note.textContent = s
            ? `有效粗糙度上限 ${Math.min(s.maxRoughness, s.roughnessFadeEnd)}；SSSR 历史独立于 FSR3。`
            : "未就绪";
        },
        { folder }
      );
    }
    panel.action(folder, "恢复本示例模块预设", () => {
      const { debug, debugView, ...preset } = startup as Record<string, ControlValue>;
      apply(preset);
      if (module === "gi") ui?.panel.invalidate();
    });
  }
  if (!modules.length)
    panel.note(panel.directory("渲染效果"), "本示例保留原有展示条件，未接入 VSM / AO / SSSR / GI 调参。");
  else {
    const absent = (["vsm", "ao", "sssr", "gi"] as const).filter((module) => !modules.includes(module));
    if (absent.length)
      panel.note(
        panel.directory("渲染效果"),
        `本示例未接入：${absent.map((module) => ({ vsm: "VSM", ao: "XeGTAO", sssr: "SSSR", gi: "Surfel GI" })[module]).join(" / ")}`
      );
  }
  return folders;
}
