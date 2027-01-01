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

test("source lighting keeps a black world dark and preserves perpendicular irradiance", async () => {
  const { sourceLighting } = await import("../blender-scenes/source-input.ts");
  const world = { kind: "background", color: [1, 1, 1], strength: 0 };
  const black = sourceLighting({ world });
  assert.deepEqual(black.background, [0, 0, 0]);
  assert.equal(black.direct, null);
  assert.throws(() => sourceLighting({}), /world/);
  const sun = { directionToSun: [0, 1, 0], energy: 15, color: [1, 0.8976, 0.806] };
  const { direct } = sourceLighting({ sun, world });
  for (const [channel, expected] of [15, 13.464, 12.09].entries()) {
    assert.ok(Math.abs(direct[channel] * 0.18 / Math.PI - expected * 0.18 / Math.PI) < 1e-12);
  }
  assert.deepEqual(sourceLighting({ world: { ...world, strength: 2 } }).background, [2, 2, 2]);
  // Old Hillaire proxy was not independent source-model equivalence.
  assert.throws(()=>sourceLighting({world:{kind:"physical-sky",skyType:"SINGLE_SCATTERING",bgStrength:1}}),/republished/);
  // Actual measured authored finite solar source, no second atmospheric spectrum or scale.
  const solarDisc={direction:[0.30090753339,0.79863551358,0.52118708042],angularDiameter:Math.PI/180,irradiance:[148.69218685,122.5937534,96.32572261]};
  const skyWorld={kind:"environment-map",file:"world-sky.hdr",fileSha256:"a".repeat(64),strength:1,
    authoredSky:{protocol:"eengine-authored-world-sky-v1",parameters:{sky_type:"SINGLE_SCATTERING"},backgroundStrength:1},solarDisc};
  const exact=sourceLighting({world:skyWorld});
  assert.deepEqual(exact.direct,solarDisc.irradiance);
  assert.deepEqual(exact.direction,solarDisc.direction);
  assert.equal(exact.sunAngularDiameter,solarDisc.angularDiameter);
  assert.equal(exact.disk,solarDisc);
  assert.throws(()=>sourceLighting({world:{...skyWorld,fileSha256:"bad"}}),/identity/);
  const {authoredSolarDiscRadiance,packEnvironmentResolveControls} = await import("../../engine/src/render/environment/InternalAuthoredSolarDisc.ts");
  const le=authoredSolarDiscRadiance(solarDisc);
  assert.ok(le[0]>65504,"sun disk remains analytical, not a clipped half-float texel");
  for(let c=0;c<3;c++) assert.ok(Math.abs(le[c]*Math.PI*Math.sin(solarDisc.angularDiameter*.5)**2-solarDisc.irradiance[c])<1e-9);
  const packed=packEnvironmentResolveControls({source:"authored",exposure:1,blur:0,solarDisc});
  assert.equal(packed.length,12);
  assert.ok(packed[8]>65504);
  const envLight = sourceLighting({ world: { kind: "environment-map", file: "world-env.hdr", strength: 1.5 } });
  assert.equal(envLight.envFile, "world-env.hdr");
  assert.equal(envLight.envStrength, 1.5);
  assert.equal(envLight.background, null);
});

test("the source gate preserves square projections, lens shift, and rejects a wrong view", async () => {
  const { sourceFrame, sourceCamera } = await import("../blender-scenes/source-input.ts");
  const { PerspectiveCamera } = await import("../../engine/src/camera/PerspectiveCamera.ts");
  const info = { resolution: [1440, 1080], cameras: [{ id: "original", fovDegrees: 60, near: 1.12, far: 200, sensorFit: "AUTO", shift: [0, 0.071] }] };
  const gate = sourceFrame(info, 1920, 1080);
  assert.deepEqual(gate, { width: 1440, height: 1080, aspect: 4 / 3 });
  const parsed = sourceCamera(info, "original");
  const tangent = Math.tan(parsed.view.fovDegrees * Math.PI / 360);
  assert.equal(gate.width / gate.aspect / tangent, gate.height / tangent);
  assert.ok(Math.abs(parsed.shiftNdc[0]) < 1e-12);
  assert.ok(Math.abs(parsed.shiftNdc[1] - (2 * 0.071 * (4 / 3))) < 1e-9);
  assert.ok(!parsed.differences.includes("lens-shift"));
  const cam = new PerspectiveCamera({ fovDegrees: 60, aspect: 4 / 3, near: 1.12, far: 200, shiftX: parsed.shiftNdc[0], shiftY: parsed.shiftNdc[1] });
  cam.updateProjection();
  assert.ok(Math.abs(cam.projectionMatrix[8]) < 1e-6);
  assert.ok(Math.abs(cam.projectionMatrix[9] - parsed.shiftNdc[1]) < 1e-6);
  // Center ray (0,0,-1) maps to y_ndc = -projectionMatrix[9], matching Blender world_to_camera_view v = 0.5 - shift_y * aspect
  assert.ok(Math.abs((-cam.projectionMatrix[9] + 1) * 0.5 - (0.5 - 0.071 * (4 / 3))) < 1e-6);
  const copy = new PerspectiveCamera();
  copy.copy(cam);
  assert.equal(copy.equals(cam), true);
  assert.ok(Math.abs(copy.shiftY - parsed.shiftNdc[1]) < 1e-9);
  assert.deepEqual(sourceFrame({ ...info, resolution: [720, 1080], pixelAspect: [2, 1] }, 1920, 1080), gate);
  assert.throws(() => sourceCamera(info, "unknown"), /camera/);
});

test("display looks never mutate the physical signal or impersonate source OCIO", async () => {
  const { engineDisplayTransform } = await import("../../tools/diagnostics/lib/engine-display.mjs");
  const { fileURLToPath } = await import("node:url");
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const hdr = Float32Array.of(0, 0, 0, 0.18, 0.18, 0.18, 15, 13.464, 12.09);
  const state = { fixedExposure: 1 };
  const original = hdr.slice();
  const physical = await engineDisplayTransform(root, state, "linear");
  const display = await engineDisplayTransform(root, state);
  assert.notDeepEqual(display.apply(hdr, 3, 1), original);
  await assert.rejects(engineDisplayTransform(root, state, "source"), /offline/);
  assert.deepEqual(physical.apply(hdr, 3, 1), original);
  assert.deepEqual(hdr, original);
});
