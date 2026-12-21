import assert from "node:assert/strict";
import test from "node:test";
import "./helpers/engine-source-resolution.mjs";
import { ControlProbe } from "./helpers/control-probe.mjs";

const { setupAoControls } = await import("../shared/ao-controls.ts");
const {
  AMBIENT_OCCLUSION_DEFAULT_SETTINGS,
  resolveAmbientOcclusionSettings
} = await import("../../engine/src/render/ao/AmbientOcclusionSettings.ts");
const { setupVsmControls } = await import("../shared/vsm-controls.ts");
const { VSM_DEFAULT_SETTINGS, resolveVsmSettings } = await import(
  "../../engine/src/render/vsm/VsmSettings.ts"
);
const { resolveExampleRendererConfig } = await import("../shared/example-config.ts");
const { PANEL: bistro } = await import("../integrated/bistro-texture-compression/panel.ts");

test("VSM controls edit only the changed owner field and restore engine VSM_DEFAULT_SETTINGS", () => {
  const ui = new ControlProbe(bistro.sections);
  let changes = 0;
  const calls = [];
  const renderer = {
    vsmSettings: resolveVsmSettings(VSM_DEFAULT_SETTINGS, {}),
    setVsmSettings(patch) {
      calls.push(patch);
      this.vsmSettings = resolveVsmSettings(this.vsmSettings, patch);
    }
  };
  setupVsmControls(
    ui,
    () => renderer,
    () => changes++
  );
  ui.refresh();
  assert.equal(ui.isDisabled("vsm-radius"), true);
  ui.edit("vsm-depth-bias", 2);
  assert.equal(renderer.vsmSettings.depthBiasTexels, 2);
  assert.deepEqual(calls, [{ depthBiasTexels: 2 }]);
  assert.equal(ui.edit("vsm-depth-bias", NaN), false);
  assert.equal(calls.length, 1);
  renderer.setVsmSettings({ filterMode: "point", debugView: "visibility", dirtyPageBudget: 1 });
  ui.run("vsm-reset");
  assert.deepEqual(renderer.vsmSettings, VSM_DEFAULT_SETTINGS);
  assert.equal(changes, 2);
});

test("32-bit VBAO tuning, debug selection and reset restore engine AMBIENT_OCCLUSION_DEFAULT_SETTINGS", () => {
  const ui = new ControlProbe(bistro.sections);
  let calls = 0;
  const renderer = {
    ambientOcclusionSettings: AMBIENT_OCCLUSION_DEFAULT_SETTINGS,
    fsr3_enabled: true,
    render_debug_view: "none",
    setAmbientOcclusionSettings(patch) {
      calls++;
      this.ambientOcclusionSettings = resolveAmbientOcclusionSettings(this.ambientOcclusionSettings, patch);
    },
    invalidateTemporalHistory() {
      assert.fail("Use the effect owner");
    }
  };
  const panel = setupAoControls(
    ui,
    () => renderer,
    () => {},
    (view) => ui.set("debug-view", view)
  );
  panel.apply();
  assert.deepEqual(renderer.ambientOcclusionSettings, AMBIENT_OCCLUSION_DEFAULT_SETTINGS);
  assert.equal(renderer.ambientOcclusionSettings.mode, "fast");
  for (const [key, value] of [
    ["ao-radius", 2],
    ["ao-world-scale", 2],
    ["ao-strength", 0.8],
    ["ao-power", 3],
    ["ao-mode", "directional"]
  ]) {
    ui.edit(key, value);
  }
  assert.deepEqual(renderer.ambientOcclusionSettings, {
    ...AMBIENT_OCCLUSION_DEFAULT_SETTINGS,
    radiusMeters: 2,
    metersPerWorldUnit: 2,
    strength: 0.8,
    finalValuePower: 3,
    mode: "directional"
  });
  const before = calls;
  assert.equal(ui.edit("ao-radius", NaN), false);
  assert.equal(calls, before);
  ui.run("ao-view-spatial");
  assert.equal(renderer.render_debug_view, "ambient-occlusion");
  assert.equal(ui.value("debug-view"), renderer.render_debug_view);
  renderer.fsr3_enabled = false;
  ui.refresh();
  assert.equal(ui.isDisabled("ao-view-temporal"), true);
  ui.run("ao-view-temporal");
  assert.equal(renderer.render_debug_view, "ambient-occlusion");
  assert.match(ui.text("ao-runtime"), /spatial AO only/);
  ui.run("ao-view-final");
  assert.equal(renderer.render_debug_view, "none");
  ui.set("xegtao", false);
  ui.run("ao-reset");
  assert.deepEqual(renderer.ambientOcclusionSettings, AMBIENT_OCCLUSION_DEFAULT_SETTINGS);
  assert.equal(ui.flag("xegtao"), true);
  assert.equal(renderer.fsr3_enabled, false);
});

test("resolveExampleRendererConfig applies standard 0.67x TSR defaults and uniform URL overrides", () => {
  const std = resolveExampleRendererConfig({ preset: "standard" }, new URLSearchParams(""));
  assert.equal(std.preset, "standard");
  assert.equal(std.quality, "balanced");
  assert.equal(std.renderScale, 0.67);
  assert.equal(std.enableVsm, true);
  assert.equal(std.enablePhysicalEnvironment, true);
  assert.equal(std.globalIllumination?.enabled, true);
  assert.equal(std.screenSpaceReflections?.enabled, true);
  assert.equal(std.ambientOcclusion?.enabled, true);

  const custom = resolveExampleRendererConfig(
    { preset: "standard" },
    new URLSearchParams("quality=quality&gi=0&ssr=0&exposure=fixed&fixedExposure=2.5")
  );
  assert.equal(custom.quality, "quality");
  assert.equal(custom.renderScale, 1);
  assert.equal(custom.globalIllumination?.enabled, false);
  assert.equal(custom.screenSpaceReflections?.enabled, false);
  assert.equal(custom.autoExposure, false);
  assert.equal(custom.fixedExposure, 2.5);

  const min = resolveExampleRendererConfig({ preset: "minimal" }, new URLSearchParams(""));
  assert.equal(min.preset, "minimal");
  assert.equal(min.renderScale, 1);
  assert.equal(min.enableVsm, false);
  assert.equal(min.globalIllumination?.enabled, false);
});
