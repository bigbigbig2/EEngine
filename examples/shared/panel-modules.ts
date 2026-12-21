import type {
  Renderer,
  Scene,
  VsmSettings,
  AmbientOcclusionSettings,
  ScreenSpaceReflectionsSettings,
  GlobalIlluminationSettings
} from "../../engine/src/index.ts";
import type { ExampleDebugPanel, PanelControlOptions, PanelFolder } from "./debug-panel.ts";
import type { ExampleControls, ControlValue } from "./example-controls.ts";
import { resolveAmbientOcclusionSettings } from "../../engine/src/render/ao/AmbientOcclusionSettings.ts";
import { resolveScreenSpaceReflectionsSettings } from "../../engine/src/render/reflections/ScreenSpaceReflectionsSettings.ts";
import { resolveVsmSettings } from "../../engine/src/render/vsm/VsmSettings.ts";
import { globalIlluminationSettings } from "../../engine/src/render/gi/GlobalIlluminationSettings.ts";

export type EffectModule = "vsm" | "ao" | "sssr" | "gi";
export const ALL_EFFECT_MODULES: readonly EffectModule[] = ["vsm", "ao", "sssr", "gi"];

type EffectFieldSpec = readonly [property: string, label: string, options: PanelControlOptions];

const VSM_FILTER_CHOICES = {
  Point: "point",
  "Stable PCF": "stable-pcf",
  "Soft PCSS": "soft-pcss"
} as const;

export const EFFECT_FIELDS: Record<EffectModule, readonly EffectFieldSpec[]> = {
  vsm: [
    ["filterMode", "过滤模式", { options: VSM_FILTER_CHOICES }],
    ["lightSize", "PCSS 光源大小（世界单位）", { min: 0, max: 16, step: 0.1 }],
    ["depthBiasTexels", "深度偏移（texel）", { min: 0, max: 16, step: 0.05 }],
    ["angularBiasTexels", "角度偏移（texel）", { min: 0, max: 16, step: 0.05 }],
    ["clipExtentScale", "Clip 范围倍数", { min: 0.25, max: 4, step: 0.05 }]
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
    ["radiusMeters", "半径（m）", { min: 0.05, max: 4, step: 0.05 }],
    ["strength", "强度", { min: 0, max: 1, step: 0.05 }],
    ["finalValuePower", "最终幂", { min: 0.5, max: 5, step: 0.1 }]
  ],
  sssr: [
    [
      "reflectionResolution",
      "反射分辨率",
      { options: { "性能（宽高各四分之一）": "quarter-rate", "低率（宽高各半）": "low-rate", 全率: "full-rate" } }
    ],
    ["strength", "强度", { min: 0, max: 1, step: 0.05 }],
    ["maxRoughness", "最大感知粗糙度", { min: 0.01, max: 1, step: 0.01 }],
    ["roughnessFadeEnd", "粗糙度淡出上限", { min: 0.01, max: 1, step: 0.01 }],
    ["thicknessMeters", "命中厚度（m）", { min: 0.01, max: 2, step: 0.01 }],
    ["temporalStability", "历史稳定性", { min: 0, max: 1, step: 0.05 }]
  ],
  gi: [
    ["profile", "档位", { options: { 性能: "performance", 质量: "quality" } }],
    ["contactOcclusion", "接触 AO 权重（VBAO→GI）", { min: 0, max: 1, step: 0.05 }],
    ["shortRangeAoRadiusMeters", "短程 AO 半径上限（m，0=关）", { min: 0, max: 1.5, step: 0.05 }],
    ["sssrMaxRoughness", "GI 协同 SSSR 粗糙度上限（0=关）", { min: 0, max: 1, step: 0.01 }]
  ]
};

const EFFECT_SUBGROUPS: Partial<
  Record<EffectModule, readonly { title: string; fields: readonly EffectFieldSpec[] }[]>
