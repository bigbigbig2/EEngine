import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import {
  BALANCED_TSR_RENDERER_CONFIG,
  DEFAULT_RENDERER_CONFIG,
  MINIMAL_RENDERER_CONFIG,
  RENDERER_PRESETS,
  RENDER_QUALITY_PRESETS,
  STANDARD_EXPOSURE_SETTINGS,
  STANDARD_RENDERER_CONFIG,
  computeSmoothMotionSseScale,
  mergeRendererConfig,
  resolveRenderQualityPreset,
  resolveRendererPreset,
  validateRendererConfig
} from "../../.test-dist/render/RendererConfig.js";
import {
  HIERARCHICAL_VIEW_OFFSETS,
  packHierarchyViewUniform
} from "../../.test-dist/render/GeometryViewUniform.js";

test("empty renderer construction is the standard pipeline, not a raster-only default", async () => {
  globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
  const { Renderer } = await import("../../.test-dist/render/pipeline/RendererCore.js");
  const read = (renderer) => ({
    quality: renderer.quality_preset,
    scale: renderer.resolutionEvidence().renderScale,
    jitter: renderer.temporal_jitter_enabled,
    tsr: renderer.fsr3_enabled,
    gi: renderer.globalIlluminationSettings,
    ao: renderer.ambientOcclusionSettings,
    reflections: renderer.screenSpaceReflectionsSettings,
    vsm: renderer.vsmSettings,
    exposure: renderer.exposureSettings,
    auto: renderer.autoExposureEnabled,
    bloom: renderer.bloom_enabled,
    tone: renderer.displayToneMapping
  });
  const standard = read(new Renderer({ preset: "standard" }));
  assert.deepEqual(read(new Renderer()), standard);
  assert.deepEqual(read(new Renderer({})), standard);
  assert.equal(standard.scale, 0.67);
  assert.ok(standard.jitter && standard.tsr && standard.gi.enabled && standard.reflections.enabled && standard.auto);
  const minimal = read(new Renderer({ preset: "minimal" }));
  assert.ok(!minimal.jitter && !minimal.tsr && !minimal.gi.enabled && !minimal.reflections.enabled && !minimal.auto);
  const explicit = read(new Renderer({ preset: "standard", renderScale: 0.8 }));
  assert.deepEqual(explicit, { ...standard, scale: 0.8 });
});

test("empty configuration resolves to standard while explicit scales and quality settings remain authoritative", () => {
  assert.equal(DEFAULT_RENDERER_CONFIG.renderScale, 1);
  assert.equal(DEFAULT_RENDERER_CONFIG.quality, undefined);

  const defaultMerged = mergeRendererConfig(DEFAULT_RENDERER_CONFIG, {});
  assert.deepEqual(defaultMerged, mergeRendererConfig(DEFAULT_RENDERER_CONFIG, { preset: "standard" }));
  assert.deepEqual(defaultMerged, mergeRendererConfig(DEFAULT_RENDERER_CONFIG));
  assert.equal(defaultMerged.renderScale, 0.67);
  assert.equal(defaultMerged.quality, "balanced");
  assert.equal(mergeRendererConfig(DEFAULT_RENDERER_CONFIG, { renderScale: 1 }).renderScale, 1);
  validateRendererConfig(defaultMerged);

  const balancedOnly = mergeRendererConfig(DEFAULT_RENDERER_CONFIG, { quality: "balanced" });
  assert.equal(balancedOnly.quality, "balanced");
  assert.equal(balancedOnly.renderScale, 0.67);
  validateRendererConfig(balancedOnly);

  const balancedExplicitScale = mergeRendererConfig(DEFAULT_RENDERER_CONFIG, {
    quality: "balanced",
    renderScale: 1
  });
  assert.equal(balancedExplicitScale.quality, "balanced");
  assert.equal(balancedExplicitScale.renderScale, 1);
  validateRendererConfig(balancedExplicitScale);

  const balancedConst = mergeRendererConfig(DEFAULT_RENDERER_CONFIG, BALANCED_TSR_RENDERER_CONFIG);
  assert.equal(balancedConst.quality, "balanced");
  assert.equal(balancedConst.renderScale, 0.67);

  const perfOnly = mergeRendererConfig(balancedOnly, { quality: "performance" });
  assert.equal(perfOnly.quality, "performance");
  assert.equal(perfOnly.renderScale, 0.58);

  const balancedPreset = resolveRenderQualityPreset("balanced");
  assert.deepEqual(balancedPreset, RENDER_QUALITY_PRESETS.balanced);
  // Card I/TSR-b: `balanced` geometry LOD is decoupled from `renderScale: 0.67` (matches `quality`).
  assert.equal(balancedPreset.sseThreshold, 1);
  assert.equal(balancedPreset.motionSseScale, 1.5);
  assert.equal(balancedPreset.peripherySseBoost, 0);
  assert.equal(balancedPreset.enableTsr, true);

  assert.throws(() => validateRendererConfig({ quality: "ultra" }), RangeError);
});

