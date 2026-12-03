import assert from "node:assert/strict";
import test from "node:test";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { buildFrameProgram } from "../../.test-dist/render/program/FrameProgram.js";
import {
  computePrecipitationOcclusionAnchor,
  packSurfaceWeatherUniform,
  PRECIPITATION_OCCLUSION_BYTES,
  PRECIPITATION_OCCLUSION_HORIZONTAL_SPAN_M,
  PRECIPITATION_OCCLUSION_SIZE,
  PRECIPITATION_OCCLUSION_TEXEL_M,
  PRECIPITATION_OCCLUSION_VERTICAL_SPAN_M,
  PRECIPITATION_PARTICLE_STRIDE_BYTES,
  PRECIPITATION_QUALITY_SPECS,
  PRECIPITATION_RENDER_UNIFORM_BYTES,
  PRECIPITATION_SIM_UNIFORM_BYTES,
  shouldRedrawPrecipitationOcclusion,
  SURFACE_WEATHER_UNIFORM_BYTES,
} from "../../.test-dist/shaders/atmosphere/precipitation.js";

function mulMat4Vec4(m, v) {
  return [
    m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12] * v[3],
    m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13] * v[3],
    m[2] * v[0] + m[6] * v[1] + m[10] * v[2] + m[14] * v[3],
    m[3] * v[0] + m[7] * v[1] + m[11] * v[2] + m[15] * v[3],
  ];
}

test("W5 + W7 shared SurfaceWeatherUniform ABI is strictly 64 B and clamps channels", () => {
  assert.equal(SURFACE_WEATHER_UNIFORM_BYTES, 64);
  assert.equal(PRECIPITATION_PARTICLE_STRIDE_BYTES, 32);
  assert.equal(PRECIPITATION_SIM_UNIFORM_BYTES % 16, 0);
  assert.equal(PRECIPITATION_RENDER_UNIFORM_BYTES % 16, 0);
  assert.equal(PRECIPITATION_OCCLUSION_SIZE, 512);
  assert.equal(PRECIPITATION_OCCLUSION_BYTES, 512 * 512 * 4);

  const packed = packSurfaceWeatherUniform({
    wetness: 1.4,
    puddleLevel: -0.2,
    snowAccumulation: 0.55,
    rainIntensity: 0.8,
    anchorX_m: 12.5,
    anchorTopY_m: 125.0,
    anchorZ_m: -4.25,
    timeSeconds: 42.5,
    occlusionEnabled: true,
  });
  assert.equal(packed.byteLength, 64);
  assert.equal(packed[0], 1.0);
  assert.equal(packed[1], 0.0);
  assert.ok(Math.abs(packed[2] - 0.55) < 1e-6);
  assert.ok(Math.abs(packed[3] - 0.8) < 1e-6);
  assert.equal(packed[4], 12.5);
  assert.equal(packed[5], 125.0);
  assert.equal(packed[6], -4.25);
  assert.ok(Math.abs(packed[7] - 1 / PRECIPITATION_OCCLUSION_HORIZONTAL_SPAN_M) < 1e-6);
  assert.equal(packed[8], PRECIPITATION_OCCLUSION_VERTICAL_SPAN_M);
  assert.equal(packed[9], 42.5);
  assert.equal(packed[10], 1.0);
});

