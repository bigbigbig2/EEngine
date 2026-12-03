import { diagnosticChoices } from "../../shared/example-control-choices.ts";
import { control } from "../../shared/example-control-definitions.ts";
import { exposurePanelControls } from "../../shared/auto-exposure.ts";

export const PANEL = {
  title: "Bistro Exterior",
  sections: diagnosticChoices([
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
    { title: "Display", expanded: true, controls: [control("debug-view")] },
    {
      title: "Local Lights · 局部光与 VSM 阴影",
      expanded: true,
      controls: [
        {
          key: "bistro-lighting",
          label: "时段光照",
          kind: "select",
          choices: [
            { value: "day", label: "白昼晴朗 (Daylight)" },
            { value: "dusk", label: "黄金黄昏 + 街灯 (Golden Dusk)" },
            { value: "night", label: "巴黎夜景 + 街灯 (Parisian Night)" }
          ],
          value: "day"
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
      title: "Post-Process · 电影级调色与泛光",
      expanded: false,
      controls: [
        {
          key: "pp-preset",
          label: "电影风格预设",
          kind: "select",
          choices: [
            { value: "default", label: "默认标准 (Default)" },
            { value: "parisian-night", label: "巴黎夜景 (Parisian Night · AgX)" },
            { value: "filmic-agx", label: "电影胶片 (Filmic AgX)" },
            { value: "golden-cinema", label: "黄金电影 (Golden Cinema)" },
            { value: "noir", label: "黑白胶片 (Noir)" }
          ],
          value: "default"
        },
        {
          key: "pp-tonemap",
          label: "色调映射 (ToneMap)",
          kind: "select",
          choices: [
            { value: "engine", label: "GT7 Filmic (Engine)" },
            { value: "agx", label: "AgX (Blender 4 / UE)" },
            { value: "agx-punchy", label: "AgX Punchy" },
            { value: "aces", label: "ACES Filmic" },
            { value: "neutral", label: "Khronos PBR Neutral" },
            { value: "reinhard", label: "Reinhard" }
          ],
          value: "engine"
        },
        { key: "pp-temp", label: "色温 (Temp)", kind: "number", min: -1, max: 1, step: 0.02, value: 0 },
        { key: "pp-contrast", label: "对比度", kind: "number", min: 0.5, max: 1.8, step: 0.02, value: 1 },
        { key: "pp-saturation", label: "饱和度", kind: "number", min: 0, max: 2, step: 0.02, value: 1 },
        { key: "pp-bloom", label: "Jimenez 物理泛光", kind: "boolean", value: true },
        {
          key: "pp-bloom-mode",
          label: "泛光混合模式",
          kind: "select",
          choices: [
            { value: "scatter", label: "能量守恒 Scatter" },
            { value: "additive", label: "叠加 Additive" }
          ],
          value: "scatter"
        },
        { key: "pp-bloom-intensity", label: "泛光强度", kind: "number", min: 0, max: 1, step: 0.01, value: 0.08 },
        { key: "pp-bloom-threshold", label: "泛光阈值", kind: "number", min: 0, max: 4, step: 0.05, value: 1.0 },
        { key: "pp-bloom-radius", label: "泛光扩散半径", kind: "number", min: 0.5, max: 1.5, step: 0.02, value: 1.0 },
        { key: "pp-lens-dirt", label: "镜头微尘 (Lens Dirt)", kind: "number", min: 0, max: 1.5, step: 0.02, value: 0 },
        { key: "pp-lens-flare", label: "光学散景鬼影 (零星芒)", kind: "boolean", value: false },
        { key: "pp-vignette", label: "物理暗角 (cos⁴)", kind: "number", min: 0, max: 1, step: 0.02, value: 0 },
        { key: "pp-ca", label: "镜头色散 (CA)", kind: "number", min: 0, max: 1, step: 0.02, value: 0 },
        { key: "pp-grain", label: "胶片颗粒 (Grain)", kind: "number", min: 0, max: 0.5, step: 0.01, value: 0 },
        { key: "pp-dither", label: "蓝噪声去带抖动", kind: "boolean", value: true },
        { key: "pp-contact-shadows", label: "多光源接触阴影 (BendSSS)", kind: "boolean", value: false },
        { key: "pp-local-exposure", label: "UE5 局部曝光与清晰度", kind: "boolean", value: false },
        { key: "pp-le-highlight", label: "局部高光压缩", kind: "number", min: 0.35, max: 1.0, step: 0.02, value: 0.78 },
        { key: "pp-le-shadow", label: "局部暗部提亮", kind: "number", min: 0.35, max: 1.0, step: 0.02, value: 0.75 },
        { key: "pp-le-clarity", label: "局部清晰度 (Clarity)", kind: "number", min: 0.6, max: 1.8, step: 0.02, value: 1.15 },
        { key: "pp-dof", label: "物理光圈景深 (Diaphragm DoF)", kind: "boolean", value: false },
        { key: "pp-dof-focus", label: "对焦距离 (m)", kind: "number", min: 0.8, max: 35, step: 0.2, value: 6.5 },
        { key: "pp-dof-fstop", label: "光圈 (f-stop)", kind: "number", min: 1.2, max: 11.0, step: 0.1, value: 2.0 },
        { key: "pp-dof-focal", label: "焦距 (mm)", kind: "number", min: 24, max: 135, step: 2, value: 50 },
        { key: "pp-dof-blades", label: "光圈叶片数", kind: "number", min: 0, max: 9, step: 1, value: 7 },
        { key: "pp-motion-blur", label: "速度场运动模糊 (McGuire)", kind: "boolean", value: false },
        { key: "pp-mb-shutter", label: "快门开角比", kind: "number", min: 0.1, max: 1.0, step: 0.05, value: 0.5 },
        { key: "pp-mb-radius", label: "最大模糊半径 (px)", kind: "number", min: 4, max: 40, step: 2, value: 24 }
      ]
    },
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
    { title: "Bloom", expanded: false, controls: [control("bloom")] },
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
