import "./helpers/engine-source-resolution.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { localAssetScenes } from "../lib/local-asset-paths.mjs";

const read = (rel) => readFile(new URL(`../${rel}`, import.meta.url), "utf8");

test("Blender scenes showcase uses pure engine preset: standard without sky/exposure overrides", async () => {
  const main = await read("blender-scenes/main.ts");
  assert.match(main, /preset:\s*"standard"/);
  assert.match(main, /mountLibraryPanel\(/);
  assert.doesNotMatch(main, /setSkyLuminanceScale|manualExposure|setExposure/);
});

test("Blender scene registry matches localAssetScenes and gallery catalog entries", async () => {
  const { BLENDER_SCENES } = await import("../blender-scenes/registry.ts");
  const catalogSrc = await read("catalog.ts");
  assert.equal(BLENDER_SCENES.length, 3);
  for (const scene of BLENDER_SCENES) {
    const entry = localAssetScenes[scene.localAssetKey];
    assert.ok(entry, `Missing localAssetScenes entry for ${scene.localAssetKey}`);
    assert.equal(entry.route, `blender-scenes/assets/${scene.id}/cooked/`);
    assert.equal(entry.metadataRoute, `blender-scenes/assets/${scene.id}/scene-info.json`);
    assert.match(catalogSrc, new RegExp(`blender-scenes/index\\.html\\?scene=${scene.id}`));
  }
});