test("PrecipitationOcclusionMap anchor quantizes to texel grid and matches Reverse-Z & FB UV exact math", () => {
  // Small sub-texel camera jitter must keep exact same anchor (zero swimming)
  const a0 = computePrecipitationOcclusionAnchor([10.01, 3.0, -5.02], 0.001);
  const a1 = computePrecipitationOcclusionAnchor([10.04, 3.0, -4.99], 0.001);
  assert.equal(a0.anchorX_m, a1.anchorX_m);
  assert.equal(a0.anchorZ_m, a1.anchorZ_m);
  assert.ok(Math.abs(a0.anchorX_m / PRECIPITATION_OCCLUSION_TEXEL_M - Math.round(a0.anchorX_m / PRECIPITATION_OCCLUSION_TEXEL_M)) < 1e-6);
  assert.equal(a0.anchorTopY_m - a0.anchorBottomY_m, PRECIPITATION_OCCLUSION_VERTICAL_SPAN_M);

  // Verify exact WebGPU Reverse-Z + Y-down framebuffer UV mapping
  const topCenter = mulMat4Vec4(a0.clipFromWorld, [a0.anchorX_world, a0.anchorTopY_world, a0.anchorZ_world, 1]);
  assert.ok(Math.abs(topCenter[0]) < 1e-6 && Math.abs(topCenter[1]) < 1e-6 && Math.abs(topCenter[2] - 1.0) < 1e-6);

  const botCenter = mulMat4Vec4(a0.clipFromWorld, [a0.anchorX_world, a0.anchorBottomY_world, a0.anchorZ_world, 1]);
  assert.ok(Math.abs(botCenter[2]) < 1e-6);

  // Off-center test point: verify framebuffer (u, v) === ((P.xz - anchor.xz)/span + 0.5)
  const px = a0.anchorX_world + 16.0;
  const py = a0.anchorBottomY_world + 65.0;
  const pz = a0.anchorZ_world + 20.0;
  const clip = mulMat4Vec4(a0.clipFromWorld, [px, py, pz, 1]);
  const fbU = clip[0] * 0.5 + 0.5;
  const fbV = 0.5 - clip[1] * 0.5; // WebGPU Y-down framebuffer
  const expectedU = (px - a0.anchorX_m) / a0.horizontalSpanM + 0.5;
  const expectedV = (pz - a0.anchorZ_m) / a0.horizontalSpanM + 0.5;
  const reconstructedY = a0.anchorTopY_m - (1.0 - clip[2]) * a0.verticalSpanM;
  assert.ok(Math.abs(fbU - expectedU) < 1e-6, `u mismatch: ${fbU} vs ${expectedU}`);
  assert.ok(Math.abs(fbV - expectedV) < 1e-6, `v mismatch: ${fbV} vs ${expectedV}`);
  assert.ok(Math.abs(reconstructedY - py) < 1e-4, `y mismatch: ${reconstructedY} vs ${py}`);

  // Verify 6 inward AABB frustum planes accept interior and reject exterior
  const inside = (x, y, z) =>
    a0.hierarchyView.frustumPlanes.every((pl) => pl[0] * x + pl[1] * y + pl[2] * z + pl[3] >= 0);
  assert.equal(inside(a0.anchorX_world, a0.anchorBottomY_world + 90, a0.anchorZ_world), true);
  assert.equal(inside(a0.anchorX_world + 45, a0.anchorBottomY_world + 90, a0.anchorZ_world), false);
  assert.equal(inside(a0.anchorX_world, a0.anchorBottomY_world + 90, a0.anchorZ_world - 45), false);
  assert.equal(inside(a0.anchorX_world, a0.anchorTopY_world + 5, a0.anchorZ_world), false);
  assert.equal(inside(a0.anchorX_world, a0.anchorBottomY_world - 5, a0.anchorZ_world), false);
});

test("Incremental occlusion redraw gate triggers only on >8m XZ, >16m Y, or revision changes", () => {
  const base = {
    hasRendered: true,
    cameraPosM: [10, 2, -5],
    lastAnchorX_m: 10,
    lastCameraY_m: 2,
    lastAnchorZ_m: -5,
    sceneRevision: 1,
    lastSceneRevision: 1,
    instanceRevision: 2,
    lastInstanceRevision: 2,
    geometryEpoch: "ep-1",
    lastGeometryEpoch: "ep-1",
    streamingRevision: 3,
    lastStreamingRevision: 3,
  };
  assert.equal(shouldRedrawPrecipitationOcclusion(base), false);
  assert.equal(shouldRedrawPrecipitationOcclusion({ ...base, hasRendered: false }), true);
  assert.equal(shouldRedrawPrecipitationOcclusion({ ...base, cameraPosM: [15, 2, -1] }), false);
  assert.equal(shouldRedrawPrecipitationOcclusion({ ...base, cameraPosM: [18.5, 2, -5] }), true);
  assert.equal(shouldRedrawPrecipitationOcclusion({ ...base, cameraPosM: [10, 17, -5] }), false);
  assert.equal(shouldRedrawPrecipitationOcclusion({ ...base, cameraPosM: [10, 19, -5] }), true);
  assert.equal(shouldRedrawPrecipitationOcclusion({ ...base, sceneRevision: 2 }), true);
  assert.equal(shouldRedrawPrecipitationOcclusion({ ...base, instanceRevision: 3 }), true);
  assert.equal(shouldRedrawPrecipitationOcclusion({ ...base, geometryEpoch: "ep-2" }), true);
  assert.equal(shouldRedrawPrecipitationOcclusion({ ...base, streamingRevision: 4 }), true);
});

