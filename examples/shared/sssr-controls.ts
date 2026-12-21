import type { Renderer, RenderDebugViewName } from "../../engine/src/index.ts";
import { SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS } from "../../engine/src/render/reflections/ScreenSpaceReflectionsSettings.ts";
import type { ExampleControls } from "./example-controls.ts";
export function setupSssrControls(
  ui: ExampleControls,
  getRenderer: () => Renderer | undefined,
  onChange: () => void,
  preset = SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS
) {
  const fields = [
    ["ssr-roughness", "maxRoughness"],
    ["ssr-thickness", "thicknessMeters"],
    ["ssr-world-scale", "metersPerWorldUnit"],
    ["ssr-stability", "temporalStability"],
    ["ssr-strength", "strength"],
    ["ssr-resolution", "reflectionResolution"]
  ] as const;
  for (const [key, property] of fields) {
    ui.set(key, preset[property]);
    ui.connect(key, {
      read: () => getRenderer()?.screenSpaceReflectionsSettings[property] ?? ui.draft(key),
      write: (value) => {
        getRenderer()?.setScreenSpaceReflectionsSettings({
          [property]: property === "reflectionResolution" ? value : Number(value)
        });
        onChange();
      }
    });
  }
  ui.connect("ssr-lobe", {
    read: () => String(getRenderer()?.screenSpaceReflectionDebugLobe ?? ui.draft("ssr-lobe")),
    write: (value) => {
      const r = getRenderer();
      if (r) r.screenSpaceReflectionDebugLobe = Number(value) as 0 | 1;
      onChange();
    }
  });
  function selectView(value: string): void {
    const r = getRenderer();
    if (!r || value === "other") return;
    r.render_debug_view = value as RenderDebugViewName;
    ui.set("debug-view", value);
    onChange();
  }
  ui.connect("ssr-debug-view", {
    read: () => {
      const view = getRenderer()?.render_debug_view ?? "none";
      return view.startsWith("screen-space-reflection-") || view === "none" ? view : "other";
    },
    write: (value) => selectView(String(value))
  });
  for (const key of ui.keys()) if (key.startsWith("view-")) ui.onAction(key, () => selectView(key.slice(5)));
  function apply(): void {
    const renderer = getRenderer();
    renderer?.setScreenSpaceReflectionsSettings({
      ...preset,
      enabled: renderer.screenSpaceReflectionsSettings.enabled
    });
  }
  function refresh(): void {
    ui.panel.invalidate();
  }
  ui.status("ssr-runtime", "ssr-strength", () => {
    const s = getRenderer()?.screenSpaceReflectionsSettings;
    return s
      ? `${s.enabled && s.strength > 0 ? "SSSR on" : "SSSR off"} · ${s.reflectionResolution} · roughness < ${Math.min(s.maxRoughness, s.roughnessFadeEnd).toFixed(2)}`
      : "Waiting for Renderer";
  });
  ui.status("ssr-world-thickness", "ssr-thickness", () => {
    const s = getRenderer()?.screenSpaceReflectionsSettings;
    return s ? `${(s.thicknessMeters / s.metersPerWorldUnit).toPrecision(4)} world units` : "--";
  });
  ui.status("ssr-color-temporal", "ssr-strength", () =>
    getRenderer()?.fsr3_enabled
      ? "Native TSR v2 on · separate reflection history"
      : "TSR off · reflection history still active when enabled"
  );
  ui.onAction("ssr-reset", () => {
    ui.set("ssr", true);
    getRenderer()?.setScreenSpaceReflectionsSettings(preset);
    ui.set("ssr-lobe", "0");
    onChange();
    refresh();
  });
  return { apply, refresh };
}
