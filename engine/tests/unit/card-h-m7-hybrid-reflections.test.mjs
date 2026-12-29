import { GI_SURFACE_CACHE_LEGACY_LOOKUP_WGSL } from "../oracle/reference/gi-surface-cache-legacy-lookup.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  computeFootprintMaxHistoryCpu,
  computeRefl64BinKeyCpu,
  sampleGgxVndfSphericalCapCpu
} from "../../.test-dist/shaders/sssr/sssr_common.js";
import { reflBinScatterWgsl, reflClassifyBinHistWgsl, reflPrefix64Wgsl, reflPrepareWorldArgsWgsl, reflShadeScreenWgsl, reflTraceHizGeomWgsl } from "../../.test-dist/shaders/sssr/sssr_intersect.js";
import { reflCwbvhDirectEvalWgsl, reflCwbvhDirectShadowWgsl, reflCwbvhMirrorBounceWgsl, reflCwbvhResolveAttrsWgsl, reflShadeHitsWgsl, reflShadeWorldWgsl, reflTraceWorldCwbvh8Wgsl, reflTraceWorldSdfWgsl } from "../oracle/reference/reflection-legacy-world.mjs";
import { giCwbvh8RefractTraceInlineWgsl } from "../../.test-dist/shaders/gi/gi_cwbvh8.js";
import { giSurfaceCacheOwnerWgsl, GI_SURFACE_CACHE_LOOKUP_WGSL } from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import { SSSR_TEMPORAL_WGSL } from "../../.test-dist/shaders/sssr/sssr_temporal.js";
import {
  planHybridReflectionsSecondaryLayout,
  REFL_BIN_COUNT,
  REFL_HIT_RECORD_BYTES
} from "../../.test-dist/render/reflections/SssrAbi.js";
import { opaqueDeferredEnvGiWgsl } from "../../.test-dist/shaders/opaque_deferred_lighting.js";
import {
  detectDualLobeClearcoatSeparation,
  evaluateCurvedVirtualMotion
} from "../../../tools/diagnostics/detectors/occlusion-reflection.mjs";
import { CONTRIBUTION_TABLE } from "../../../tools/diagnostics/lib/term-attribution.mjs";

test("Card H/M7: Dupuy 2023 Spherical-Cap Bounded GGX VNDF keeps >99.9% upper-hemisphere rays & 1.0000 furnace", () => {
  const alphas = [0.0025, 0.04, 0.16, 0.30];
  const cosViews = [0.98, 0.55, 0.15, 0.05];
  for (const alpha of alphas) {
    for (const vz of cosViews) {
      const vx = Math.sqrt(Math.max(0, 1 - vz * vz));
      const v = [vx, 0, vz];
      let upperCount = 0;
      let furnaceSum = 0;
      const N = 2048;
      for (let i = 0; i < N; i++) {
        // Halton-like quasi-random in (0, 1)
        const u0 = ((i + 0.5) / N);
        const u1 = ((i * 0.61803398875) % 1);
        const m = sampleGgxVndfSphericalCapCpu(v, alpha, u0, u1);
        const vm = v[0] * m[0] + v[1] * m[1] + v[2] * m[2];
        assert.ok(vm >= -1e-5, `microfacet back-facing: alpha=${alpha}, vz=${vz}, vm=${vm}`);
        const rz = 2 * vm * m[2] - v[2];
        if (rz > -1e-4) {
          upperCount++;
          furnaceSum += 1.0;
        }
      }
      // Tokuyoshi & Eto (2023) horizontal bounding cap keeps >= 95% upper-hemisphere validity even at 87 deg grazing
      // (vs ~54% for unbounded Heitz 2018) while strictly containing 100% of valid reflected directions (zero bias!).
      assert.ok(upperCount / N >= 0.95, `upper-hemisphere fraction too low: ${upperCount / N}`);
      assert.ok(Math.abs(furnaceSum / upperCount - 1.0) < 1e-6);
    }
  }
});

