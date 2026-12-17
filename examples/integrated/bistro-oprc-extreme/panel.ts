import { diagnosticChoices } from "../../shared/example-control-choices.ts";
import { control } from "../../shared/example-control-definitions.ts";
import { exposurePanelControls } from "../../shared/auto-exposure.ts";

export const PANEL = {
  title: "Bistro Extreme · OEG-PROC 8.48 MiB",
  sections: diagnosticChoices([
    {
      title: "场景 / 导演台",
      expanded: true,
      controls: [
        {
          key: "bistro-lighting",
          label: "场景预设",
          kind: "select",
          choices: [
            { value: "day", label: "白天" },
            { value: "night", label: "晚上" },
            { value: "rain-day", label: "雨天白天" },
            { value: "rain-night", label: "雨天晚上" },
            { value: "snow-day", label: "下雪白天" },
            { value: "snow-night", label: "下雪晚上" }
          ],
          value: "day"
        },
        {
          key: "bistro-quality",
          label: "画质档位",
          kind: "select",
          choices: [
            { value: "ultra", label: "极清光追 (0.77× FSR3 · Quality GI · Full SSSR)" },
            { value: "balanced", label: "流畅高帧 (0.67× FSR3 Quality · 全特效高性能)" }
          ],
          value: "balanced"
        }
      ]
    },
    {
      title: "光照 / 巴黎街灯局部光",
      expanded: true,
      controls: [
        {
          key: "street-light-mode",
          label: "街灯开关策略",
          kind: "select",
          choices: [
            { value: "auto", label: "自动随昼夜点亮" },
            { value: "on", label: "常开 (On)" },
            { value: "off", label: "常关 (Off)" }
          ],
          value: "off"
        },
        {
          key: "street-light-intensity",
          label: "街灯亮度倍率",
          kind: "number",
          min: 0,
          max: 3.0,
          step: 0.05,
          value: 1.0
        }
      ]
    },
    {
      title: "Scene",
      expanded: false,
      controls: [
        control("frame-scene"),
        control("reset-camera"),
        control("reload"),
        control("release"),
        control("export")
      ]
    },
    { title: "Display", expanded: false, controls: [control("debug-view")] },
    {
      title: "VSM",
      expanded: false,
      controls: [
        control("vsm"),
        control("vsm-debug-view"),
        control("vsm-filter"),
        control("vsm-radius"),
        control("vsm-depth-bias"),
        control("vsm-angular-bias"),
        control("vsm-coverage"),
        control("vsm-transition"),
        control("vsm-dirty-budget"),
        control("vsm-rebuild"),
        control("vsm-reset")
      ]
    },
    {
      title: "Advanced · XeGTAO kernel tuning",
      expanded: false,
      controls: [
        control("xegtao"),
        control("ao-mode"),
        control("ao-radius"),
        control("ao-world-scale"),
        control("ao-strength"),
        control("ao-power"),
        control("ao-view-final"),
        control("ao-view-spatial"),
        control("ao-view-temporal"),
        control("ao-reset")
      ]
    },
    {
      title: "Tracing · 追踪与方差采样",
      expanded: false,
      controls: [
        control("ssr"),
        control("ssr-resolution"),
        control("ssr-roughness"),
        control("ssr-strength"),
        control("ssr-thickness"),
        control("ssr-world-scale"),
        control("ssr-reset")
      ]
    },
    { title: "Temporal · 反射历史", expanded: false, controls: [control("ssr-stability")] },
    {
      title: "Diagnostics · 真实产品",
      expanded: false,
      controls: [
        control("ssr-lobe"),
        control("ssr-debug-view"),
        control("view-none"),
        control("view-screen-space-reflection-raw"),
        control("view-screen-space-reflection-temporal"),
        control("view-screen-space-reflection-sampling"),
        control("view-screen-space-reflection-reprojection-reason")
      ]
    },
    {
      title: "FSR3",
      expanded: false,
      controls: [control("fsr3"), control("render-scale"), control("jitter")]
    },
    {
      title: "Geometry / visibility",
      expanded: false,
      controls: [control("hzb"), control("sse")]
    },
    {
      title: "GI",
      expanded: false,
      controls: [
        { key: "gi", label: "GI", kind: "boolean", value: true },
        {
          key: "gi-profile",
          label: "GI profile",
          kind: "select",
          choices: [
            { value: "performance", label: "Performance (half-resolution D)" },
            { value: "quality", label: "Quality (comparison only)" }
          ],
          value: "performance"
        },
        { key: "gi-compare-direct", label: "仅直射光", kind: "action" },
        { key: "gi-compare-final", label: "完整光照", kind: "action" }
      ]
    },
    {
      title: "Exposure",
      expanded: false,
      controls: exposurePanelControls()
    },
    {
      title: "Camera / controls",
      expanded: false,
      controls: [
        control("move-speed"),
        control("look-speed"),
        control("damping-factor"),
        control("fov"),
        control("auto-forward")
      ]
    },
    {
      title: "Frame / profiling",
      expanded: false,
      controls: [control("pause"), control("step"), control("profile")]
    }
  ])
};
