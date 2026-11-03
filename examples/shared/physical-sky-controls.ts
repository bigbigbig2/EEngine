import type { Renderer } from "../../engine/src/index.ts";
import type { FolderApi } from "@tweakpane/core";
import {
  type PhysicalEnvironmentInput,
  type PhysicalLightingDiagnostic
} from "../../engine/src/render/environment/PhysicalEnvironmentState.ts";
import type { ExampleDebugPanel } from "./debug-panel.ts";

export const PHYSICAL_SKY_DEFAULTS = Object.freeze({
  elevation: 60,
  azimuth: (Math.atan2(0.4, 0.3) * 180) / Math.PI,
  sunScale: 1,
  skyScale: 1,
  exposure: 1
});
const SUN_IRRADIANCE = [1.474, 1.8504, 1.91198] as const;
const SUN_LENGTH = Math.hypot(...SUN_IRRADIANCE);

export function sunDirection(azimuth: number, elevation: number): [number, number, number] {
  const radians = Math.PI / 180;
  const horizontal = Math.cos(elevation * radians);
  return [
    horizontal * Math.cos(azimuth * radians),
    Math.sin(elevation * radians),
    horizontal * Math.sin(azimuth * radians)
  ];
}

/** Scene-local animation state, not a copy of the environment settings. */
export class PhysicalSkyControls {
  dynamic = false;
  private time = 0;
  private startTime = 0;
  private startAzimuth = 0;
  private stopped = false;
  readonly environment: () => PhysicalEnvironmentInput;
  readonly renderer: () => Renderer;

  constructor(environment: () => PhysicalEnvironmentInput, renderer: () => Renderer) {
    this.environment = environment;
    this.renderer = renderer;
  }

  get elevation(): number {
    return (Math.asin(Math.max(-1, Math.min(1, this.environment().sunDirectionWorld[1]))) * 180) / Math.PI;
  }

  get azimuth(): number {
    const sun = this.environment().sunDirectionWorld;
    return ((Math.atan2(sun[2], sun[0]) * 180) / Math.PI + 360) % 360;
  }

  get sunScale(): number {
    return Math.hypot(...this.environment().sunIrradiance) / SUN_LENGTH;
  }

  setDirection(azimuth: number, elevation: number): void {
    if (this.stopped) return;
    if (!Number.isFinite(azimuth) || !Number.isFinite(elevation) || elevation < -90 || elevation > 90) {
      throw new RangeError("Sun angles must be finite, elevation in [-90, 90]");
    }
    this.environment().setSun(sunDirection(azimuth, elevation), this.environment().sunIrradiance);
  }

  setSunScale(scale: number): void {
    if (this.stopped) return;
    if (!Number.isFinite(scale) || scale < 0) throw new RangeError("Sun scale must be non-negative");
    const environment = this.environment();
    const previous = this.sunScale;
    if (Math.abs(previous - scale) < 1e-12) return;
    // Preserve authored chromaticity; zero Sun can be restored from the default spectrum.
    const source = previous > 0 ? environment.sunIrradiance : SUN_IRRADIANCE;
    const multiplier = previous > 0 ? scale / previous : scale;
    environment.setSun(environment.sunDirectionWorld, [
      source[0] * multiplier,
      source[1] * multiplier,
      source[2] * multiplier
    ]);
  }

  setDynamic(enabled: boolean): void {
    if (this.stopped || this.dynamic === enabled) return;
    this.dynamic = enabled;
    this.startAzimuth = this.azimuth;
    this.startTime = this.time;
  }

  animate(time: number): void {
    this.time = time;
    if (this.stopped || !this.dynamic) return;
    this.setDirection(this.startAzimuth + ((time - this.startTime) * 0.2 * 180) / Math.PI, this.elevation);
  }

  restore(): void {
    if (this.stopped) return;
    this.setDynamic(false);
    const environment = this.environment();
    environment.setSun(
      sunDirection(PHYSICAL_SKY_DEFAULTS.azimuth, PHYSICAL_SKY_DEFAULTS.elevation),
      SUN_IRRADIANCE
    );
    environment.setSkyLuminanceScale(PHYSICAL_SKY_DEFAULTS.skyScale);
    environment.setLightingDiagnostic("all", true);
    if (this.renderer().fixedExposure !== PHYSICAL_SKY_DEFAULTS.exposure) {
      this.renderer().setFixedExposure(PHYSICAL_SKY_DEFAULTS.exposure);
    }
  }

