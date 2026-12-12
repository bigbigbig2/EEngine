import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import {
  GLOBAL_ILLUMINATION_DEFAULTS,
  GI_SHORT_RANGE_AO_FAR_END_METERS,
  GI_SHORT_RANGE_AO_FAR_START_METERS,
  giEffectiveAoRadiusMeters,
  giEffectiveSssrSettings,
  globalIlluminationSettings
} from "../../.test-dist/render/gi/GlobalIlluminationSettings.js";
import {
  XE_GTAO_PREP_BYTES,
  packXeGtaoPreparation
} from "../../.test-dist/render/ao/XeGtaoPreparationAbi.js";
import { xeGtaoMainWgsl } from "../../.test-dist/shaders/xegtao/xegtao_main.js";
import {
  SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS,
  resolveScreenSpaceReflectionsSettings
} from "../../.test-dist/render/reflections/ScreenSpaceReflectionsSettings.js";
import { giScreenProbeOctSpatialShWgsl } from "../../.test-dist/shaders/gi/gi_screen_probe.js";
import { opaqueDeferredEnvGiWgsl } from "../../.test-dist/shaders/opaque_deferred_lighting.js";
import { reflMirrorSdfTraceWgsl, reflTraceHizWgsl } from "../../.test-dist/shaders/sssr/sssr_intersect.js";

const GI_DIFFUSE_BINDINGS_STUB = /* wgsl */ `
@group(1) @binding(17) var native_gi_sh0: texture_2d<u32>;
@group(1) @binding(18) var native_gi_sh1: texture_2d<u32>;
@group(1) @binding(19) var native_gi_meta: texture_2d<f32>;
`;

test("Modular Lumen Step 1A: GI Short-Range AO narrows near radius and restores far radius beyond 24..31 m", () => {
  const gi = globalIlluminationSettings({ enabled: true });
  assert.equal(gi.shortRangeAoRadiusMeters, 0.35);
  assert.equal(GI_SHORT_RANGE_AO_FAR_START_METERS, 24);
  assert.equal(GI_SHORT_RANGE_AO_FAR_END_METERS, 31);

  // GI inactive -> preserves full user AO radius identically (farRadiusMeters = 0).
  assert.deepEqual(giEffectiveAoRadiusMeters(1.25, false, gi), {
    radiusMeters: 1.25,
    farRadiusMeters: 0
  });

  // GI active with larger user radius -> narrows near to 0.35 m and passes far = 1.25 m.
  assert.deepEqual(giEffectiveAoRadiusMeters(1.25, true, gi), {
    radiusMeters: 0.35,
    farRadiusMeters: 1.25
  });

  // User radius already smaller than ceiling -> untouched.
  assert.deepEqual(giEffectiveAoRadiusMeters(0.25, true, gi), {
    radiusMeters: 0.25,
    farRadiusMeters: 0
  });

  // Explicit opt-out (shortRangeAoRadiusMeters = 0) -> untouched.
  const optOut = globalIlluminationSettings({ enabled: true, shortRangeAoRadiusMeters: 0 });
  assert.deepEqual(giEffectiveAoRadiusMeters(1.25, true, optOut), {
    radiusMeters: 1.25,
    farRadiusMeters: 0
  });

  // Packing ABI: preserves 96 B layout; appends far radius & fade range in output_control.yzw only when active.
  const proj = new Float32Array(16);
  proj[0] = 1.5;
  proj[5] = 2;
  proj[14] = 0.1;
  const plain = packXeGtaoPreparation({
    width: 640,
    height: 360,
    projection: proj,
    radiusMeters: 1.25,
    metersPerWorldUnit: 1,
    strength: 0.75
  });
  assert.equal(plain.byteLength, XE_GTAO_PREP_BYTES);
  assert.deepEqual([...new Float32Array(plain, 80)], [0.75, 0, 0, 0]);

  const coupled = packXeGtaoPreparation({
    width: 640,
    height: 360,
    projection: proj,
    radiusMeters: 0.35,
    farRadiusMeters: 1.25,
    metersPerWorldUnit: 0.5,
    strength: 0.75
  });
  const outCtrl = [...new Float32Array(coupled, 80)];
  assert.ok(Math.abs(outCtrl[0] - 0.75) < 1e-6);
  assert.ok(Math.abs(outCtrl[1] - 2.5) < 1e-6, "farRadius in world units = 1.25 / 0.5 = 2.5");
  assert.ok(Math.abs(outCtrl[2] - 48) < 1e-6, "farFadeStart in world units = 24 / 0.5 = 48");
  assert.ok(Math.abs(outCtrl[3] - 62) < 1e-6, "farFadeEnd in world units = 31 / 0.5 = 62");

  const wgsl = xeGtaoMainWgsl("fast");
  assert.match(wgsl, /if \(xe\.output_control\.y > effect_radius\)/);
  assert.match(wgsl, /smoothstep\(xe\.output_control\.z, xe\.output_control\.w, view_z\)/);
});