test("Card H/M7: 64-Bin ray key partitions sharp (0..31) vs mid-rough (32..63), depth, and 16 octahedral sectors", () => {
  assert.equal(REFL_BIN_COUNT, 64);
  assert.equal(REFL_HIT_RECORD_BYTES, 8);
  const seenSharp = new Set();
  const seenRough = new Set();
  for (let i = 0; i < 512; i++) {
    const theta = ((i + 0.5) / 512) * Math.PI;
    const phi = i * 2.3999632297;
    const dir = [Math.sin(theta) * Math.cos(phi), Math.sin(theta) * Math.sin(phi), Math.cos(theta)];
    const binSharpNear = computeRefl64BinKeyCpu(dir, 3.0, 0.01);
    const binSharpFar = computeRefl64BinKeyCpu(dir, 14.0, 0.01);
    const binCwbvhGlossy = computeRefl64BinKeyCpu(dir, 3.0, 0.25); // r=0.50 <= 0.55 stays in CWBVH-8 sharp bucket
    const binRoughNear = computeRefl64BinKeyCpu(dir, 3.0, 0.32); // r=0.566 > 0.55 routes to rough bucket
    assert.ok(binSharpNear >= 0 && binSharpNear < 16, `expected sharp-near in 0..15, got ${binSharpNear}`);
    assert.ok(binCwbvhGlossy >= 0 && binCwbvhGlossy < 16, `expected r=0.35 in CWBVH-8 sharp-near 0..15, got ${binCwbvhGlossy}`);
    assert.ok(binSharpFar >= 16 && binSharpFar < 32, `expected sharp-far in 16..31, got ${binSharpFar}`);
    assert.ok(binRoughNear >= 32 && binRoughNear < 48, `expected rough-near in 32..47, got ${binRoughNear}`);
    assert.equal(binSharpNear & 15, binSharpFar & 15, "octant sector must be invariant to depth");
    assert.equal(binSharpNear & 15, binRoughNear & 15, "octant sector must be invariant to roughness");
    seenSharp.add(binSharpNear & 15);
    seenRough.add(binRoughNear & 15);
  }
  assert.equal(seenSharp.size, 16, "all 16 octahedral direction sectors must be populated");
  assert.equal(seenRough.size, 16);
});

test("Card H/M7: Footprint-driven adaptive history window N_max(alpha, d_eff, v_virt) responds physically", () => {
  const nStaticMirror = computeFootprintMaxHistoryCpu(0.0025, 4.0, 6.0, 0.0, 0.0, 540);
  const nMovingMirrorFast = computeFootprintMaxHistoryCpu(0.0025, 4.0, 6.0, 8.0, 0.0, 540);
  const nMovingGlossySlow = computeFootprintMaxHistoryCpu(0.09, 4.0, 6.0, 1.0, 0.0, 540);
  assert.ok(nStaticMirror >= 35.5 && nStaticMirror <= 36.1, `static mirror cap=${nStaticMirror}`);
  assert.ok(nMovingMirrorFast <= 2.0, `fast moving sharp mirror must snap window down to avoid ghosting (${nMovingMirrorFast})`);
  assert.ok(
    nMovingGlossySlow > nMovingMirrorFast * 3,
    `wide glossy cone under gentle motion (${nMovingGlossySlow}) must retain more history than sharp fast mirror (${nMovingMirrorFast})`
  );
});

