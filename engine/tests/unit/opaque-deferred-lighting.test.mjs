/**
 * Stage C Unit Test: UE5 Nanite / Frostbite Compact Deferred Lighting & GI Composition.
 *
 * Verifies:
 * 1) 48 B/px (3 x vec4u) compact deferred ABI constants and single-HDR-writer invariant.
 * 2) Pass 1 slim deferred NativeSurface layout: 0 sampled textures in Group 1, 3 storage textures
 *    in Group 0 (dropping hdr(7) and reflection_receivers(15)), W7 Anchor A8 preserved, and no
 *    LocalLight/LocalVSM/GI/IBL/SSSR code emitted inside material bins.
 * 3) Pass 2A dedicated Clustered Local Light + Local VSM shader with coherent daytime early-out.
 * 4) Pass 2B dedicated Physical Sun + GI + IBL + XeGTAO + SSSR + single HDR & Temporal write.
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
  OPAQUE_DEFERRED_SURFACE_BINDING,
  OPAQUE_DEFERRED_SURFACE_STRIDE_BYTES,
  OPAQUE_DEFERRED_SURFACE_VEC4_STRIDE,
  opaqueDeferredEnvGiWgsl,
  opaqueDeferredLocalLightWgsl,
} from "../../.test-dist/shaders/opaque_deferred_lighting.js";

function simpleLitProgram() {
  const graph = new AppearanceGraphBuilder();
  graph.output("baseColor", graph.constant([0.6, 0.55, 0.5]));
  graph.output("roughness", graph.constant(0.65));
  return lowerNativeMaterial(compileAppearanceGraph(graph.build()));
}

test("Stage C ABI: compact deferred surface is exactly 48 B/px (3 x vec4u) at binding 10", () => {
  assert.equal(OPAQUE_DEFERRED_SURFACE_STRIDE_BYTES, 48);
  assert.equal(OPAQUE_DEFERRED_SURFACE_VEC4_STRIDE, 3);
  assert.equal(OPAQUE_DEFERRED_SURFACE_BINDING, 10);
});

test("Stage C Pass 1: slim deferred material bin removes all lighting/GI/IBL/SSSR/HDR bloat", () => {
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
  assert.deepEqual(desc.deferredLighting, {
    physicalSun: true,
    globalIllumination: true,
    localLights: true,
    localShadows: true,
    localContactShadows: true,
    ambientOcclusion: "directional",
    reflections: "base-coat",
  });

  const [g0, g1] = desc.groups;
  // Group 0: deferred_surface(10) replaces hdr(7), reflection_receivers(15) removed, 3 storage textures <= 4.
  assert.ok(g0.some((e) => e.binding === OPAQUE_DEFERRED_SURFACE_BINDING && e.buffer?.type === "storage"));
  assert.ok(!g0.some((e) => e.binding === 7), "Pass 1 must not bind HDR storage texture");
  assert.ok(!g0.some((e) => e.binding === 15), "Pass 1 must not bind SSSR receivers");
  const g0StorageTexCount = g0.filter((e) => e.storageTexture !== undefined).length;
  assert.equal(g0StorageTexCount, 3, "Pass 1 drops from 4 to 3 storage textures");

  // Group 1: only shading_view(4), native_physical_sun(12), surface_weather(23,24), canopy_volume(25) -> 0 sampled textures.
  assert.deepEqual(
    g1.map((e) => e.binding).sort((a, b) => a - b),
    [4, 12, 23, 24, 25]
  );
  assert.equal(
    g1.filter((e) => e.texture !== undefined).length,
    0,
    "Pass 1 Group 1 uses zero sampled textures"
  );

  // WGSL emits compact pack + deferred temporal seed meta and omits all decoupled lighting passes.
  assert.match(desc.source, /deferred_surface_write\(/);
  assert.match(desc.source, /seed_surface_deferred_meta\(/);
  assert.match(desc.source, /native_apply_surface_weather\(/);
  assert.doesNotMatch(desc.source, /shade_standard_material_direct\(/);
  assert.doesNotMatch(desc.source, /native_gi_sample\(/);
  assert.doesNotMatch(desc.source, /sample_native_environment_atlas/);
  assert.doesNotMatch(desc.source, /sssr_write_receiver\(/);
  assert.doesNotMatch(desc.source, /textureStore\(hdr,/);

  // Diagnostic, unlit, and bootstrap routes remain on the direct path so debug/unlit paths are unaffected.
  for (const override of [{ diagnostic: true }, { unlit: true }, { bootstrap: true }]) {
    const nonDeferred = nativeSurfaceDescriptor(program, [], { ...profile, ...override });
    assert.equal(nonDeferred.deferredLighting, undefined);
    const [ndG0] = nativeSurfaceBindingGroups([], { ...profile, ...override });
    assert.ok(ndG0.some((e) => e.binding === 7 && e.storageTexture?.format === "rgba16float"));
  }
});

test("Stage C Pass 2A & 2B: decoupled LocalLight early-out and Env/GI/Sun single HDR store", () => {
  const deferredProfile = {
    physicalSun: true,
    globalIllumination: true,
    localLights: true,
    localShadows: true,
    localContactShadows: true,
    ambientOcclusion: "directional",
    reflections: "base-coat",
  };

  const localWgsl = opaqueDeferredLocalLightWgsl(deferredProfile);
  assert.match(localWgsl, /local_data\.admitted == 0u && directional_lights_iteration_mask\(&node\) == 0u/);
  assert.match(localWgsl, /shade_standard_material_direct\(/);
  assert.match(localWgsl, /vsm_sample_local_shadow\(/);
  assert.match(localWgsl, /local_contact_shadow_mask/);
  assert.doesNotMatch(localWgsl, /native_gi_sample\(/);
  assert.doesNotMatch(localWgsl, /sample_native_environment_atlas/);
  assert.doesNotMatch(localWgsl, /textureStore\(hdr,/);

  // Zero-VSM specialization keeps BendSSS local contact shadows while omitting 283-line VSM PCSS.
  const localNoVsmWgsl = opaqueDeferredLocalLightWgsl({ ...deferredProfile, localShadows: false });
  assert.match(localNoVsmWgsl, /shade_standard_material_direct\(/);
  assert.match(localNoVsmWgsl, /local_contact_shadow_mask/);
  assert.doesNotMatch(localNoVsmWgsl, /vsm_sample_local_shadow\(/);
  assert.doesNotMatch(localNoVsmWgsl, /vsm_atlas_depth/);

  const envWgsl = opaqueDeferredEnvGiWgsl(deferredProfile, NATIVE_GI_DIFFUSE_WGSL);
  assert.match(envWgsl, /native_surface_product_sun\(/);
  assert.match(envWgsl, /native_gi_sample\(/);
  assert.match(envWgsl, /sample_native_environment_atlas\(/);
  assert.match(envWgsl, /sssr_write_receiver\(/);
  assert.match(envWgsl, /directional_product\.a < 0\.0/);
  assert.match(envWgsl, /textureStore\(hdr, vec2i\(pixel\), vec4f\(output_radiance, 1\.0\)\)/);
  assert.match(envWgsl, /textureStore\(\s*temporal_response,/);
  assert.doesNotMatch(envWgsl, /shade_standard_material_direct\(/);
  assert.doesNotMatch(envWgsl, /vsm_sample_local_shadow\(/);
});