  dispose(): void {
    this.stopped = true;
  }
}

/** Shared sky/exposure section; all values read their actual domain owners.
 * No timer, per-frame DOM access, or automatic GPU diagnostics. */
export function addPhysicalSkyControls(
  panel: ExampleDebugPanel,
  options: {
    display: FolderApi;
    environment: () => PhysicalEnvironmentInput;
    renderer: () => Renderer;
    clearGiDebug: () => void;
  }
): PhysicalSkyControls {
  const sky = new PhysicalSkyControls(options.environment, options.renderer);
  const environment = options.environment;
  const lightingOptions: Record<string, PhysicalLightingDiagnostic> = {
    "Final / all lighting": "all",
    "Sky background only": "background-only",
    "Diffuse: GI / sky IBL": "diffuse-only",
    "Sky specular IBL": "specular-only",
    "Direct sun only": "direct-only",
    "Aerial only": "aerial-only"
  };
  panel.bind(options.display, {
    label: "Lighting view",
    read: () => environment().lightingDiagnostic,
    write: (value) => {
      environment().setLightingDiagnostic(value, environment().aerialPerspectiveEnabled);
      options.clearGiDebug();
    },
    options: { options: lightingOptions }
  });
  const folder = panel.folder("Sun / sky", false);
  panel.bind(folder, {
    label: "Elevation (deg)",
    read: () => sky.elevation,
    write: (value) => sky.setDirection(sky.azimuth, value),
    disabled: () => sky.dynamic,
    options: { min: -90, max: 90, format: (value: number) => value.toFixed(1) }
  });
  panel.bind(folder, {
    label: "Azimuth (deg)",
    read: () => sky.azimuth,
    write: (value) => sky.setDirection(value, sky.elevation),
    disabled: () => sky.dynamic,
    options: { min: 0, max: 360, format: (value: number) => value.toFixed(1) }
  });
  panel.bind(folder, {
    label: "Sun irradiance",
    read: () => sky.sunScale,
    write: (value) => sky.setSunScale(value),
    options: { min: 0, step: 0.1 }
  });
  panel.bind(folder, {
    label: "Sky luminance",
    read: () => environment().skyLuminanceScale,
    write: (value) => environment().setSkyLuminanceScale(value),
    options: { min: 0, step: 0.1 }
  });
  panel.bind(folder, {
    label: "Aerial perspective",
    read: () => environment().aerialPerspectiveEnabled,
    write: (value) => environment().setLightingDiagnostic(environment().lightingDiagnostic, value)
  });
  panel.bind(folder, {
    label: "Dynamic sun",
    read: () => sky.dynamic,
    write: (value) => sky.setDynamic(value)
  });
  panel.note(
    folder,
    "Physical sky and IBL brightness. GI responds over subsequent frames; transport scales are separate."
  );
  panel.action(folder, "Restore sun / sky / exposure", () => {
    sky.restore();
    options.clearGiDebug();
    panel.invalidate();
  });
  const exposure = panel.folder("Exposure", false);
  panel.bind(exposure, {
    label: "Fixed exposure",
    read: () => options.renderer().fixedExposure,
    write: (value) => options.renderer().setFixedExposure(value),
    options: { min: 0.000001, max: 64 }
  });
  panel.note(exposure, "Fixed scene exposure. Changes display, not cached light energy.");
  const output = document.createElement("pre");
  output.className = "example-panel-output";
  output.textContent = "GPU exposure not requested";
  panel.content(exposure, output);
  panel.action(exposure, "Read GPU exposure", async () => {
    if (!panel.active || !exposure.expanded) return;
    const source = environment();
    output.textContent = "Waiting for GPU exposure readback…";
    const value = await options.renderer().readExposureDiagnostics();
    if (panel.active && exposure.expanded && source === environment())
      output.textContent = JSON.stringify(value, null, 2);
  });
  panel.onDispose(() => sky.dispose());
  return sky;
}