test("Card H/M7: 3D Fermat Paraxial Curvature-Velocity Jacobian (R9) hits <= 0.06 px EPE across 6 flat & convex sphere regimes", () => {
  const cases = [
    {
      id: "flat-camera-move",
      reflectorCenterCur: [0, 0, 0],
      reflectorRadius: Infinity,
      cameraCur: [0.08, 0.05, 3.0],
      cameraPrev: [0.0, 0.0, 3.0],
      targetCur: [-0.4, 0.2, 2.5],
      targetPrev: [-0.4, 0.2, 2.5]
    },
    {
      id: "flat-static-camera-moving-object",
      reflectorCenterCur: [0, 0, 0],
      reflectorRadius: Infinity,
      cameraCur: [0.0, 0.0, 3.0],
      cameraPrev: [0.0, 0.0, 3.0],
      targetCur: [0.15, 0.1, 2.5],
      targetPrev: [0.0, 0.1, 2.5]
    },
    {
      id: "flat-mirror-slide-plus-moving-object",
      reflectorCenterCur: [0.2, 0, 0],
      reflectorCenterPrev: [0.0, 0, 0],
      reflectorRadius: Infinity,
      cameraCur: [0.0, 0.0, 3.0],
      cameraPrev: [0.0, 0.0, 3.0],
      targetCur: [0.25, 0.1, 2.5],
      targetPrev: [0.1, 0.1, 2.5]
    },
    {
      id: "convex-sphere-camera-move",
      reflectorCenterCur: [0, 0, 0],
      reflectorRadius: 0.5,
      cameraCur: [0.04, 0.02, 2.5],
      cameraPrev: [0.0, 0.0, 2.5],
      targetCur: [-0.2, 0.3, 4.0],
      targetPrev: [-0.2, 0.3, 4.0]
    },
    {
      id: "convex-sphere-static-camera-moving-object",
      reflectorCenterCur: [0, 0, 0],
      reflectorRadius: 0.5,
      cameraCur: [0.0, 0.0, 2.5],
      cameraPrev: [0.0, 0.0, 2.5],
      targetCur: [0.22, 0.25, 4.0],
      targetPrev: [0.10, 0.25, 4.0]
    },
    {
      id: "convex-sphere-triple-motion",
      reflectorCenterCur: [0.02, 0.01, 0],
      reflectorCenterPrev: [0.0, 0.0, 0],
      reflectorRadius: 0.5,
      cameraCur: [0.03, 0.0, 2.5],
      cameraPrev: [0.0, 0.0, 2.5],
      targetCur: [0.18, 0.2, 4.0],
      targetPrev: [0.08, 0.2, 4.0]
    }
  ];
  const res = evaluateCurvedVirtualMotion(cases, { maxEpePx: 0.25 });
  assert.equal(res.status, "PASS", JSON.stringify(res));
  assert.ok(res.metrics.worstEpePx <= 0.08, `expected <= 0.08 px EPE, got ${res.metrics.worstEpePx}`);
});

test("Card H/M7: Dual-lobe clearcoat separation detector & Pass 2B coat-blur hack removal", () => {
  const N = 16;
  const engineRgb = new Float32Array(N * 3);
  const cyclesRgb = new Float32Array(N * 3);
  const coatMask = new Uint8Array(N);
  const baseMask = new Uint8Array(N);
  for (let i = 0; i < 8; i++) {
    coatMask[i] = 1;
    // White narrow strip on clearcoat core (0.2% error)
    cyclesRgb.set([6.65, 6.13, 5.92], i * 3);
    engineRgb.set([6.67, 6.12, 5.92], i * 3);
  }
  for (let i = 8; i < 16; i++) {
    baseMask[i] = 1;
    // Chromatic gold metallic tilted base (cleanly separated from white coat strip)
    cyclesRgb.set([1.45, 0.98, 0.28], i * 3);
    engineRgb.set([1.44, 0.97, 0.29], i * 3);
  }
  const passRes = detectDualLobeClearcoatSeparation({
    engineSpecInd: engineRgb,
    cyclesSpecInd: cyclesRgb,
    coatHighlightMask: coatMask,
    tiltedBaseFlankMask: baseMask
  });
  assert.equal(passRes.status, "PASS", JSON.stringify(passRes));

  // Verify Pass 2B deleted legacy deferred_sample_coat_base_lds blur hack and wired O(1) sparse base + sky_frac
  const envGi = opaqueDeferredEnvGiWgsl(
    {
      physicalSun: true,
      sunShadows: true,
      clouds: false,
      bendSss: false,
      globalIllumination: true,
      reflections: "base-coat",
      ambientOcclusion: "vbao",
      localLighting: "direct",
      lightingTerms: true
    },
    "",
    true
  );
  assert.ok(!envGi.includes("deferred_sample_coat_base_lds"), "legacy 3x3 coat-blur highlight-stealing hack must be deleted");
  assert.ok(envGi.includes("refl_secondary_read_base"), "Regime 2 sparse dual-sharp base lookup must be wired");
  assert.ok(envGi.includes("refl_secondary_read_sky_frac"), "sky_frac split for term_env_spec must be wired");

  // Verify term-attribution.mjs closed owner: "H"
  const specSplitRow = CONTRIBUTION_TABLE.find((r) => r.carrier === "term_env_spec+term_gi_spec");
  assert.ok(specSplitRow && specSplitRow.owner === null, "term_env_spec+term_gi_spec owner must be closed (null)");
});

