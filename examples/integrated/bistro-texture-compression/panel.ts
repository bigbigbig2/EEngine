import { diagnosticChoices } from "../../shared/example-control-choices.ts";
import { control } from "../../shared/example-control-definitions.ts";
import { exposurePanelControls } from "../../shared/auto-exposure.ts";

export const PANEL = {
  title: "Bistro Exterior",
  sections: diagnosticChoices([
    {
      title: "场景 / 导演台",
      expanded: true,
      controls: [
        {
          key: "bistro-lighting",
          label: "电影级动态预设",
          kind: "select",
          choices: [
            { value: "golden-afternoon", label: "✨ 黄金斜阳 · 巴黎午后" },
            { value: "twilight-magic", label: "🌆 蓝调时刻 · 华灯初上" },
            { value: "wet-night", label: "🌧️ 雨夜巴黎 · 光追级镜面" },
            { value: "storm-cinema", label: "⛈️ 雷暴夜街 · 电影大片" },
            { value: "winter-snow", label: "❄️ 冬夜初雪 · 温暖酒馆" }
          ],
          value: "golden-afternoon"
        },
        {
          key: "bistro-viewpoint",
          label: "精选观景机位",
          kind: "select",
          choices: [
            { value: "front", label: "1 · 经典转角 Vespa 主视角" },
            { value: "vespa-close", label: "2 · Vespa 近景特写（景深 / 漆面）" },
            { value: "puddle-low", label: "3 · 低机位湿滑石板（倒影 / SSSR）" },
            { value: "alley-depth", label: "4 · 右侧街巷纵深（体积光 / 街灯）" }
          ],
          value: "front"
        },
        {
          key: "bistro-quality",
          label: "画质档位",
          kind: "select",
          choices: [
            { value: "ultra", label: "极清光追 (0.77× FSR3 · Quality GI · Full SSSR)" },
            { value: "balanced", label: "流畅高帧 (0.77× FSR3 · 全特效高性能)" }
          ],
          value: "balanced"
        },
        { key: "quick-time", label: "时间 (0–24h)", kind: "number", min: 0, max: 23.95, step: 0.05, value: 16.6 },
        { key: "quick-daycycle", label: "自动昼夜流转", kind: "boolean", value: false },
        { key: "quick-clouds", label: "动态体积云", kind: "boolean", value: true },
        { key: "quick-volumetric-fog", label: "3D 体积雾光束", kind: "boolean", value: true },
        { key: "quick-wetness", label: "雨后湿滑反光", kind: "boolean", value: true },
        { key: "quick-dof", label: "物理浅景深 (DoF)", kind: "boolean", value: false }
      ]
    },
    {
      title: "光照与环境 / 街灯局部光与 VSM 阴影",
      expanded: false,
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
          value: "auto"
        },
        { key: "local-shadows", label: "局部光 VSM 阴影", kind: "boolean", value: true },
        {
          key: "local-shadow-filter",
          label: "局部阴影滤波",
          kind: "select",
          choices: [
            { value: "soft-pcss", label: "物理 PCSS 软阴影" },
            { value: "stable-pcf", label: "稳定 PCF" },
            { value: "point", label: "硬阴影 (Point)" }
          ],
          value: "soft-pcss"
        },
        {
          key: "local-shadow-bias",
          label: "法线偏移 (texel)",
          kind: "number",
          min: 0.25,
          max: 4.0,
          step: 0.05,
          value: 1.35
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
