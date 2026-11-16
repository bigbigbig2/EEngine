import type { Renderer } from "../../engine/src/index.ts";
import type { ExampleControls, ControlValue } from "./example-controls.ts";
const metricHosts = new WeakSet<ExampleControls>();

/** Install only after the example applied its initial preset. Observation must
 * not replace authored startup values with a Renderer's intermediate defaults. */
export function observeRendererControls(ui: ExampleControls, renderer: () => Renderer | undefined): void {
  if (!metricHosts.has(ui)) {
    metricHosts.add(ui);
    let previous: Renderer | undefined;
    let at = 0;
    let submitted = 0;
    ui.metric("quick-fps", "Submitted FPS", () => {
      const r = renderer();
      if (!r) return "--";
      const now = performance.now(),
        count = r.frame_count;
      if (previous !== r) {
        previous = r;
        at = now;
        submitted = count;
        return "--";
      }
      const fps = ((count - submitted) * 1000) / (now - at);
      at = now;
      submitted = count;
      return Number.isFinite(fps) ? fps.toFixed(1) : "--";
    });
  }
  for (const [key, property] of [
    ["vsm-filter", "filterMode"],
    ["vsm-debug-view", "debugView"],
    ["vsm-depth-bias", "depthBiasTexels"],
    ["vsm-angular-bias", "angularBiasTexels"],
    ["vsm-coverage", "clipExtentScale"]
  ] as const) {
    if (ui.has(key)) ui.observe(key, () => renderer()?.vsmSettings[property] ?? ui.draft(key));
  }
  const fields: Record<string, (r: Renderer) => ControlValue> = {
    vsm: (r) => r.shadowVisibilityEnabled,
    xegtao: (r) => r.ambientOcclusionSettings.enabled,
    ssr: (r) => r.screenSpaceReflectionsSettings.enabled,
    gi: (r) => r.surfelGiSettings.enabled,
    "gi-multi-bounce": (r) => r.surfelGiSettings.multiBounce,
    "gi-debug": (r) => r.surfelGiSettings.debug,
    fsr3: (r) => r.fsr3_enabled,
    temporal: (r) => r.fsr3_enabled,
    jitter: (r) => r.temporal_jitter_enabled,
    bloom: (r) => r.bloom_enabled,
    hzb: (r) => r.packed_visibility_hzb_enabled,
    sse: (r) => r.packed_visibility_sse_threshold,
    "render-scale": (r) => r.internal_resolution_scale,
    "debug-view": (r) => r.render_debug_view,
    "vt-view": (r) => r.render_debug_view,
    exposure: (r) => r.fixedExposure
  };
  const reflection = ui.has("ssr-resolution");
  const shortSettings = reflection
    ? ({
        enabled: "enabled",
        "ssr-resolution": "reflectionResolution",
        roughness: "maxRoughness",
        strength: "strength",
        thickness: "thicknessMeters",
        stability: "temporalStability"
      } as const)
    : ({
        enabled: "enabled",
        "ao-mode": "mode",
        radius: "radiusMeters",
        scale: "metersPerWorldUnit",
        strength: "strength",
        power: "finalValuePower"
      } as const);
  for (const [key, property] of Object.entries(shortSettings)) {
    if (!ui.has(key)) continue;
    ui.observe(key, () => {
      const r = renderer();
      const settings = reflection ? r?.screenSpaceReflectionsSettings : r?.ambientOcclusionSettings;
      return settings ? (settings as unknown as Record<string, ControlValue>)[property]! : ui.draft(key);
    });
  }
  for (const [key, read] of Object.entries(fields)) {
    if (ui.has(key))
      ui.observe(key, () => {
        const r = renderer();
        return r ? read(r) : ui.draft(key);
      });
  }
}
