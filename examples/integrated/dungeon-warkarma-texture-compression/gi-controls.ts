import type { GlobalIlluminationSettings, Renderer } from "../../../engine/src/index.ts";
import { globalIlluminationSettings } from "../../../engine/src/render/gi/GlobalIlluminationSettings.ts";
import type { ControlDefinition, ExampleControls } from "../../shared/example-controls.ts";

/** `?gi=0` disables GI and `?gi=quality` selects the comparison profile; the
 * default is scheme S GI in the performance profile. */
export function dungeonGiStartup(query: URLSearchParams): GlobalIlluminationSettings {
  const value = query.get("gi");
  if (value === "0") {
    return globalIlluminationSettings({ enabled: false });
  }
  return globalIlluminationSettings({ enabled: true, profile: value === "quality" ? "quality" : "performance" });
}

export function dungeonGiControls(): ControlDefinition[] {
  return [
    { key: "gi", label: "Enabled", kind: "boolean", value: true, disabled: true },
    {
      key: "gi-profile",
      label: "Profile",
      kind: "select",
      value: "performance",
      disabled: true,
      choices: [
        { value: "performance", label: "Performance (half-resolution D)" },
        { value: "quality", label: "Quality (comparison only)" }
      ]
    }
  ];
}

/** UI only: each edit patches the public Renderer GI setting, never GPU work. */
export function connectDungeonGiControls(
  ui: ExampleControls,
  renderer: Renderer,
  changed: () => void,
  restoreDiagnostics: () => void
): void {
  const apply = (patch: Partial<GlobalIlluminationSettings>) => {
    renderer.setGlobalIlluminationSettings(patch);
    restoreDiagnostics();
    const settings = renderer.globalIlluminationSettings;
    const url = new URL(location.href);
    url.searchParams.set("gi", !settings.enabled ? "0" : settings.profile === "quality" ? "quality" : "1");
    history.replaceState(null, "", url);
    changed();
  };
  ui.connect("gi", {
    read: () => renderer.globalIlluminationSettings.enabled,
    write: (value) => apply({ enabled: Boolean(value) })
  });
  ui.disable("gi", false);
  ui.connect("gi-profile", {
    read: () => renderer.globalIlluminationSettings.profile,
    write: (value) => apply({ profile: value as GlobalIlluminationSettings["profile"] })
  });
  ui.disable("gi-profile", false);
  ui.status("gi-state", "gi", () => {
    const settings = renderer.globalIlluminationSettings;
    const evidence = renderer.globalIlluminationEvidence();
    return settings.enabled
      ? `${settings.profile} / ${evidence?.worldReady ? "live" : "preparing world"}`
      : "Disabled";
  });
}
