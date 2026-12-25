/**
 * Wave 2/3 Split Unified MRT Deferred G-Buffer + Split Local/Env-GI/Option-A Reflections Unit Test.
 */
import test from "node:test";
import assert from "node:assert/strict";
import "../webgpu-test-globals.mjs";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native/native_material.js";
import {
  NATIVE_GI_DIFFUSE_WGSL,
  nativeSurfaceBindingGroups,
  nativeSurfaceDescriptor,
} from "../../.test-dist/shaders/native/native_surface.js";
import {
  OPAQUE_DEFERRED_CLOSURE_POOL_BINDING,
  OPAQUE_DEFERRED_FAST_STRIDE_BYTES,
  OPAQUE_DEFERRED_LOCAL_DIRECT_BYTES,
  OPAQUE_DEFERRED_RT0_BINDING,
  OPAQUE_DEFERRED_RT0_FORMAT,
  OPAQUE_DEFERRED_RT1_BINDING,
  OPAQUE_DEFERRED_RT1_FORMAT,
  OPAQUE_DEFERRED_RT2_BINDING,
  OPAQUE_DEFERRED_RT2_FORMAT,
  OPAQUE_DEFERRED_SURFACE_STRIDE_BYTES,
  opaqueDeferredEnvGiWgsl,
  opaqueDeferredHalfResGiWgsl,
  opaqueDeferredLocalLightWgsl,
  opaqueDeferredLocalVsmMaskWgsl,
} from "../../.test-dist/shaders/opaque_deferred_lighting.js";

function simpleLitProgram() {
  const graph = new AppearanceGraphBuilder();
  graph.output("baseColor", graph.constant([0.6, 0.55, 0.5]));
  graph.output("roughness", graph.constant(0.65));
  return lowerNativeMaterial(compileAppearanceGraph(graph.build()));
}

test("Split Unified MRT ABI: 16 B/px core RT0..RT2 + 8x8 Sparse Closure Pool + 8 B/px FP16 local direct", () => {
  assert.equal(OPAQUE_DEFERRED_FAST_STRIDE_BYTES, 16);
  assert.equal(OPAQUE_DEFERRED_SURFACE_STRIDE_BYTES, 16);
  assert.equal(OPAQUE_DEFERRED_LOCAL_DIRECT_BYTES, 8);
  assert.equal(OPAQUE_DEFERRED_RT0_FORMAT, "rgba8unorm");
  assert.equal(OPAQUE_DEFERRED_RT1_FORMAT, "rgba8unorm");
  assert.equal(OPAQUE_DEFERRED_RT2_FORMAT, "rg32uint");
  assert.equal(OPAQUE_DEFERRED_CLOSURE_POOL_BINDING, 10);
});

