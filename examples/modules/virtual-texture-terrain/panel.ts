import { diagnosticChoices } from "../../shared/example-control-choices.ts";
import { control } from "../../shared/example-control-definitions.ts";

export const PANEL = {
  title: "岩石地形 · 虚拟纹理",
  subtitle: "50 × 50 m · 8K PBR",
  sections: diagnosticChoices([
    {
      title: "虚拟纹理",
      expanded: true,
      controls: [
        { key: "vt-view", label: "显示模式", kind: "select", value: "vt-fallback-overlay", choices: [
          { value: "none", label: "正常材质" },
          { value: "vt-fallback-overlay", label: "材质 + 回退提示" },
          { value: "vt-wanted-mip", label: "需求 Mip" },
          { value: "vt-actual-mip", label: "实际 Mip" },
          { value: "vt-fallback", label: "回退级数" },
          { value: "vt-pages", label: "虚拟分页" },
          { value: "base-color", label: "基础颜色" },
          { value: "shading-normal", label: "着色法线" },
          { value: "roughness", label: "粗糙度" }
        ] },
        { key: "vt-borders", label: "分页边线", kind: "boolean", value: false },
        { key: "vt-previews", label: "观察窗口", kind: "boolean", value: true },
        { key: "native-resolution", label: "切到 100% 分辨率", kind: "action" }
      ]
    },
    {
      title: "视角与截图",
      expanded: false,
      controls: [
        control("frame-scene", { label: "地形视角" }),
        { key: "overview", label: "总览", kind: "action" },
        { key: "close-view", label: "贴近地面", kind: "action" },
        { key: "fullscreen", label: "Fullscreen", kind: "action" },
        control("export", { label: "Export screenshot" })
      ]
    },
    {
      title: "Ground",
      expanded: false,
      controls: [
        { key: "ground-base-color", label: "Base color", kind: "color", value: "#d8d8ce" },
        {
          key: "ground-roughness",
          label: "Roughness",
          kind: "number",
          value: 0.87,
          min: 0,
          max: 1,
          step: 0.01
        },
        {
          key: "ground-metallic",
          label: "Metallic",
          kind: "number",
          value: 0.07,
          min: 0,
          max: 1,
          step: 0.01
        },
        {
          key: "ground-grid-spacing",
          label: "Grid spacing",
          kind: "select",
          value: "1",
          choices: [
            { value: "10", label: "10 m" },
            { value: "1", label: "1 m" }
          ]
        },
        {
          key: "grid-background-color",
          label: "Grid background",
          kind: "color",
          value: "#fcfdfe"
        },
        { key: "grid-minor-color", label: "Minor line", kind: "color", value: "#c9c9c9" },
        { key: "grid-major-color", label: "Major line", kind: "color", value: "#000000" },
        { key: "apply-grid-colors", label: "Apply grid colors", kind: "action" }
      ]
    },
    {
      title: "Geometry / visibility",
      expanded: false,
      controls: [
        control("hzb"),
        control("sse", { value: 0.5, min: 0.1, max: 8, step: 0.1 })
      ]
    },
    {
      title: "VSM",
      expanded: false,
      controls: [
        control("vsm", { value: false }),
        control("vsm-debug-view"),
        control("vsm-filter"),
        control("vsm-radius", { disabled: false }),
        control("vsm-depth-bias", { value: 1 }),
        control("vsm-angular-bias", { label: "Angular bias (texels)", value: 1 }),
        control("vsm-coverage", { value: 1 }),
        control("vsm-rebuild"),
        control("vsm-reset")
      ]
    },
    {
      title: "FSR3",
      expanded: false,
      controls: [
        control("fsr3"),
        control("render-scale", { value: 1, step: 0.05 }),
        control("jitter", { label: "Camera jitter" })
      ]
    },
    {
      title: "Sun / sky",
      expanded: false,
      controls: [
        { key: "ibl-updates", label: "Dynamic clear-sky IBL", kind: "boolean", value: false },
        {
          key: "ibl-horizontal-step",
          label: "Horizontal probe step (m)",
          kind: "number",
          value: 400,
          min: 100,
          max: 2_000,
          step: 100
        },
        {
          key: "ibl-vertical-step",
          label: "Vertical probe step (m)",
          kind: "number",
          value: 20,
          min: 5,
          max: 200,
          step: 5
        },
        { key: "sun-azimuth", label: "Azimuth (°)", kind: "number", value: 125, min: 0, max: 360, step: 1 },
        { key: "sun-elevation", label: "Elevation (°)", kind: "number", value: 42, min: 5, max: 85, step: 1 },
        control("sun", { value: 2, max: 3 }),
        control("sky", { value: 2.5 }),
        control("lighting-contribution", {
          choices: [
            { value: "all", label: "All lighting" },
            { value: "background-only", label: "Sky background only" },
            { value: "diffuse-only", label: "Sky diffuse IBL only" },
            { value: "specular-only", label: "Sky specular IBL only" },
            { value: "direct-only", label: "Direct lighting only" },
            { value: "aerial-only", label: "Aerial scattering only" }
          ]
        }),
        control("aerial-perspective")
      ]
    },
    {
      title: "Exposure",
      expanded: false,
      controls: [control("exposure-mode"), control("fixed-exposure", { value: 3.2 })]
    }
  ])
};
