import { control } from "../../shared/example-control-definitions.ts";
import type { ControlSection } from "../../shared/example-controls.ts";
import { GI_LAB_VIEWS, type GiLabViewId } from "./scene.ts";

const VIEW_CHOICES = (Object.keys(GI_LAB_VIEWS) as GiLabViewId[]).map((id) => ({
  value: id,
  label: GI_LAB_VIEWS[id].label
}));

export const PANEL: { title: string; sections: ControlSection[] } = {
  title: "GI Lab · Cornell & 动态全局光照",
  sections: [
    {
      title: "机位与压测",
      expanded: true,
      controls: [
        {
          key: "camera-preset",
          label: "验证机位",
          kind: "select",
          choices: VIEW_CHOICES,
          value: "cornell"
        },
        {
          key: "motion-mode",
          label: "自动相机轨迹",
          kind: "select",
          choices: [
            { value: "off", label: "手动控制（WASD + 鼠标）" },
            { value: "pillar-disocclusion", label: "绕柱 Disocclusion 压测" },
            { value: "fast-pan", label: "快速左右扫屏压测" },
            { value: "random-whip", label: "随机来回急甩压测（高速甩镜）" },
            { value: "orbit", label: "主厅环绕展示" }
          ],
          value: "off"
        },
        {
          key: "debug-view",
          label: "GI / 画面视图",
          kind: "select",
          choices: [
            { value: "none", label: "最终着色（Final）" },
            { value: "gi-diffuse", label: "GI · 间接漫反射 D（不含 AO）" },
            { value: "gi-indirect-used", label: "GI · 实际间接光贡献（含 ContactAO）" },
            { value: "ambient-occlusion", label: "AO · 屏幕接触遮蔽（ContactAO）" },
            { value: "gi-sky-ibl-diffuse", label: "对照 · 未遮挡天空 IBL" },
            { value: "gi-sky-visibility", label: "GI · 天空可见度 skyVis" },
            { value: "gi-validity", label: "GI · 探针覆盖有效性" },
            { value: "gi-probe-confidence", label: "GI · 探针时域置信度" },
            { value: "gi-history-reject", label: "GI · 历史拒收 / 反应度热图" },
            { value: "gi-cached-rays", label: "GI · 接触遮蔽衰减热图" },
            { value: "shading-normal", label: "几何 · 世界着色法线" },
            { value: "base-color", label: "材质 · 基础漫反射色" },
            { value: "roughness", label: "材质 · 粗糙度" }
          ],
          value: "none"
        },
        {
          key: "lighting-contribution",
          label: "光照分量隔离",
          kind: "select",
          choices: [
            { value: "all", label: "完整光照（直射 + GI + 镜面）" },
            { value: "diffuse-only", label: "仅间接漫反射（纯 GI 贡献）" },
            { value: "direct-only", label: "仅直射光（无 GI / IBL）" },
            { value: "specular-only", label: "仅环境/粗糙镜面（G4a / SSSR）" },
            { value: "emissive-only", label: "仅自发光" }
          ],
          value: "all"
        },
        { key: "sky-ibl-scale", label: "天空 GI / IBL 能量倍率", kind: "number", value: 1.0, min: 0, max: 4, step: 0.05 },
        { key: "gi-contact-ao", label: "GI 接触遮蔽强度 (ContactAO)", kind: "number", value: 0.75, min: 0, max: 1, step: 0.05 },
        { key: "invalidate-gi-history", label: "清除时域历史（观察收敛）", kind: "action" },
        control("reset-camera", { label: "重置当前机位" })
      ]
    },
    {
      title: "光照与换光测试（G2 #6 / G3b）",
      expanded: true,
      controls: [
        {
          key: "lighting-preset",
          label: "光照预设",
          kind: "select",
          choices: [
            { value: "noon", label: "正午物理太阳（暖溢色）" },
            { value: "sunset", label: "低角度黄昏（强色温变化）" },
            { value: "overcast", label: "高天空散射 / 弱太阳" },
            { value: "local-only", label: "关太阳 · 仅暗室局部光（G3b）" },
            { value: "emissive-only", label: "关太阳 · 仅自发光面板" },
            { value: "authored", label: "经典 Authored 白光 Cornell" }
          ],
          value: "noon"
        },
        { key: "sun-elevation", label: "太阳高度角 (°)", kind: "number", value: 52, min: 4, max: 82, step: 1 },
        { key: "sun-azimuth", label: "太阳方位角 (°)", kind: "number", value: 64, min: -180, max: 180, step: 2 },
        { key: "sun-intensity", label: "太阳强度", kind: "number", value: 2.5, min: 0, max: 5, step: 0.1 },
        { key: "sky-scale", label: "天空亮度倍率", kind: "number", value: 2.4, min: 0, max: 6, step: 0.1 },
        { key: "alcove-light", label: "暗室点光开关（G3b）", kind: "boolean", value: true },
        { key: "alcove-light-orbit", label: "暗室点光巡游", kind: "boolean", value: false },
        {
          key: "alcove-light-color",
          label: "暗室点光颜色",
          kind: "select",
          choices: [
            { value: "warm", label: "暖琥珀" },
            { value: "cyan", label: "青蓝" },
            { value: "magenta", label: "洋红" }
          ],
          value: "warm"
        },
        { key: "alcove-light-intensity", label: "暗室点光强度", kind: "number", value: 18, min: 0, max: 40, step: 1 },
        { key: "emissive-panel", label: "暗室自发光灯牌", kind: "boolean", value: true }
      ]
    },
    {
      title: "动态几何（G3a 局部失效）",
      expanded: true,
      controls: [
        { key: "shutter-open", label: "天窗挡板开度", kind: "number", value: 1.0, min: 0, max: 1, step: 0.02 },
        { key: "shutter-auto", label: "天窗自动往复开合", kind: "boolean", value: false },
        { key: "moving-box", label: "轨道移动彩色反弹盒", kind: "boolean", value: false }
      ]
    },
    {
      title: "画面输出与 LOD",
      expanded: false,
      controls: [
        { key: "lod-sse", label: "LOD SSE 阈值 (px)", kind: "number", value: 0.1, min: 0.1, max: 8, step: 0.1 },
        control("fsr3", { label: "FSR3 时域重建", value: true }),
        control("jitter", { label: "Halton 抖动", value: true }),
        { key: "fixed-exposure", label: "固定曝光值（?exposure=auto 可切自动）", kind: "number", value: 3.2, min: 0.1, max: 32, step: 0.1 },
        control("dispose")
      ]
    }
  ]
};
