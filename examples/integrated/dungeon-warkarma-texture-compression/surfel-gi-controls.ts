import type { Renderer, SurfelGiSettings } from "../../../engine/src/index.ts";
import {
  SURFEL_GI_DEFAULTS,
  SURFEL_GI_PRESETS
} from "../../../engine/src/render/gi/surfel/SurfelGiSettings.ts";
import type { ControlDefinition, ExampleControls } from "../../shared/example-controls.ts";

export const GI_FIELDS = {
  gi: "enabled",
  "gi-capacity": "capacity",
  "gi-cascades": "cascades",
  "gi-samples": "baseSamples",
  "gi-guiding": "guiding",
  "gi-guiding-strength": "guidingStrength",
  "gi-radial-depth": "radialDepth",
  "gi-diagnostics": "diagnostics",
  "gi-multi-bounce": "multiBounce",
  "gi-environment": "environmentScale",
  "gi-direct": "directScale",
  "gi-indirect": "indirectScale",
  "gi-albedo-boost": "albedoBoost",
  "gi-debug": "debug"
} as const satisfies Record<string, keyof SurfelGiSettings>;

export function dungeonGiStartup(query: URLSearchParams): SurfelGiSettings {
  return query.get("gi") === "quality"
    ? SURFEL_GI_PRESETS.quality
    : query.get("gi") === "donor"
      ? SURFEL_GI_PRESETS.donor
      : query.get("gi") === "1"
        ? SURFEL_GI_PRESETS.balanced
        : SURFEL_GI_DEFAULTS;
}

export function dungeonGiControls(): ControlDefinition[] {
  const field = (
    key: keyof typeof GI_FIELDS,
    label: string,
    options: Partial<ControlDefinition> = {}
  ): ControlDefinition => {
    const value = SURFEL_GI_DEFAULTS[GI_FIELDS[key]];
    return {
      key,
      label,
      kind: typeof value === "boolean" ? "boolean" : typeof value === "number" ? "number" : "select",
      value,
      disabled: true,
      ...options
    };
  };
  return [
    field("gi", "Enabled"),
    {
      key: "gi-profile",
      label: "Apply preset",
      kind: "select",
      value: "off",
      disabled: true,
      choices: [
        { value: "off", label: "Off (retain parameters)" },
        { value: "1", label: "Balanced / 32K surfels" },
        { value: "quality", label: "Quality / 64K surfels" },
        { value: "donor", label: "Donor / 256K surfels" },
        { value: "custom", label: "Custom parameters" }
      ]
    },
    field("gi-capacity", "Surfel capacity (reallocates)", { min: 1, max: 262144, step: 1 }),
    field("gi-cascades", "Grid cascades (reallocates)", { min: 1, max: 8, step: 1 }),
    field("gi-samples", "Base samples", { min: 1, max: 32, step: 1 }),
    field("gi-multi-bounce", "Multi-bounce"),
    field("gi-guiding", "Guiding"),
    field("gi-guiding-strength", "Guiding probability", { min: 0, max: 0.9, step: 0.01 }),
    field("gi-radial-depth", "Radial visibility"),
    field("gi-environment", "GI environment", { min: 0, step: 0.1 }),
    field("gi-direct", "GI direct", { min: 0, step: 0.1 }),
    field("gi-indirect", "GI indirect", { min: 0, step: 0.1 }),
    field("gi-albedo-boost", "Albedo boost", { min: 0, step: 0.1 }),
    field("gi-debug", "GI debug view"),
    field("gi-diagnostics", "GPU diagnostic counters"),
    { key: "gi-read", label: "Read counters once", kind: "action", disabled: true },
    { key: "gi-reset", label: "Reset GI (defaults / off)", kind: "action", disabled: true }
  ];
}

function profile(settings: SurfelGiSettings): string {
  if (!settings.enabled) return "off";
  for (const [key, preset] of [
    ["1", SURFEL_GI_PRESETS.balanced],
    ["quality", SURFEL_GI_PRESETS.quality],
    ["donor", SURFEL_GI_PRESETS.donor]
  ] as const) {
    if (
      Object.keys(preset).every(
        (key) => settings[key as keyof SurfelGiSettings] === preset[key as keyof SurfelGiSettings]
      )
    ) {
      return key;
    }
  }
  return "custom";
}

/** UI only: each edit patches one existing Renderer setting, never GPU work. */
export function connectDungeonGiControls(
  ui: ExampleControls,
  renderer: Renderer,
  changed: () => void,
  clearLightingDebug: () => void
): void {
  const apply = (patch: Partial<SurfelGiSettings>) => {
    renderer.setSurfelGiSettings(patch);
    if (renderer.surfelGiSettings.debug !== "off") {
      renderer.render_debug_view = "none";
      ui.set("debug-view", "none");
      clearLightingDebug();
    }
    const url = new URL(location.href);
    // URL persists enablement and a supported startup profile, not all custom edits.
    const settings = renderer.surfelGiSettings;
    const startupProfile = !settings.enabled
      ? "0"
      : settings.capacity === 262144
        ? "donor"
        : settings.capacity === 65536
          ? "quality"
          : "1";
    url.searchParams.set("gi", startupProfile);
    history.replaceState(null, "", url);
    changed();
  };
  for (const [key, setting] of Object.entries(GI_FIELDS)) {
    ui.connect(key, {
      read: () => renderer.surfelGiSettings[setting],
      write: (value) => apply({ [setting]: value })
    });
    ui.disable(key, false);
  }
  ui.connect("gi-profile", {
    read: () => profile(renderer.surfelGiSettings),
    write: (value) => {
      if (value === "off") apply({ enabled: false });
      else if (value === "1") apply(SURFEL_GI_PRESETS.balanced);
      else if (value === "quality") apply(SURFEL_GI_PRESETS.quality);
      else if (value === "donor") apply(SURFEL_GI_PRESETS.donor);
    }
  });
  ui.disable("gi-profile", false);
  ui.onAction("gi-reset", () => apply(SURFEL_GI_DEFAULTS));
  ui.disable("gi-reset", false);
  ui.disable("gi-read", false);
  ui.status("gi-state", "gi", () => {
    const settings = renderer.surfelGiSettings;
    return `${settings.enabled ? "Enabled" : "Disabled"} / ${settings.capacity} surfels / ${settings.cascades} cascades. Debug views do not enable GI. Presets replace parameters; capacity/cascades rebuild resources. Donor is a high-cost profile, not a real-time guarantee. Custom edits are not saved in the URL.`;
  });
  let counterMessage = "Counters are opt-in; manual reads need an unpaused GI frame. No per-frame readback.";
  ui.status("gi-counter-result", "gi-read", () => counterMessage);
  // Keep the manual result across ordinary panel refreshes.
  ui.onAction("gi-read", async () => {
    if (!renderer.surfelGiSettings.enabled || !renderer.surfelGiSettings.diagnostics) {
      counterMessage = "Enable GI and GPU diagnostic counters before reading.";
      return;
    }
    ui.disable("gi-read", true);
    try {
      const result = (await renderer.readSurfelGiDiagnostics()) as { diagnostics?: unknown } | null;
      counterMessage = JSON.stringify(result?.diagnostics ?? null);
    } finally {
      if (!ui.panel.disposed) ui.disable("gi-read", false);
    }
  });
}
