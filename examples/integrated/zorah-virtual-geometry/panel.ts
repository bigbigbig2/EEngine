import type { ControlSection } from "../../shared/example-controls.ts";

const sections: ControlSection[] = [
  {
    title: "Zorah · 完整公开场景",
    expanded: true,
    controls: [
      { key: "overview", label: "主体概览", kind: "action" },
      { key: "detail", label: "近景细节", kind: "action" },
      { key: "travel", label: "另一侧", kind: "action" },
      {
        key: "navigation",
        label: "导航",
        kind: "select",
        value: "fly",
        choices: [
          { value: "orbit", label: "环绕观察" },
          { value: "fly", label: "自由漫游" }
        ]
      },
      { key: "fullscreen", label: "浏览器全屏", kind: "action" },
      { key: "pause", label: "暂停 / 继续渲染", kind: "action" },
      { key: "reload", label: "释放并重新加载", kind: "action" },
      { key: "export", label: "导出运行状态", kind: "action" }
    ]
  },
  {
    title: "基础画面",
    expanded: true,
    controls: [
      {
        key: "debug-view",
        label: "画面",
        kind: "select",
        value: "none",
        choices: [
          { value: "none", label: "基础材质" },
          { value: "meshlet-id", label: "Meshlet ID" },
          { value: "shading-normal", label: "表面法线" },
          { value: "base-color", label: "基础颜色" }
        ]
      },
      { key: "sse", label: "细节误差 (px)", kind: "number", value: 4, min: 0.5, max: 16, step: 0.5 },
      { key: "exposure", label: "曝光", kind: "number", value: 1, min: 0.1, max: 8, step: 0.1 },
      {
        key: "output-scale",
        label: "输出分辨率比例",
        kind: "select",
        value: "1",
        choices: [
          { value: "0.5", label: "50%" },
          { value: "0.75", label: "75%" },
          { value: "1", label: "100%" }
        ]
      }
    ]
  },
  { title: "加载与容量", expanded: true, controls: [] }
];

export const PANEL = {
  title: "Zorah · Virtual Geometry",
  subtitle: "16.27 亿源面 / 默认 1920×1080 · SSE 4 / 双方向光",
  sections
};
