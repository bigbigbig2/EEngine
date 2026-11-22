import type { Renderer } from "../../engine/src/index.ts";
import type { ControlDefinition, ExampleControls } from "./example-controls.ts";
import { control } from "./example-control-definitions.ts";

type Curve = readonly (readonly [number, number])[];

export interface DemoExposureSettings {
  readonly lowPercentile: number;
  readonly highPercentile: number;
  readonly highlightHeadroom: number;
  readonly highlightBand: number;
  readonly meteringCenterWeight: number;
  readonly keyValue: number;
  readonly minAdaptedLogLuminance: number;
  readonly maxAdaptedLogLuminance: number;
  readonly compensationCurve: Curve;
  readonly speedUp: number;
  readonly speedDown: number;
}

export interface DemoExposurePreset {
  readonly mode: "auto" | "fixed";
  readonly fixedExposure: number;
  readonly settings: DemoExposureSettings;
}

/**
 * Interactive eye adaptation shared by the integrated demos. Values are the Sponza
 * tuning (examples/integrated/sponza/preset.ts SPONZA_EXPOSURE, measured on the live
 * meter 2026-11-21/22); other scenes reuse it unmeasured.
 */
export const DEMO_AUTO_EXPOSURE: DemoExposurePreset = Object.freeze({
  mode: "auto",
  fixedExposure: 5,
  settings: Object.freeze({
    lowPercentile: 0.5,
    highPercentile: 0.9,
    highlightHeadroom: 2.5,
    highlightBand: 0.03,
    meteringCenterWeight: 0.5,
    keyValue: 0.215,
    minAdaptedLogLuminance: -11,
    maxAdaptedLogLuminance: 16,
    compensationCurve: Object.freeze([Object.freeze([-9.5, -0.6] as const), Object.freeze([-5, 0] as const)]) as Curve,
    speedUp: 3,
    speedDown: 2
  })
});

export interface DemoExposureConfig {
  readonly autoExposure: boolean;
  readonly fixedExposure: number;
  readonly settings: DemoExposureSettings;
}

/** "log:ev,log:ev" <-> compensation points (URL form of the curve). */
const parseCurve = (text: string | null, fallback: Curve): Curve =>
  text === null
    ? fallback
    : text
        .split(",")
        .filter(Boolean)
        .map((point) => point.split(":").map(Number) as unknown as readonly [number, number]);
const formatCurve = (curve: Curve) => curve.map(([log, ev]) => `${log}:${ev}`).join(",");

/**
 * Interactive default follows the preset (auto); validation captures
 * (?performanceCapture, ?fixedExposure) keep the fixed exposure their evidence was
 * recorded with; ?exposure=auto|fixed overrides both. Metering fields come from the
 * same URL keys as Sponza (exposureLow, exposureHigh, ...).
 */
export function demoExposureFromQuery(query: URLSearchParams, preset: DemoExposurePreset = DEMO_AUTO_EXPOSURE): DemoExposureConfig {
  const requested = Number(query.get("fixedExposure") ?? preset.fixedExposure);
  const fixedExposure = Number.isFinite(requested) && requested > 0 && requested <= 64 ? requested : preset.fixedExposure;
  const mode =
    query.get("exposure") ??
    (query.has("performanceCapture") || query.has("fixedExposure") ? "fixed" : preset.mode);
  const number = (key: string, fallback: number) => Number(query.get(key) ?? fallback);
  const p = preset.settings;
  return Object.freeze({
    autoExposure: mode === "auto",
    fixedExposure,
    settings: Object.freeze({
      lowPercentile: number("exposureLow", p.lowPercentile),
      highPercentile: number("exposureHigh", p.highPercentile),
      highlightHeadroom: number("exposureHeadroom", p.highlightHeadroom),
      highlightBand: number("exposureHighlightBand", p.highlightBand),
      meteringCenterWeight: number("exposureCenter", p.meteringCenterWeight),
      keyValue: number("exposureKey", p.keyValue),
      minAdaptedLogLuminance: number("exposureMinAdapted", p.minAdaptedLogLuminance),
      maxAdaptedLogLuminance: number("exposureMaxAdapted", p.maxAdaptedLogLuminance),
      compensationCurve: parseCurve(query.get("exposureCurve"), p.compensationCurve),
      speedUp: number("exposureSpeedUp", p.speedUp),
      speedDown: number("exposureSpeedDown", p.speedDown)
    })
  });
}

