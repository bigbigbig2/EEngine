import assert from "node:assert/strict";
import test from "node:test";
import "./helpers/engine-source-resolution.mjs";
import { ControlProbe } from "./helpers/control-probe.mjs";
const { setupAoControls } = await import("../shared/ao-controls.ts");
const { AO_DEMO_PRESET } = await import("../shared/ao-preset.ts");
const { resolveAmbientOcclusionSettings } = await import(
  "../../engine/src/render/ao/AmbientOcclusionSettings.ts"
);
const { setupVsmControls, VSM_DEMO_PRESET } = await import("../shared/vsm-controls.ts");
const { VSM_DEFAULT_SETTINGS, resolveVsmSettings } = await import(
  "../../engine/src/render/vsm/VsmSettings.ts"
);
const { PANEL: bistro } = await import("../integrated/bistro-texture-compression/panel.ts");
const { PANEL: dungeon } = await import("../integrated/dungeon-warkarma-texture-compression/panel.ts");

test("Both example declarations preserve VSM defaults and use independent editing metadata", () => {
  const expected = {
    filterMode: "stable-pcf",
    debugView: "none",
    clipExtentScale: 0.25,
    clipTransitionRatio: 0.11,
    filterRadiusTexels: 1.5,
    depthBiasTexels: 8,
    angularBiasTexels: 0.45,
    dirtyPageBudget: 1287
  };
  assert.deepEqual(VSM_DEMO_PRESET, expected);
  const fields = (panel) =>
    new Map(panel.sections.flatMap((section) => section.controls).map((field) => [field.key, field]));
  const a = fields(bistro),
    b = fields(dungeon);
  for (const [key, value] of [
    ["vsm-depth-bias", 8],
    ["vsm-angular-bias", 0.45],
    ["vsm-coverage", 0.25],
    ["vsm-transition", 0.11],
    ["vsm-dirty-budget", 1287]
  ]) {
    assert.equal(a.get(key).value, value);
    assert.equal(b.get(key).value, value);
    assert.notEqual(a.get(key), b.get(key));
  }
  for (const [key, field] of a)
    if (key.startsWith("ao-") || key.startsWith("ssr-") || key.startsWith("vsm-"))
      assert.deepEqual(field, b.get(key), key);
  assert.ok(a.size > 55);
  assert.equal(
    [...a.keys()].some((key) => key.startsWith("reflection-material")),
    false
  );
});

test("VSM edits only the changed owner field and restores its complete preset", () => {
  const ui = new ControlProbe(bistro.sections);
  let changes = 0;
  const calls = [];
  const renderer = {
    vsmSettings: resolveVsmSettings(VSM_DEFAULT_SETTINGS, VSM_DEMO_PRESET),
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
  assert.deepEqual(renderer.vsmSettings, resolveVsmSettings(VSM_DEFAULT_SETTINGS, VSM_DEMO_PRESET));
  assert.equal(changes, 2);
});

test("XeGTAO tuning, debug selection and preset restore preserve owner invalidation", () => {
  const ui = new ControlProbe(bistro.sections);
  let calls = 0;
  const renderer = {
    ambientOcclusionSettings: AO_DEMO_PRESET,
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
  assert.deepEqual(renderer.ambientOcclusionSettings, AO_DEMO_PRESET);
  assert.equal(renderer.ambientOcclusionSettings.quality, "ultra");
  assert.equal(renderer.ambientOcclusionSettings.denoisePasses, 3);
  for (const [key, value] of [
    ["ao-radius", 2],
    ["ao-world-scale", 2],
    ["ao-strength", 0.8],
    ["ao-power", 3],
    ["ao-quality", "high"],
    ["ao-denoise", "2"],
    ["ao-radius-multiplier", 1.5],
    ["ao-falloff", 0.7],
    ["ao-distribution", 2.5],
    ["ao-thin-occluder", 0.2],
    ["ao-mip-offset", 4]
  ])
    ui.edit(key, value);
  assert.deepEqual(renderer.ambientOcclusionSettings, {
    ...AO_DEMO_PRESET,
    radiusMeters: 2,
    metersPerWorldUnit: 2,
    strength: 0.8,
    finalValuePower: 3,
    quality: "high",
    denoisePasses: 2,
    radiusMultiplier: 1.5,
    falloffRange: 0.7,
    sampleDistributionPower: 2.5,
    thinOccluderCompensation: 0.2,
    depthMipSamplingOffset: 4
  });
  const before = calls;
  assert.equal(ui.edit("ao-falloff", NaN), false);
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
  assert.deepEqual(renderer.ambientOcclusionSettings, AO_DEMO_PRESET);
  assert.equal(ui.flag("xegtao"), true);
  assert.equal(renderer.fsr3_enabled, false);
});
