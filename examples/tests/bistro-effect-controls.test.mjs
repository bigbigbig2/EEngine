import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import "./helpers/engine-source-resolution.mjs";

const { resolveExampleRendererConfig } = await import("../shared/example-config.ts");
const { ALL_EFFECT_MODULES, EFFECT_FIELDS } = await import("../shared/panel-modules.ts");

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
  const switched = resolveExampleRendererConfig({ preset: "standard" }, new URLSearchParams("preset=minimal"));
  assert.equal(switched.quality, undefined);
  assert.equal(switched.globalIllumination.enabled, false);
  assert.deepEqual(resolveExampleRendererConfig({}, new URLSearchParams()), std);
});

test("unified 2nd-gen effect panel exposes VSM, VBAO, SSSR, GI with zero 1st-gen UI remnants", async () => {
  assert.deepEqual([...ALL_EFFECT_MODULES], ["vsm", "ao", "sssr", "gi"]);
  for (const mod of ALL_EFFECT_MODULES) {
    assert.ok(EFFECT_FIELDS[mod].length > 0, `Effect module ${mod} should declare editable fields`);
  }
  const bistroMain = await readFile(
    new URL("../integrated/bistro-texture-compression/main.ts", import.meta.url),
    "utf8"
  );
  assert.match(bistroMain, /preset:\s*"standard"/);
  assert.doesNotMatch(bistroMain, /forceFixedCapture/);
  assert.match(bistroMain, /mountLibraryPanel\(/);
  assert.doesNotMatch(bistroMain, /ExampleControls|ao-controls|sssr-controls|vsm-controls|auto-exposure\.ts/);
  assert.equal(existsSync(new URL("../shared/example-controls.ts", import.meta.url)), false);
  assert.equal(existsSync(new URL("../integrated/bistro-texture-compression/panel.ts", import.meta.url)), false);
});