/** Panel controls of the Exposure section (same set and labels as Sponza). */
export function exposurePanelControls(): ControlDefinition[] {
  return [
    control("exposure-mode"),
    control("fixed-exposure"),
    control("apply-exposure"),
    control("exposure-low"),
    control("exposure-high"),
    control("exposure-headroom"),
    { key: "exposure-highlight-band", label: "高光保护平滑带宽（百分位 ±）", kind: "number", value: 0.03, min: 0, max: 0.25, step: 0.005 },
    { key: "exposure-center", label: "中心加权测光（0 = 均匀）", kind: "number", value: 0.5, min: 0, max: 1, step: 0.05 },
    { key: "exposure-min-adapted", label: "最暗适应下限（log2 亮度）", kind: "number", value: -11, min: -12, max: 16, step: 0.25 },
    { key: "exposure-max-adapted", label: "最亮适应上限（log2 亮度）", kind: "number", value: 16, min: -12, max: 16, step: 0.25 },
    { key: "exposure-key", label: "测光中灰（key）", kind: "number", value: 0.215, min: 0.01, max: 1, step: 0.005 },
    { key: "exposure-speed-up", label: "变亮适应速度（/s）", kind: "number", value: 3, min: 0, max: 64, step: 0.25 },
    { key: "exposure-speed-down", label: "变暗适应速度（/s）", kind: "number", value: 2, min: 0, max: 64, step: 0.25 },
    { key: "exposure-curve-dark-log", label: "补偿曲线 · 暗点亮度（log2）", kind: "number", value: -9.5, min: -12, max: 16, step: 0.25 },
    { key: "exposure-curve-dark-ev", label: "补偿曲线 · 暗点补偿（EV）", kind: "number", value: -0.6, min: -4, max: 4, step: 0.05 },
    { key: "exposure-curve-bright-log", label: "补偿曲线 · 亮点亮度（log2）", kind: "number", value: -5, min: -12, max: 16, step: 0.25 },
    { key: "exposure-curve-bright-ev", label: "补偿曲线 · 亮点补偿（EV）", kind: "number", value: 0, min: -4, max: 4, step: 0.05 },
    control("read-exposure"),
    control("reset-exposure")
  ];
}

/** Metering fields that apply live (Renderer.setExposureSettings, no reload). */
const EXPOSURE_LIVE = [
  "exposure-low",
  "exposure-high",
  "exposure-headroom",
  "exposure-highlight-band",
  "exposure-center",
  "exposure-min-adapted",
  "exposure-max-adapted",
  "exposure-key",
  "exposure-speed-up",
  "exposure-speed-down",
  "exposure-curve-dark-log",
  "exposure-curve-dark-ev",
  "exposure-curve-bright-log",
  "exposure-curve-bright-ev"
] as const;

/**
 * Initial panel values, live metering edits (auto mode only) and the reload action
 * for mode / fixed exposure. read-exposure / reset-exposure stay with the demo.
 */
