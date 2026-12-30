/**
 * Track 1A & 1B Unit Test:
 * - Complete RenderDebugView diagnostic suite (AO crash fix, outdoor zenith exposure + sRGB display mapping,
 *   5 unlocked G-Buffer/Lighting views, 4 new surgical lighting/shadow views, 0 production overhead).
 * - MegaLights v2 deterministic LocalVSM split, false screen-space self-occlusion removal, moving-light
 *   LocalVSM bypass, 2x2 cross-quad pre-fill, and 3-level variance-guided À-Trous denoiser without black-crush.
 */
import test from "node:test";
import assert from "node:assert/strict";
import "../webgpu-test-globals.mjs";
import {
  RENDER_DEBUG_VIEW_OPTIONS,
  RenderDebugView,
  getRenderDebugViewStatus,
  isRenderableRenderDebugView,
} from "../../.test-dist/debug/RenderDebugView.js";
import {
  NATIVE_SURFACE_DEBUG_MODE,
  isNativeSurfaceRgbDebugMode,
  nativeSurfaceDebugMode,
} from "../../.test-dist/debug/NativeSurfaceDebug.js";
import { nativeSurfaceDebugWgsl } from "../../.test-dist/shaders/render_debug_view.js";
import { RenderDebugViewPass } from "../../.test-dist/render/passes/RenderDebugViewPass.js";
import { opaqueDeferredEnvGiWgsl } from "../../.test-dist/shaders/opaque_deferred_lighting.js";
import {
  megaLightsV2LocalVsmStochWgsl,
  megaLightsV2ReblurLiteWgsl,
  megaLightsV2StochRayGenWgsl,
  megaLightsV2TemporalAccumWgsl,
  megaLightsV2WideDiffuseFilterWgsl,
} from "../../.test-dist/shaders/lighting/megalights_v2.js";

test("RenderDebugView unlocks 5 G-Buffer/IBL views and adds 4 surgical direct/split diagnostic views", () => {
  const expectedSupported = [
    [RenderDebugView.Metallic, NATIVE_SURFACE_DEBUG_MODE.metallic, "Metallic"],
    [RenderDebugView.Occlusion, NATIVE_SURFACE_DEBUG_MODE.occlusion, "Occlusion"],
    [RenderDebugView.Emissive, NATIVE_SURFACE_DEBUG_MODE.emissive, "Emissive"],
    [RenderDebugView.IndirectDiffuse, NATIVE_SURFACE_DEBUG_MODE.indirectDiffuse, "Diffuse IBL"],
    [RenderDebugView.IndirectSpecular, NATIVE_SURFACE_DEBUG_MODE.indirectSpecular, "Specular IBL"],
    [RenderDebugView.DirectSun, NATIVE_SURFACE_DEBUG_MODE.directSun, "Direct · Sun"],
    [RenderDebugView.SunShadowVisibility, NATIVE_SURFACE_DEBUG_MODE.sunShadowVisibility, "Direct · Sun Shadow Vis"],
    [RenderDebugView.DirectLocal, NATIVE_SURFACE_DEBUG_MODE.directLocal, "Direct · Local / MegaLights"],
    [RenderDebugView.LightingTotalSplit, NATIVE_SURFACE_DEBUG_MODE.lightingTotalSplit, "Lighting · Direct vs Indirect RGB"],
  ];

  const allViews = new Set(Object.values(RenderDebugView));
  const seenModes = new Set();
  for (const [view, expectedMode, expectedLabel] of expectedSupported) {
    assert.equal(allViews.has(view), true, `${view} must be in RenderDebugView`);
    assert.equal(isRenderableRenderDebugView(view), true, `${view} must be renderable ("supported")`);
    const option = getRenderDebugViewStatus(view);
    assert.equal(option.status, "supported");
    assert.equal(option.label, expectedLabel);
    const mode = nativeSurfaceDebugMode(view);
    assert.equal(mode, expectedMode);
    assert.ok(mode >= 18 && mode <= 26, `expected mode in 18..26, got ${mode}`);
    assert.equal(seenModes.has(mode), false, `duplicate native debug mode ${mode}`);
    seenModes.add(mode);
    assert.equal(isNativeSurfaceRgbDebugMode(mode), true);
    assert.match(nativeSurfaceDebugWgsl(mode), /return vec4f\(sample\.rgb, 1\.0\);/);
  }

  assert.equal(
    RENDER_DEBUG_VIEW_OPTIONS.filter((o) => o.view === RenderDebugView.DirectLocal).length,
    1
  );
});

