import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import {
  OPAQUE_DEFERRED_CLOSURE_POOL_BINDING,
  OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW,
  OPAQUE_DEFERRED_FRAME_TAG_MASK,
  OPAQUE_DEFERRED_FRAME_TAG_SHIFT,
  OPAQUE_DEFERRED_FAST_STRIDE_BYTES,
  OPAQUE_DEFERRED_RT0_FORMAT,
  OPAQUE_DEFERRED_RT1_FORMAT,
  OPAQUE_DEFERRED_RT2_FORMAT,
  DEFERRED_SURFACE_READ_NORMAL_WGSL
} from "../../.test-dist/shaders/deferred_surface_read.js";
import {
  HZB_FORMAT,
  HZB_FORMAT_REVISION,
  HZB_COMPUTE_PASSES_PER_BUILD
} from "../../.test-dist/render/HierarchicalZBuffer.js";
import {
  HZB_FROM_DEPTH_COMPUTE_WGSL,
  HZB_REDUCE_COMPUTE_WGSL,
  HZB_SPD_MIPS_PER_PASS,
  HZB_WORKGROUP_SIZE
} from "../../.test-dist/shaders/hzb_reduce.js";
import {
  sunShadowClassifyAndPreMarchWgsl
} from "../../.test-dist/shaders/lighting/sun_shadow_v2.js";
import {
  INLINE_VBAO_HALF_TEX_FORMAT,
  INLINE_VBAO_LDS_DEPTH_BYTES,
  INLINE_VBAO_MAX_THICKNESS_M,
  INLINE_VBAO_MICRO_RADIUS_M,
  INLINE_VBAO_PARAMS_BYTES,
  inlineVbaoDiagnosticWgsl,
  vbaoHalfResComputeWgsl
} from "../../.test-dist/shaders/ao/inline_vbao.js";
import { AO_PROFILES } from "../../.test-dist/render/ao/AmbientOcclusionSettings.js";
import {
  NATIVE_TSR_1X_FUSED_WGSL,
  NATIVE_TSR_1X_BLOCK_SHADING_WGSL,
  NATIVE_TSR_PREPARE_WGSL,
  NATIVE_TSR_BLOCK_SHADING_WGSL,
  NATIVE_TSR_ACCUMULATE_WGSL
} from "../../.test-dist/render/temporal/NativeTaaRuntime.js";
import { opaqueDeferredEnvGiWgsl, opaqueDeferredSunShadowWgsl } from "../../.test-dist/shaders/opaque_deferred_lighting.js";
import { NATIVE_GI_DIFFUSE_WGSL } from "../../.test-dist/shaders/native/native_surface.js";

test("W1.1: Unified SPD Depth Pyramid uses rg32float, 4 mips/dispatch, and conservative odd halo", () => {
  assert.equal(HZB_FORMAT, "rg32float");
  assert.equal(HZB_FORMAT_REVISION, 4);
  assert.equal(HZB_COMPUTE_PASSES_PER_BUILD, 1);
  assert.equal(HZB_SPD_MIPS_PER_PASS, 4);
  assert.equal(HZB_WORKGROUP_SIZE, 16);

  for (const code of [HZB_FROM_DEPTH_COMPUTE_WGSL, HZB_REDUCE_COMPUTE_WGSL]) {
    assert.match(code, /@workgroup_size\(16, 16, 1\)/);
    assert.match(code, /texture_storage_2d<rg32float, write>/);
    assert.match(code, /var<workgroup> lds0: array<vec2f, 529>/);
    assert.match(code, /var<workgroup> lds1: array<vec2f, 121>/);
    assert.match(code, /var<workgroup> lds2: array<vec2f, 25>/);
    const outCount = (code.match(/texture_storage_2d<rg32float, write>/g) ?? []).length;
    assert.equal(outCount, 4, "must stay within WebGPU Core <= 4 storage textures");
  }
});

