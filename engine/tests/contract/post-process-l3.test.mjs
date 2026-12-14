import assert from "node:assert/strict";
import test from "node:test";
import {
  createDefaultContactShadowSettings
} from "../../.test-dist/render/lighting/SunShadowPass.js";
import {
  LOCAL_EXPOSURE_GRID_X,
  LOCAL_EXPOSURE_GRID_Y,
  LOCAL_EXPOSURE_GRID_Z,
  LOCAL_EXPOSURE_WGSL,
  LocalExposurePass
} from "../../.test-dist/render/post/LocalExposurePass.js";
import {
  FINAL_PIXEL_CONTACT_SHADOW_UNUSED,
  FINAL_PIXEL_LIGHTING_RANGES_BYTES,
  planFinalPixelLightingDirectory
} from "../../.test-dist/gpu/FinalPixelAbi.js";
import { FrameGraph } from "../../.test-dist/framegraph/FrameGraph.js";

globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUBufferUsage ??= { STORAGE: 0x80, UNIFORM: 0x40, COPY_DST: 0x08 };
const { nativeLocalLighting } = await import("../../.test-dist/shaders/native/native_local_lighting.js");
const { NATIVE_LOCAL_CONTACT_SHADOW_BINDING } = await import("../../.test-dist/shaders/native/native_surface.js");

test("SunShadowPass (Card H2) retires BendScreenSpaceShadowsPass while keeping ContactShadowSettings defaults", () => {
  const defaults = createDefaultContactShadowSettings();
  assert.equal(defaults.enabled, "auto");
  assert.ok(defaults.surfaceThickness > 0 && defaults.surfaceThickness < 0.1);
});

test("FinalPixelAbi packs 80 B lighting_ranges with 4 hero contact shadow tuples", () => {
  assert.equal(FINAL_PIXEL_LIGHTING_RANGES_BYTES, 80);
  const limits = {
    minStorageBufferOffsetAlignment: 256,
    maxBufferSize: 256 * 1024 * 1024,
    maxStorageBufferBindingSize: 128 * 1024 * 1024
  };
  const planDefault = planFinalPixelLightingDirectory(limits, 4, 4, 0);
  assert.equal(planDefault.words.length, 20);
  assert.equal(planDefault.words[16], FINAL_PIXEL_CONTACT_SHADOW_UNUSED);
  assert.equal(planDefault.words[19], FINAL_PIXEL_CONTACT_SHADOW_UNUSED);

  const planActive = planFinalPixelLightingDirectory(limits, 4, 4, 0, undefined, [
    0,
    (1 << 24) | 2,
    5,
    FINAL_PIXEL_CONTACT_SHADOW_UNUSED
  ]);
  assert.equal(planActive.words[16], 0);
  assert.equal(planActive.words[17], ((1 << 24) | 2) >>> 0);
  assert.equal(planActive.words[18], 5);
  assert.equal(planActive.words[19], FINAL_PIXEL_CONTACT_SHADOW_UNUSED);
});

test("NativeSurface local contact shadow WGSL & LocalExposurePass 64x36x32 A5 contract", () => {
  assert.equal(NATIVE_LOCAL_CONTACT_SHADOW_BINDING, 26);
  const wgsl = nativeLocalLighting(true, true, true).source;
  assert.match(wgsl, /local_contact_tuples/u);
  assert.match(wgsl, /local_contact_shadow_mask/u);

  assert.equal(LOCAL_EXPOSURE_GRID_X, 64);
  assert.equal(LOCAL_EXPOSURE_GRID_Y, 36);
  assert.equal(LOCAL_EXPOSURE_GRID_Z, 32);
  assert.match(LOCAL_EXPOSURE_WGSL, /atomicAdd/u);
  assert.match(LOCAL_EXPOSURE_WGSL, /fn blur_x/u);
  assert.match(LOCAL_EXPOSURE_WGSL, /fn blur_y/u);
  assert.match(LOCAL_EXPOSURE_WGSL, /fn blur_z/u);

  const mockDevice = {};
  const le = new LocalExposurePass(mockDevice);
  const graph = new FrameGraph();
  const s = graph.import_resource("s", { kind: "imported", label: "s" });
  const a = graph.import_resource("a", { kind: "imported", label: "a" });
  const p = graph.import_resource("p", { kind: "imported", label: "p" });
  assert.equal(
    le.addToGraph(graph, {
      scene: s,
      adaptedExposure: a,
      preExposure: p,
      width: 1920,
      height: 1080,
      enabled: false
    }),
    null,
    "A5: disabled LocalExposurePass must emit 0 passes"
  );
  assert.equal(graph.compile().dump().passes.length, 0);
  le.destroy();
});
