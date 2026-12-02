import type { ControlSection } from "../../shared/example-controls.ts";

export const PANEL: { title: string; sections: ControlSection[] } = {
  title: "Dynamic Sky & Weather (W4)",
  sections: [
    {
      title: "天气状态机 (Scene.weather)",
      expanded: true,
      controls: [
        {
          key: "preset",
          label: "天气预设",
          kind: "select",
          value: "goldenDusk",
          choices: [
            { value: "goldenDusk", label: "黄昏 · 柱廊云隙光" },
            { value: "morningMist", label: "清晨 · 薄雾海天" },
            { value: "fairCumulus", label: "晴空 · 海天积云" },
            { value: "partlyCloudy", label: "多云间晴" },
            { value: "overcast", label: "厚云阴天" },
            { value: "moonlitNight", label: "月夜 · 繁星流云" },
            { value: "clear", label: "晴空万里" }
          ]
        },
        {
          key: "camera",
          label: "机位",
          kind: "select",
          value: "pergola",
          choices: [
            { value: "pergola", label: "1 · 观景柱廊" },
            { value: "vista", label: "2 · 开阔海天" },
            { value: "nightDeck", label: "3 · 夜色露台" }
          ]
        },
        { key: "timeOfDay", label: "时间 (0–24h)", kind: "number", value: 16.75, min: 0, max: 23.95, step: 0.05 },
        { key: "dayCycle", label: "24h 自动昼夜循环", kind: "boolean", value: false },
        { key: "disableAllWeather", label: "A5 关闭全部云雾 (0 MiB)", kind: "action" },
        { key: "exportScreenshot", label: "导出截图", kind: "action" }
      ]
    },
    {
      title: "核心气象滑杆",
      expanded: true,
      controls: [
        { key: "cloudsEnabled", label: "启用体积云", kind: "boolean", value: true },
        {
          key: "cloudQuality",
          label: "云质量档位",
          kind: "select",
          value: "balanced",
          choices: [
            { value: "performance", label: "Performance (1/4 2×2)" },
            { value: "balanced", label: "Balanced (1/2 2×2)" },
            { value: "quality", label: "Quality (1/2 全速)" }
          ]
        },
        { key: "cloudCoverage", label: "云覆盖率", kind: "number", value: 0.54, min: 0.0, max: 1.0, step: 0.02 },
        { key: "cloudType", label: "云型 (层云→积云)", kind: "number", value: 0.68, min: 0.0, max: 1.0, step: 0.02 },
        { key: "cirrusCoverage", label: "高空卷云", kind: "number", value: 0.46, min: 0.0, max: 1.0, step: 0.02 },
        { key: "hazeTurbidity", label: "大气浑浊度", kind: "number", value: 1.35, min: 0.2, max: 3.0, step: 0.05 }
      ]
    },
    {
      title: "统一雾、光束与风场",
      expanded: false,
      controls: [
        { key: "fogEnabled", label: "启用统一雾", kind: "boolean", value: true },
        { key: "froxelEnabled", label: "3D Froxel 体积雾", kind: "boolean", value: true },
        { key: "fogDensity", label: "雾浓度倍率", kind: "number", value: 1.0, min: 0.0, max: 3.0, step: 0.05 },
        { key: "lightShaftsEnabled", label: "远景云隙光束", kind: "boolean", value: true },
        { key: "windSpeed", label: "全局风速 (m/s)", kind: "number", value: 5.2, min: 0.0, max: 25.0, step: 0.5 }
      ]
    },
    {
      title: "Diagnostics",
      expanded: false,
      controls: []
    }
  ]
};
