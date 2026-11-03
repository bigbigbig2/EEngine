import { diagnosticChoices } from "../../shared/example-control-choices.ts";
import { control } from "../../shared/example-control-definitions.ts";

export const PANEL = {
  title: "Bistro Exterior",
  sections: diagnosticChoices([
    {
      title: "Scene",
      expanded: false,
      controls: [control("frame-scene"), control("reload"), control("release"), control("export")]
    },
    { title: "Display", expanded: true, controls: [control("debug-view")] },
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
