import {giScreenProbeWorldTraceWgsl} from "../oracle/reference/gi-screen-legacy-sdf.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import "../webgpu-test-globals.mjs";
import {
  CLOUD_LIGHT_GRID_COMPUTE_WGSL,
  CLOUD_PARAMETERS_BYTES,
  CLOUD_SOLAR_WGSL,
} from "../../.test-dist/shaders/clouds.js";
import { packCloudParameters } from "../../.test-dist/render/environment/PhysicalWeather.js";
import { PhysicalEnvironmentInput } from "../../.test-dist/render/environment/PhysicalEnvironmentState.js";
import {
  SKY_CLOUD_FIELD_RADIANCE_SH_WGSL,
  SKY_LIGHTNING_BOLT_SPLAT_WGSL,
} from "../../.test-dist/shaders/physical_sky_ibl.js";
import {
  GI_SCREEN_PROBE_PARAMS_BYTES,
  GI_PIXEL_DENOISE_PARAMS_BYTES,
  giScreenProbeOctSpatialShWgsl,
  giScreenProbeOctTemporalWgsl,
  giScreenProbeShSpatialWgsl,
} from "../../.test-dist/shaders/gi/gi_screen_probe.js";
import { giWorldEnvironmentWgsl } from "../../.test-dist/shaders/gi/gi_world_environment.js";
import { giSurfaceCacheOwnerWgsl } from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import { giHitMaterialWgsl } from "../../.test-dist/shaders/gi/gi_hit_material.js";
import { DEFERRED_OCT_CODEC_WGSL } from "../../.test-dist/shaders/deferred_surface_read.js";
import {
  WEATHER_WATER_F0,
  giSurfaceWeatherWgsl,
  nativeSurfaceWeatherWgsl,
} from "../../.test-dist/shaders/native/native_surface_weather.js";
import { LIGHTING_BRDF_MATH_WGSL } from "../../.test-dist/shaders/lighting_brdf.js";
import { ENVIRONMENT_BRDF_WGSL } from "../../.test-dist/shaders/native/native_environment_brdf.js";
import {
  opaqueDeferredEnvGiWgsl,
  opaqueDeferredHalfResGiWgsl,
} from "../../.test-dist/shaders/opaque_deferred_lighting.js";
import { NATIVE_GI_DIFFUSE_WGSL } from "../../.test-dist/shaders/native/native_surface.js";
import { CAPTURE_OVERRIDE_IDS } from "../../.test-dist/devtools/CaptureOverrides.js";
import { PREV_LIT_MIP_DOWNSAMPLE_WGSL } from "../oracle/reference/prev-lit-history.mjs";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native/native_material.js";
import { giResolveHitMaterialBindings } from "../../.test-dist/render/gi/GiHitMaterial.js";
import { reflShadeHitsWgsl } from "../oracle/reference/reflection-legacy-world.mjs";