> = {
  vsm: [
    {
      title: "局部光阴影",
      fields: [
        ["localShadowsEnabled", "启用局部光 VSM", {}],
        ["localShadowFilterMode", "局部光过滤模式", { options: VSM_FILTER_CHOICES }],
        ["localShadowNormalBias", "局部光法线偏移（texel）", { min: 0, max: 8, step: 0.1 }]
      ]
    },
    {
      title: "植被与风场阴影",
      fields: [
        ["separateStaticDynamicCache", "静/动态分离分页缓存", {}],
        ["wpoDisableDistance", "WPO 阴影停用距离（m）", { min: 0, max: 256, step: 2 }],
        ["alphaTestedShadowMaxDistance", "镂空植被阴影最大距（m）", { min: 0, max: 512, step: 4 }],
        ["alphaTestedLodErrorScale", "镂空植被阴影 LOD 倍率", { min: 1, max: 16, step: 0.25 }]
      ]
    },
    {
      title: "高级分页诊断",
      fields: [
        ["clipSelectionBias", "Clip 选择倍数", { min: 1, max: 8, step: 0.1 }],
        ["clipTransitionRatio", "Clip 过渡比例", { min: 0, max: 0.35, step: 0.01 }],
        ["shadowLodErrorTexels", "阴影 LOD 误差（texel）", { min: 0.1, max: 8, step: 0.1 }],
        ["dirtyPageBudget", "每帧脏页预算", { min: 1, max: 2048, step: 1 }]
      ]
    }
  ],
  ao: [
    {
      title: "高级标定",
      fields: [["metersPerWorldUnit", "米 / 世界单位", { min: 0.01, max: 10, step: 0.01 }]]
    }
  ],
  sssr: [
    {
      title: "高级标定",
      fields: [["metersPerWorldUnit", "米 / 世界单位", { min: 0.01, max: 10, step: 0.01 }]]
    }
  ]
};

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
    profile: ["gi-profile"]
  }
};