test("Pass 1: slim Split MRT material bin removes all lighting/GI/IBL/SSSR/HDR bloat", () => {
  const program = simpleLitProgram();
  const profile = {
    compact: true,
    unlit: false,
    reactive: true,
    finalPixel: true,
    deferredLighting: true,
    globalIllumination: true,
    localLights: true,
    localShadows: true,
    localContactShadows: true,
    physicalSun: true,
    ambientOcclusion: "directional",
    reflections: "base-coat",
    costSlice: "G",
  };
  const desc = nativeSurfaceDescriptor(program, [], profile);
  assert.ok(desc.deferredLighting, "Lit non-diagnostic full route publishes deferredLighting profile");
  assert.equal(desc.deferredLighting.reflections, "base-coat");
  assert.equal(desc.deferredLighting.globalIllumination, true);

  const [g0, g1] = desc.groups;
  for (const [binding, format] of [
    [OPAQUE_DEFERRED_RT0_BINDING, OPAQUE_DEFERRED_RT0_FORMAT],
    [OPAQUE_DEFERRED_RT1_BINDING, OPAQUE_DEFERRED_RT1_FORMAT],
    [OPAQUE_DEFERRED_RT2_BINDING, OPAQUE_DEFERRED_RT2_FORMAT],
  ]) {
    assert.ok(
      g0.some((e) => e.binding === binding && e.storageTexture?.format === format),
      `Pass 1 Group 0 must bind Split MRT binding ${binding} (${format})`
    );
  }
  assert.ok(
    g0.some((e) => e.binding === OPAQUE_DEFERRED_CLOSURE_POOL_BINDING && e.buffer?.type === "storage"),
    "Pass 1 Group 0 must bind Sparse Tile Closure Pool storage buffer at binding 10"
  );
  assert.ok(!g0.some((e) => e.binding === 7), "Pass 1 must not bind HDR storage texture");
  assert.ok(!g0.some((e) => e.binding === 15), "Pass 1 must not bind retired SSSR receivers");
  const g0StorageTexCount = g0.filter((e) => e.storageTexture !== undefined).length;
  // The first-card native lobe product is independently consumed by reflections, not a retired dense RT3.
  assert.equal(g0StorageTexCount, 4, "Pass 1 publishes exactly RT0..RT2 and current rg32uint reflection-lobe product");
  assert.deepEqual(g0.filter((e) => e.storageTexture !== undefined).map(e=>[e.binding,e.storageTexture.format]).sort((a,b)=>a[0]-b[0]),
    [[3,"rgba8unorm"],[6,"rgba8unorm"],[9,"rg32uint"],[19,"rg32uint"]]);

  assert.deepEqual(
    g1.map((e) => e.binding).sort((a, b) => a - b),
    [4, 12, 23, 24, 25]
  );
  assert.equal(
    g1.filter((e) => e.texture !== undefined).length,
    0,
    "Pass 1 Group 1 uses zero sampled textures"
  );

  assert.match(desc.source, /deferred_surface_write\(/);
  assert.match(desc.source, /native_apply_surface_weather\(/);
  assert.doesNotMatch(desc.source, /shade_standard_material_direct\(/);
  assert.doesNotMatch(desc.source, /native_gi_sample\(/);
  assert.doesNotMatch(desc.source, /sample_native_environment_atlas/);
  assert.doesNotMatch(desc.source, /sssr_write_receiver\(/);
  assert.doesNotMatch(desc.source, /textureStore\(hdr,/);

  for (const override of [{ diagnostic: true }, { unlit: true }, { bootstrap: true }]) {
    const nonDeferred = nativeSurfaceDescriptor(program, [], { ...profile, ...override });
    assert.equal(nonDeferred.deferredLighting, undefined);
    const [ndG0] = nativeSurfaceBindingGroups([], { ...profile, ...override });
    assert.ok(ndG0.some((e) => e.binding === 7 && e.storageTexture?.format === "rgba16float"));
    assert.ok(!ndG0.some((e) => e.binding === 15), "retired binding 15 receiver buffer must be gone everywhere");
  }
});

test("Pass 2A & 2B: Split MRT LocalLight early-out and Option A inline 4-tap bilateral Reflection composite", () => {
  const deferredProfile = {
    physicalSun: true,
    sunShadows: true,
    clouds: false,
    bendSss: false,
    globalIllumination: true,
    localLights: true,
    localShadows: true,
    localContactShadows: true,
    ambientOcclusion: "directional",
    reflections: "base-coat",
  };

  const localWgsl = opaqueDeferredLocalLightWgsl(deferredProfile);
  assert.match(localWgsl, /var deferred_rt0: texture_2d<f32>;/);
  assert.match(localWgsl, /var deferred_rt1: texture_2d<f32>;/);
  assert.match(localWgsl, /var deferred_rt2: texture_2d<u32>;/);
  assert.match(localWgsl, /var local_direct_out: texture_storage_2d<rgba16float, write>;/);
  assert.match(localWgsl, /local_data\.admitted == 0u && directional_lights_iteration_mask\(&node\) == 0u/);
  assert.match(localWgsl, /shade_standard_material_direct\(/);
  assert.match(localWgsl, /local_vsm_vis_mask/);
  assert.doesNotMatch(localWgsl, /vsm_sample_local_shadow\(/);
  assert.match(localWgsl, /local_contact_shadow_mask/);
  assert.doesNotMatch(localWgsl, /native_gi_sample\(/);
  assert.doesNotMatch(localWgsl, /textureStore\(hdr,/);

  const localVsmMaskWgsl = opaqueDeferredLocalVsmMaskWgsl();
  assert.match(localVsmMaskWgsl, /vsm_sample_local_shadow\(/);
  assert.match(localVsmMaskWgsl, /var<storage, read> lighting_directory/);
  assert.match(localVsmMaskWgsl, /local_vsm_vis_mask/);
  assert.doesNotMatch(localVsmMaskWgsl, /re_direct_physical\(/);

  const localNoVsmWgsl = opaqueDeferredLocalLightWgsl({ ...deferredProfile, localShadows: false });
  assert.match(localNoVsmWgsl, /shade_standard_material_direct\(/);
  assert.match(localNoVsmWgsl, /local_contact_shadow_mask/);
  assert.doesNotMatch(localNoVsmWgsl, /vsm_sample_local_shadow\(/);
  assert.doesNotMatch(localNoVsmWgsl, /local_vsm_vis_mask/);
  assert.doesNotMatch(localNoVsmWgsl, /vsm_atlas_depth/);

  const halfGiWgsl = opaqueDeferredHalfResGiWgsl(NATIVE_GI_DIFFUSE_WGSL, false);
  assert.match(halfGiWgsl, /native_gi_sample\(/);
  assert.match(halfGiWgsl, /out_half_diff/);
  assert.match(halfGiWgsl, /out_half_spec/);
  assert.match(halfGiWgsl, /out_half_meta/);
  assert.match(halfGiWgsl, /var deferred_rt1: texture_2d<f32>;/);
  assert.match(halfGiWgsl, /var gi_oct_filtered: texture_2d<f32>;/);
  assert.match(halfGiWgsl, /half_gi_sample_oct_cone\(/);
  assert.match(halfGiWgsl, /let dom_f = \(1\.0 - rep_a\)/);

  const envWgsl = opaqueDeferredEnvGiWgsl(deferredProfile, NATIVE_GI_DIFFUSE_WGSL);
  assert.match(envWgsl, /var deferred_rt0: texture_2d<f32>;/);
  assert.match(envWgsl, /var local_direct_in: texture_2d<f32>;/);
  // First-card existing packed RGB9E5 resolved product + explicit secondary pool,
  // not the retired floating reflection/work-surface buffer.
  assert.match(envWgsl, /var refl_resolved: texture_2d<u32>;/);
  assert.match(envWgsl, /var<storage, read> refl_secondary_base: array<u32>;/);
  assert.doesNotMatch(envWgsl, /var<storage, read> refl_work_surface:/);
  assert.match(envWgsl, /fn deferred_sample_reflection\(/);
  assert.match(envWgsl, /deferred_upsample_half_gi\(/);
  assert.doesNotMatch(envWgsl, /native_gi_sample\(/);
  assert.match(envWgsl, /sample_native_environment_atlas\(/);
  assert.match(envWgsl, /smoothstep\(34\.0, 40\.0, view_depth\)/);
  // M3 zero-overlap conditional range-split GI AO (W_micro(rho)), single-source diffInd, dielectric diffuse F0 conservation.
  assert.match(envWgsl, /let w_micro = vbao_conditional_range_split_ratio\(ao_screen, half_gi\.probe_near_vis, mat_diffuse\);/);
  assert.match(envWgsl, /gi_ao = min\(native_diffuse_multi_bounce\(mat_occ, mat_diffuse\), w_micro\);/);
  assert.match(envWgsl, /select\(0\.0, 1\.0, gi_active && gi_valid > 1\.0e-4\)/);
  assert.match(envWgsl, /let diff_f0 = select\(min\(mat_f0, vec3f\(0\.04\)\), mat_f0,/);
  // HDR alpha = view-independent luminance fraction for GI screen hits (M1 2026-12-11).
  assert.match(envWgsl, /textureStore\(hdr, vec2i\(pixel\), vec4f\(output_radiance, view_independent\)\)/);
  assert.match(envWgsl, /textureStore\(\s*temporal_response,/);
  assert.doesNotMatch(envWgsl, /sssr_write_receiver\(/);
  assert.doesNotMatch(envWgsl, /deferred_gi_eval_specular\(/);
  assert.doesNotMatch(envWgsl, /shade_standard_material_direct\(/);
  assert.doesNotMatch(envWgsl, /vsm_sample_local_shadow\(/);
});
