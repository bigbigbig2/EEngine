import type { Renderer, SurfelGiSettings } from "../../engine/src/index.ts";
import { SURFEL_GI_DEBUG_VIEWS } from "../../engine/src/index.ts";
import type { FolderApi } from "@tweakpane/core";
import type { ExampleDebugPanel } from "./debug-panel.ts";

/** The same fields can be composed in module or integrated examples. Each
 * edit sends only its changed field to the existing GI owner. */
export function addSurfelGiControls(
  panel: ExampleDebugPanel,
  renderer: () => Renderer,
  display: FolderApi,
  clearLightingDebug: () => void
): void {
  const folder = panel.folder("Surfel GI");
  const bind = <K extends keyof SurfelGiSettings>(
    parent: FolderApi,
    key: K,
    label: string,
    options?: Parameters<ExampleDebugPanel["bind"]>[1]["options"]
  ) =>
    panel.bind(parent, {
      label,
      read: () => renderer().surfelGiSettings[key],
      write: (value) => renderer().setSurfelGiSettings({ [key]: value }),
      options
    });
  bind(folder, "enabled", "Enabled");
  bind(folder, "multiBounce", "Multi-bounce");
  bind(folder, "guiding", "Guiding");
  bind(folder, "radialDepth", "Radial visibility");
  bind(folder, "baseSamples", "Base samples", { min: 1, max: 32, step: 1 });
  bind(folder, "guidingStrength", "Guiding probability", { min: 0, max: 0.9, step: 0.05 });
  const advanced = panel.folder("Transport / advanced", false, folder);
  for (const [key, label] of [
    ["environmentScale", "GI environment"],
    ["directScale", "GI direct"],
    ["indirectScale", "GI indirect"],
    ["albedoBoost", "Donor albedo boost"]
  ] as const) {
    bind(advanced, key, label, { min: 0, step: 0.1 });
  }
  panel.note(
    advanced,
    "GI transport multipliers. Guiding / radial switches intentionally change the diagnostic workload."
  );
  panel.bind(display, {
    label: "GI view",
    read: () => renderer().surfelGiSettings.debug,
    write: (value) => {
      renderer().setSurfelGiSettings({ debug: value });
      if (value !== "off") clearLightingDebug();
    },
    options: {
      options: Object.fromEntries(
        SURFEL_GI_DEBUG_VIEWS.map((view) => [
          view === "off" ? "Final shaded" : view.replaceAll("-", " "),
          view
        ])
      )
    }
  });
}
