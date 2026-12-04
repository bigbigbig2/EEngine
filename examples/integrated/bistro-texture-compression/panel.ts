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
      title: "渲染效果 / 后处理 · 调色、色调映射与 .cube 3D LUT",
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
        { key: "pp-ev", label: "曝光偏移 (EV)", kind: "number", min: -3, max: 3, step: 0.05, value: 0 },
        { key: "pp-temp", label: "色温 (Temp)", kind: "number", min: -1, max: 1, step: 0.02, value: 0 },
        { key: "pp-tint", label: "色调 (Tint)", kind: "number", min: -1, max: 1, step: 0.02, value: 0 },
        { key: "pp-contrast", label: "对比度 (Contrast)", kind: "number", min: 0.5, max: 1.8, step: 0.02, value: 1 },
        { key: "pp-vibrance", label: "自然饱和度 (Vibrance)", kind: "number", min: 0, max: 2, step: 0.02, value: 1 },
        { key: "pp-saturation", label: "饱和度 (Saturation)", kind: "number", min: 0, max: 2, step: 0.02, value: 1 },
        { key: "pp-shadow-gain", label: "暗部增益 (Shadows)", kind: "number", min: 0.5, max: 1.6, step: 0.02, value: 1 },
        { key: "pp-shadow-warmth", label: "暗部冷暖偏移", kind: "number", min: -0.35, max: 0.35, step: 0.01, value: 0 },
        { key: "pp-midtone-gain", label: "中间调增益 (Midtones)", kind: "number", min: 0.5, max: 1.6, step: 0.02, value: 1 },
        { key: "pp-highlight-gain", label: "高光增益 (Highlights)", kind: "number", min: 0.5, max: 1.6, step: 0.02, value: 1 },
        { key: "pp-highlight-warmth", label: "高光冷暖偏移", kind: "number", min: -0.35, max: 0.35, step: 0.01, value: 0 },
        { key: "pp-cdl-power", label: "ASC CDL 幂次 (Power)", kind: "number", min: 0.6, max: 1.5, step: 0.02, value: 1 },
        { key: "pp-cube-load", label: "导入 Adobe .cube 3D LUT", kind: "action" },
        { key: "pp-cube-clear", label: "清除 .cube LUT", kind: "action" },
        { key: "pp-lut-intensity", label: "LUT 混合强度", kind: "number", min: 0, max: 1, step: 0.02, value: 1 },
        {
          key: "pp-lut-space",
          label: "LUT 作用空间",
          kind: "select",
          choices: [
            { value: "srgb", label: "sRGB 显示域" },
            { value: "logc", label: "LogC 调色域" }
          ],
          value: "srgb"
        }
      ]
    },
    {
      title: "渲染效果 / 后处理 · 泛光、镜头鬼影与胶片质感",
      expanded: false,
      controls: [
        { key: "pp-bloom", label: "Jimenez 13-tap 物理泛光", kind: "boolean", value: true },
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
        { key: "pp-bloom-knee", label: "泛光软膝 (Knee)", kind: "number", min: 0, max: 2, step: 0.05, value: 0.5 },
        { key: "pp-bloom-radius", label: "泛光扩散半径", kind: "number", min: 0.5, max: 1.5, step: 0.02, value: 1.0 },
        { key: "pp-bloom-cap", label: "高光限幅 (Max Cap)", kind: "number", min: 1, max: 20, step: 0.5, value: 6.0 },
        { key: "pp-lens-dirt", label: "镜头微尘 (Lens Dirt)", kind: "number", min: 0, max: 1.5, step: 0.02, value: 0 },
        { key: "pp-lens-flare", label: "光学散景鬼影", kind: "boolean", value: false },
        { key: "pp-flare-ghost", label: "鬼影强度 (Ghosts)", kind: "number", min: 0, max: 1, step: 0.02, value: 0.24 },
        { key: "pp-flare-halo", label: "光环强度 (Halo)", kind: "number", min: 0, max: 1, step: 0.02, value: 0.28 },
        { key: "pp-flare-glare", label: "星芒强度 (默认 0)", kind: "number", min: 0, max: 1, step: 0.02, value: 0 },
        { key: "pp-rcas", label: "RCAS 自适应锐化", kind: "number", min: 0, max: 1, step: 0.05, value: 0.2 },
        { key: "pp-vignette", label: "物理暗角 (cos⁴)", kind: "number", min: 0, max: 1, step: 0.02, value: 0 },
        { key: "pp-vignette-smooth", label: "暗角平滑度", kind: "number", min: 0.1, max: 1, step: 0.02, value: 0.45 },
        { key: "pp-vignette-round", label: "暗角圆度", kind: "number", min: 0, max: 1, step: 0.02, value: 1.0 },
        { key: "pp-ca", label: "镜头色散 (CA)", kind: "number", min: 0, max: 1, step: 0.02, value: 0 },
        { key: "pp-grain", label: "胶片颗粒 (Grain)", kind: "number", min: 0, max: 0.5, step: 0.01, value: 0 },
        { key: "pp-grain-response", label: "颗粒高光抑制", kind: "number", min: 0, max: 1, step: 0.05, value: 0.8 },
        { key: "pp-dither", label: "蓝噪声去带抖动", kind: "boolean", value: true }
      ]
    },
    {
      title: "渲染效果 / 后处理 · 接触阴影、局部曝光、景深与运动模糊",
      expanded: false,
      controls: [
        { key: "pp-contact-shadows", label: "多光源接触阴影 (BendSSS)", kind: "boolean", value: false },
        { key: "pp-local-exposure", label: "UE5 局部曝光与清晰度", kind: "boolean", value: false },
        { key: "pp-le-highlight", label: "局部高光压缩", kind: "number", min: 0.35, max: 1.0, step: 0.02, value: 0.78 },
        { key: "pp-le-shadow", label: "局部暗部提亮", kind: "number", min: 0.35, max: 1.0, step: 0.02, value: 0.75 },
        { key: "pp-le-clarity", label: "局部清晰度 (Clarity)", kind: "number", min: 0.6, max: 1.8, step: 0.02, value: 1.15 },
        { key: "pp-le-spatial", label: "双边空间 Sigma", kind: "number", min: 0.5, max: 4.0, step: 0.1, value: 1.5 },
        { key: "pp-le-range", label: "双边保边 Sigma", kind: "number", min: 0.4, max: 3.0, step: 0.05, value: 1.25 },
        { key: "pp-dof", label: "物理光圈景深 (Diaphragm DoF)", kind: "boolean", value: false },
        {
          key: "pp-dof-quality",
          label: "景深采样质量",
          kind: "select",
          choices: [
            { value: "balanced", label: "Balanced (49-tap)" },
            { value: "high", label: "High (81-tap)" }
          ],
          value: "balanced"
        },
        { key: "pp-dof-focus", label: "对焦距离 (m)", kind: "number", min: 0.8, max: 35, step: 0.2, value: 6.5 },
        { key: "pp-dof-fstop", label: "光圈 (f-stop)", kind: "number", min: 1.2, max: 11.0, step: 0.1, value: 2.0 },
        { key: "pp-dof-focal", label: "焦距 (mm)", kind: "number", min: 24, max: 135, step: 2, value: 50 },
        { key: "pp-dof-radius", label: "最大散景半径 (px)", kind: "number", min: 4, max: 36, step: 1, value: 20 },
        { key: "pp-dof-blades", label: "光圈叶片数", kind: "number", min: 0, max: 9, step: 1, value: 7 },
        { key: "pp-dof-curvature", label: "叶片圆度曲率", kind: "number", min: 0, max: 1, step: 0.05, value: 0.35 },
        { key: "pp-motion-blur", label: "速度场运动模糊 (McGuire)", kind: "boolean", value: false },
        { key: "pp-mb-shutter", label: "快门开角比", kind: "number", min: 0.1, max: 1.0, step: 0.05, value: 0.5 },
        { key: "pp-mb-radius", label: "最大模糊半径 (px)", kind: "number", min: 4, max: 40, step: 2, value: 24 },
        {
          key: "pp-mb-samples",
          label: "运动模糊抽头数",
          kind: "select",
          choices: [
            { value: "15", label: "15-tap (实时)" },
            { value: "23", label: "23-tap (电影级)" }
          ],
          value: "15"
        }
      ]
    },
    {
      title: "渲染效果 / 后处理 · 屏幕空间雨水镜头水滴与结霜",
      expanded: false,
      controls: [
        {
          key: "pp-weather-preset",
          label: "动态天气联动",
          kind: "select",
          choices: [
            { value: "none", label: "关闭天气联动" },
            { value: "lightRain", label: "巴黎细雨（雨滴 + 湿地面 + 镜头水珠）" },
            { value: "storm", label: "雷暴大雨（暴雨 + 镜头水珠凝雾）" },
            { value: "snowfall", label: "冬夜飘雪（降雪 + 镜头冰晶结霜）" },
            { value: "blizzard", label: "暴风雪（强雪 + 厚镜头结霜）" }
          ],
          value: "none"
        },
        { key: "pp-lens-weather", label: "镜头水滴 / 雾气 / 结霜", kind: "boolean", value: false },
        { key: "pp-lw-link", label: "自动联动天气降水", kind: "boolean", value: true },
        { key: "pp-lw-rain", label: "镜头雨滴强度", kind: "number", min: 0, max: 1, step: 0.02, value: 0 },
        { key: "pp-lw-fog", label: "镜头水汽凝雾", kind: "number", min: 0, max: 1, step: 0.02, value: 0 },
        { key: "pp-lw-frost", label: "镜头边缘冰晶结霜", kind: "number", min: 0, max: 1, step: 0.02, value: 0 },
        { key: "pp-lw-scale", label: "水滴尺寸倍率", kind: "number", min: 0.5, max: 2.0, step: 0.05, value: 1.0 },
        { key: "pp-lw-refract", label: "水珠折射强度", kind: "number", min: 0, max: 2.0, step: 0.05, value: 1.0 },
        { key: "pp-lw-speed", label: "重力滑落速度", kind: "number", min: 0.25, max: 3.0, step: 0.05, value: 1.0 }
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
