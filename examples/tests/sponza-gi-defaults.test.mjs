import "./helpers/engine-source-resolution.mjs";
const { PANEL } = await import("../integrated/sponza/panel.ts");
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { SURFEL_GI_PRESETS, surfelGiSettings } from "../../engine/src/render/gi/surfel/SurfelGiSettings.ts";

const read = (file) => readFile(new URL(`../integrated/sponza/${file}`, import.meta.url), "utf8");

test("Sponza selects the complete Balanced Surfel GI preset without quality overrides", async () => {
  const settings = surfelGiSettings(SURFEL_GI_PRESETS.balanced);
  assert.equal(settings.enabled, true);
  assert.equal(settings.multiBounce, true);
  assert.equal(settings.capacity, 32768);
  assert.equal(settings.cascades, 8);
  assert.equal(settings.baseSamples, 4);
  assert.equal(settings.guiding, true);
  assert.equal(settings.radialDepth, true);
  assert.match(await read("preset.ts"), /SPONZA_GI = surfelGiSettings\(SURFEL_GI_PRESETS\.balanced\)/);
  assert.match(await read("main.ts"), /surfelGi: SPONZA_GI,/);
});

test("Sponza startup and restore controls cannot silently disable preset multi-bounce", async () => {
  const main = await read("main.ts");
  const fields = new Map(
    PANEL.sections.flatMap((section) => section.controls).map((field) => [field.key, field])
  );
  for (const id of ["gi", "gi-multi-bounce"]) {
    assert.equal(fields.get(id)?.value, true, `Missing enabled ${id} control`);
  }
  assert.match(main, /ui\.set\("gi", SPONZA_GI\.enabled\);/);
  assert.match(main, /ui\.set\("gi-multi-bounce", SPONZA_GI\.multiBounce\);/);
  const restore = main.slice(main.indexOf("function restore("), main.indexOf("function submitted("));
  assert.match(restore, /ui\.set\("gi", integrated\);/);
  assert.match(restore, /ui\.set\("gi-multi-bounce", SPONZA_GI\.multiBounce\);/);
  assert.match(restore, /setSurfelGiSettings\(\{ \.\.\.SPONZA_GI, enabled: integrated \}\)/);
  assert.match(restore, /syncEffects\(\)/);
  assert.match(main, /ui\.onAction\("restore-bistro", \(\) => restore\(false\)\)/);
  assert.match(main, /ui\.onAction\("restore-integrated", \(\) => restore\(true\)\)/);
});

test("Sponza GI controls drive only the current production Surfel GI settings API", async () => {
  const main = await read("main.ts");
  assert.match(
    main,
    /setSurfelGiSettings\(\{\s*enabled: ui\.flag\("gi"\),\s*multiBounce: ui\.flag\("gi-multi-bounce"\),/
  );
  assert.match(main, /"gi",\s*"gi-multi-bounce",\s*"gi-debug"/);
  assert.doesNotMatch(main, /input\("gather"\)|setSurfaceCacheGiSettings|surfaceCacheGi:/);
  assert.doesNotMatch(await read("index.html"), /id="gather"/);
});
