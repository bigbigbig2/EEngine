import type { ControlSection } from "../../shared/example-controls.ts";

export const PANEL: { title: string; sections: ControlSection[] } = {
  title: "Dynamic Sky & Weather",
  sections: [
    {
      title: "场景与视角",
      expanded: true,
      controls: [
        {
          key: "mood",
          label: "时段预设",
          kind: "select",
          value: "dawn",
          choices: [
            { value: "dawn", label: "日出 · 柱廊云隙光" },
            { value: "clear", label: "晴空 · 海天积云" },
            { value: "night", label: "月夜 · 繁星流云" }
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
        { key: "dayCycle", label: "昼夜循环", kind: "boolean", value: false },
        { key: "disableAllWeather", label: "A5 关闭全部云雾 (0 MiB)", kind: "action" },
        { key: "exportScreenshot", label: "导出截图", kind: "action" }
      ]
    },
    {
      title: "大气与太阳 (W1)",
      expanded: true,
      controls: [
        { key: "sunElevationDeg", label: "太阳高度角 (°)", kind: "number", value: 7.5, min: -18, max: 75, step: 0.5 },
        { key: "sunAzimuthDeg", label: "太阳方位角 (°)", kind: "number", value: 138, min: 0, max: 360, step: 1 },
        { key: "hazeScale", label: "大气气溶胶", kind: "number", value: 1.15, min: 0.2, max: 3.0, step: 0.05 },
        { key: "exposure", label: "曝光", kind: "number", value: 2.3, min: 0.5, max: 8.0, step: 0.1 }
      ]
    },
    {
      title: "体积云与卷云 (W3)",
      expanded: true,
      controls: [
        { key: "cloudsEnabled", label: "启用体积云", kind: "boolean", value: true },
        {
          key: "cloudQuality",
          label: "质量档位",
          kind: "select",
          value: "balanced",
          choices: [
            { value: "performance", label: "Performance (1/4)" },
            { value: "balanced", label: "Balanced (1/2)" },
            { value: "quality", label: "Quality (1/2 高步数)" }
          ]
        },
        { key: "cloudCoverage", label: "云覆盖率", kind: "number", value: 0.55, min: 0.0, max: 1.0, step: 0.02 },
        { key: "cloudType", label: "云型 (层云→积云)", kind: "number", value: 0.62, min: 0.0, max: 1.0, step: 0.02 },
        { key: "cirrusCoverage", label: "高空卷云", kind: "number", value: 0.35, min: 0.0, max: 1.0, step: 0.02 },
        { key: "cloudBaseAltitude", label: "云底高度 (m)", kind: "number", value: 1200, min: 600, max: 3500, step: 50 }
      ]
    },
    {
      title: "统一雾与风场 (W2)",
      expanded: false,
      controls: [
        { key: "fogEnabled", label: "启用统一雾", kind: "boolean", value: true },
        { key: "froxelEnabled", label: "3D Froxel 体积雾", kind: "boolean", value: true },
        { key: "visibilityKm", label: "能见度 (km)", kind: "number", value: 7.5, min: 0.8, max: 40.0, step: 0.5 },
        { key: "lightShaftsEnabled", label: "远景太阳光束", kind: "boolean", value: true },
        { key: "windSpeed", label: "全局风速 (m/s)", kind: "number", value: 6.5, min: 0.0, max: 25.0, step: 0.5 }
      ]
    },
    {
      title: "Diagnostics",
      expanded: false,
      controls: []
    }
  ]
};
