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
  FINAL_PIXEL_LIGHTING_RANGES_BYTES,
  planFinalPixelLightingDirectory
} from "../../.test-dist/gpu/FinalPixelAbi.js";
import { FrameGraph } from "../../.test-dist/framegraph/FrameGraph.js";
import { LOCAL_VSM_LIGHT_HEADER_BYTES, LOCAL_VSM_FACE_PROJ_BYTES } from "../../.test-dist/gpu/GpuLocalVsmAbi.js";

globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUBufferUsage ??= { STORAGE: 0x80, UNIFORM: 0x40, COPY_DST: 0x08 };

test("SunShadowPass (Card H2) retires BendScreenSpaceShadowsPass while keeping ContactShadowSettings defaults", () => {
  const defaults = createDefaultContactShadowSettings();
  assert.equal(defaults.enabled, "auto");
  assert.ok(defaults.surfaceThickness > 0 && defaults.surfaceThickness < 0.1);
});

test("FinalPixelAbi publishes only real lookup, VSM and local shadow ranges", () => {
  assert.equal(FINAL_PIXEL_LIGHTING_RANGES_BYTES, 48);
  const limits = {
    minStorageBufferOffsetAlignment: 256,
    maxBufferSize: 256 * 1024 * 1024,
    maxStorageBufferBindingSize: 128 * 1024 * 1024
  };
  const plan = planFinalPixelLightingDirectory(limits, 4, 4, 0, {lightCount:2,faceCount:7});
  assert.equal(plan.words.length, 12);
  assert.deepEqual([...plan.words.subarray(0,4)],[plan.lookupOffset / 4,4,plan.descriptorOffset / 4,4]);
  assert.equal(plan.words[5], plan.filterNoiseOffset / 4);
  assert.deepEqual([...plan.words.subarray(8)], [plan.localShadowHeaderOffset / 4, 2, plan.localShadowFaceOffset / 4, 7]);
  assert.equal(plan.localShadowHeaderBytes, 2 * LOCAL_VSM_LIGHT_HEADER_BYTES);
  assert.equal(plan.localShadowFaceBytes, 7 * LOCAL_VSM_FACE_PROJ_BYTES);
  assert.equal(plan.bytes, plan.localShadowFaceOffset + plan.localShadowFaceBytes);
});

test("LocalExposurePass 64x36x32 production contract", () => {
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