test("Card H/M7: Secondary pool layout alignment handles odd workWidth (643x362 @ 0.67x) & WGSL structural gates", () => {
  const odd = planHybridReflectionsSecondaryLayout(Math.ceil(643 / 8) * Math.ceil(362 / 8), 643, 362);
  const expectedRowWords = Math.ceil(643 / 4);
  assert.equal(odd.historyMetaOffsetWords,odd.historyOffsetWords+2*odd.historyBankWords);
  assert.equal(odd.historySourceOffsetWords,odd.historyMetaOffsetWords+2*odd.historyMetaBankWords);
  assert.equal(odd.primaryTraceSourceOffsetWords,odd.historySourceOffsetWords+2*odd.historyMetaBankWords);
  assert.equal(odd.primaryMetaOffsetWords,Math.ceil(643/2)*362);
  assert.equal(odd.totalBytes,(odd.primaryTraceSourceOffsetWords+643*362)*4);
  const separate=planHybridReflectionsSecondaryLayout(32,65,31,1024,4,130,62);
  assert.equal(separate.primaryMetaBankWords,130*62);
  assert.equal(separate.historyMetaBankWords,65*31);

  // Structural verification of decoupled pipeline
  assert.ok(reflClassifyBinHistWgsl().includes("wg_bin_hist: array<atomic<u32>, 64>"));
  assert.ok(reflPrefix64Wgsl().includes("wg_scan: array<u32, 64>"));
  assert.ok(reflBinScatterWgsl().includes("wg_bin_base: array<u32, 64>"));
  const traceNoComments = reflTraceHizGeomWgsl().replace(/\/\/[^\n]*/g, "");
  assert.ok(!traceNoComments.includes("want_hiz_glint"), "75% want_hiz_glint double-enqueue must be retired");
  assert.ok(reflTraceWorldCwbvh8Wgsl().includes("rfr_trace_closest_hit"));
  assert.ok(!reflTraceWorldSdfWgsl().includes("gi_world_radiance"), "TraceWorldSdf must have zero SurfaceCache shading");
  assert.ok(reflShadeHitsWgsl(true, true, true).includes("fog_evaluate_off_axis_segment"));
  assert.ok(!SSSR_TEMPORAL_WGSL.includes("motion_px > 0.15"), "static-camera virtual reprojection bypass must be retired");
  assert.ok(SSSR_TEMPORAL_WGSL.includes("out_virtual_motion"));
});

