import { diagnosticChoices } from "../../shared/example-control-choices.ts";
import { control } from "../../shared/example-control-definitions.ts";
import { exposurePanelControls } from "../../shared/auto-exposure.ts";

export const PANEL = {
  title: "Bistro Exterior",
  sections: diagnosticChoices([
    {
      title: "场景 / 综合氛围与机位",
      expanded: true,
      controls: [
        {
          key: "bistro-lighting",
          label: "综合氛围一键预设",
          kind: "select",
          choices: [
            { value: "day", label: "白昼晴朗 (Daylight)" },
            { value: "partly-cloudy", label: "午后 · 银边云海体积云" },
            { value: "dusk", label: "黄金黄昏 + 街灯 (Golden Dusk)" },
            { value: "night", label: "巴黎夜景 + 街灯 (Parisian Night)" },
            { value: "rainy-night", label: "细雨夜街 (3D 雨丝 + 湿滑水洼)" },
            { value: "storm-night", label: "雷暴暴雨夜 (暴雨 + 闪电 + 积水)" },
            { value: "snowy-night", label: "冬夜飘雪 (3D 飘雪 + 坡度积雪)" }
          ],
          value: "day"
        },
        {
          key: "bistro-viewpoint",
          label: "精选观景机位",
          kind: "select",
          choices: [
            { value: "front", label: "1 · 酒馆门头全景（主视角）" },
            { value: "street-dof", label: "2 · 街角近景特写（景深 / 接触阴影）" },
            { value: "puddle-low", label: "3 · 低机位湿滑路面（积水 / SSSR）" },
            { value: "skyline-up", label: "4 · 仰望屋顶与天际线（体积云 / 闪电）" }
          ],
          value: "front"
        }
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
          value: 1.5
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
      title: "Sun / sky",
      expanded: false,
      controls: [
        control("sun-calendar"),
        // Bistro default: day 100 (early April), 13:00, 35° N, 0° E.
        control("sun-day", { value: 100 }),
        control("sun-time", { value: 13 }),
        control("sun-latitude", { value: 35 }),
        control("sun-longitude", { value: 0 }),
        control("sun"),
        control("sky"),
        control("lighting-contribution"),
        control("aerial-perspective")
      ]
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