export function setupExposureControls(
  ui: ExampleControls,
  options: {
    readonly config: DemoExposureConfig;
    readonly renderer: () => Renderer | undefined;
    readonly release: () => Promise<void>;
    readonly onError: (error: unknown) => void;
  }
): void {
  const { config } = options;
  const s = config.settings;
  const [curveDark, curveBright] = [s.compensationCurve[0] ?? [-9.5, 0], s.compensationCurve.at(-1) ?? [-5, 0]];
  ui.set("exposure-mode", config.autoExposure ? "auto" : "fixed");
  ui.set("fixed-exposure", String(config.fixedExposure));
  for (const [id, value] of [
    ["exposure-low", s.lowPercentile * 100],
    ["exposure-high", s.highPercentile * 100],
    ["exposure-headroom", s.highlightHeadroom],
    ["exposure-highlight-band", s.highlightBand],
    ["exposure-center", s.meteringCenterWeight],
    ["exposure-min-adapted", s.minAdaptedLogLuminance],
    ["exposure-max-adapted", s.maxAdaptedLogLuminance],
    ["exposure-key", s.keyValue],
    ["exposure-speed-up", s.speedUp],
    ["exposure-speed-down", s.speedDown],
    ["exposure-curve-dark-log", curveDark[0]],
    ["exposure-curve-dark-ev", curveDark[1]],
    ["exposure-curve-bright-log", curveBright[0]],
    ["exposure-curve-bright-ev", curveBright[1]]
  ] as const)
    ui.set(id, String(value));
  const fromUi = (): DemoExposureSettings => ({
    lowPercentile: Number(ui.value("exposure-low")) / 100,
    highPercentile: Number(ui.value("exposure-high")) / 100,
    highlightHeadroom: Number(ui.value("exposure-headroom")),
    highlightBand: Number(ui.value("exposure-highlight-band")),
    meteringCenterWeight: Number(ui.value("exposure-center")),
    minAdaptedLogLuminance: Number(ui.value("exposure-min-adapted")),
    maxAdaptedLogLuminance: Number(ui.value("exposure-max-adapted")),
    keyValue: Number(ui.value("exposure-key")),
    speedUp: Number(ui.value("exposure-speed-up")),
    speedDown: Number(ui.value("exposure-speed-down")),
    compensationCurve: [
      [Number(ui.value("exposure-curve-dark-log")), Number(ui.value("exposure-curve-dark-ev"))],
      [Number(ui.value("exposure-curve-bright-log")), Number(ui.value("exposure-curve-bright-ev"))]
    ]
  });
  const sync = () => {
    // Live metering only exists in auto mode; the mode itself needs a reload.
    ui.disable("fixed-exposure", ui.value("exposure-mode") !== "fixed");
    for (const id of EXPOSURE_LIVE) ui.disable(id, !config.autoExposure);
  };
  ui.onChange("exposure-mode", sync);
  sync();
  for (const id of EXPOSURE_LIVE)
    ui.onChange(id, () => {
      const renderer = options.renderer();
      if (!renderer || !config.autoExposure || !ui.validate(id)) return;
      try {
        renderer.setExposureSettings(fromUi());
        ui.text("error", "");
      } catch (error) {
        // Whole patch rejected (e.g. curve points out of order); the live policy is unchanged.
        ui.text("error", String(error));
      }
    });
  ui.onAction("apply-exposure", () => {
    if (!["fixed-exposure", ...EXPOSURE_LIVE].every((id) => ui.validate(id))) return;
    if (Number(ui.value("exposure-low")) >= Number(ui.value("exposure-high"))) {
      ui.text("error", "Exposure low percentile must be below high percentile");
      return;
    }
    const live = fromUi();
    const url = new URL(location.href);
    for (const [key, value] of [
      ["exposure", ui.value("exposure-mode")],
      ["fixedExposure", ui.value("fixed-exposure")],
      ["exposureLow", live.lowPercentile],
      ["exposureHigh", live.highPercentile],
      ["exposureHeadroom", live.highlightHeadroom],
      ["exposureHighlightBand", live.highlightBand],
      ["exposureCenter", live.meteringCenterWeight],
      ["exposureMinAdapted", live.minAdaptedLogLuminance],
      ["exposureMaxAdapted", live.maxAdaptedLogLuminance],
      ["exposureKey", live.keyValue],
      ["exposureSpeedUp", live.speedUp],
      ["exposureSpeedDown", live.speedDown],
      ["exposureCurve", formatCurve(live.compensationCurve)]
    ] as const)
      url.searchParams.set(key, String(value));
    void options
      .release()
      .then(() => location.assign(url.href))
      .catch(options.onError);
  });
}
