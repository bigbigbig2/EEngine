import "./helpers/engine-source-resolution.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { localAssetScenes } from "../lib/local-asset-paths.mjs";

const read = (rel) => readFile(new URL(`../${rel}`, import.meta.url), "utf8");

test("scene host: interactive and measured recipes agree until an explicit override changes them", async () => {
  const { createSceneHost } = await import("../shared/scene-host.ts");
  const { BLENDER_SCENES } = await import("../blender-scenes/registry.ts");
  const run = (id, flags) => {
    const sample = { position: [1, 2, 3], target: [0, 0, 0], fov: 58, sun: [44, 32], animT: 0.5 };
    const camera = { position: {}, viewMatrix: [1, 0, 0, 1], near: 0.1, far: 200, aspect: 16 / 9 };
    let frameIndex = 3;
    let active;
    let event;
    const scene = { root: { updateMatrices() {} }, lights: { elements: [] }, physical_environment: {
      snapshot: () => ({ solarEnabled: true, sunDirectionWorld: event.sun, sunIrradiance: [1, 1, 1], skyLuminanceScale: 1, source: "physical" })
    } };
    const host = createSceneHost(id, new URLSearchParams(flags), camera, () => scene, () => active,
      ([x, y, z]) => { camera.position = { x, y, z }; }, (value) => { event = value; });
    const config = host.configure({ preset: "standard" });
    active = {
      inspectAuditProducts: () => ({ frameIndex }), resolutionEvidence: () => ({ renderScale: config.renderScale }),
      autoExposureEnabled: config.autoExposure, fixedExposure: config.fixedExposure ?? 1, displayExposure: 1,
      displayToneMapping: config.toneMapping, globalIlluminationSettings: config.globalIllumination,
      ambientOcclusionSettings: config.ambientOcclusion, screenSpaceReflectionsSettings: config.screenSpaceReflections,
      shadowVisibilityEnabled: config.enableVsm
    };
    host.apply(sample, true);
    assert.equal(host.evidence(), null);
    frameIndex++;
    const observed = host.evidence();
    assert.deepEqual(observed.camera.position, sample.position);
    assert.deepEqual(observed.lighting.sun, sample.sun);
    assert.equal(observed.viewFrame, 4);
    return observed;
  };
  for (const id of [...BLENDER_SCENES.map((scene) => scene.id), "sponza", "hello-standard"]) {
    const ordinary = run(id, "");
    assert.deepEqual(run(id, "performanceCapture=1&ecp=1"), ordinary);
    const explicit = run(id, "performanceCapture=1&exposure=fixed&fixedExposure=2&renderScale=0.8");
    assert.equal(explicit.photography.auto, false);
    assert.equal(explicit.photography.fixed, 2);
    assert.equal(explicit.resolution.renderScale, 0.8);
    assert.equal(explicit.overrides.fixedExposure, "2");
    assert.deepEqual(run(id, ""), ordinary);
  }
});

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
