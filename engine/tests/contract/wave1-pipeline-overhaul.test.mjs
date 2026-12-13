import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import {
  OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW,
  OPAQUE_DEFERRED_FRAME_TAG_MASK,
  OPAQUE_DEFERRED_FRAME_TAG_SHIFT,
  OPAQUE_DEFERRED_FAST_STRIDE_BYTES,
  OPAQUE_DEFERRED_EXT_STRIDE_BYTES,
  OPAQUE_DEFERRED_RT0_FORMAT,
  OPAQUE_DEFERRED_RT1_FORMAT,
  OPAQUE_DEFERRED_RT2_FORMAT,
  OPAQUE_DEFERRED_RT3_FORMAT,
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
  CONTACT_AO_TILE_INTERIOR,
  CONTACT_AO_UNIFORM_BYTES,
  CONTACT_AO_WG_SIZE,
  contactAoOutputExtent,
  contactAoWgsl
} from "../../.test-dist/shaders/ao/contact_ao.js";
import { AO_PROFILES } from "../../.test-dist/render/ao/AmbientOcclusionSettings.js";
import {
  NATIVE_TAA_WGSL,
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
  assert.equal(OPAQUE_DEFERRED_RT3_FORMAT, "rgba32uint");
  assert.equal(OPAQUE_DEFERRED_FAST_STRIDE_BYTES, 16);
  assert.equal(OPAQUE_DEFERRED_EXT_STRIDE_BYTES, 16);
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
  // W2.4: Directional ContactAO packs depth into rg32uint, removing depth_pyramid from Pass 2B!
  assert.doesNotMatch(wgsl, /var depth_pyramid\b/);
  const sunShadowWgsl = opaqueDeferredSunShadowWgsl("stable-pcf", true);
  assert.match(sunShadowWgsl, /vsm_sample_directional\(/);
  assert.match(sunShadowWgsl, /bend_sss_mask/);
});

test("W1.3: ContactAoPass uses half-res ceil extent, Core r16float/r32uint outputs, and full 16x16 clamped LDS bilateral", () => {
  assert.equal(CONTACT_AO_WG_SIZE, 16);
  assert.equal(CONTACT_AO_TILE_INTERIOR, 16);
  assert.equal(CONTACT_AO_UNIFORM_BYTES, 160);
  assert.deepEqual(contactAoOutputExtent(1920, 1080, "fast"), [960, 540]);
  assert.deepEqual(contactAoOutputExtent(1285, 723, "fast"), [642, 361]);
  assert.deepEqual(contactAoOutputExtent(1285, 723, "reference"), [1285, 723]);
  assert.equal(AO_PROFILES.fast.format, "rg16float");
  assert.equal(AO_PROFILES.performance.format, "rg16float");
  assert.equal(AO_PROFILES.directional.format, "rg32uint");

  const scalarWgsl = contactAoWgsl("fast");
  const dirWgsl = contactAoWgsl("directional");
  assert.match(scalarWgsl, /texture_storage_2d<rg16float, write>/);
  assert.match(scalarWgsl, /deferred_read_mapped_normal\(/);
  assert.match(scalarWgsl, /var<workgroup> wg_ao_z/);
  assert.match(dirWgsl, /texture_storage_2d<rg32uint, write>/);
  assert.match(dirWgsl, /var<workgroup> wg_ao_bent/);
});

test("W1.4: NativeTaaRuntime unifies 1.00x 1-pass TAA and 0.50x..0.99x 3-pass Native TSR v2", () => {
  assert.match(NATIVE_TAA_WGSL, /abs\(sample_pos - nearest\) < vec2f\((?:1e-4|2e-3)\)/);
  assert.match(NATIVE_TSR_PREPARE_WGSL, /var<workgroup> tile_depth/);
  assert.match(NATIVE_TSR_PREPARE_WGSL, /dilated_velocity/);
  assert.match(NATIVE_TSR_PREPARE_WGSL, /tsr_meta/);
  assert.match(NATIVE_TSR_PREPARE_WGSL, /luma_history_out/);
  assert.match(NATIVE_TSR_BLOCK_SHADING_WGSL, /block_memory_out/);
  assert.match(NATIVE_TSR_BLOCK_SHADING_WGSL, /shading_change_out/);
  assert.match(NATIVE_TSR_ACCUMULATE_WGSL, /lanczos2_approx_sq|lanczos2/);
  assert.match(NATIVE_TSR_ACCUMULATE_WGSL, /sample_history_lanczos12/);
  assert.match(NATIVE_TSR_ACCUMULATE_WGSL, /next_convergence/);
  assert.match(NATIVE_TSR_ACCUMULATE_WGSL, /abs\(sample_pos - nearest\) < vec2f\((?:1e-4|2e-3)\)/);
});