test("Precipitation quality tiers are strictly monotonic across capacities and VRAM", () => {
  const perf = PRECIPITATION_QUALITY_SPECS.performance;
  const bal = PRECIPITATION_QUALITY_SPECS.balanced;
  const qual = PRECIPITATION_QUALITY_SPECS.quality;
  assert.ok(perf.maxParticles < bal.maxParticles && bal.maxParticles < qual.maxParticles);
  assert.ok(perf.particleBufferBytes < bal.particleBufferBytes && bal.particleBufferBytes < qual.particleBufferBytes);
  assert.equal(perf.curtainLayers, 1);
  assert.equal(bal.curtainLayers, 2);
  assert.equal(qual.curtainLayers, 2);
});

test("FrameProgram places precipitation-occlusion before surface and precipitation after FSR3/TAA & before bloom", () => {
  const baseReq = {
    kind: "scene",
    intent: "present",
    viewFamily: "main",
    outputWidth: 1920,
    outputHeight: 1080,
    outputFormat: "bgra8unorm",
    capabilityProfile: "device-1",
    internalWidth: 1344,
    internalHeight: 756,
    virtualGeometry: true,
    virtualBankCount: 1,
    previousHzb: true,
    currentHzbLateRecheck: false,
    activeSets: [0],
    hasLit: true,
    physicalEnvironment: true,
    environmentSource: "physical",
  };
  const off = buildFrameProgram(baseReq);
  assert.equal(off.stages.includes("precipitation-occlusion"), false);
  assert.equal(off.stages.includes("precipitation"), false);

  const on = buildFrameProgram({
    ...baseReq,
    precipitationOcclusion: true,
    precipitation: true,
  });
  assert.notEqual(off.key, on.key);
  assert.ok(on.stages.indexOf("visibility") < on.stages.indexOf("precipitation-occlusion"));
  assert.ok(on.stages.indexOf("precipitation-occlusion") < on.stages.indexOf("surface"));
  assert.ok(on.stages.indexOf("fsr3") < on.stages.indexOf("precipitation"));
  assert.ok(on.stages.indexOf("precipitation") < on.stages.indexOf("radiometry"));
  assert.ok(on.stages.indexOf("precipitation") < on.stages.indexOf("bloom"));

  assert.throws(
    () =>
      buildFrameProgram({
        ...baseReq,
        bootstrapShading: true,
        precipitation: true,
      }),
    /Bootstrap Frame Program/
  );
});

test("WeatherController drives rain/snow, cloud virga absorption, and A5 zero-intensity release", () => {
  const scene = new Scene();
  scene.weather.setPreset("clear", { syncTimeOfDay: true });
  const dryAbs = scene.physical_environment.snapshot().weather.absorption;
  assert.equal(dryAbs, 0.01);
  assert.equal(scene.weather.snapshot().precipitation.type, "none");
  assert.equal(scene.weather.snapshot().precipitation.intensity, 0);

  scene.weather.setPreset("storm", { syncTimeOfDay: true });
  const stormSnap = scene.weather.snapshot();
  assert.equal(stormSnap.precipitation.type, "rain");
  assert.ok(stormSnap.precipitation.intensity >= 0.85);
  assert.ok(scene.physical_environment.snapshot().weather.absorption > 0.1, "Rain should darken cloud base virga");

  scene.weather.configure({ precipitationQuality: "quality", dropletSize: 1.4, streakLength: 1.25 });
  assert.equal(scene.weather.snapshot().precipitation.quality, "quality");
  assert.equal(scene.weather.snapshot().precipitation.dropletSize, 1.4);
  assert.equal(scene.weather.snapshot().precipitation.streakLength, 1.25);

  scene.weather.update(10.0);
  assert.ok(scene.weather.snapshot().surface.wetness > 0.1);

  scene.weather.disableWeatherEffects();
  const disabled = scene.weather.snapshot();
  assert.equal(disabled.controls.precipitationEnabled, false);
  assert.equal(disabled.precipitation.intensity, 0);
  assert.equal(disabled.surface.wetness, 0);
  assert.equal(disabled.surface.snowAccumulation, 0);
});