const sharedKeys = new Set([
  ...Object.values(MODULE_LEGACY_KEYS).flatMap((fields) => Object.values(fields).flat()),
  "vsm-rebuild",
  "vsm-reset",
  "ao-reset",
  "ssr-reset",
  "gi-reset",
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
  "apply-exposure",
  "read-exposure",
  "reset-exposure",
  "export",
  "profile",
  "gi-compare-direct",
  "gi-compare-final",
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
  return (
    sharedKeys.has(key) ||
    key.startsWith("view-") ||
    key.startsWith("ao-view-") ||
    key.startsWith("exposure-")
  );
}

function defaultFieldValue(property: string): ControlValue {
  if (property === "mode") return "fast";
  if (property === "filterMode") return "stable-pcf";
  if (property === "localShadowFilterMode") return "soft-pcss";
  if (property === "reflectionResolution") return "low-rate";
  if (property === "profile") return "performance";
  if (property === "localShadowsEnabled" || property === "separateStaticDynamicCache") return true;
  return 0;
}

export function mountEffectModules(
  panel: ExampleDebugPanel,
  renderer: () => Renderer | undefined,
  modules: readonly EffectModule[],
  ui?: ExampleControls,
  options: { hideModuleReset?: boolean; scene?: () => Scene | undefined } = {}
) {
  const folders = new Map<EffectModule, PanelFolder>();
  const lightDir = panel.directory("光照");

  for (const module of modules) {
    const folder = panel.group(
      "光照",
      { vsm: "VSM", ao: "32-bit VBAO", sssr: "混合反射", gi: "GI" }[module],
      false
    );
    folders.set(module, folder);

    const vsmUnsupported = (): boolean => {
      if (module !== "vsm") return false;
      const r = renderer();
      return Boolean(r && "vsmCapabilities" in r && r.vsmCapabilities === null);
    };

    const settings = () => {
      const r = renderer();
      return r
        ? module === "vsm"
          ? { ...r.vsmSettings, enabled: r.shadowVisibilityEnabled && !vsmUnsupported() }
          : module === "ao"
            ? r.ambientOcclusionSettings
            : module === "sssr"
              ? r.screenSpaceReflectionsSettings
              : r.globalIlluminationSettings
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
      } else if (module === "ao") {
        resolveAmbientOcclusionSettings(r.ambientOcclusionSettings, patch);
      } else if (module === "sssr") {
        resolveScreenSpaceReflectionsSettings(r.screenSpaceReflectionsSettings, patch);
      } else {
        globalIlluminationSettings(patch as Partial<GlobalIlluminationSettings>, r.globalIlluminationSettings);
      }

      if (module === "vsm") {
        const { enabled, ...fields } = patch;
        if (enabled !== undefined) r.shadowVisibilityEnabled = Boolean(enabled);
        if (Object.keys(fields).length) r.setVsmSettings(fields as Partial<VsmSettings>);
      } else if (module === "ao") {
        r.setAmbientOcclusionSettings(patch as Partial<AmbientOcclusionSettings>);
      } else if (module === "sssr") {
        r.setScreenSpaceReflectionsSettings(patch as Partial<ScreenSpaceReflectionsSettings>);
      } else {
        r.setGlobalIlluminationSettings(patch as Partial<GlobalIlluminationSettings>);
      }
    };

    const syncBadge = () => {
      if (vsmUnsupported()) {
        folder.setBadge?.("未创建", "off");
        return;
      }
      const on = Boolean(settings()?.enabled);
      folder.setBadge?.(on ? "开" : "关", on ? "on" : "off");
    };
    syncBadge();
    panel.onRefresh(syncBadge, { folder: lightDir });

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
      write: (value) => {
        apply({ enabled: value });
        syncBadge();
      },
      disabled: () => !renderer() || vsmUnsupported()
    });

    const isFieldDisabled = (property: string): boolean => {
      const r = renderer();
      if (!r || vsmUnsupported()) return true;
      if (!settings()?.enabled) return true;
      if (module === "vsm" && property === "lightSize" && r.vsmSettings.filterMode !== "soft-pcss") {
        return true;
      }
      if (
        module === "vsm" &&
        (property === "localShadowFilterMode" || property === "localShadowNormalBias") &&
        !r.vsmSettings.localShadowsEnabled
      ) {
        return true;
      }
      return false;
    };

    const bindFieldList = (targetFolder: PanelFolder, fields: readonly EffectFieldSpec[]) => {
      for (const [property, label, fieldOptions] of fields) {
        panel.bind(targetFolder, {
          label,
          read: () =>
            (settings() as unknown as Record<string, ControlValue>)?.[property] ??
            defaultFieldValue(property),
          write: (value) => apply({ [property]: value }),
          options: fieldOptions,
          disabled: () => isFieldDisabled(property)
        });
      }
    };

    bindFieldList(folder, EFFECT_FIELDS[module]);

    if (module === "vsm") {
      panel.action(
        folder,
        "重建阴影页",
        () => renderer()?.invalidateVsmPages(),
        () => !renderer() || vsmUnsupported() || !settings()?.enabled
      );
      if (vsmUnsupported()) {
        panel.note(folder, "当前 Renderer 启动时未创建 VSM 管线（enableVsm: false）。");
      }
    }

    for (const sub of EFFECT_SUBGROUPS[module] ?? []) {
      const subFolder = panel.folder(sub.title, false, folder);
      bindFieldList(subFolder, sub.fields);
    }

    if (module === "gi") {
      panel.note(
        folder,
        "G6 架构：16×16 屏幕探针 + 稀疏世界 SDF/表面缓存 + 2 级世界辐亮度缓存（WRC）；关闭时严格 A5 释放全部显存与 Pass。"
      );
    }
    if (module === "ao") {
      panel.note(folder, "32-bit VBAO 拥有独立时域历史，与 Native TSR v2 颜色重建分离；关闭时严格 0 Pass / 0 B。");
    }
    if (module === "sssr") {
      const note = panel.note(folder, "");
      panel.onRefresh(
        () => {
          const s = renderer()?.screenSpaceReflectionsSettings;
          note.textContent = s
            ? `有效粗糙度上限 ${Math.min(s.maxRoughness, s.roughnessFadeEnd).toFixed(2)}；混合反射历史独立于 Native TSR v2，关闭时严格 0 Pass / 0 B。`
            : "未就绪";
        },
        { folder }
      );
    }
    if (!options.hideModuleReset) {
      panel.action(folder, "恢复本示例模块预设", () => {
        const { debug, debugView, ...preset } = startup as Record<string, ControlValue>;
        apply(preset);
        syncBadge();
      });
    }
    if (module === "vsm" && options.scene) {
      mountContactShadowModule(panel, options.scene);
    }
  }

  if (!modules.length) {
    panel.note(lightDir, "本示例保留原有最小展示基线，未接入 VSM / AO / SSSR / GI 调参。");
  }
  return folders;
}

