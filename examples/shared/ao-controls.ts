import type { Renderer, RenderDebugViewName } from "../../engine/src/index.ts";
import type { AmbientOcclusionSettings } from "../../engine/src/render/ao/AmbientOcclusionSettings.ts";
import { AO_DEMO_PRESET } from "./ao-preset.ts";
import type { ExampleControls } from "./example-controls.ts";
export function setupAoControls(
  ui: ExampleControls,
  getRenderer: () => Renderer | undefined,
  onChange: () => void,
  onDebugViewChange: (view: RenderDebugViewName) => void
) {
  const fields = [
    ["ao-quality", "quality"],
    ["ao-radius", "radiusMeters"],
    ["ao-world-scale", "metersPerWorldUnit"],
    ["ao-strength", "strength"],
    ["ao-power", "finalValuePower"],
    ["ao-denoise", "denoisePasses"],
    ["ao-radius-multiplier", "radiusMultiplier"],
    ["ao-falloff", "falloffRange"],
    ["ao-distribution", "sampleDistributionPower"],
    ["ao-thin-occluder", "thinOccluderCompensation"],
    ["ao-mip-offset", "depthMipSamplingOffset"]
  ] as const;
  for (const [key, property] of fields) {
    ui.set(key, AO_DEMO_PRESET[property]);
    ui.connect(key, {
      read: () => getRenderer()?.ambientOcclusionSettings[property] ?? ui.draft(key),
      write: (value) => {
        getRenderer()?.setAmbientOcclusionSettings({
          [property]: property === "quality" ? value : Number(value)
        });
        onChange();
      }
    });
  }
  function apply(): void {
    const renderer = getRenderer();
    renderer?.setAmbientOcclusionSettings({
      ...AO_DEMO_PRESET,
      enabled: renderer.ambientOcclusionSettings.enabled
    });
  }
  function refresh(): void {
    ui.panel.invalidate();
  }
  ui.status("ao-state", "ao-quality", () => {
    const r = getRenderer(),
      ao = r?.ambientOcclusionSettings;
    return ao
      ? `${ao.enabled && ao.strength > 0 ? "XeGTAO on" : "XeGTAO off"} · ${ao.quality} · ${ao.radiusMeters} m · ${ao.denoisePasses} denoise passes. Authored material AO retained.`
      : "Waiting for Renderer";
  });
  ui.status("ao-runtime", "ao-quality", () =>
    getRenderer()?.fsr3_enabled ? "FSR3 temporal reconstruction on" : "FSR3 off: spatial AO only"
  );
  ui.watch("ao-quality", () => ui.disable("ao-view-temporal", !getRenderer()?.fsr3_enabled));
  for (const [key, view] of [
    ["ao-view-final", "none"],
    ["ao-view-spatial", "ambient-occlusion"],
    ["ao-view-temporal", "ambient-occlusion-temporal"]
  ] as const) {
    ui.onAction(key, () => {
      const r = getRenderer();
      if (!r || (view === "ambient-occlusion-temporal" && !r.fsr3_enabled)) return;
      r.render_debug_view = view;
      onDebugViewChange(view);
      onChange();
    });
  }
  ui.onAction("ao-reset", () => {
    ui.set("xegtao", true);
    getRenderer()?.setAmbientOcclusionSettings(AO_DEMO_PRESET);
    onChange();
    refresh();
  });
  return { apply, refresh };
}
