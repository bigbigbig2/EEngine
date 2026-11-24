import assert from "node:assert/strict";
import { test } from "node:test";

// gi_screen.js pulls in modules that read WebGPU flag namespaces at load time.
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };
globalThis.GPUMapMode ??= { READ: 1, WRITE: 2 };
globalThis.GPUColorWrite ??= { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 };
const { GI_RADIANCE_SUN_CLAMP, giRadianceCaptureWgsl, giRadianceClampLuminance } = await import(
  "../../.test-dist/shaders/gi/gi_screen.js"
);

test("GI U1 radiance capture ceiling: a multiple of the sun's white-diffuse luminance", () => {
  // Sponza closure sun (linear Rec709 irradiance): luminance 3.15, white diffuse 1.0.
  const sun = [3.829496383666992, 3.024627447128296, 2.4342949390411377];
  const luminance = 0.2126 * sun[0] + 0.7152 * sun[1] + 0.0722 * sun[2];
  assert.ok(Math.abs(giRadianceClampLuminance(sun) - (GI_RADIANCE_SUN_CLAMP * luminance) / Math.PI) < 1e-9);
  assert.ok(Math.abs(giRadianceClampLuminance(sun) - 2.0073) < 1e-3);
  // Linear in the sun; no ceiling without a sun (sky-only, sun disabled).
  assert.ok(Math.abs(giRadianceClampLuminance(sun.map((v) => v * 0.25)) - giRadianceClampLuminance(sun) * 0.25) < 1e-9);
  assert.equal(giRadianceClampLuminance([0, 0, 0]), 0);
  assert.equal(giRadianceClampLuminance([Number.NaN, 0, 0]), 0);
});

test("GI U1 radiance capture: the ceiling applies to scene-referred radiance, not exposed radiance", () => {
  const wgsl = giRadianceCaptureWgsl();
  // Exposure is removed before the luminance test, and the ceiling comes from the frame.
  const divide = wgsl.indexOf("exposed / max(pre_exposure[0]");
  const ceiling = wgsl.indexOf("frame.reserved.z");
  assert.ok(divide > 0 && ceiling > divide, "capture divides by P before reading the ceiling");
  assert.ok(!/GI_RADIANCE_CLAMP\b/.test(wgsl), "no exposed-luminance constant remains");
});
