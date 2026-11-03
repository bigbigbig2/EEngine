import type { ControlDefinition } from "./example-controls.ts";

/** Shared labels, editing defaults and UI bounds; engine setters still validate. */
const definitions: Record<string, ControlDefinition> = {
  "reset-camera": {
    key: "reset-camera",
    label: "重置视角",
    kind: "action"
  },
  exposure: {
    key: "exposure",
    label: "固定曝光",
    kind: "number",
    value: 1,
    min: 0.1,
    max: 16,
    step: 0.1
  },
  "frame-scene": {
    key: "frame-scene",
    label: "Frame complete scene",
    kind: "action"
  },
  export: {
    key: "export",
    label: "Export evidence",
    kind: "action"
  },
  "debug-view": {
    key: "debug-view",
    label: "View",
    kind: "select",
    choices: [
      {
        value: "none",
        label: "Final shaded"
      },
      {
        value: "visibility-key",
        label: "Triangle / visibility key"
      },
      {
        value: "meshlet-id",
        label: "Meshlet ID"
      },
      {
        value: "material-id",
        label: "Material ID"
      },
      {
        value: "depth",
        label: "Reverse-Z depth"
      },
      {
        value: "ambient-occlusion",
        label: "XeGTAO · 单帧空间降噪（无时域）"
      },
      {
        value: "ambient-occlusion-temporal",
        label: "XeGTAO · 经 FSR3 时域重建"
      },
      {
        value: "velocity",
        label: "Temporal motion (UV)"
      },
      {
        value: "history-validity",
        label: "Temporal validity / hard replacement"
      },
      {
        value: "reactive",
        label: "Soft reactive"
      },
      {
        value: "linear-hdr",
        label: "Pre-exposed HDR"
      },
      {
        value: "BaseColor / Normal / ORM: NOT WIRED",
        label: "BaseColor / Normal / ORM: NOT WIRED",
        disabled: true
      },
      {
        value: "GI: NOT WIRED",
        label: "GI: NOT WIRED",
        disabled: true
      }
    ],
    value: "none"
  },
  vsm: {
    key: "vsm",
    label: "VSM",
    kind: "boolean",
    value: true
  },
  "vsm-debug-view": {
    key: "vsm-debug-view",
    label: "Debug view",
    kind: "select",
    choices: [
      {
        value: "none",
        label: "Final shaded"
      },
      {
        value: "visibility",
        label: "Shadow visibility"
      },
      {
        value: "clip-level",
        label: "Clip levels"
      },
      {
        value: "page-state",
        label: "Page state"
      }
    ],
    value: "none"
  },
  "vsm-filter": {
    key: "vsm-filter",
    label: "Shadow filter",
    kind: "select",
    choices: [
      {
        value: "stable-pcf",
        label: "Stable PCF (Castano 13)"
      },
      {
        value: "soft-pcss",
        label: "Soft PCSS (Jimenez 14)"
      },
      {
        value: "point",
        label: "Hard shadow: 1 sample"
      }
    ],
    value: "stable-pcf"
  },
  "vsm-radius": {
    key: "vsm-radius",
    label: "Filter radius (texels)",
    kind: "number",
    value: 1.5,
    min: 0,
    max: 3,
    step: 0.05,
    disabled: true
  },
  "vsm-depth-bias": {
    key: "vsm-depth-bias",
    label: "Depth bias (texels)",
    kind: "number",
    value: 8,
    min: 0,
    max: 8,
    step: 0.05
  },
  "vsm-angular-bias": {
    key: "vsm-angular-bias",
    label: "Angular depth bias (texels)",
    kind: "number",
    value: 0.45,
    min: 0,
    max: 8,
    step: 0.05
  },
  "vsm-coverage": {
    key: "vsm-coverage",
    label: "Coverage scale",
    kind: "number",
    value: 0.25,
    min: 0.25,
    max: 4,
    step: 0.05
  },
  "vsm-rebuild": {
    key: "vsm-rebuild",
    label: "Rebuild pages",
    kind: "action"
  },
  "vsm-reset": {
    key: "vsm-reset",
    label: "Reset VSM",
    kind: "action"
  },
  fsr3: {
    key: "fsr3",
    label: "FSR3",
    kind: "boolean",
    value: true
  },
  "render-scale": {
    key: "render-scale",
    label: "Render scale",
    kind: "number",
    value: 1,
    min: 0.5,
    max: 1,
    step: 0.001
  },
  jitter: {
    key: "jitter",
    label: "Camera jitter（诊断）",
    kind: "boolean",
    value: true
  },
  sun: {
    key: "sun",
    label: "Direct sun intensity",
    kind: "number",
    value: 2.2,
    min: 0,
    max: 4,
    step: 0.05
  },
  sky: {
    key: "sky",
    label: "Sky energy",
    kind: "number",
    value: 3,
    min: 0,
    max: 4,
    step: 0.05
  },
  "lighting-contribution": {
    key: "lighting-contribution",
    label: "Lighting view",
    kind: "select",
    choices: [
      {
        value: "all",
        label: "All lighting"
      },
      {
        value: "background-only",
        label: "Sky background only"
      },
      {
        value: "diffuse-only",
        label: "Sky diffuse IBL only"
      },
      {
        value: "specular-only",
        label: "Sky specular IBL only"
      },
      {
        value: "base-specular-only",
        label: "Base specular IBL only"
      },
      {
        value: "coat-only",
        label: "Clearcoat IBL only"
      },
      {
        value: "emissive-only",
        label: "Emissive only"
      },
      {
        value: "direct-only",
        label: "Direct lighting only"
      },
      {
        value: "aerial-only",
        label: "Aerial scattering only"
      }
    ],
    value: "all"
  },
  "aerial-perspective": {
    key: "aerial-perspective",
    label: "Aerial perspective",
    kind: "boolean",
    value: true
  },
  "exposure-mode": {
    key: "exposure-mode",
    label: "Mode",
    kind: "select",
    choices: [
      {
        value: "auto",
        label: "Auto"
      },
      {
        value: "fixed",
        label: "Fixed"
      }
    ],
    value: "fixed"
  },
  "fixed-exposure": {
    key: "fixed-exposure",
    label: "Fixed exposure",
    kind: "number",
    value: 5,
    min: 0.01,
    max: 64,
    step: 0.01
  },
  view: {
    key: "view",
    label: "显示",
    kind: "select",
    choices: [
      {
        value: "none",
        label: "最终着色"
      },
      {
        value: "screen-space-reflection-hit-miss",
        label: "Hit / Miss · 命中置信度"
      },
      {
        value: "screen-space-reflection-resolve",
        label: "Prefilter · 空间预滤波"
      },
      {
        value: "screen-space-reflection-temporal",
        label: "Temporal · 时域结果"
      },
      {
        value: "screen-space-reflection-history-confidence",
        label: "History · 历史接受度"
      },
      {
        value: "screen-space-reflection-samples",
        label: "Samples · 实际反射样本数"
      },
      {
        value: "screen-space-reflection-variance",
        label: "Variance · 归一化方差"
      },
      {
        value: "screen-space-reflection-normal",
        label: "Receiver · 世界法线"
      },
      {
        value: "screen-space-reflection-roughness",
        label: "Receiver · 实际粗糙度"
      },
      {
        value: "screen-space-reflection-sampling",
        label: "Sampling · 射线来源"
      },
      {
        value: "screen-space-reflection-reprojection-reason",
        label: "Reproject · 接受/拒绝原因"
      },
      {
        value: "screen-space-reflection-raw",
        label: "Raw · 降噪前追踪辐射"
      },
      {
        value: "screen-space-reflection-reprojected",
        label: "Reprojected · 实际历史候选"
      },
      {
        value: "screen-space-reflection-endpoint",
        label: "Endpoint · 终点有效性/长度"
      }
    ],
    value: "none"
  },
  enabled: {
    key: "enabled",
    label: "启用 AO",
    kind: "boolean",
    value: true
  },
  quality: {
    key: "quality",
    label: "质量",
    kind: "select",
    choices: [
      {
        value: "balanced",
        label: "Balanced"
      },
      {
        value: "high",
        label: "High"
      }
    ],
    value: "balanced"
  },
  strength: {
    key: "strength",
    label: "强度",
    kind: "number",
    value: 1,
    min: 0,
    max: 1,
    step: 0.05
  },
  "reset-settings": {
    key: "reset-settings",
    label: "恢复参数",
    kind: "action"
  },
  capture: {
    key: "capture",
    label: "保存画面 PNG",
    kind: "action",
    disabled: true
  },
  lighting: {
    key: "lighting",
    label: "光照分量",
    kind: "select",
    choices: [
      {
        value: "all",
        label: "全部光照"
      },
      {
        value: "specular-only",
        label: "全部环境镜面"
      },
      {
        value: "base-specular-only",
        label: "Base specular"
      },
      {
        value: "coat-only",
        label: "Clearcoat"
      },
      {
        value: "diffuse-only",
        label: "Diffuse IBL"
      },
      {
        value: "direct-only",
        label: "Direct"
      }
    ],
    value: "all"
  },
  dispose: {
    key: "dispose",
    label: "释放场景",
    kind: "action"
  },
  radius: {
    key: "radius",
    label: "AO 半径（米）",
    kind: "number",
    value: 0.5,
    min: 0.05,
    max: 2,
    step: 0.01
  },
  denoise: {
    key: "denoise",
    label: "降噪",
    kind: "select",
    choices: [
      {
        value: "0",
        label: "0 · 仅输出转换"
      },
      {
        value: "1",
        label: "1 次"
      },
      {
        value: "2",
        label: "2 次"
      },
      {
        value: "3",
        label: "3 次"
      }
    ],
    value: "1"
  },
  temporal: {
    key: "temporal",
    label: "时域重建",
    kind: "boolean",
    value: false
  },
  ssr: {
    key: "ssr",
    label: "SSSR",
    kind: "boolean",
    value: true
  },
  scale: {
    key: "scale",
    label: "米 / 世界单位",
    kind: "number",
    value: 1,
    min: 0.001,
    max: 100
  },
  power: {
    key: "power",
    label: "最终幂",
    kind: "number",
    value: 2.2,
    min: 0.5,
    max: 5,
    step: 0.1
  },
  reload: {
    key: "reload",
    label: "Release and reload",
    kind: "action"
  },
  release: {
    key: "release",
    label: "Release GPU resources",
    kind: "action"
  },
  "vsm-transition": {
    key: "vsm-transition",
    label: "Level transition",
    kind: "number",
    value: 0.11,
    min: 0,
    max: 0.35,
    step: 0.01
  },
  "vsm-dirty-budget": {
    key: "vsm-dirty-budget",
    label: "Dirty page budget",
    kind: "number",
    value: 1287,
    min: 1,
    max: 2048,
    step: 1
  },
  xegtao: {
    key: "xegtao",
    label: "XeGTAO",
    kind: "boolean",
    value: true
  },
  "ao-quality": {
    key: "ao-quality",
    label: "Quality",
    kind: "select",
    choices: [
      {
        value: "medium",
        label: "Medium · 8 taps"
      },
      {
        value: "high",
        label: "High · 18 taps"
      },
      {
        value: "ultra",
        label: "Ultra · 54 taps"
      }
    ],
    value: "ultra"
  },
  "ao-radius": {
    key: "ao-radius",
    label: "Radius (m)",
    kind: "number",
    value: 1,
    min: 0.01,
    max: 1000000
  },
  "ao-world-scale": {
    key: "ao-world-scale",
    label: "Metres / world unit",
    kind: "number",
    value: 1,
    min: 0.000001,
    max: 1000000
  },
  "ao-strength": {
    key: "ao-strength",
    label: "Strength",
    kind: "number",
    value: 1,
    min: 0,
    max: 1,
    step: 0.05
  },
  "ao-power": {
    key: "ao-power",
    label: "Final power",
    kind: "number",
    value: 2.2,
    min: 0.5,
    max: 5,
    step: 0.1
  },
  "ao-denoise": {
    key: "ao-denoise",
    label: "Denoise passes",
    kind: "select",
    choices: [
      {
        value: "0",
        label: "0 (final restore only)"
      },
      {
        value: "1",
        label: "1 (Sharp)"
      },
      {
        value: "2",
        label: "2 (Medium)"
      },
      {
        value: "3",
        label: "3 (Soft)"
      }
    ],
    value: "3"
  },
  "ao-radius-multiplier": {
    key: "ao-radius-multiplier",
    label: "Radius multiplier",
    kind: "number",
    value: 1.457,
    min: 0.3,
    max: 3
  },
  "ao-falloff": {
    key: "ao-falloff",
    label: "Falloff range",
    kind: "number",
    value: 0.615,
    min: 0.001,
    max: 1
  },
  "ao-distribution": {
    key: "ao-distribution",
    label: "Sample distribution",
    kind: "number",
    value: 2,
    min: 1,
    max: 3,
    step: 0.05
  },
  "ao-thin-occluder": {
    key: "ao-thin-occluder",
    label: "Thin occluder compensation",
    kind: "number",
    value: 0,
    min: 0,
    max: 0.7,
    step: 0.01
  },
  "ao-mip-offset": {
    key: "ao-mip-offset",
    label: "Depth mip offset",
    kind: "number",
    value: 3.3,
    min: 2,
    max: 6,
    step: 0.05
  },
  "ao-view-final": {
    key: "ao-view-final",
    label: "Final shaded",
    kind: "action"
  },
  "ao-view-spatial": {
    key: "ao-view-spatial",
    label: "AO · Spatial",
    kind: "action"
  },
  "ao-view-temporal": {
    key: "ao-view-temporal",
    label: "AO · FSR3",
    kind: "action"
  },
  "ao-reset": {
    key: "ao-reset",
    label: "Reset XeGTAO",
    kind: "action"
  },
  "ssr-quality": {
    key: "ssr-quality",
    label: "Quality",
    kind: "select",
    choices: [
      {
        value: "balanced",
        label: "Balanced"
      },
      {
        value: "high",
        label: "High"
      }
    ],
    value: "balanced"
  },
  "ssr-roughness": {
    key: "ssr-roughness",
    label: "Max perceptual roughness",
    kind: "number",
    value: 0.6,
    min: 0.001,
    max: 1
  },
  "ssr-strength": {
    key: "ssr-strength",
    label: "Strength",
    kind: "number",
    value: 1,
    min: 0,
    max: 1,
    step: 0.05
  },
  "ssr-variance": {
    key: "ssr-variance",
    label: "Variance threshold",
    kind: "number",
    value: 0.0016,
    min: 0,
    max: 1
  },
  "ssr-thickness": {
    key: "ssr-thickness",
    label: "Hit thickness (m)",
    kind: "number",
    value: 0.02,
    min: 0.000001
  },
  "ssr-world-scale": {
    key: "ssr-world-scale",
    label: "Metres / world unit",
    kind: "number",
    value: 1,
    min: 0.000001
  },
  "ssr-reset": {
    key: "ssr-reset",
    label: "Restore Kitchen preset",
    kind: "action"
  },
  "ssr-stability": {
    key: "ssr-stability",
    label: "Temporal stability",
    kind: "number",
    value: 0.7,
    min: 0,
    max: 1,
    step: 0.05
  },
  "ssr-lobe": {
    key: "ssr-lobe",
    label: "Debug lobe",
    kind: "select",
    choices: [
      {
        value: "0",
        label: "Base specular"
      },
      {
        value: "1",
        label: "Clearcoat"
      }
    ],
    value: "0"
  },
  "ssr-debug-view": {
    key: "ssr-debug-view",
    label: "View",
    kind: "select",
    choices: [
      {
        value: "none",
        label: "Final shaded"
      },
      {
        value: "other",
        label: "Other module debug view",
        disabled: true
      }
    ],
    value: "none"
  },
  "view-none": {
    key: "view-none",
    label: "Final",
    kind: "action"
  },
  "view-screen-space-reflection-raw": {
    key: "view-screen-space-reflection-raw",
    label: "Raw",
    kind: "action"
  },
  "view-screen-space-reflection-temporal": {
    key: "view-screen-space-reflection-temporal",
    label: "Temporal",
    kind: "action"
  },
  "view-screen-space-reflection-sampling": {
    key: "view-screen-space-reflection-sampling",
    label: "Sampling",
    kind: "action"
  },
  "view-screen-space-reflection-reprojection-reason": {
    key: "view-screen-space-reflection-reprojection-reason",
    label: "Reject reason",
    kind: "action"
  },
  bloom: {
    key: "bloom",
    label: "Bloom",
    kind: "boolean",
    value: false
  },
  hzb: {
    key: "hzb",
    label: "HZB culling",
    kind: "boolean",
    value: true
  },
  cone: {
    key: "cone",
    label: "Cone culling",
    kind: "boolean",
    value: true
  },
  sse: {
    key: "sse",
    label: "LOD SSE",
    kind: "number",
    value: 4,
    min: 0.1,
    max: 64,
    step: 0.1
  },
  "sun-calendar": {
    key: "sun-calendar",
    label: "Date / time sun",
    kind: "boolean",
    value: true
  },
  "sun-day": {
    key: "sun-day",
    label: "Day of year",
    kind: "number",
    value: 44,
    min: 1,
    max: 365,
    step: 1
  },
  "sun-time": {
    key: "sun-time",
    label: "Time of day",
    kind: "number",
    value: 13,
    min: 0,
    max: 24,
    step: 0.1
  },
  "sun-latitude": {
    key: "sun-latitude",
    label: "Latitude (°)",
    kind: "number",
    value: 35,
    min: -90,
    max: 90,
    step: 0.1
  },
  "sun-longitude": {
    key: "sun-longitude",
    label: "Longitude (°)",
    kind: "number",
    value: 0,
    min: -180,
    max: 180,
    step: 0.1
  },
  "apply-exposure": {
    key: "apply-exposure",
    label: "Apply and reload",
    kind: "action"
  },
  "exposure-low": {
    key: "exposure-low",
    label: "Meter low percentile (%)",
    kind: "number",
    value: 60,
    min: 0,
    max: 97,
    step: 1
  },
  "exposure-high": {
    key: "exposure-high",
    label: "Meter high percentile (%)",
    kind: "number",
    value: 95,
    min: 1,
    max: 98,
    step: 1
  },
  "exposure-headroom": {
    key: "exposure-headroom",
    label: "Highlight headroom (stops)",
    kind: "number",
    value: 2,
    min: 0,
    max: 16,
    step: 0.25
  },
  "read-exposure": {
    key: "read-exposure",
    label: "Read exposure once",
    kind: "action"
  },
  "reset-exposure": {
    key: "reset-exposure",
    label: "Reset exposure",
    kind: "action"
  },
  "move-speed": {
    key: "move-speed",
    label: "Move speed",
    kind: "number",
    value: 3,
    min: 0.2,
    max: 25,
    step: 0.2
  },
  "look-speed": {
    key: "look-speed",
    label: "Look sensitivity",
    kind: "number",
    value: 0.15,
    min: 0.02,
    max: 0.6,
    step: 0.01
  },
  "damping-factor": {
    key: "damping-factor",
    label: "Damping factor",
    kind: "number",
    value: 0.35,
    min: 0.05,
    max: 1,
    step: 0.05
  },
  fov: {
    key: "fov",
    label: "Field of view",
    kind: "number",
    value: 60,
    min: 25,
    max: 100,
    step: 1
  },
  "auto-forward": {
    key: "auto-forward",
    label: "Auto cruise (forward)",
    kind: "boolean",
    value: false
  },
  pause: {
    key: "pause",
    label: "Pause rendering",
    kind: "boolean",
    value: false
  },
  step: {
    key: "step",
    label: "Step frame",
    kind: "action",
    disabled: true
  },
  profile: {
    key: "profile",
    label: "Profiled run",
    kind: "boolean",
    value: false
  }
};

export function control(key: string, overrides: Partial<ControlDefinition> = {}): ControlDefinition {
  const definition = { ...definitions[key]!, ...overrides };
  return { ...definition, choices: definition.choices?.map((choice) => ({ ...choice })) };
}
