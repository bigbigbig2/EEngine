import "./helpers/engine-source-resolution.mjs";
const { PANEL } = await import("../integrated/sponza/panel.ts");
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const read = (file) => readFile(new URL(`../integrated/sponza/${file}`, import.meta.url), "utf8");

test("Sponza enables production GI with the performance profile", async () => {
  const { SPONZA_GI } = await import("../integrated/sponza/preset.ts");
  assert.equal(SPONZA_GI.enabled, true);
  assert.equal(SPONZA_GI.profile, "performance");
  assert.match(await read("preset.ts"), /SPONZA_GI = globalIlluminationSettings\(\{ enabled: true, profile: "performance" \}\)/);
  assert.match(await read("main.ts"), /globalIllumination: SPONZA_GI,/);
});

test("Sponza startup and restore controls reflect the authored GI preset", async () => {
  const main = await read("main.ts");
  const fields = new Map(PANEL.sections.flatMap((section) => section.controls).map((field) => [field.key, field]));
  assert.equal(fields.get("gi")?.value, true, "Missing enabled gi control");
  assert.equal(fields.get("gi-profile")?.value, "performance", "Missing gi-profile control");
  assert.match(main, /ui\.set\("gi", SPONZA_GI\.enabled\);/);
  assert.match(main, /ui\.set\("gi-profile", SPONZA_GI\.profile\);/);
  const restore = main.slice(main.indexOf("function restore("), main.indexOf("function submitted("));
  assert.match(restore, /ui\.set\("gi", integrated\);/);
  assert.match(restore, /setGlobalIlluminationSettings\(\{ \.\.\.SPONZA_GI, enabled: integrated \}\)/);
  assert.match(main, /ui\.onAction\("restore-bistro", \(\) => restore\(false\)\)/);
  assert.match(main, /ui\.onAction\("restore-integrated", \(\) => restore\(true\)\)/);
});

test("Sponza GI controls drive only the production GI settings API", async () => {
  const main = await read("main.ts");
  assert.doesNotMatch(main, /surfel|Surfel|setSurfaceCacheGiSettings|surfaceCacheGi:|gi-multi-bounce|gi-debug/);
  assert.doesNotMatch(await read("panel.ts"), /surfel|Surfel|gi-multi-bounce|gi-debug/);
});
