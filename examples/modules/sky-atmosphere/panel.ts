import { diagnosticChoices } from "../../shared/example-control-choices.ts";
import { control } from "../../shared/example-control-definitions.ts";

export const PANEL = {
  title: "Mesa Commons",
  sections: diagnosticChoices([
    {
      title: "Scene",
      expanded: false,
      controls: [
        control("frame-scene", { label: "Frame scene" }),
        { key: "fullscreen", label: "Fullscreen", kind: "action" },
        control("export", { label: "Export screenshot" })
      ]
    },
    { title: "Display", expanded: true, controls: [control("debug-view", { choices: [] })] },
    {
      title: "VSM",
      expanded: false,
      controls: [
        control("vsm"),
        control("vsm-debug-view"),
        control("vsm-filter"),
        control("vsm-radius", { disabled: false }),
        control("vsm-depth-bias", { value: 1 }),
        control("vsm-angular-bias", { label: "Angular bias (texels)", value: 1 }),
        control("vsm-coverage", { value: 1 }),
        control("vsm-rebuild"),
        control("vsm-reset")
      ]
    },
    {
      title: "FSR3",
      expanded: false,
      controls: [
        control("fsr3"),
        control("render-scale", { value: 0.7, step: 0.05 }),
        control("jitter", { label: "Camera jitter" })
      ]
    },
    {
      title: "Sun / sky",
      expanded: false,
      controls: [
        { key: "sun-azimuth", label: "Azimuth (°)", kind: "number", value: 125, min: 0, max: 360, step: 1 },
        { key: "sun-elevation", label: "Elevation (°)", kind: "number", value: 42, min: 5, max: 85, step: 1 },
        control("sun", { value: 1.6, max: 3 }),
        control("sky", { value: 1.8 }),
        control("lighting-contribution", {
          choices: [
            { value: "all", label: "All lighting" },
            { value: "background-only", label: "Sky background only" },
            { value: "diffuse-only", label: "Sky diffuse IBL only" },
            { value: "specular-only", label: "Sky specular IBL only" },
            { value: "direct-only", label: "Direct lighting only" },
            { value: "aerial-only", label: "Aerial scattering only" }
          ]
        }),
        control("aerial-perspective")
      ]
    },
    {
      title: "Exposure",
      expanded: false,
      controls: [control("exposure-mode"), control("fixed-exposure", { value: 3.2 })]
    }
  ])
};