test("RendererPreset standard & minimal provide canonical out-of-the-box configs with clean explicit overrides", () => {
  const std = mergeRendererConfig(DEFAULT_RENDERER_CONFIG, { preset: "standard" });
  validateRendererConfig(std);
  assert.equal(std.preset, "standard");
  assert.equal(std.quality, "balanced");
  assert.equal(std.renderScale, 0.67);
  assert.equal(std.enableVsm, true);
  assert.equal(std.enablePhysicalEnvironment, true);
  assert.equal(std.autoExposure, true);
  assert.equal(std.ambientOcclusion?.enabled, true);
  assert.equal(std.ambientOcclusion?.mode, "directional");
  assert.equal(std.ambientOcclusion?.finalValuePower, 1.2);
  assert.equal(std.vsm?.filterMode, "soft-pcss");
  assert.equal(std.vsm?.lightSize, 1.0);
  assert.equal(std.vsm?.localShadowFilterMode, "soft-pcss");
  assert.equal(std.vsm?.localShadowNormalBias, 1.35);
  assert.equal(std.exposure?.lowPercentile, STANDARD_EXPOSURE_SETTINGS.lowPercentile);
  assert.equal(std.exposure?.keyValue, 0.18);
  assert.equal(std.exposure?.meteringCenterWeight, 0.35);
  assert.equal(std.exposure?.compensationCurve?.length, 0);
  assert.equal(std.screenSpaceReflections?.enabled, true);
  assert.equal(std.screenSpaceReflections?.maxRoughness, 0.35);
  assert.equal(std.screenSpaceReflections?.roughnessFadeEnd, 0.4);
  assert.equal(std.screenSpaceReflections?.thicknessMeters, 0.025);
  assert.equal(std.screenSpaceReflections?.temporalStability, 0.72);
  assert.equal(std.globalIllumination?.enabled, true);
  assert.equal(std.globalIllumination?.profile, "performance");
  assert.equal(std.globalIllumination?.shortRangeAoRadiusMeters, 0.35);
  assert.equal(std.globalIllumination?.sssrMaxRoughness, 0.35);
  assert.equal(std.bloom, true);
  assert.equal(std.toneMapping, "engine");
  assert.equal(std.postProcess?.localExposure?.enabled, false);
  assert.equal(std.postProcess?.localExposure?.detailStrength, 1.0);
  assert.equal(std.postProcess?.bloom?.intensity, 0.045);
  assert.equal(std.postProcess?.filmFinish?.rcasSharpness, 0.22);
  assert.equal(std.postProcess?.filmFinish?.vignetteIntensity, 0);
  assert.equal(std.postProcess?.colorGrading?.contrast, 1.0);
  assert.equal(std.postProcess?.colorGrading?.vibrance, 1.0);
  assert.deepEqual(resolveRendererPreset("standard"), STANDARD_RENDERER_CONFIG);
  assert.deepEqual(resolveRendererPreset("minimal"), MINIMAL_RENDERER_CONFIG);
  assert.equal(RENDERER_PRESETS.standard, STANDARD_RENDERER_CONFIG);

  // Explicit quality + nested VSM/exposure/toneMapping overrides preserve sibling calibrated fields.
  const stdQuality = mergeRendererConfig(DEFAULT_RENDERER_CONFIG, {
    preset: "standard",
    quality: "quality",
    toneMapping: "agx-punchy",
    vsm: { lightSize: 1.5 },
    exposure: { keyValue: 0.22 },
    globalIllumination: { enabled: false }
  });
  validateRendererConfig(stdQuality);
  assert.equal(stdQuality.renderScale, 1);
  assert.equal(stdQuality.enableVsm, true);
  assert.equal(stdQuality.vsm?.lightSize, 1.5);
  assert.equal(stdQuality.vsm?.localShadowNormalBias, 1.35);
  assert.equal(stdQuality.exposure?.keyValue, 0.22);
  assert.equal(stdQuality.exposure?.meteringCenterWeight, 0.35);
  assert.equal(stdQuality.toneMapping, "agx-punchy");
  assert.equal(stdQuality.postProcess?.colorGrading?.toneMapping, "agx-punchy");
  assert.equal(stdQuality.postProcess?.localExposure?.enabled, false);
  assert.equal(stdQuality.screenSpaceReflections?.enabled, true);
  assert.equal(stdQuality.globalIllumination?.enabled, false);

  // Minimal preset turns off heavy features cleanly.
  const min = mergeRendererConfig(DEFAULT_RENDERER_CONFIG, { preset: "minimal" });
  validateRendererConfig(min);
  assert.equal(min.renderScale, 1);
  assert.equal(min.enableVsm, false);
  assert.equal(min.enablePhysicalEnvironment, false);
  assert.equal(min.autoExposure, false);
  assert.equal(min.bloom, false);
  assert.equal(min.ambientOcclusion?.enabled, false);
  assert.equal(min.screenSpaceReflections?.enabled, false);
  assert.equal(min.globalIllumination?.enabled, false);

  assert.throws(() => validateRendererConfig({ preset: "custom" }), RangeError);
  assert.throws(() => resolveRendererPreset("custom"), RangeError);
  assert.throws(() => validateRendererConfig({ toneMapping: "bogus" }), RangeError);
  assert.throws(() => validateRendererConfig({ vsm: { filterMode: "bogus" } }), RangeError);
});