test("RenderDebugViewPass.preparePipelines prepares inactive, scalar, and directional AO pipelines together", async () => {
  const preparedLabels = [];
  const mockGraphics = {
    device: {},
    render_pipelines: {
      async prepare(descriptor) {
        preparedLabels.push(descriptor.label);
      },
    },
  };
  const pass = new RenderDebugViewPass(mockGraphics);
  await pass.preparePipelines(RenderDebugView.AmbientOcclusion, true, "scalar");

  assert.ok(
    preparedLabels.includes("Render debug/Screen AO inactive"),
    `missing inactive AO pipeline in [${preparedLabels.join(", ")}]`
  );
  assert.ok(
    preparedLabels.includes("Render debug/Scalar AO"),
    `missing scalar AO pipeline in [${preparedLabels.join(", ")}]`
  );
  assert.ok(
    preparedLabels.includes("Render debug/Screen AO"),
    `missing directional AO pipeline in [${preparedLabels.join(", ")}]`
  );
});

test("opaqueDeferredEnvGiWgsl emits calibrated sRGB diagnostic modes only when debugView is active", () => {
  const baseProfile = {
    globalIllumination: true,
    reflections: "base",
    physicalSun: true,
    sunShadows: true,
    ambientOcclusion: "fast",
  };
  const prodWgsl = opaqueDeferredEnvGiWgsl({ ...baseProfile, debugView: false }, "", false);
  assert.doesNotMatch(prodWgsl, /dbg_sun_vis/);
  assert.doesNotMatch(prodWgsl, /dbg_tonemap/);

  const debugWgsl = opaqueDeferredEnvGiWgsl({ ...baseProfile, debugView: true }, "", false);
  assert.match(debugWgsl, /ref_lum > 8\.0/);
  assert.match(debugWgsl, /2\.51 \* x_tm \+ 0\.03/);
  assert.match(debugWgsl, /0\.0031308/);
  for (let mode = 18; mode <= 26; mode++) {
    assert.match(debugWgsl, new RegExp(`case ${mode}u:`));
  }
});

test("MegaLights v2 removes screen-space false self-occlusion, guards moving LocalVSM, and applies 3-level À-Trous without black-crush", () => {
  const rayGenWgsl = megaLightsV2StochRayGenWgsl(true, false, true);
  assert.doesNotMatch(rayGenWgsl, /ml_screen_near_occluded/);
  assert.match(rayGenWgsl, /ML_FLAG_LIGHTS_MOVED/);
  assert.match(rayGenWgsl, /s\.radius\s*>\s*0\.25/);

  const localVsmWgsl = megaLightsV2LocalVsmStochWgsl(false);
  assert.match(localVsmWgsl, /ML_FLAG_LIGHTS_MOVED/);

  const temporalStaticWgsl = megaLightsV2TemporalAccumWgsl(true);
  const temporalReprojWgsl = megaLightsV2TemporalAccumWgsl(false);
  assert.match(temporalStaticWgsl, /fill_d/);
  assert.match(temporalStaticWgsl, /log\(vec3f\(1\.0\) \+ excess\)/);
  assert.match(temporalReprojWgsl, /want_quad_share/);
  assert.match(temporalReprojWgsl, /log\(vec3f\(1\.0\) \+ excess\)/);

  const wideAtrousWgsl = megaLightsV2WideDiffuseFilterWgsl();
  assert.match(wideAtrousWgsl, /ml_atrous_step1_eval/);
  assert.match(wideAtrousWgsl, /sx \* 2/);

  const reblurWgsl = megaLightsV2ReblurLiteWgsl(false, false);
  assert.match(reblurWgsl, /array<u32, 576>/);
  assert.match(reblurWgsl, /in_cnt >= 6u && in_mean > 0\.08/);
});
