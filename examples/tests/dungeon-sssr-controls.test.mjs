import assert from "node:assert/strict";
import test from "node:test";
import "./helpers/engine-source-resolution.mjs";
import { ControlProbe } from "./helpers/control-probe.mjs";
const { setupSssrControls } = await import("../shared/sssr-controls.ts");
const { SSSR_KITCHEN_PRESET } = await import("../shared/sssr-preset.ts");
const { resolveScreenSpaceReflectionsSettings } = await import(
  "../../engine/src/render/reflections/ScreenSpaceReflectionsSettings.ts"
);
const { PANEL } = await import("../integrated/dungeon-warkarma-texture-compression/panel.ts");
const { PANEL: kitchen } = await import("../modules/sssr-kitchen/panel.ts");

test("SSSR defaults, single-field edits, lobe/debug selection and restore preserve history ownership", () => {
  const ui = new ControlProbe(PANEL.sections);
  let calls = 0;
  const renderer = {
    render_debug_view: "none",
    fsr3_enabled: true,
    screenSpaceReflectionsSettings: SSSR_KITCHEN_PRESET,
    screenSpaceReflectionDebugLobe: 0,
    setScreenSpaceReflectionsSettings(patch) {
      calls++;
      this.screenSpaceReflectionsSettings = resolveScreenSpaceReflectionsSettings(
        this.screenSpaceReflectionsSettings,
        patch
      );
    },
    invalidateTemporalHistory() {
      assert.fail("No global history reset");
    }
  };
  const panel = setupSssrControls(
    ui,
    () => renderer,
    () => {}
  );
  panel.apply();
  assert.equal(Object.isFrozen(SSSR_KITCHEN_PRESET), true);
  assert.deepEqual(renderer.screenSpaceReflectionsSettings, {
    enabled: true,
    quality: "balanced",
    varianceThreshold: 0.0016,
    maxRoughness: 0.6,
    strength: 1,
    thicknessMeters: 0.02,
    metersPerWorldUnit: 1,
    temporalStability: 0.7
  });
  for (const [key, value] of Object.entries({
    "ssr-quality": "high",
    "ssr-variance": 0.003,
    "ssr-roughness": 0.8,
    "ssr-thickness": 0.04,
    "ssr-world-scale": 2,
    "ssr-stability": 0.9,
    "ssr-strength": 0.5,
    "ssr-lobe": "1"
  }))
    ui.edit(key, value);
  assert.deepEqual(renderer.screenSpaceReflectionsSettings, {
    enabled: true,
    quality: "high",
    varianceThreshold: 0.003,
    maxRoughness: 0.8,
    strength: 0.5,
    thicknessMeters: 0.04,
    metersPerWorldUnit: 2,
    temporalStability: 0.9
  });
  assert.equal(renderer.screenSpaceReflectionDebugLobe, 1);
  assert.equal(ui.text("ssr-world-thickness"), "0.02000 world units");
  const before = calls;
  assert.equal(ui.edit("ssr-variance", NaN), false);
  assert.equal(calls, before);
  ui.set("ssr-debug-view", "screen-space-reflection-temporal");
  assert.equal(renderer.render_debug_view, "screen-space-reflection-temporal");
  assert.equal(ui.value("debug-view"), renderer.render_debug_view);
  assert.equal(calls, before);
  renderer.render_debug_view = "ambient-occlusion";
  assert.equal(ui.value("ssr-debug-view"), "other");
  renderer.fsr3_enabled = false;
  assert.match(ui.text("ssr-color-temporal"), /SSSR history still active/);
  ui.set("ssr", false);
  ui.run("ssr-reset");
  assert.deepEqual(renderer.screenSpaceReflectionsSettings, SSSR_KITCHEN_PRESET);
  assert.equal(renderer.screenSpaceReflectionDebugLobe, 0);
  assert.equal(ui.flag("ssr"), true);
  assert.equal(renderer.render_debug_view, "ambient-occlusion");
  assert.equal(renderer.fsr3_enabled, false);
});

test("Dungeon flags and Kitchen declarations retain the shared reflection preset", () => {
  const fields = (p) => new Map(p.sections.flatMap((s) => s.controls).map((f) => [f.key, f]));
  const dungeon = fields(PANEL),
    room = fields(kitchen);
  for (const key of ["vsm", "ssr"]) assert.equal(dungeon.get(key).value, true);
  for (const [key, property] of [
    ["variance", "varianceThreshold"],
    ["roughness", "maxRoughness"],
    ["thickness", "thicknessMeters"],
    ["stability", "temporalStability"],
    ["strength", "strength"]
  ])
    assert.equal(room.get(key).value, SSSR_KITCHEN_PRESET[property]);
});