test("V2-W4A computeSmoothMotionSseScale holds then linearly decays without cliff", () => {
  assert.equal(computeSmoothMotionSseScale(2, 0, 250, 150), 2);
  assert.equal(computeSmoothMotionSseScale(2, 250, 250, 150), 2);
  assert.ok(Math.abs(computeSmoothMotionSseScale(2, 325, 250, 150) - 1.5) < 1e-6);
  assert.equal(computeSmoothMotionSseScale(2, 400, 250, 150), 1);
  assert.equal(computeSmoothMotionSseScale(2, 600, 250, 150), 1);
  assert.equal(computeSmoothMotionSseScale(1, 10, 250, 150), 1);
});

test("V2-W4A packHierarchyViewUniform packs peripherySseBoost in camera_position.w and zeros ortho", () => {
  const planes = Array.from({ length: 6 }, () => [0, 0, -1, 100]);
  const persp = {
    kind: "perspective",
    cameraPosition: [1, 2, 3],
    frustumPlanes: planes,
    viewportHeight: 1080,
    verticalFovRadians: Math.PI / 3,
    nearPlane: 0.1
  };
  const bytes = packHierarchyViewUniform(persp, 1.5, 64, 16, 1, false, 65535, {
    viewportWidth: 1920,
    peripherySseBoost: 0.35
  });
  const dv = new DataView(bytes.buffer);
  assert.ok(Math.abs(dv.getFloat32(HIERARCHICAL_VIEW_OFFSETS.cameraPosition + 12, true) - 0.35) < 1e-6);

  const ortho = {
    kind: "orthographic",
    cameraPosition: [1, 2, 3],
    frustumPlanes: planes,
    viewportHeight: 1080,
    verticalWorldSize: 20
  };
  const orthoBytes = packHierarchyViewUniform(ortho, 1.5, 64, 16, 1, false, 65535, {
    viewportWidth: 1920,
    peripherySseBoost: 0.35
  });
  const orthoDv = new DataView(orthoBytes.buffer);
  assert.equal(orthoDv.getFloat32(HIERARCHICAL_VIEW_OFFSETS.cameraPosition + 12, true), 0);
});
