import { diagnosticChoices } from "../../shared/example-control-choices.ts";
import { control } from "../../shared/example-control-definitions.ts";

export const PANEL = {
  title: "Sponza Integrated",
  sections: diagnosticChoices([
    {
      title: "Scene",
      expanded: false,
      controls: [control("frame-scene"), control("reload"), control("release"), control("export")]
    },
    {
      title: "Display",
      expanded: true,
      controls: [
        control("debug-view", {
          choices: [
            { value: "none", label: "Final shaded" },
            { value: "visibility-key", label: "Triangle / visibility key" },
            { value: "meshlet-id", label: "Meshlet ID" },
            { value: "material-id", label: "Material ID" },
            { value: "depth", label: "Reverse-Z depth" },
            { value: "ambient-occlusion", label: "XeGTAO · 单帧空间降噪（无时域）" },
            { value: "ambient-occlusion-temporal", label: "XeGTAO · 经 FSR3 时域重建" },
            { value: "velocity", label: "Temporal motion (UV)" },
            { value: "history-validity", label: "Temporal validity / hard replacement" },
            { value: "reactive", label: "Soft reactive" },
            { value: "linear-hdr", label: "Pre-exposed HDR" },
            {
              value: "BaseColor / Normal / ORM: NOT WIRED",
              label: "BaseColor / Normal / ORM: NOT WIRED",
              disabled: true
            }
          ]
        })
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
        { key: "gi-compare-final", label: "完整光照", kind: "action" },
        { key: "display-exposure", label: "显示曝光", kind: "number", value: 1, min: -2, max: 3, step: 0.25 },
        { key: "restore-bistro", label: "Restore Bistro (GI off)", kind: "action" },
        { key: "restore-integrated", label: "Restore Integrated", kind: "action" }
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
        control("sun-day"),
        control("sun-time"),
        control("sun-latitude"),
        control("sun-longitude"),
        control("sun"),
        control("sky"),
        control("lighting-contribution"),
        control("aerial-perspective")
      ]
    },
    {
      title: "Exposure",
      expanded: false,
      controls: [
        control("exposure-mode"),
        control("fixed-exposure"),
        control("apply-exposure"),
        control("exposure-low"),
        control("exposure-high"),
        control("exposure-headroom"),
        { key: "exposure-highlight-band", label: "高光保护平滑带宽（百分位 ±）", kind: "number", value: 0.03, min: 0, max: 0.25, step: 0.005 },
        { key: "exposure-center", label: "中心加权测光（0 = 均匀）", kind: "number", value: 0.5, min: 0, max: 1, step: 0.05 },
        { key: "exposure-min-adapted", label: "最暗适应下限（log2 亮度）", kind: "number", value: -11, min: -12, max: 16, step: 0.25 },
        { key: "exposure-max-adapted", label: "最亮适应上限（log2 亮度）", kind: "number", value: 16, min: -12, max: 16, step: 0.25 },
        { key: "exposure-key", label: "测光中灰（key）", kind: "number", value: 0.22, min: 0.01, max: 1, step: 0.005 },
        { key: "exposure-speed-up", label: "变亮适应速度（/s）", kind: "number", value: 3, min: 0, max: 64, step: 0.25 },
        { key: "exposure-speed-down", label: "变暗适应速度（/s）", kind: "number", value: 2, min: 0, max: 64, step: 0.25 },
        { key: "exposure-curve-dark-log", label: "补偿曲线 · 暗点亮度（log2）", kind: "number", value: -9.5, min: -12, max: 16, step: 0.25 },
        { key: "exposure-curve-dark-ev", label: "补偿曲线 · 暗点补偿（EV）", kind: "number", value: -0.25, min: -4, max: 4, step: 0.05 },
        { key: "exposure-curve-bright-log", label: "补偿曲线 · 亮点亮度（log2）", kind: "number", value: -5, min: -12, max: 16, step: 0.25 },
        { key: "exposure-curve-bright-ev", label: "补偿曲线 · 亮点补偿（EV）", kind: "number", value: 0, min: -4, max: 4, step: 0.05 },
        control("read-exposure"),
        control("reset-exposure")
      ]
    },
    {
      title: "Camera / controls",
      expanded: false,
      controls: [
        {
          key: "viewpoint",
          label: "Viewpoint",
          kind: "select",
          choices: [
            { value: "atrium", label: "Atrium / reference camera" },
            { value: "arcade", label: "Side arcade" },
            { value: "upper", label: "Upper gallery" },
            { value: "overview", label: "Complete scene" }
          ],
          value: "atrium"
        },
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
