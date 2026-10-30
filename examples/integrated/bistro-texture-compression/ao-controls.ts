import type { Renderer, RenderDebugViewName } from "../../../OEngine/src/index.ts";
import type { AmbientOcclusionSettings } from "../../../OEngine/src/render/ao/AmbientOcclusionSettings.ts";
import { AO_DEMO_PRESET } from "../../shared/ao-preset.ts";

const controls = [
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

export function setupAoControls(
  getRenderer: () => Renderer | undefined,
  onChange: () => void,
  onDebugViewChange: (view: RenderDebugViewName) => void
) {
  const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const input = (id: string) => element<HTMLInputElement | HTMLSelectElement>(id);
  const enabled = element<HTMLInputElement>("xegtao");
  function refresh(): void {
    const renderer = getRenderer();
    if (!renderer) return;
    const ao = renderer.ambientOcclusionSettings;
    element("ao-state").textContent = ao.enabled && ao.strength > 0
      ? `XeGTAO directional ${ao.quality} · ${ao.radiusMeters} m · strength ${ao.strength}. Authored material AO retained.`
      : "Screen XeGTAO off · visibility 1. Authored material AO retained.";
    element("ao-runtime").textContent =
      `World radius ${(ao.radiusMeters / ao.metersPerWorldUnit).toPrecision(4)} · ` +
      `power ${ao.finalValuePower} · denoise ${ao.denoisePasses} · ` +
      (renderer.fsr3_enabled ? "FSR3 temporal reconstruction on." : "FSR3 off: spatial AO only.");
    element<HTMLButtonElement>("ao-view-temporal").disabled = !renderer.fsr3_enabled;
  }
  function apply(): void {
    const renderer = getRenderer();
    if (!renderer) return;
    for (const [id] of controls) {
      if (!input(id).reportValidity()) return;
    }
    const patch = Object.fromEntries(controls.map(([id, key]) =>
      [key, key === "quality" ? input(id).value : Number(input(id).value)]
    )) as Partial<AmbientOcclusionSettings>;
    renderer.setAmbientOcclusionSettings(patch);
    refresh();
  }
  function restoreInputs(): void {
    for (const [id, key] of controls) input(id).value = String(AO_DEMO_PRESET[key]);
  }
  restoreInputs();
  for (const [id] of controls) {
    input(id).addEventListener("change", () => { apply(); onChange(); });
  }
  for (const [id, view] of [
    ["ao-view-final", "none"],
    ["ao-view-spatial", "ambient-occlusion"],
    ["ao-view-temporal", "ambient-occlusion-temporal"]
  ] as const) {
    element(id).addEventListener("click", () => {
      const renderer = getRenderer();
      if (!renderer || (view === "ambient-occlusion-temporal" && !renderer.fsr3_enabled)) return;
      renderer.render_debug_view = view;
      onDebugViewChange(view);
      onChange();
    });
  }
  element("ao-reset").addEventListener("click", () => {
    restoreInputs();
    enabled.checked = true;
    element("xegtao-parameters").hidden = false;
    getRenderer()?.setAmbientOcclusionSettings(AO_DEMO_PRESET);
    refresh();
    onChange();
  });
  return { apply, refresh };
}