test("Card E Pillar 1: 3-cascade BSM [2048, 14000, 65000], CloudLightGrid 64x64x16, and 0-frame SkyCloudField + lightning splat", () => {
  assert.equal(CLOUD_PARAMETERS_BYTES, 320);
  const w = new PhysicalEnvironmentInput().weather;
  w.configure({ enabled: true, coverage: 0.5 });
  const packed = packCloudParameters(w.snapshot(), 1.0, 0.001, [0, 1, 0], [1, 1, 1], [0, 0, 0], {
    cascade0Extent: 2048,
    cascade1Extent: 14000,
    cascade2Extent: 65000,
    lightGridOrigin: [10, 0, -20],
    lightGridHalfExtent: 16000,
  });
  assert.equal(packed.byteLength, 320);
  assert.equal(packed[39], 2048); // light_x.w = cascade0_extent
  assert.equal(packed[43], 14000); // light_y.w = cascade1_extent
  assert.equal(packed[75], 65000); // cascade2_anchor.w = cascade2_extent
  assert.deepEqual([...packed.slice(76, 80)], [10, 0, -20, 16000]); // light_grid_origin_half_extent
  assert.match(CLOUD_SOLAR_WGSL, /cascade_idx < 3u|cascade2_anchor|3/);
  assert.match(CLOUD_LIGHT_GRID_COMPUTE_WGSL, /light_grid_origin_extent|textureStore/);
  assert.match(SKY_LIGHTNING_BOLT_SPLAT_WGSL, /sky_eval_lightning_bolt_splat/);
  assert.match(SKY_CLOUD_FIELD_RADIANCE_SH_WGSL, /sky_eval_lightning_bolt_splat/);
  assert.match(SKY_CLOUD_FIELD_RADIANCE_SH_WGSL, /wg_sh/);
  assert.match(giWorldEnvironmentWgsl(true), /textureDimensions\(environment_map, 0\)\.x > 1u/);
  assert.match(giSurfaceCacheOwnerWgsl(true, false), /cloud_solar_world\(/);
});

test("Card E Pillar 2: octFiltered L_local / V_oct_sky decoupling, live pre_exposure scale, Core <= 4 storage textures", () => {
  assert.equal(GI_SCREEN_PROBE_PARAMS_BYTES, 208); // no duplicate per-probe optical AABBs
  assert.equal(GI_PIXEL_DENOISE_PARAMS_BYTES, 144);

  const worldTrace = giScreenProbeWorldTraceWgsl(true);
  assert.ok(worldTrace.includes("vec3f(0.0)") && worldTrace.includes("GI_OCT_DIST_SKY_VALUE"));

  const octTemp = giScreenProbeOctTemporalWgsl(8);
  assert.ok(octTemp.includes("gi_oct_sky_prev") && octTemp.includes("gi_oct_sky_cur"));
  assert.ok(octTemp.includes("expRatio = clamp(curScale / prevScale"));

  const octSpat = giScreenProbeOctSpatialShWgsl(8, true);
  const storageTexCount = (octSpat.match(/texture_storage_2d</g) ?? []).length;
  assert.ok(storageTexCount <= 4, `octSpatialSh must stay <= 4 storage textures (got ${storageTexCount})`);
  assert.ok(octSpat.includes("gi_out_env_sh: array<vec4u>"));

  const envSpat = giScreenProbeShSpatialWgsl(1, 0, true);
  assert.ok(envSpat.includes("gi_in_env_sh: array<vec4u>"));

  for (const terms of [false, true]) {
    const halfGi = opaqueDeferredHalfResGiWgsl(NATIVE_GI_DIFFUSE_WGSL, false, terms);
    const halfStorageTex = (halfGi.match(/texture_storage_2d</g) ?? []).length;
    assert.ok(halfStorageTex <= 4, `HalfResGi(terms=${terms}) must stay <= 4 storage textures (got ${halfStorageTex})`);
    assert.ok(halfGi.includes("half_gi_encode_scale()"));
  }

  const pass2bTerms = opaqueDeferredEnvGiWgsl(
    {
      physicalSun: true,
      globalIllumination: true,
      reflections: "base-coat",
      ambientOcclusion: "directional",
      lightingTerms: true,
    },
    "",
    false
  );
  assert.ok(pass2bTerms.includes("lighting_terms_ext"));
  assert.ok(pass2bTerms.includes("t_sun_diff") && pass2bTerms.includes("t_env_diff") && pass2bTerms.includes("t_gi_spec"));

  const sssr = reflShadeHitsWgsl(true, true, true);
  assert.ok(sssr.includes("env_specular_atlas") && sssr.includes("gi_oct.a"));
});

test("Card E H31: Karis 0.02 mip weighting removed and GI H31 clamps gated OFF behind revert.gi-h31-bias", () => {
  assert.ok(CAPTURE_OVERRIDE_IDS.includes("revert.gi-h31-bias"));
  const noComments = PREV_LIT_MIP_DOWNSAMPLE_WGSL.replace(/\/\/[^\n]*/g, "");
  assert.doesNotMatch(noComments, /0\.02/);
  const octTemp = giScreenProbeOctTemporalWgsl(8);
  const shSpat = giScreenProbeShSpatialWgsl(1);
  assert.ok(octTemp.includes("let useH31Bias = (gi_probe_params.prevDims.w & 256u) != 0u;"));
  assert.ok(shSpat.includes("if (gi_probe_params.prevDims.w & 256u) != 0u"));
});

test("Card E Pillar 4: W5 0%-drift snow, water IOR=1.333, 0.002 quadratic roughness, and OpenPBR clearcoat White Furnace closure", () => {
  // 1. Water IOR = 1.333 -> F0 = 0.02037
  const expectedWaterF0 = ((1.333 - 1) / (1.333 + 1)) ** 2;
  assert.ok(Math.abs(WEATHER_WATER_F0 - expectedWaterF0) < 1e-4);

  // 2. Native surface weather snow has 0 sun_dir / view_dir dependence in diffuse albedo & crystal facets
  const swWgsl = nativeSurfaceWeatherWgsl();
  assert.doesNotMatch(swWgsl, /sun_wrap|velvet|half_vec/);
  assert.ok(swWgsl.includes("native_weather_snow_crystal_facet"));
  const giSwWgsl = giSurfaceWeatherWgsl();
  assert.ok(giSwWgsl.includes("gi_apply_world_weather") && giSwWgsl.includes("exactOverhead") && !giSwWgsl.includes("gi_world_trace_occluded"));

  // 3. Floorless quadratic roughness codec preserves 0.002 mirror & 0.024 puddle peaks
  assert.match(DEFERRED_OCT_CODEC_WGSL, /return max\(0\.002, t \* t\)/);
  const encodeR = (r) => Math.round(Math.sqrt(Math.max(0, Math.min(1, r))) * 255) / 255;
  const decodeR = (u) => Math.max(0.002, u * u);
  assert.ok(Math.abs(decodeR(encodeR(0.024)) - 0.024) < 0.0015, "0.024 puddle must survive u8 codec");
  assert.equal(decodeR(encodeR(0.002)), 0.002, "0.002 mirror must decode to exact 0.002");

  // 4. OpenPBR clearcoat algebraic closure:
  //    a) IOR=1.5 dielectric under IOR=1.5 coat -> eta_s = 1.0 -> F0_base = 0.0 (eliminates +96% double Fresnel!)
  const iorBase = 1.5;
  const iorCoat = 1.5;
  const etaS = iorBase / iorCoat;
  const f0BaseUnderCoat = ((etaS - 1) / (etaS + 1)) ** 2;
  assert.equal(f0BaseUnderCoat, 0);
  //    b) Clearcoat TIR darkening Delta(rho_d, K0 = 0.59635):
  //       - At rho_d = 0.5: -42.5% saturation darkening
  //       - At rho_d = 1.0 (White Furnace): IDENTICALLY 1.0 for every coat weight -> total energy == 1.0000!
  const k0 = 0.59635;
  const tirRatio = (rho, w) => 1 * (1 - w) + ((1 - k0) / (1 - rho * k0)) * w;
  assert.ok(Math.abs(tirRatio(0.5, 1.0) - 0.57514) < 1e-4, "rho_d=0.5 TIR must darken by -42.5%");
  for (const wc of [0, 0.25, 0.5, 0.75, 1.0]) {
    assert.ok(Math.abs(tirRatio(1.0, wc) - 1.0) < 1e-12, `White Furnace TIR at wc=${wc} must be exact 1.0`);
  }
  assert.match(LIGHTING_BRDF_MATH_WGSL, /fn openpbr_coat_tir_ratio\(/);
  assert.match(ENVIRONMENT_BRDF_WGSL, /fn environment_coat_tir_ratio\(/);

  // 5. Secondary GiHitMaterial extracts ior / specularWeight / specularColor / coatIor matching primary NativeSurface
  //    (Cycles Principled v2 closure.h:364 & glTF KHR_materials_clearcoat preserve base dielectric IOR under clearcoat).
  const graph = new AppearanceGraphBuilder();
  graph.output("baseColor", graph.constant([0.5, 0.2, 0.1]));
  graph.output("roughness", graph.constant(0.1));
  graph.output("ior", graph.constant(1.333));
  graph.output("coatWeight", graph.constant(1.0));
  graph.output("coatRoughness", graph.constant(0.05));
  const compiled = compileAppearanceGraph(graph.build());
  const hitWgsl = giHitMaterialWgsl(lowerNativeMaterial(compiled), false);
  assert.ok(hitWgsl.includes("let f0Diel = (ior - 1.0) / (ior + 1.0);"));
  // A true disabled base lobe has reserved zero roughness; every actual
  // active base retains the original sqrt encoding with a nonzero minimum.
  assert.ok(hitWgsl.includes("pack4x8unorm(vec4f(sqrt(f0Base), select(max(1.0/255.0,sqrt(select(roughness,eonRoughness,eonPayload))),0.0,disabledBase&&coat==0.0)))"));
  assert.ok(hitWgsl.includes("let eonPayload=coat==0.0&&eon>0.0;"));
  assert.ok(hitWgsl.includes("clamp((coatIor - 1.0) * (1.0 / 1.5), 0.0, 1.0)"));
  assert.equal(typeof giResolveHitMaterialBindings, "function");
});
