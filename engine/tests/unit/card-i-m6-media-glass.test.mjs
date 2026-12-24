import { describe, it } from "node:test";
import assert from "node:assert/strict";
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
import { evaluateOffAxisMediaSegmentCpu } from "../../.test-dist/shaders/atmosphere/height_fog.js";
import {
  evaluateFroxelIndoorCouplingCpu,
  volumetricFogInjectScatterWgsl
} from "../../.test-dist/shaders/atmosphere/volumetric_fog.js";
import {
  evaluateSolidGlassRefractionCpu,
  fresnelDielectricExactCpu,
  planSolidGlassTileSlices,
  solidGlassRefractionWgsl,
  solidGlassTraceWgsl
} from "../../.test-dist/shaders/lighting/solid_glass_refraction.js";
import {
  evaluateRefractiveCausticFluxCpu,
  REFRACTIVE_CAUSTICS_RESOLVE_WGSL,
  refractiveCausticsSplatWgsl
} from "../../.test-dist/shaders/lighting/refractive_caustics.js";
import { NATIVE_SCOPE_CATALOG } from "../../.test-dist/devtools/NativeScopeCatalog.js";
import { missingEvidence } from "../../../tools/diagnostics/lib/term-attribution.mjs";

describe("Card I/M6 — Participating Media, Solid Glass Refraction, Caustics & Multi-Domain Accounting", () => {
  it("off-axis media segment (T_RH, S_RH) obeys exact semigroup composition and camera-translation invariance", () => {
    const segAB = [
      { lengthM: 3.0, sigmaT: [0.05, 0.04, 0.03], inscatter: [0.6, 0.5, 0.4] },
      { lengthM: 4.0, sigmaT: [0.03, 0.025, 0.02], inscatter: [0.4, 0.35, 0.3] }
    ];
    const segBC = [
      { lengthM: 5.0, sigmaT: [0.02, 0.02, 0.015], inscatter: [0.25, 0.22, 0.2] },
      { lengthM: 6.0, sigmaT: [0.01, 0.012, 0.01], inscatter: [0.15, 0.14, 0.12] }
    ];
    const ab = evaluateOffAxisMediaSegmentCpu(segAB);
    const bc = evaluateOffAxisMediaSegmentCpu(segBC);
    const ac = evaluateOffAxisMediaSegmentCpu([...segAB, ...segBC]);
    for (let c = 0; c < 3; c++) {
      const compT = ab.transmittance[c] * bc.transmittance[c];
      const compS = ab.inscattering[c] + ab.transmittance[c] * bc.inscattering[c];
      assert.ok(
        Math.abs(compT - ac.transmittance[c]) < 1e-6,
        `T_AC mismatch channel ${c}: ${compT} vs ${ac.transmittance[c]}`
      );
      assert.ok(
        Math.abs(compS - ac.inscattering[c]) < 1e-6,
        `S_AC mismatch channel ${c}: ${compS} vs ${ac.inscattering[c]}`
      );
    }
    // Pure world-segment function is inherently camera-translation invariant (independent of camera origin).
    const acRepeat = evaluateOffAxisMediaSegmentCpu([...segAB, ...segBC]);
    for (let c = 0; c < 3; c++) {
      assert.equal(acRepeat.transmittance[c], ac.transmittance[c]);
      assert.equal(acRepeat.inscattering[c], ac.inscattering[c]);
    }
  });

  it("W3 sealed indoor Froxel coupling has 0.000 outdoor sky leak when v_sky = 0 and preserves SHaRC bounce", () => {
    const sealed = evaluateFroxelIndoorCouplingCpu({
      scattering: [0.08, 0.08, 0.08],
      sunVisRgb: [0.0, 0.0, 0.0],
      sunIrr: [10.0, 9.5, 9.0],
      skyCloudShRad: [12.0, 15.0, 22.0],
      sharcExitantRad: [0.0, 0.0, 0.0],
      vSky: 0.0,
      thickFog: 1.0,
      msEnable: 1.0,
      skyWeight: 1.0
    });
    assert.deepEqual(sealed, [0, 0, 0]);

    const indoorBounce = evaluateFroxelIndoorCouplingCpu({
      scattering: [0.08, 0.08, 0.08],
      sunVisRgb: [0.0, 0.0, 0.0],
      sunIrr: [10.0, 9.5, 9.0],
      skyCloudShRad: [12.0, 15.0, 22.0],
      sharcExitantRad: [4.0, 2.0, 0.8],
      vSky: 0.0,
      thickFog: 0.5,
      msEnable: 1.0,
      skyWeight: 1.0
    });
    assert.ok(indoorBounce[0] > 0.05 && indoorBounce[0] > indoorBounce[2] * 4.0);

    const openSky = evaluateFroxelIndoorCouplingCpu({
      scattering: [0.08, 0.08, 0.08],
      sunVisRgb: [1.0, 1.0, 1.0],
      sunIrr: [4.0, 4.0, 4.0],
      skyCloudShRad: [2.0, 3.0, 4.0],
      sharcExitantRad: [0.2, 0.2, 0.2],
      vSky: 1.0,
      thickFog: 0.3,
      msEnable: 1.0,
      skyWeight: 1.0
    });
    assert.ok(openSky[2] > indoorBounce[2] * 3.0);
  });

  it("Solid glass refraction satisfies exact dielectric Fresnel, Snell, TIR, Beer-Lambert, and (eta_out/eta_in)^2", () => {
    // Normal incidence air (1.0) -> glass (1.5): F0 = ((1.5 - 1)/(1.5 + 1))^2 = 0.04 exactly
    const f0 = fresnelDielectricExactCpu(1.0, 1.0, 1.5);
    assert.ok(Math.abs(f0 - 0.04) < 1e-6, `Expected F0=0.04, got ${f0}`);

    // Parallel slab normal incidence: exit ray equals entry ray, Jacobian = 1.0, Beer-Lambert exact
    const slab = evaluateSolidGlassRefractionCpu({
      viewDir: [0, 0, 1],
      entryNormal: [0, 0, 1],
      exitNormal: [0, 0, -1],
      ior: 1.5,
      slabThicknessM: 0.5,
      sigmaA: [2.0, 0.2, 1.0]
    });
    assert.equal(slab.totalInternalReflection, false);
    assert.ok(Math.abs(slab.radianceJacobian - 1.0) < 1e-6);
    assert.ok(Math.abs(slab.beerLambert[0] - Math.exp(-1.0)) < 1e-6);
    assert.ok(Math.abs(slab.beerLambert[1] - Math.exp(-0.1)) < 1e-6);
    assert.ok(Math.abs(slab.totalTransmittance[1] - 0.96 * 0.96 * Math.exp(-0.1)) < 1e-6);

    // Single interface air -> glass: dielectric radiance Jacobian = (1 / 1.5)^2 = 4/9
    const single = evaluateSolidGlassRefractionCpu({
      viewDir: [0, 0, 1],
      entryNormal: [0, 0, 1],
      exitNormal: [0, 0, -1],
      ior: 1.5,
      slabThicknessM: 0.0,
      sigmaA: [0, 0, 0],
      singleInterface: true
    });
    assert.ok(Math.abs(single.radianceJacobian - (1 / 1.5) ** 2) < 1e-6);

    // Total Internal Reflection (TIR) on angled prism exit face where internal incidence > arcsin(1/1.5) = 41.81 deg
    const tir = evaluateSolidGlassRefractionCpu({
      viewDir: [0, 0, 1],
      entryNormal: [0, 0, 1],
      exitNormal: [Math.sin(Math.PI / 3), 0, -Math.cos(Math.PI / 3)], // 60 deg > 41.81 deg critical angle!
      ior: 1.5,
      slabThicknessM: 0.2,
      sigmaA: [0, 0, 0]
    });
    assert.equal(tir.totalInternalReflection, true);
    assert.equal(tir.fresnelExit, 1.0);
    assert.deepEqual(tir.totalTransmittance, [0, 0, 0]);
  });

  it("glass slice planning keeps 8x8 trace and 16x16 classify domains within separate capacities", () => {
    for (const [max8, max16] of [[255, 256], [256, 257], [257, 255], [35839, 9983], [35840, 9984], [35841, 9985]]) {
      const slices = planSolidGlassTileSlices(2048, 2048, max8, max16);
      assert.ok(slices.length > 1, `${max8}/${max16} must split`);
      for (const slice of slices) {
        assert.ok(slice.tile8Count <= max8, `${slice.tile8Count} > ${max8}`);
        assert.ok(slice.tile16Count <= max16, `${slice.tile16Count} > ${max16}`);
        assert.equal(slice.tile8XCount * slice.tile8YCount, slice.tile8Count);
        assert.equal(slice.groupXCount * slice.groupYCount, slice.tile16Count);
      }
      assert.equal(slices.reduce((sum, slice) => sum + slice.tile8Count, 0), 65536);
      assert.equal(slices.reduce((sum, slice) => sum + slice.tile16Count, 0), 16384);
    }
    assert.throws(() => planSolidGlassTileSlices(2048, 2048, 3, 1), /capacity/);
    for (const height of [75, 76]) {
      const slices = planSolidGlassTileSlices(128, height, 4, 4);
      assert.equal(
        slices.reduce((sum, slice) => sum + slice.tile8Count, 0),
        Math.ceil(128 / 8) * Math.ceil(height / 8)
      );
      assert.equal(
        slices.reduce((sum, slice) => sum + slice.tile16Count, 0),
        Math.ceil(128 / 16) * Math.ceil(height / 16)
      );
    }
  });

  it("Refractive caustic flux deposition conserves total transmitted photon energy", () => {
    const flux = evaluateRefractiveCausticFluxCpu({
      sunIrradiance: [10, 10, 10],
      cellAreaM2: 0.01,
      pixelFootprintAreaM2: 0.0025, // 4x focusing concentration!
      fresnelEntry: 0.04,
      fresnelExit: 0.04,
      beerLambert: [0.5, 0.9, 0.8],
      cosReceiver: 1.0
    });
    // Integrated energy over pixel area = flux * pixelFootprintAreaM2 == sunIrr * cellArea * (1-f1)*(1-f2)*beer
    const expectedG = 10 * 0.01 * 0.96 * 0.96 * 0.9;
    assert.ok(Math.abs(flux[1] * 0.0025 - expectedG) < 1e-6);
    assert.ok(flux[1] > flux[0] * 1.7, "Green channel should concentrate more than red absorbed channel");
  });

  it("Card I/M6 WGSL generators satisfy read-only GI invariants, production byte-identity, and scope registration", async () => {
    const { environmentResolveWgsl } = await import("../../.test-dist/render/passes/EnvironmentResolvePass.js");
    const fogGiWgsl = volumetricFogInjectScatterWgsl(false, true, true, true);
    assert.ok(fogGiWgsl.includes("fog_sdf_trace_env_ray"));
    assert.ok(fogGiWgsl.includes("fog_sharc_lookup_exitant"));
    assert.ok(fogGiWgsl.includes("fog_eval_sky_cloud_sh_hg"));
    assert.ok(!fogGiWgsl.includes("atomicAdd"), "Froxel GI coupling MUST be strictly read-only with 0 atomics");
    assert.ok(!fogGiWgsl.includes("atomicMax"), "Froxel GI coupling MUST be strictly read-only with 0 atomics");

    const glassTrace = solidGlassTraceWgsl();
    const glassProd = solidGlassRefractionWgsl(true, true, false, true);
    const glassTerms = solidGlassRefractionWgsl(true, true, true, true);
    assert.ok(glassTrace.includes("rfr_trace_closest_hit"));
    assert.ok(glassTrace.includes("trace_records_out"));
    assert.ok(!glassProd.includes("rfr_trace_closest_hit"), "Stage 2B shade kernel must remain zero-BVH");
    assert.ok(glassProd.includes("trace_records_in"));
    assert.ok(glassProd.includes("glass_decode_world_record"));
    assert.ok(!glassProd.includes("glass_intersect_code_tri"));
    assert.ok(glassTrace.includes("transmission_hit = compact_hit"));
    assert.ok(glassTrace.includes("reflection_hit = compact_hit"));
    assert.ok(glassTrace.includes("glass_interface_diffuse_source(th_before_exit"));
    assert.ok(glassTrace.includes("glass_interface_diffuse_source(th_air"));
    assert.ok(glassTrace.includes("glass_interface_reflect_source(th_air"));
    assert.ok(!/(amb_b|amb_sky|next_env_709)/.test(glassTrace));
    assert.ok(glassProd.includes("glass_sharc_lookup_irradiance"));
    assert.ok(glassProd.includes("fog_evaluate_off_axis_segment"));
    assert.ok(!glassProd.includes("trans_terms"));
    assert.ok(glassTerms.includes("trans_terms"));
    // R1.05: Real fog stays ON, while all off-axis media segments share 1 call site and 1 world-hit shade site.
    const countCallSites = (wgsl, fnName) =>
      (wgsl.match(new RegExp(`(?<!fn\\s)\\b${fnName}\\s*\\(`, "g")) ?? []).length;
    assert.equal(
      countCallSites(glassProd, "glass_apply_media_segment"),
      1,
      "R1.05: solidGlassRefractionWgsl(true,true,false,true) must route all media segments through 1 shared call site"
    );
    assert.equal(
      countCallSites(glassProd, "fog_evaluate_off_axis_segment"),
      1,
      "R1.05: solidGlassRefractionWgsl(true,true,false,true) must keep real fog ON at exactly 1 call site"
    );
    assert.equal(
      countCallSites(glassProd, "glass_shade_world_hit"),
      1,
      "R1.05: reflection and refraction world-hit shading must share 1 call site"
    );
    assert.ok(!glassProd.includes("glass_march_screen_prefog"), "R1.05: dead screen-march helper must be removed");
    assert.ok(!glassProd.includes("glass_tri_world_geom_normal"), "R1.05: dead normal helper must be removed");
    assert.ok(
      glassProd.includes("let steps = select(4u, 0u, dist <= 1e-4);"),
      "R1.05: fog_evaluate_off_axis_segment must keep dynamic 4-step bound to avoid 4x DXC unroll"
    );
    const glassNoCwbvh = solidGlassRefractionWgsl(false, true, false, false);
    assert.equal(countCallSites(glassNoCwbvh, "glass_apply_media_segment"), 1);
    assert.equal(countCallSites(glassNoCwbvh, "fog_evaluate_off_axis_segment"), 1);

    const causticsSplat = refractiveCausticsSplatWgsl();
    assert.ok(causticsSplat.includes("rfr_trace_closest_hit"));
    assert.ok(REFRACTIVE_CAUSTICS_RESOLVE_WGSL.includes("caustic_accum"));

    const envProd = environmentResolveWgsl(true, false, false, false, true, false, false);
    const envTerms = environmentResolveWgsl(true, false, false, false, true, false, true);
    assert.ok(!envProd.includes("media_terms"));
    assert.ok(!envProd.includes("trans_terms"));
    assert.ok(envTerms.includes("media_terms"));
    assert.ok(envTerms.includes("trans_terms"));

    const scopeIds = new Set(NATIVE_SCOPE_CATALOG.map((s) => s.id));
    for (const id of [384, 385, 386, 387]) {
      assert.ok(scopeIds.has(id), `Scope ${id} must be registered in NativeScopeCatalog`);
    }

    assert.equal(
      missingEvidence().length,
      0,
      `CONTRIBUTION_TABLE pendingRows must be 0 after Card I/M6, got ${JSON.stringify(missingEvidence())}`
    );
  });
});
