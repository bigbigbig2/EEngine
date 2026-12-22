import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import { fsr3AccumulateShader } from "../../.test-dist/render/passes/fsr3/Fsr3AccumulateShader.js";
import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "../../.test-dist/shaders/native/native_environment_sample.js";
import {
  NATIVE_GI_DIFFUSE_WGSL,
  nativeGiDiffuseWgsl
} from "../../.test-dist/shaders/native/native_surface.js";
import {
  opaqueDeferredEnvGiWgsl,
  opaqueDeferredHalfResGiWgsl,
  opaqueDeferredLocalLightWgsl,
  opaqueDeferredLocalVsmMaskWgsl,
  opaqueDeferredSunShadowWgsl
} from "../../.test-dist/shaders/opaque_deferred_lighting.js";

const ENV_PROFILE = {
  physicalSun: true,
  globalIllumination: true,
  localLights: true,
  localShadows: true,
  localContactShadows: true,
  ambientOcclusion: "directional",
  reflections: "base-coat"
};

test("M4: Pass 2B Env/GI and Pass 2G Half-Res GI emit clean f32 fallback, valid f16 paths, and zero-loss dead-IBL skips", () => {
  const f32Code = opaqueDeferredEnvGiWgsl(ENV_PROFILE, NATIVE_GI_DIFFUSE_WGSL, false);
  const f16Code = opaqueDeferredEnvGiWgsl(ENV_PROFILE, "", true);
  const halfGiF32 = opaqueDeferredHalfResGiWgsl(NATIVE_GI_DIFFUSE_WGSL, false);
  const halfGiF16 = opaqueDeferredHalfResGiWgsl(nativeGiDiffuseWgsl(true), true);

  for (const code of [f32Code, halfGiF32]) {
    assert.doesNotMatch(code, /\benable\s+f16\s*;/);
    assert.doesNotMatch(code.replace(/\/\/[^\n]*/g, ""), /\bvec[234]<f16>|\bf16\b/);
  }
  for (const code of [f16Code, halfGiF16]) {
    assert.match(code.trimStart(), /^enable\s+f16\s*;/);
    assert.match(code, /\bvec4<f16>/);
    assert.doesNotMatch(code, /vec[234]<f16>\(\s*unpack2x16float/);
  }

  for (const code of [f32Code, f16Code]) {
    assert.match(code, /deferred_upsample_half_gi\(/);
    assert.match(code, /if\s*\(gi_weight < 0\.9999\)/);
    assert.match(code, /if\s*\(gi_fade < 0\.9999 \|\| gi_far_fade > 1\.0e-4 \|\| base_spec_occ > 1\.0e-4\)/);
    assert.match(code, /if\s*\(gi_fade < 0\.9999 \|\| gi_far_fade > 1\.0e-4 \|\| coat_spec_occ > 1\.0e-4\)/);
  }
});

test("M4: Pass 2A decouples Local VSM mask from OpenPBR BRDF, combines contact shadow before mask read, and skips zero DRAM writes", () => {
  const localCode = opaqueDeferredLocalLightWgsl(ENV_PROFILE);
  const contactIdx = localCode.indexOf("local_contact_shadow_mask, cs_coord");
  const vsmIdx = localCode.indexOf("local_vsm_vis_mask[");
  assert.ok(contactIdx > 0 && vsmIdx > 0, "both local contact shadow and precomputed Local VSM mask must be present");
  assert.ok(contactIdx < vsmIdx, "1-tap local contact shadow must run before Local VSM mask lookup");
  assert.doesNotMatch(localCode, /vsm_sample_local_shadow\(/);
  assert.match(localCode, /var<storage, read> lighting_directory/);
  assert.match(localCode, /if\s*\(dist2 >= bound \* bound\)/);
  assert.match(localCode, /1\.0 \/ \(distance_effective \* distance_effective\)/);
  assert.match(localCode, /if\s*\(pre_range\.count == 0u\)/);
  assert.match(localCode, /textureStore\(local_direct_out,/);

  const maskCode = opaqueDeferredLocalVsmMaskWgsl();
  assert.match(maskCode, /vsm_sample_local_shadow\(/);
  assert.match(maskCode, /var<storage, read> lighting_directory/);
  assert.doesNotMatch(maskCode, /re_direct_physical\(/);
});

test("M4: Pass 2B isolates VSM VGPRs into zero-V5 Sun Shadow Pass and gates Sun VSM at night when sun_active is false", () => {
  const noShadowCode = opaqueDeferredEnvGiWgsl({ ...ENV_PROFILE, sunShadows: false, clouds: false }, NATIVE_GI_DIFFUSE_WGSL, false);
  assert.doesNotMatch(noShadowCode, /vsm_sample_directional\(/);
  assert.doesNotMatch(noShadowCode, /sun_shadow_mask/);
  const shadowPass2B = opaqueDeferredEnvGiWgsl({ ...ENV_PROFILE, sunShadows: true, vsmFilter: "pcf", clouds: true }, NATIVE_GI_DIFFUSE_WGSL, false);
  assert.doesNotMatch(shadowPass2B, /vsm_sample_directional\(/);
  assert.match(shadowPass2B, /sun_shadow_mask/);
  const sunShadowCode = opaqueDeferredSunShadowWgsl("stable-pcf");
  assert.match(sunShadowCode, /vsm_sample_directional\(/);
  assert.match(sunShadowCode, /sun_active/);
});

test("M4: FSR3 Accumulate history_sample uses bit-exact 1-tap fast path & 12-tap polynomial Lanczos2", () => {
  for (const foliage of [false, true]) {
    const code = fsr3AccumulateShader(foliage);
    const bodyMatch = code.match(/fn history_sample\(uv: vec2f\) -> vec4f \{[\s\S]*?\n\}/);
    assert.ok(bodyMatch, "history_sample function must exist");
    const body = bodyMatch[0];
    assert.match(body, /let nearest = round\(sample\);/);
    assert.match(body, /if\s*\(all\(abs\(sample - nearest\) < vec2f\(1\.0e-4\)\)\)/);
    assert.match(body, /lanczos2_approx_sq\(/);
    assert.match(body, /if\s*\(outer_row && \(col == 0 \|\| col == 3\)\)/);
    assert.doesNotMatch(body, /\blanczos2\(/, "history_sample must not call trig lanczos2()");
  }
});

test("M4: specular environment atlas computes oct_encode once and skips redundant integer mip fetch", () => {
  const fnMatch = NATIVE_ENVIRONMENT_SAMPLE_WGSL.match(
    /fn sample_native_environment_atlas\([\s\S]*?\n\}/
  );
  assert.ok(fnMatch, "sample_native_environment_atlas must exist");
  const body = fnMatch[0];
  assert.equal((body.match(/oct_encode\(/g) ?? []).length, 1);
  assert.match(body, /if\s*\(lower >= maximum \|\| frac <= 1\.0e-4\)/);
});

test("Ordered scans and MicroNTC keep block ownership independent of hardware lane ordering", async () => {
  const { prefixScan64ExclusiveWgsl, prefixScan256Vec2InclusiveWgsl } = await import("../../.test-dist/shaders/subgroup_primitives.js");
  const { microNtcExecutionPlan, fusedMicroNtcGuidedBcWgsl } = await import("../../.test-dist/shaders/gpu_bc_encoder/fused_micro_ntc_guided_bc.js");
  for (const code of [prefixScan64ExclusiveWgsl("scan", "count", "offset", "total"), prefixScan256Vec2InclusiveWgsl("scan", "count", "offset", "total")]) {
    assert.match(code, /scan_vals\[lane\] =/);
    assert.doesNotMatch(code, /subgroup/);
  }
  assert.equal(microNtcExecutionPlan(true, true).blocksPerWorkgroup, 4);
  assert.equal(microNtcExecutionPlan(true, true, 8, 32).blocksPerWorkgroup, 4);
  assert.equal(microNtcExecutionPlan(true, false, 32, 32).blocksPerWorkgroup, 4);
  assert.equal(microNtcExecutionPlan(false, true, 32, 32).blocksPerWorkgroup, 4);
  const code = fusedMicroNtcGuidedBcWgsl(false, true);
  assert.ok(code.includes("let blkInWg = (sg_id * sg_width + sg_lane) >> 3u;"));
  assert.ok(code.includes("let laneInBlk = sg_lane & 7u;"));
  for (const width of [8, 16, 32, 64, 128]) {
    assert.equal(microNtcExecutionPlan(true, true, width, width).blocksPerWorkgroup, 8);
    const blocks = Array.from({ length: 8 }, () => new Set());
    for (let local = 0; local < 64; local++) {
      const permuted = (local * 29 + 3) % 64;
      const subgroup = Math.floor(permuted / width), lane = permuted % width;
      blocks[(subgroup * width + lane) >> 3].add(lane & 7);
    }
    assert.ok(blocks.every(block => block.size === 8));
  }
});