test("Modular Lumen Step 1B: GI caps active SSSR maxRoughness to avoid redundant rough tracing", () => {
  const gi = globalIlluminationSettings({ enabled: true });
  assert.equal(gi.sssrMaxRoughness, 0.35);
  const sssr = resolveScreenSpaceReflectionsSettings(SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS, {
    enabled: true,
    maxRoughness: 0.58,
    roughnessFadeEnd: 0.5
  });

  // GI inactive -> returns exact same reference.
  assert.equal(giEffectiveSssrSettings(sssr, false, gi), sssr);

  // GI active -> caps maxRoughness to 0.35 while preserving all other fields.
  const coupled = giEffectiveSssrSettings(sssr, true, gi);
  assert.equal(coupled.maxRoughness, 0.35);
  assert.equal(coupled.roughnessFadeEnd, 0.5);
  assert.equal(coupled.strength, sssr.strength);

  // Already below ceiling -> exact same reference.
  const glossyOnly = resolveScreenSpaceReflectionsSettings(sssr, { maxRoughness: 0.25 });
  assert.equal(giEffectiveSssrSettings(glossyOnly, true, gi), glossyOnly);

  // Opt-out (sssrMaxRoughness = 0) -> exact same reference.
  const uncapped = globalIlluminationSettings({ enabled: true, sssrMaxRoughness: 0 });
  assert.equal(giEffectiveSssrSettings(sssr, true, uncapped), sssr);

  // Validation rejects out-of-range settings.
  assert.throws(() => globalIlluminationSettings({ shortRangeAoRadiusMeters: -0.1 }), RangeError);
  assert.throws(() => globalIlluminationSettings({ sssrMaxRoughness: 1.2 }), RangeError);
  assert.equal(GLOBAL_ILLUMINATION_DEFAULTS.contactOcclusion, 0);
});

test("Wave 3 Modular Lumen + Unified Reflections: WGSL bindings stay within WebGPU core limits", () => {
  // Pass 3B (gi_screen_probe_oct_spatial_sh) outputs binding 8 gi_out_oct -> 4 <= 4 storage textures.
  for (const octSize of [4, 8]) {
    const code = giScreenProbeOctSpatialShWgsl(octSize);
    assert.match(code, /@group\(0\) @binding\(8\) var gi_out_oct: texture_storage_2d<rgba16float, write>;/);
    assert.match(code, /textureStore\(gi_out_oct, octOutCoord, octOutVal\);/);
    const storageTexs = (code.match(/texture_storage_/g) ?? []).length;
    assert.ok(storageTexs <= 4, `octSpatialSh(${octSize}) storage textures ${storageTexs} > 4`);
  }

  // Wave 3 Unified Reflections Trace consumes GI octFiltered inline for rough misses (r >= 0.15)
  // and dispatches Mirror SDF Trace (r < 0.15) within WebGPU Core limits.
  const reflTrace = reflTraceHizWgsl(true, true, false);
  assert.match(reflTrace, /fn refl_sample_gi_oct\(/);
  assert.match(reflTrace, /atmosphere_aerial_lookup_offset\(/);
  assert.match(reflTrace, /fog_sample_froxel\(/);
  assert.ok((reflTrace.match(/var<storage\b/g) ?? []).length <= 8, "reflTrace storage buffers <= 8");
  assert.ok((reflTrace.match(/texture_storage_/g) ?? []).length <= 4, "reflTrace storage textures <= 4");

  const mirrorPhys = reflMirrorSdfTraceWgsl(true, false);
  assert.match(mirrorPhys, /gi_world_trace\(/);
  assert.match(mirrorPhys, /gi_world_radiance\(/);
  assert.match(mirrorPhys, /gi_world_radiance_cone_ex\(/);
  assert.match(mirrorPhys, /var prev_lit_hdr: texture_2d<f32>;/);
  assert.match(mirrorPhys, /let combined_exp = hiz_premul_exp \+ rad709/);
  assert.ok((mirrorPhys.match(/var<storage\b/g) ?? []).length <= 16, "mirrorSdf storage buffers <= 16");
  assert.ok((mirrorPhys.match(/texture_storage_/g) ?? []).length <= 4, "mirrorSdf storage textures <= 4");

  // Deferred Pass 2B composites refl_resolved inline (Option A) with <= 16 sampled textures, <= 8 storage buffers.
  const envGi = opaqueDeferredEnvGiWgsl(
    {
      physicalSun: true,
      sunShadows: true,
      clouds: true,
      bendSss: false,
      globalIllumination: true,
      localLights: true,
      localShadows: true,
      localContactShadows: true,
      ambientOcclusion: "directional",
      reflections: "base-coat"
    },
    GI_DIFFUSE_BINDINGS_STUB,
    false
  );
  assert.match(envGi, /var refl_resolved: texture_2d<f32>;/);
  assert.match(envGi, /fn deferred_sample_reflection\(/);
  assert.doesNotMatch(envGi, /deferred_gi_eval_specular/);
  const sampledTexs = (envGi.match(/var [a-zA-Z0-9_]+: texture_(2d|depth_2d|3d|cube|2d_array)/g) ?? []).length;
  const storageBufs = (envGi.match(/var<storage\b/g) ?? []).length;
  assert.ok(sampledTexs <= 16, `deferred env-gi sampled textures ${sampledTexs} > 16`);
  assert.ok(storageBufs <= 8, `deferred env-gi storage buffers ${storageBufs} > 8`);
});
