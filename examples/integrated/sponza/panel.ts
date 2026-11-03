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
      title: "Surfel GI",
      expanded: false,
      controls: [
        { key: "gi", label: "Surfel GI", kind: "boolean", value: true },
        { key: "gi-multi-bounce", label: "Multi-bounce", kind: "boolean", value: true },
        {
          key: "gi-debug",
          label: "GI view",
          kind: "select",
          choices: [
            { value: "off", label: "Final shaded" },
            { value: "irradiance", label: "Irradiance" },
            { value: "availability", label: "Coverage / availability" },
            { value: "variance", label: "MSME variance" },
            { value: "inconsistency", label: "MSME inconsistency" },
            { value: "radial-depth", label: "Radial depth" },
            { value: "resolve-count", label: "Resolve surfel count" }
          ],
          value: "off"
        },
        { key: "gi-compare-direct", label: "仅直射光", kind: "action" },
        { key: "gi-compare-final", label: "完整光照", kind: "action" },
        { key: "gi-compare-indirect", label: "间接光视图", kind: "action" },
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
        control("ao-quality"),
        control("ao-radius"),
        control("ao-world-scale"),
        control("ao-strength"),
        control("ao-power"),
        control("ao-denoise"),
        control("ao-radius-multiplier"),
        control("ao-falloff"),
        control("ao-distribution"),
        control("ao-thin-occluder"),
        control("ao-mip-offset"),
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
        control("ssr-quality"),
        control("ssr-roughness"),
        control("ssr-strength"),
        control("ssr-variance"),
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
      controls: [control("hzb"), control("cone"), control("sse")]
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
