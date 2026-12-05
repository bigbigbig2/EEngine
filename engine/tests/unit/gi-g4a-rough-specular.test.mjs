import assert from "node:assert/strict";
import test from "node:test";
import {
  GI_ROUGH_SPEC_MAX_RAYS_PERF,
  GI_ROUGH_SPEC_MAX_RAYS_QUALITY,
  GI_ROUGH_SPEC_MAX_SH_ITEMS,
  GI_ROUGH_SPEC_R_HI,
  GI_ROUGH_SPEC_R_LO,
  GI_ROUGH_SPEC_TIER_BASELINE,
  GI_ROUGH_SPEC_TIER_PROBE_SH,
  GI_ROUGH_SPEC_TIER_WORLD_TRACE,
  GI_ROUGH_SPEC_UNIFORM_SLOTS,
  GI_ROUGH_SPEC_UNIFORM_STRIDE,
  giRoughSpecularApplyShWgsl,
  giRoughSpecularClassifyTier,
  giRoughSpecularClassifyWgsl,
  giRoughSpecularConfidence,
  giRoughSpecularPrepareWgsl,
  giRoughSpecularTraceWgsl,
} from "../../.test-dist/shaders/gi/gi_rough_specular.js";

test("G4a giRoughSpecularClassifyTier partitions roughness cleanly into World SDF+WRC and Probe SH tiers", () => {
  assert.equal(giRoughSpecularClassifyTier(Number.NaN), GI_ROUGH_SPEC_TIER_BASELINE);
  assert.equal(giRoughSpecularClassifyTier(-0.01), GI_ROUGH_SPEC_TIER_BASELINE);

  // Modular Lumen G4a-v2: glossy (0.0..0.25) and mid-rough (0.25..0.60) misses both trace World SDF + WRC.
  assert.equal(giRoughSpecularClassifyTier(0.0), GI_ROUGH_SPEC_TIER_WORLD_TRACE);
  assert.equal(giRoughSpecularClassifyTier(0.12), GI_ROUGH_SPEC_TIER_WORLD_TRACE);
  assert.equal(giRoughSpecularClassifyTier(GI_ROUGH_SPEC_R_LO), GI_ROUGH_SPEC_TIER_WORLD_TRACE);
  assert.equal(giRoughSpecularClassifyTier(0.42), GI_ROUGH_SPEC_TIER_WORLD_TRACE);
  assert.equal(giRoughSpecularClassifyTier(GI_ROUGH_SPEC_R_HI - 1e-4), GI_ROUGH_SPEC_TIER_WORLD_TRACE);

  assert.equal(giRoughSpecularClassifyTier(GI_ROUGH_SPEC_R_HI), GI_ROUGH_SPEC_TIER_PROBE_SH);
  assert.equal(giRoughSpecularClassifyTier(0.85), GI_ROUGH_SPEC_TIER_PROBE_SH);
  assert.equal(giRoughSpecularClassifyTier(1.0), GI_ROUGH_SPEC_TIER_PROBE_SH);
});

test("G4a giRoughSpecularConfidence ramps smoothly across [0, 1] and stays bounded", () => {
  assert.equal(giRoughSpecularConfidence(Number.NaN, true), 0);
  const cGlossy = giRoughSpecularConfidence(0.0, true);
  const cMid = giRoughSpecularConfidence(0.30, true);
  const cHi = giRoughSpecularConfidence(GI_ROUGH_SPEC_R_HI - 1e-4, true);
  assert.ok(cGlossy >= 0.49 && cMid > cGlossy && cHi > cMid && cHi <= 0.86);

  const shLo = giRoughSpecularConfidence(GI_ROUGH_SPEC_R_HI, false);
  const shHi = giRoughSpecularConfidence(1.0, false);
  assert.ok(shLo >= 0.69 && shHi > shLo && shHi <= 0.91);
});

