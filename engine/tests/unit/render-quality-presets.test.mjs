import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import {
  BALANCED_TSR_RENDERER_CONFIG,
  DEFAULT_RENDERER_CONFIG,
  MINIMAL_RENDERER_CONFIG,
  RENDERER_PRESETS,
  RENDER_QUALITY_PRESETS,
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

test("V2-W4A RenderQuality presets preserve 1.00x default and honor explicit renderScale override", () => {
  assert.equal(DEFAULT_RENDERER_CONFIG.renderScale, 1);
  assert.equal(DEFAULT_RENDERER_CONFIG.quality, undefined);

  const defaultMerged = mergeRendererConfig(DEFAULT_RENDERER_CONFIG, {});
  assert.equal(defaultMerged.renderScale, 1);
  assert.equal(defaultMerged.quality, undefined);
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
  assert.equal(std.screenSpaceReflections?.enabled, true);
  assert.equal(std.globalIllumination?.enabled, true);
  assert.deepEqual(resolveRendererPreset("standard"), STANDARD_RENDERER_CONFIG);
  assert.deepEqual(resolveRendererPreset("minimal"), MINIMAL_RENDERER_CONFIG);
  assert.equal(RENDERER_PRESETS.standard, STANDARD_RENDERER_CONFIG);

  // Explicit quality override on top of `preset: "standard"` cleanly switches scale to 1.0x without resetting features.
  const stdQuality = mergeRendererConfig(DEFAULT_RENDERER_CONFIG, {
    preset: "standard",
    quality: "quality",
    globalIllumination: { enabled: false }
  });
  validateRendererConfig(stdQuality);
  assert.equal(stdQuality.renderScale, 1);
  assert.equal(stdQuality.enableVsm, true);
  assert.equal(stdQuality.screenSpaceReflections?.enabled, true);
  assert.equal(stdQuality.globalIllumination?.enabled, false);

  // Minimal preset turns off heavy features cleanly.
  const min = mergeRendererConfig(DEFAULT_RENDERER_CONFIG, { preset: "minimal" });
  validateRendererConfig(min);
  assert.equal(min.renderScale, 1);
  assert.equal(min.enableVsm, false);
  assert.equal(min.enablePhysicalEnvironment, false);
  assert.equal(min.autoExposure, false);
  assert.equal(min.ambientOcclusion?.enabled, false);
  assert.equal(min.screenSpaceReflections?.enabled, false);
  assert.equal(min.globalIllumination?.enabled, false);

  assert.throws(() => validateRendererConfig({ preset: "custom" }), RangeError);
  assert.throws(() => resolveRendererPreset("custom"), RangeError);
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