test("W1.2 + W2.4: Split Unified MRT reserves non-overlapping ReceivesShadow bit 24 and 7-bit frame_tag", () => {
  assert.equal(OPAQUE_DEFERRED_RT0_FORMAT, "rgba8unorm");
  assert.equal(OPAQUE_DEFERRED_RT1_FORMAT, "rgba8unorm");
  assert.equal(OPAQUE_DEFERRED_RT2_FORMAT, "rg32uint");
  assert.equal(OPAQUE_DEFERRED_CLOSURE_POOL_BINDING, 10);
  assert.equal(OPAQUE_DEFERRED_FAST_STRIDE_BYTES, 16);
  assert.equal(OPAQUE_DEFERRED_FRAME_TAG_SHIFT, 25);
  assert.equal(OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW, 0x01000000);
  assert.equal(OPAQUE_DEFERRED_FRAME_TAG_MASK, 0x7f);
  assert.equal(
    OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW & ((OPAQUE_DEFERRED_FRAME_TAG_MASK << OPAQUE_DEFERRED_FRAME_TAG_SHIFT) >>> 0),
    0
  );
  assert.match(DEFERRED_SURFACE_READ_NORMAL_WGSL, /fn deferred_read_mapped_normal\(/);
});

test("W1.2: Pass 2B stays <= 16 WebGPU Core sampled textures even with all features active", () => {
  const fullProfile = {
    physicalSun: true,
    sunShadows: true,
    vsmFilter: "stable-pcf",
    clouds: true,
    bendSss: true,
    globalIllumination: true,
    localLights: true,
    localShadows: true,
    localContactShadows: true,
    ambientOcclusion: "directional",
    reflections: "base-coat"
  };
  const wgsl = opaqueDeferredEnvGiWgsl(fullProfile, NATIVE_GI_DIFFUSE_WGSL, false);
  const sampledTextures = (
    wgsl.match(/var\s+\w+\s*:\s*texture_(?:2d|2d_array|depth_2d|3d)/g) ?? []
  ).length;
  assert.ok(
    sampledTextures <= 16,
    `Pass 2B sampled textures (${sampledTextures}) must stay <= 16 WebGPU Core limit`
  );
  assert.doesNotMatch(wgsl, /vsm_sample_directional\(/);
  assert.match(wgsl, /sun_shadow_mask/);
  assert.match(wgsl, /cloud_sun_transmittance|cloud_parameters/);
  // Card H/M5 Option 3B: ContactAoPass retired -> ultra-lean half-res VBAO + Pass 2B 6x6 LDS upsample!
  assert.doesNotMatch(wgsl, /var ambient_occlusion\b/);
  assert.match(wgsl, /var vbao_half_in: texture_2d<u32>;/);
  assert.match(wgsl, /var<workgroup> wg_vbao_half: array<vec2u, 36>;/);
  const sunShadowWgsl = sunShadowClassifyAndPreMarchWgsl("stable-pcf", true, false);
  assert.match(sunShadowWgsl, /vsm_sample_directional\(|vsm_sample_smrt_directional\(/);
  assert.match(sunShadowWgsl, /sun_pack_raw/);
});

test("W1.3 (migrated Card H/M5): Ultra-lean half-res 32-bit VBAO + Bitmask-GGX replaces ContactAoPass with 1 KiB LDS halo & 0 B when off", () => {
  assert.equal(INLINE_VBAO_PARAMS_BYTES, 48);
  assert.equal(INLINE_VBAO_LDS_DEPTH_BYTES, 1024);
  assert.equal(INLINE_VBAO_MICRO_RADIUS_M, 0.35);
  assert.equal(INLINE_VBAO_MAX_THICKNESS_M, 0.08);
  assert.equal(INLINE_VBAO_HALF_TEX_FORMAT, "rg32uint");
  assert.equal(AO_PROFILES.fast.format, "rg32uint");
  assert.equal(AO_PROFILES.directional.format, "rg32uint");

  const halfWgsl = vbaoHalfResComputeWgsl();
  assert.match(halfWgsl, /var<workgroup> wg_vbao_depth: array<f32, 256>;/);
  assert.match(halfWgsl, /var vbao_depth_pyramid: texture_2d<f32>;/);
  assert.match(halfWgsl, /vbao_bitmask_ggx_slice/);
  assert.match(halfWgsl, /vbao_conditional_range_split_ratio/);

  const diagWgsl = inlineVbaoDiagnosticWgsl();
  assert.match(diagWgsl, /var<workgroup> wg_vbao_depth: array<f32, 256>;/);
  assert.match(diagWgsl, /vbao_bitmask_ggx_slice/);
  assert.match(diagWgsl, /vbao_conditional_range_split_ratio/);
});

test("W1.4: NativeTaaRuntime unifies 1.00x 2-pass fused and 0.50x..0.99x 3-pass Native TSR v2", () => {
  assert.match(NATIVE_TSR_1X_FUSED_WGSL, /abs\(sample_pos - nearest\) < vec2f\((?:1e-4|2e-3)\)/);
  assert.match(NATIVE_TSR_1X_BLOCK_SHADING_WGSL, /block_memory_out/);
  assert.match(NATIVE_TSR_PREPARE_WGSL, /var<workgroup> tile_depth/);
  assert.match(NATIVE_TSR_PREPARE_WGSL, /dilated_velocity/);
  assert.match(NATIVE_TSR_PREPARE_WGSL, /tsr_meta/);
  assert.match(NATIVE_TSR_BLOCK_SHADING_WGSL, /next_luma_history_out/);
  assert.match(NATIVE_TSR_BLOCK_SHADING_WGSL, /block_memory_out/);
  assert.match(NATIVE_TSR_BLOCK_SHADING_WGSL, /shading_change_out/);
  assert.match(NATIVE_TSR_ACCUMULATE_WGSL, /lanczos2_approx_sq|lanczos2/);
  assert.match(NATIVE_TSR_ACCUMULATE_WGSL, /sample_history_catmull_rom_5tap/);
  assert.match(NATIVE_TSR_ACCUMULATE_WGSL, /next_convergence/);
  assert.match(NATIVE_TSR_ACCUMULATE_WGSL, /abs\(sample_pos - nearest\) < vec2f\((?:1e-4|2e-3)\)/);
});
