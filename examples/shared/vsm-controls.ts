import { VSM_DEFAULT_SETTINGS } from "../../engine/src/render/vsm/VsmSettings.ts";
import type { VsmSettings } from "../../engine/src/render/vsm/VsmSettings.ts";
import type { Renderer } from "../../engine/src/index.ts";
import type { ExampleControls } from "./example-controls.ts";
export const VSM_DEMO_PRESET = Object.freeze({
  filterMode: "stable-pcf",
  debugView: "none",
  clipExtentScale: 0.25,
  clipTransitionRatio: 0.11,
  filterRadiusTexels: 1.5,
  depthBiasTexels: 8,
  angularBiasTexels: 0.45,
  dirtyPageBudget: 1287
} satisfies Partial<VsmSettings>);

export function setupVsmControls(
  ui: ExampleControls,
  getRenderer: () => Renderer | undefined,
  onChange: () => void
) {
  const fields = [
    ["vsm-radius", "filterRadiusTexels"],
    ["vsm-depth-bias", "depthBiasTexels"],
    ["vsm-angular-bias", "angularBiasTexels"],
    ["vsm-coverage", "clipExtentScale"],
    ["vsm-transition", "clipTransitionRatio"],
    ["vsm-dirty-budget", "dirtyPageBudget"],
    ["vsm-filter", "filterMode"],
    ["vsm-debug-view", "debugView"]
  ] as const;
  const defaults = { ...VSM_DEFAULT_SETTINGS, ...VSM_DEMO_PRESET };
  for (const [key, property] of fields) {
    if (!ui.has(key)) continue;
    ui.set(key, defaults[property]);
    ui.connect(key, {
      read: () => getRenderer()?.vsmSettings[property] ?? ui.draft(key),
      write: (value) => {
        getRenderer()?.setVsmSettings({ [property]: value });
        onChange();
      }
    });
  }
  function sync(): void {
    ui.panel.invalidate();
  }
  ui.watch("vsm-radius", () =>
    ui.disable("vsm-radius", getRenderer()?.vsmSettings.filterMode !== "soft-pcss")
  );
  ui.status("vsm-debug-note", "vsm-debug-view", () => {
    const s = getRenderer()?.vsmSettings;
    if (!s) return "Waiting for Renderer";
    return s.debugView === "none"
      ? `${s.filterMode === "stable-pcf" ? "Castano 9-tap" : s.filterMode}. Debug off: no extra visualization samples.`
      : s.debugView === "visibility"
        ? "White: lit; black: shadow; purple: missing page; cyan: no caster / receiver."
        : s.debugView === "clip-level"
          ? "Clip levels 0–5: red, orange, yellow, green, blue, purple. Invalid pages: bright purple."
          : "Page state: fine green / coarse blue / missing purple / stale red / dirty yellow / outside gray.";
  });
  ui.onAction("vsm-rebuild", () => {
    getRenderer()?.invalidateVsmPages();
    onChange();
  });
  ui.onAction("vsm-reset", () => {
    getRenderer()?.setVsmSettings(defaults);
    onChange();
    sync();
  });
  return { sync };
}