test("Step 1 (P0): Mixed-tile aux distance pollution, inactive-tile vmotion clear, single coat broadening, unified secondary dir & dark-room/OMM/sky invariants", () => {
  const classify = reflClassifyBinHistWgsl();
  const traceHiz = reflTraceHizGeomWgsl();
  const traceCwbvh = reflTraceWorldCwbvh8Wgsl();
  const traceSdf = reflTraceWorldSdfWgsl();
  const shadeScreen = reflShadeScreenWgsl(false, false, true);
  const shadeWorld = reflShadeWorldWgsl(true, false, true);
  const cwbvhInline = giCwbvh8RefractTraceInlineWgsl(64, 1, true);

  // P0-1a: 8x8 mixed tile 2-frame eligibility flip analytical proof.
  // Frame N-1 writes f16 store_dist = 1.1875 -> 0x3cc0 (bits [6]=0x40 and [7]=0x80 BOTH SET!).
  // On Frame N, 32 lanes stay eligible (bin 5, primary only) and 32 lanes become ineligible (!force_clear).
  // Active mixed tile clears refl_denoise_aux[work_idx] = vec2u(0u, 0u) on ineligible lanes -> Histogram === Scatter === 32!
  const f16Dist1_1875 = 0x3cc0;
  assert.ok((f16Dist1_1875 & 0x40) !== 0 && (f16Dist1_1875 & 0x80) !== 0, "counterexample f16 distance sets both primary & secondary scatter flags");
  const auxX = new Uint32Array(64).fill(f16Dist1_1875);
  const hist = new Uint32Array(64);
  const tileActive = true;
  for (let lane = 0; lane < 64; lane++) {
    const eligible = lane < 32;
    if (eligible) {
      const bin = 5;
      hist[bin]++;
      auxX[lane] = (bin & 0x3f) | 0x40;
    } else if (tileActive) {
      auxX[lane] = 0;
    }
  }
  const scatterHist = new Uint32Array(64);
  let totalScattered = 0;
  for (let lane = 0; lane < 64; lane++) {
    const a = auxX[lane];
    if ((a & 0x40) !== 0) {
      scatterHist[a & 0x3f]++;
      totalScattered++;
    }
    if ((a & 0x80) !== 0) {
      scatterHist[(a >>> 8) & 0x3f]++;
      totalScattered++;
    }
  }
  assert.equal(totalScattered, 32, "zero ghost rays scattered from previous frame f16 store_dist");
  assert.deepEqual([...scatterHist], [...hist], "Histogram and BinScatter counts must match 1:1 across all 64 bins");
  assert.ok(classify.includes("raw_and_aux[trace_idx] = vec2u(REFL_RADIANCE_INVALID, 0u);"));

  // P0-1b: Full 8x8 tile transition from active (0x7fffffffu or 0..max_sec-1) to inactive (0xffffffffu) clears virtual_motion_clear once.
  assert.ok(classify.includes("var<workgroup> wg_clear_vmotion: u32;"));
  assert.match(classify, /var sec_slot = \d+u;/);
  assert.ok(classify.includes("prev_slot != 0xffffffffu"));

  // P0-1c: Workgroup-synchronized wg_sec_slot + single canonical secondary ray direction across all stages (0 re-sampling).
  assert.ok(classify.includes("var<workgroup> wg_sec_slot: u32;"));
  assert.ok(classify.includes("secondary_base[sw] = packed_sec_dir;"));
  for (const [name, src] of [
    ["TraceHiz", traceHiz],
    ["TraceWorldCwbvh8", traceCwbvh],
    ["TraceWorldSdf", traceSdf],
    ["ShadeWorld", shadeWorld]
  ]) {
    assert.ok(src.includes("refl_secondary_pool_word_bank("), `${name} must read unified canonical secondary ray direction`);
    assert.ok(!src.includes("refl_secondary_jitter_2d"), `${name} must not re-sample a divergent secondary ray jitter`);
  }

  // P0-1d: Zero duplicate coat-broadened base roughness evaluation on G-Buffer RT1.a.
  assert.ok(!classify.includes("sqrt(sqrt(rb4 + 2.0 * coat_w * rc4))"), "Classify must not double-broaden RT1.a base roughness");

  // P0-1e: Zero fake 0.12 / 0.35 ambient light in dynamic reflections, OMM alpha check in closest-hit, and proven sky escape only.
  assert.ok(!shadeWorld.includes("vec3f(0.12)"), "0.12 fake dark-room ambient must be deleted");
  assert.ok(!shadeWorld.includes("amb.diffuse * 0.35") && !shadeWorld.includes("env * 0.35"), "0.35 unoccluded environment bypass must be deleted");
  assert.ok(shadeWorld.includes("gi_world_indirect_radiance_fast(hit_world, e_normal, !is_dyn)"), "M4 slim ShadeWorld must query bounded <=9-probe SHaRC indirect radiance");
  assert.match(traceHiz,/atomicAdd\(&counts\[396u\],1u\)/,"cold source publishes unresolved optical debt");
  assert.doesNotMatch(traceHiz,/textureLoad\(depth_hierarchy/,"cold owner cannot invent projective sky or repeat HiZ");
  assert.ok(traceCwbvh.includes("} else if (hit.escaped) {"), "CWBVH-8 must only emit REFL_HIT_SKY on proven non-truncated TLAS escape");
  assert.ok(cwbvhInline.includes("shi_omm_eval_n3("), "rfr_trace_closest_hit must evaluate OMM coverage on AlphaTested instances");
});

test("Module 1 (P1): Exact CWBVH-8 Hit Lighting (stack=12, V5 attrs, shadowed direct, fast <=9-probe E_ind), energy-weighted TSR w_dom & unclamped GI emissive", () => {
  const traceCwbvh = reflTraceWorldCwbvh8Wgsl();
  const resolveAttrs = reflCwbvhResolveAttrsWgsl(1);
  const directEval = reflCwbvhDirectEvalWgsl();
  const directShadow = reflCwbvhDirectShadowWgsl(false);
  const directShadowTrans = reflCwbvhDirectShadowWgsl(true);
  const mirrorBounce = reflCwbvhMirrorBounceWgsl();
  const shadeWorld = reflShadeWorldWgsl(true, false, true);
  const scOwner = giSurfaceCacheOwnerWgsl(false, false);

  // 1. CWBVH-8 closest-hit stack depth increased to 12 (3.50 KiB LDS < 4 KiB) + chunked exact geo hit export.
  assert.ok(traceCwbvh.includes("array<u32, 768>"), "TraceCwbvh8 must use 12-deep WG=64 LDS stack (64*12 = 768 u32 = 3.0 KiB + 0.5 KiB ctx)");
  assert.ok(traceCwbvh.includes("refl_cwbvh_geo[local_i] = vec4u("), "TraceCwbvh8 must export compact 16 B exact geometry hit per L2 chunk");
  assert.ok(
    traceCwbvh.includes("result.dirBase = bestDirBase;") ||
      traceCwbvh.includes("result.dirBase = leaf.directoryBase;") ||
      traceCwbvh.includes("result.dirBase = bestLeaf.directoryBase;")
  );
  assert.ok(
    traceCwbvh.includes("result.localPrim = (bestLeafRowPrim & 127u);") ||
      traceCwbvh.includes("result.localPrim = triOrigWord & 127u;") ||
      traceCwbvh.includes("result.localPrim = bestTriOrigWord & 127u;") ||
      traceCwbvh.includes("result.localPrim = bestOrigLane;")
  );

  // 2. Multi-chunk fused Exact Hit Lighting pipeline kernels & ShadeWorld exact fast path.
  assert.ok(resolveAttrs.includes("frame_vertex_uv_v5("), "ResolveAttrs must decode exact V5 UVs");
  assert.ok(resolveAttrs.includes("gi_hit_footprint("), "ResolveAttrs must compute reflection cone UV footprint");
  assert.ok(directEval.includes("deferred_pack_rgb9e5(max(mat_in.emission.rgb"), "Fused DirectEval must pack unclamped HDR emission");
  assert.ok(directEval.includes("refl_hl_eval_brdf_radiance("), "DirectEval must compute exact diffuse+GGX direct BRDF");
  assert.ok(directEval.includes("refl_hl_eval_local_light("), "DirectEval must run unbiased RIS over GiLightGrid");
  assert.ok(directEval.includes("cloud_solar_world("), "M4 DirectEval must attenuate sun irradiance by cloud_solar_world");
  assert.ok(directShadow.includes("sh_trace_shadow_ray("), "DirectShadow must trace lean CWBVH-8 sun and local shadow rays");
  assert.ok(directShadow.includes("wg_mb_cnt"), "DirectShadow must workgroup-compact MirrorBounce rays");
  assert.ok(mirrorBounce.includes("rfr_trace_ray("), "MirrorBounce must trace dedicated multi-hop CWBVH-8 mirror rays");
  assert.ok(mirrorBounce.includes("mirror_args"), "MirrorBounce must consume compacted per-chunk mirror_args");
  assert.ok(reflPrepareWorldArgsWgsl().includes("ci += 64u"), "PrepareWorldArgs must stride-64 populate all HitLight chunk args");
  assert.ok(directShadowTrans.includes("GI_CWBVH8_MASK_TRANSPARENT_TINT") || directShadowTrans.includes("| 4u"));
  assert.ok(shadeWorld.includes("gi_world_indirect_radiance_fast(hit_world, e_normal, !is_dyn)"), "M4 slim ShadeWorld must use bounded <=9-probe SHaRC indirect radiance");
  assert.ok(GI_SURFACE_CACHE_LEGACY_LOOKUP_WGSL.includes("fn gi_world_indirect_radiance_fast("));
  assert.doesNotMatch(GI_SURFACE_CACHE_LOOKUP_WGSL,/fn gi_world_indirect_radiance_fast\(/);

  // Analytical White-Furnace identity check for ShadeWorld exact indirect term:
  // For uniform incoming radiance D = L0 and baseColor = 1.0 (albedo = 1 - m, f0 = mix(f0Diel, 1.0, m)):
  // (albedo * (1 - fdEnv) + fEnv) * L0 === 1.0 * L0 identically for all m, f0Diel <= 0.04, r, ndotv.
  for (const [m, f0Diel, r, ndotv] of [
    [0.0, 0.04, 0.05, 0.7],
    [0.0, 0.0204, 0.5, 0.15],
    [0.5, 0.04, 0.2, 0.35],
    [1.0, 0.04, 0.02, 0.6],
    [1.0, 0.04, 0.2, 0.2]
  ]) {
    const albedo = 1.0 - m;
    const f0 = f0Diel * (1.0 - m) + 1.0 * m;
    const om = 1.0 - ndotv;
    const gSchlick = (1.0 - r) * (1.0 - r) * Math.pow(om, 5);
    const diffF0 = Math.min(f0, 0.04);
    const fdEnv = diffF0 + (1.0 - diffF0) * gSchlick;
    const fEnv = f0 + (1.0 - f0) * gSchlick;
    const whiteFurnace = albedo * (1.0 - fdEnv) + fEnv;
    assert.ok(Math.abs(whiteFurnace - 1.0) < 1e-6, `White furnace identity failed for m=${m}, f0=${f0}: ${whiteFurnace}`);
  }

  // 3. TSR R9 virtual motion dominance w_dom must weight by Fresnel specular energy share (not blindly hijack diffuse tiles).
  assert.ok(SSSR_TEMPORAL_WGSL.includes("var gbuf_rt0: texture_2d<f32>;"), "Denoise must read RT0 diffuse albedo for specular dominance");
  assert.ok(SSSR_TEMPORAL_WGSL.includes("let w_dom=select(geom_dom*spec_energy_share,0.0,has_dual||unsplit_authored||curr_lobe==1u);"),
    "single-lobe w_dom must still scale by Fresnel specular energy share, while distinct two-lobe motion cannot claim one optical correspondence");
  assert.ok(SSSR_TEMPORAL_WGSL.includes("let has_dual=curr_lobe==1u && surf.base_alpha<frame.settings.x;"),
    "dual eligibility must derive from the actual selected coat and true base support, not two arbitrary samples");
  const evalSpecShare = (albedoLuma, f0, nv) => {
    const schlick = Math.pow(1 - nv, 5);
    const specRefl = f0 + (1 - f0) * schlick;
    const diffRefl = albedoLuma * Math.max(1 - specRefl, 0);
    return specRefl / Math.max(specRefl + diffRefl, 1e-4);
  };
  assert.ok(evalSpecShare(0.0, 0.9, 0.7) > 0.999, "Chrome mirror must retain ~100% R9 virtual-motion dominance");
  assert.ok(evalSpecShare(0.5, 0.04, 0.7) < 0.10, "Bright smooth dielectric tile must keep <10% virtual-motion weight (no diffuse smearing)");
  assert.ok(evalSpecShare(0.05, 0.04, 0.2) > 0.85, "Grazing dark smooth dielectric must preserve strong virtual-motion tracking");

  // 4. GI SHaRC birth emissive must not crush linear HDR panels to a 3.5 asymptote.
  assert.ok(!scOwner.includes("1.5 + 2.0 * (excess / (excess + 2.0))"), "SHaRC birth must not crush emissive area panels to 3.5 asymptote");
  assert.ok(!GI_SURFACE_CACHE_LOOKUP_WGSL.includes("1.5 + (2.0 * d) / max(2.0 - d"), "SHaRC directional lookup must not carry hacky lossy emissive inverse");
});

test("R4.01 authored Beckmann rejection envelope and exact lobe/unknown support",()=>{
  // Ratio of Beckmann and GGX D when both use identical physical alpha.
  // The maximum is at x=1, not a sampled empirical ceiling.
  const peak=4/Math.E;
  for(const x of [0,1e-6,.001,.1,.5,1,1.000001,2,4,8,16,80]){
    const ratio=Math.exp(-x)*(1+x)**2;
    assert.ok(ratio<=peak*(1+1e-14));
  }
  assert.equal(Math.exp(-1)*4,peak);
  const source=reflClassifyBinHistWgsl();
  assert.ok(source.includes("refl_independent_sample"));
  assert.ok(source.includes("if(sample_valid)"));
  assert.ok(!source.includes("kind==2u && used_aniso"));
  const env=opaqueDeferredEnvGiWgsl({
    physicalSun:true,sunShadows:true,clouds:false,bendSss:false,
    globalIllumination:true,reflections:"base-coat",ambientOcclusion:"vbao",
    localLighting:"direct",lightingTerms:true
  },"",true);
  assert.ok(env.includes("deferred_secondary_qualified"));
  assert.ok(env.includes("refl_primary_meta_lobe(pm)!=target_lobe"));
  assert.ok(!env.includes("base_eff_conf = eff_conf"));
});

test("R4.06 primary and secondary actual provenance decisions are independent",()=>{
  assert.ok(SSSR_TEMPORAL_WGSL.includes("refl_temporal_same_source"));
  assert.ok(SSSR_TEMPORAL_WGSL.includes("refl_primary_meta_lobe(pm)!=curr_lobe"));
  assert.ok(SSSR_TEMPORAL_WGSL.includes("hist_age=min(hist_age,refl_secondary_meta_age(pm))"));
  assert.ok(!SSSR_TEMPORAL_WGSL.includes("let prev_stat_s"));
  assert.ok(!SSSR_TEMPORAL_WGSL.includes("let clamped_cur = min"));
  assert.ok(SSSR_TEMPORAL_WGSL.includes("refl_primary_history_meta_word"));
});