test("G4a WGSL contract: 4 entry points, VNDF + WRC handoff, anchor A2/A3/A7 bounds, zero sssr_intersect coupling", () => {
  const classify = giRoughSpecularClassifyWgsl();
  const prepare = giRoughSpecularPrepareWgsl();
  const traceAuth = giRoughSpecularTraceWgsl(false);
  const tracePhys = giRoughSpecularTraceWgsl(true);
  const applySh = giRoughSpecularApplyShWgsl();

  assert.match(classify, /fn gi_rough_spec_classify/);
  assert.match(classify, /workgroupBarrier\(\);/, "4x2 bilateral subtile must synchronize workgroup cache uniformly");
  assert.match(classify, /if rawAlpha > 1e-4 \{ return; \}/, "must preserve SSSR screen hits");
  assert.match(classify, /if roughness < rLo \{ return; \}/, "must guard negative/NaN roughness below rLo");
  assert.match(classify, /sssr_reflection\(/, "glossy/mid misses must use MIT GGX VNDF perturbation");
  assert.match(classify, /gi_rough_eval_sh_channel/, "Tier 3 must evaluate Screen Probe SH-L1");

  assert.match(prepare, /fn gi_rough_spec_prepare/);
  assert.match(prepare, /min\(gi_rs_counters\[0\], gi_rs_limits\.x\)/, "anchor A7 bounded trace indirect");
  assert.match(prepare, /min\(gi_rs_counters\[1\], gi_rs_limits\.y\)/, "anchor A7 bounded SH indirect");

  for (const trace of [traceAuth, tracePhys]) {
    assert.match(trace, /fn gi_rough_spec_trace/);
    assert.match(trace, /gi_world_trace\(/, "anchor A2 world trace entry");
    assert.match(trace, /gi_world_radiance\(/, "anchor A2 world radiance entry");
    assert.match(trace, /gi_wrc_has_ready\(/, "must check WRC readiness before near-field truncation");
    assert.match(trace, /gi_wrc_sample\(/, "must hand off far rays to WRC");
    assert.match(trace, /if !ok \{ return; \}/, "anchor A3 unknown/unready preserves raw.a=0");
  }
  assert.match(tracePhys, /atmosphere_sky/, "physical sky variant must sample atmosphere");

  assert.match(applySh, /fn gi_rough_spec_apply_sh/);
  assert.match(applySh, /textureStore\(gi_rs_raw_out/);

  assert.equal(GI_ROUGH_SPEC_R_LO, 0.0);
  assert.equal(GI_ROUGH_SPEC_MAX_RAYS_PERF, 16384);
  assert.equal(GI_ROUGH_SPEC_MAX_RAYS_QUALITY, 24576);
  assert.equal(GI_ROUGH_SPEC_MAX_SH_ITEMS, 16384);
});

test("G4a multi-View safety: NaN guards, r32float rayLength binding, and 16-slot uniform ring", () => {
  const classify = giRoughSpecularClassifyWgsl();
  const traceAuth = giRoughSpecularTraceWgsl(false);
  const applySh = giRoughSpecularApplyShWgsl();

  assert.match(classify, /if !\(nLen2 > 1e-8\) \{ return; \}/, "must guard zero-length normal against NaN");
  assert.match(classify, /if !\(vLen2 > 1e-8\) \{ return; \}/, "must guard zero-length view vector against NaN");
  assert.match(classify, /if !\(dot\(reflDir, normal\) > 0\.01\) \{ return; \}/, "must reject NaN reflection dot");
  assert.match(traceAuth, /texture_storage_2d<r32float, write>/, "rayLength binding must match SSSR r32float");
  assert.match(traceAuth, /vec3f\(65504\.0\)/, "trace store must clamp f16 radiance");
  assert.match(applySh, /vec3f\(65504\.0\)/, "SH store must clamp f16 radiance");
  assert.equal(GI_ROUGH_SPEC_UNIFORM_SLOTS, 16);
  assert.equal(GI_ROUGH_SPEC_UNIFORM_STRIDE, 256);
});