export function mountContactShadowModule(
  panel: ExampleDebugPanel,
  scene: () => Scene | undefined,
  onChange?: () => void
): PanelFolder {
  const lightDir = panel.directory("光照");
  const folder = panel.group("光照", "接触阴影 (BendSSS)", false);
  const readCs = () => scene()?.contactShadows;

  const syncBadge = () => {
    const mode = readCs()?.enabled ?? "auto";
    if (mode === true) folder.setBadge?.("开", "on");
    else if (mode === false) folder.setBadge?.("关", "off");
    else folder.setBadge?.("自动", "auto");
  };
  syncBadge();
  panel.onRefresh(syncBadge, { folder: lightDir });

  const isDisabled = () => {
    const cs = readCs();
    return !cs || cs.enabled === false;
  };

  panel.bind(folder, {
    label: "接触阴影模式",
    read: () => {
      const mode = readCs()?.enabled ?? "auto";
      return mode === true ? "on" : mode === false ? "off" : "auto";
    },
    write: (value) => {
      const cs = readCs();
      if (!cs) return;
      cs.enabled = value === "on" ? true : value === "off" ? false : "auto";
      syncBadge();
      onChange?.();
      panel.invalidate();
    },
    options: {
      options: [
        { value: "auto", label: "自动（植被地面激活）" },
        { value: "on", label: "强制开启（太阳 + 局部光）" },
        { value: "off", label: "强制关闭 (A5 0 Pass)" }
      ]
    }
  });

  panel.bind(folder, {
    label: "阴影对比度",
    read: () => readCs()?.shadowContrast ?? 4.0,
    write: (v) => {
      const cs = readCs();
      if (!cs) return;
      cs.shadowContrast = v;
      onChange?.();
    },
    disabled: isDisabled,
    options: { min: 1.0, max: 8.0, step: 0.1 }
  });

  panel.bind(folder, {
    label: "表面厚度系数",
    read: () => readCs()?.surfaceThickness ?? 0.005,
    write: (v) => {
      const cs = readCs();
      if (!cs) return;
      cs.surfaceThickness = v;
      onChange?.();
    },
    disabled: isDisabled,
    options: { min: 0.0005, max: 0.03, step: 0.0005 }
  });

  panel.bind(folder, {
    label: "局部光最大数量",
    read: () => readCs()?.maxLocalLights ?? 4,
    write: (v) => {
      const cs = readCs();
      if (!cs) return;
      cs.maxLocalLights = Math.round(v);
      onChange?.();
    },
    disabled: isDisabled,
    options: { min: 0, max: 4, step: 1 }
  });

  panel.bind(folder, {
    label: "局部光最大距离（m）",
    read: () => readCs()?.localMaxDistance ?? 18,
    write: (v) => {
      const cs = readCs();
      if (!cs) return;
      cs.localMaxDistance = v;
      onChange?.();
    },
    disabled: isDisabled,
    options: { min: 2, max: 60, step: 1 }
  });

  const adv = panel.folder("高级过滤", false, folder);
  panel.bind(adv, {
    label: "双线性边缘阈值",
    read: () => readCs()?.bilinearThreshold ?? 0.06,
    write: (v) => {
      const cs = readCs();
      if (!cs) return;
      cs.bilinearThreshold = v;
      onChange?.();
    },
    disabled: isDisabled,
    options: { min: 0.005, max: 0.25, step: 0.005 }
  });
  panel.bind(adv, {
    label: "忽略边缘像素",
    read: () => readCs()?.ignoreEdgePixels ?? false,
    write: (v) => {
      const cs = readCs();
      if (!cs) return;
      cs.ignoreEdgePixels = v;
      onChange?.();
    },
    disabled: isDisabled
  });
  panel.bind(adv, {
    label: "天空像素提前退出",
    read: () => readCs()?.useEarlyOut ?? true,
    write: (v) => {
      const cs = readCs();
      if (!cs) return;
      cs.useEarlyOut = v;
      onChange?.();
    },
    disabled: isDisabled
  });

  return folder;
}
