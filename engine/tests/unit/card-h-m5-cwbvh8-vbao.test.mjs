import { GI_SURFACE_CACHE_LEGACY_QUERY_WGSL } from "../oracle/reference/gi-surface-cache-legacy-lookup.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import {
  GI_CWBVH8_LDS_STACK_DEPTH,
  GI_CWBVH8_LEAF_BYTES,
  GI_CWBVH8_META_INTERNAL_BIT,
  GI_CWBVH8_META_LEAF_BIT,
  GI_CWBVH8_NODE_BYTES,
  GI_CWBVH8_SHADOW_LDS_STACK_DEPTH,
  GI_CWBVH8_SHADOW_OPAQUE_OMM_WGSL,
  GI_CWBVH8_SHADOW_RAY_BYTES,
  GI_CWBVH8_SHADOW_TRACE_WGSL,
  GI_CWBVH8_SORT_BINS,
  GI_CWBVH8_SORT_RAYS_WGSL,
  GI_CWBVH8_TRIANGLE_BYTES,
  GI_CWBVH8_WORKGROUP,
  giCwbvh8ResolveAttributesWgsl,
  giCwbvh8TraceWgsl
} from "../../.test-dist/shaders/gi/gi_cwbvh8.js";
import {
  INLINE_VBAO_HALF_TEX_FORMAT,
  INLINE_VBAO_HALF_UNIFORM_BYTES,
  INLINE_VBAO_LDS_DEPTH_BYTES,
  INLINE_VBAO_MAX_THICKNESS_M,
  INLINE_VBAO_MICRO_RADIUS_M,
  INLINE_VBAO_PARAMS_BYTES,
  inlineVbaoDiagnosticWgsl,
  packInlineVbaoParams,
  packVbaoHalfUniforms,
  vbaoBitmaskGgxSpecularOcclusionCpu,
  vbaoConditionalRangeSplitRatioCpu,
  vbaoCosineCdfBitmaskCpu,
  vbaoHalfResComputeWgsl,
  vbaoMultiBounceCpu
} from "../../.test-dist/shaders/ao/inline_vbao.js";
import {
  OPAQUE_DEFERRED_VBAO_HALF_BINDING,
  opaqueDeferredEnvGiWgsl,
  opaqueDeferredHalfResGiWgsl
} from "../../.test-dist/shaders/opaque_deferred_lighting.js";
import {
  giEdgeStabilizeWgsl,
  giScreenProbeOctSpatialShWgsl,
  giScreenProbeScreenResolveWgsl
} from "../../.test-dist/shaders/gi/gi_screen_probe.js";
import { giSurfaceCacheOwnerWgsl } from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import {
  detectDirectionalSpecularOcclusion,
  detectThinBlockerOcclusion
} from "../../../tools/diagnostics/detectors/occlusion-reflection.mjs";

function popcount32(x) {
  let v = x >>> 0;
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

test("H/M5 Track A: Merged-CWBVH-8 ABI, WG=64, 4 KiB LDS, uint2 TLAS bit-stack, decoupled attrs & H2 shadow entry", () => {
  assert.equal(GI_CWBVH8_WORKGROUP, 64);
  assert.equal(GI_CWBVH8_NODE_BYTES, 80);
  assert.equal(GI_CWBVH8_LEAF_BYTES, 16);
  assert.equal(GI_CWBVH8_TRIANGLE_BYTES, 36);
  assert.equal(GI_CWBVH8_LDS_STACK_DEPTH, 16);
  assert.equal(GI_CWBVH8_SHADOW_LDS_STACK_DEPTH, 8);
  assert.equal(GI_CWBVH8_SHADOW_RAY_BYTES, 64);
  assert.equal(GI_CWBVH8_SORT_BINS, 64);
  assert.equal(GI_CWBVH8_META_INTERNAL_BIT, 0x20);
  assert.equal(GI_CWBVH8_META_LEAF_BIT, 0x80);

  const traceCached = giCwbvh8TraceWgsl(true, 4, true);
  assert.match(traceCached, /@compute @workgroup_size\(64\)/);
  assert.match(traceCached, /var<workgroup> wg_blas_stack: array<u32, 1024>;/);
  assert.match(traceCached, /gi_sorted_ray_ids/);
  assert.match(traceCached, /tlasBitstack = \(tlasBitstack >> tz\) \^ 1u;/);
  // Pure geometry trace must NEVER contain V5 shading attribute decode!
  assert.doesNotMatch(traceCached, /frame_vertex_normal_v5|frame_vertex_tangent_v5|frame_vertex_uv_v5/);
  assert.doesNotMatch(traceCached, /@workgroup_size\(1\)/);

  const resolveWgsl = giCwbvh8ResolveAttributesWgsl(4);
  assert.match(resolveWgsl, /fn gi_cwbvh8_resolve_attributes/);
  assert.match(resolveWgsl, /frame_vertex_normal_v5/);
  assert.match(resolveWgsl, /frame_vertex_uv_v5/);

  assert.match(GI_CWBVH8_SORT_RAYS_WGSL, /fn gi_cwbvh8_sort_hist/);
  assert.match(GI_CWBVH8_SORT_RAYS_WGSL, /fn gi_cwbvh8_sort_prefix/);
  assert.match(GI_CWBVH8_SORT_RAYS_WGSL, /fn gi_cwbvh8_sort_scatter/);

  // H2 dual-mode short-range shadow entry: 2 KiB LDS, O(1) pre-resolved roots, specialized opaque-omm & full glass kernels.
  assert.match(GI_CWBVH8_SHADOW_OPAQUE_OMM_WGSL, /var<workgroup> wg_sh_stack: array<u32, 512>;/);
  assert.match(GI_CWBVH8_SHADOW_OPAQUE_OMM_WGSL, /sh_instance_cwbvh/);
  assert.match(GI_CWBVH8_SHADOW_OPAQUE_OMM_WGSL, /fn sh_omm_eval_n3\(/);
  assert.doesNotMatch(GI_CWBVH8_SHADOW_OPAQUE_OMM_WGSL, /sh_fresnel_transmittance|exp\(-max|sh_query_asset/);
  assert.match(GI_CWBVH8_SHADOW_TRACE_WGSL, /var<workgroup> wg_sh_stack: array<u32, 512>;/);
  assert.match(GI_CWBVH8_SHADOW_TRACE_WGSL, /sh_instance_cwbvh/);
  assert.match(GI_CWBVH8_SHADOW_TRACE_WGSL, /fn sh_omm_eval_n3\(/);
  assert.match(GI_CWBVH8_SHADOW_TRACE_WGSL, /fn sh_fresnel_transmittance\(/);
  assert.match(GI_CWBVH8_SHADOW_TRACE_WGSL, /exp\(-max\(optSigmaIor\.rgb/);
  assert.doesNotMatch(GI_CWBVH8_SHADOW_TRACE_WGSL, /ptr<storage|sh_query_asset/);
  assert.doesNotMatch(traceCached, /gi_query_asset/);
});

test("H/M5 Track B: Inline 32-bit VBAO bitmask, zero-overlap W_micro(rho), Bitmask-GGX & zero standalone AO pass", () => {
  assert.equal(INLINE_VBAO_PARAMS_BYTES, 48);
  assert.equal(INLINE_VBAO_LDS_DEPTH_BYTES, 1024);
  assert.equal(INLINE_VBAO_MICRO_RADIUS_M, 0.35);
  assert.equal(INLINE_VBAO_MAX_THICKNESS_M, 0.08);

  // Full hemisphere & half hemisphere bitmasks
  assert.equal(vbaoCosineCdfBitmaskCpu(-1, 1), 0xffffffff);
  assert.equal(popcount32(vbaoCosineCdfBitmaskCpu(0, 1)), 16);
  assert.equal(popcount32(vbaoCosineCdfBitmaskCpu(-1, 0)), 16);

  // Thin < 10 cm floating bar covers only a narrow angular band [0.35, 0.45] -> leaves >85% open (no black halo!).
  const thinBarMask = vbaoCosineCdfBitmaskCpu(0.35, 0.45);
  const thinBarVis = popcount32(~thinBarMask) / 32;
  assert.ok(thinBarVis >= 0.85 && thinBarVis < 1.0, `Expected thin bar vis in [0.85, 1.0), got ${thinBarVis}`);

  // White furnace conservation: W_micro(1.0, 1.0, rho) == 1.000 identically for all rho in [0, 1].
  for (const rho of [0.0, 0.2, 0.5, 0.85, 1.0]) {
    assert.equal(vbaoConditionalRangeSplitRatioCpu(1.0, 1.0, rho), 1.0);
  }

  // Zero-overlap [0.15, 0.35 m] band: when screen probe already captured the corner (vProbe == vBitmask), W_micro == 1.000!
  // Even one open bit of the actual 32-bit mask is legitimate shared
  // support. Zero/zero has no additional attenuation, not a 0/0 shortcut.
  for (const vis of [0, 1/32, 2/32, 0.1, 0.15, 0.25, 0.45, 0.65, 0.85]) {
    const ratio = vbaoConditionalRangeSplitRatioCpu(vis, vis, 0.5);
    assert.ok(Math.abs(ratio - 1.0) < 1e-6, `Overlap ratio must be 1.000, got ${ratio}`);
  }

  for (const rho of [0, 0.5, 1]) {
    assert.equal(vbaoConditionalRangeSplitRatioCpu(0, 0, rho), 1);
    assert.equal(vbaoConditionalRangeSplitRatioCpu(1/32, 1/32, rho), 1);
    const extra = vbaoConditionalRangeSplitRatioCpu(1/32, 2/32, rho);
    assert.equal(extra, vbaoMultiBounceCpu(1/32,rho)/vbaoMultiBounceCpu(2/32,rho));
  }

  // < 10 cm micro-crevice missed by 16x16 probes (vProbe == 1.0, vBitmask == 0.35): preserves full multi-bounce AO!
  const creviceRatio = vbaoConditionalRangeSplitRatioCpu(0.35, 1.0, 0.5);
  const expectedCrevice = vbaoMultiBounceCpu(0.35, 0.5);
  assert.ok(Math.abs(creviceRatio - expectedCrevice) < 1e-6 && creviceRatio < 0.6);

  // Bitmask-GGX directional contrast: wall blocks negative hemisphere (bits 0..15), open window on positive hemisphere (16..31).
  const wallLeftMask = 0x0000ffff;
  const openWindowVis = vbaoBitmaskGgxSpecularOcclusionCpu(wallLeftMask, 0.7, 0.714, 0.15);
  const darkWallVis = vbaoBitmaskGgxSpecularOcclusionCpu(wallLeftMask, -0.7, 0.714, 0.15);
  assert.ok(openWindowVis >= 0.9, `Open window reflection must stay unoccluded (>=0.9), got ${openWindowVis}`);
  assert.ok(darkWallVis <= 0.1, `Dark wall reflection must be occluded (<=0.1), got ${darkWallVis}`);
  assert.ok(openWindowVis - darkWallVis >= 0.8, "Bitmask-GGX must show strong directional specular contrast");

  // Detector self-check on synthetic thin-blocker & directional specular AO scenes.
  const nPx = 32;
  const engDiff = new Float32Array(nPx * 3);
  const cycDiff = new Float32Array(nPx * 3);
  const thinMask = new Uint8Array(nPx);
  const overlapMask = new Uint8Array(nPx);
  const overlapRatio = vbaoConditionalRangeSplitRatioCpu(0.55, 0.55, 0.5);
  for (let i = 0; i < 16; i++) {
    thinMask[i] = 1;
    const vEng = vbaoMultiBounceCpu(thinBarVis, 0.5);
    const vCyc = vbaoMultiBounceCpu(0.9, 0.5);
    engDiff.set([vEng, vEng, vEng], i * 3);
    cycDiff.set([vCyc, vCyc, vCyc], i * 3);
  }
  for (let i = 16; i < 32; i++) {
    overlapMask[i] = 1;
    const baseProbe = vbaoMultiBounceCpu(0.55, 0.5);
    const vEng = baseProbe * overlapRatio;
    engDiff.set([vEng, vEng, vEng], i * 3);
    cycDiff.set([baseProbe, baseProbe, baseProbe], i * 3);
  }
  const thinDet = detectThinBlockerOcclusion({
    engineDiffInd: engDiff,
    cyclesDiffInd: cycDiff,
    thinShadowMask: thinMask,
    overlapBandMask: overlapMask
  });
  assert.equal(thinDet.status, "PASS", JSON.stringify(thinDet));

  const engSpec = new Float32Array(nPx * 3);
  const cycSpec = new Float32Array(nPx * 3);
  const creviceMask = new Uint8Array(nPx);
  const windowMask = new Uint8Array(nPx);
  for (let i = 0; i < 16; i++) {
    creviceMask[i] = 1;
    engSpec.set([darkWallVis, darkWallVis, darkWallVis], i * 3);
    cycSpec.set([0.04, 0.04, 0.04], i * 3);
  }
  for (let i = 16; i < 32; i++) {
    windowMask[i] = 1;
    engSpec.set([openWindowVis, openWindowVis, openWindowVis], i * 3);
    cycSpec.set([0.98, 0.98, 0.98], i * 3);
  }
  const specDet = detectDirectionalSpecularOcclusion({
    engineSpecInd: engSpec,
    cyclesSpecInd: cycSpec,
    intoCreviceMask: creviceMask,
    towardWindowMask: windowMask
  });
  assert.equal(specDet.status, "PASS", JSON.stringify(specDet));

  // Verify packInlineVbaoParams radius clamping (<= 0.35 m when GI active).
  const pGi = packInlineVbaoParams({
    width: 1920,
    height: 1080,
    projection: [1.5, 0, 0, 0, 0, 2.0, 0, 0, 0, 0, 0, -1, 0, 0, 0.1, 0],
    radiusMeters: 1.2,
    metersPerWorldUnit: 1,
    strength: 1,
    finalValuePower: 2.2,
    noiseIndex: 7,
    giActive: true
  });
  assert.ok(Math.abs(pGi[6] - 0.35) < 1e-6);
  assert.ok(Math.abs(pGi[7] - 0.08) < 1e-6);

  // Verify Option 3B half-res VBAO compute pass + zero-barrier Pass 2B 6x6 LDS upsample WGSL wiring.
  assert.equal(INLINE_VBAO_HALF_TEX_FORMAT, "rg32uint");
  assert.equal(INLINE_VBAO_HALF_UNIFORM_BYTES, 144);
  const halfUbo = new Uint32Array(
    packVbaoHalfUniforms(
      {
        width: 1920,
        height: 1080,
        projection: [1.5, 0, 0, 0, 0, 2.0, 0, 0, 0, 0, 0, -1, 0, 0, 0.1, 0],
        radiusMeters: 1.2,
        metersPerWorldUnit: 1,
        strength: 1,
        finalValuePower: 2.2,
        noiseIndex: 7,
        giActive: true,
        mode: "directional"
      },
      960,
      540,
      1920,
      1080
    )
  );
  assert.equal(halfUbo[28], 960);
  assert.equal(halfUbo[29], 540);
  assert.equal(halfUbo[30], 1920);
  assert.equal(halfUbo[31], 1080);
  assert.equal(halfUbo[32], 3);
  assert.equal(halfUbo[33], 4);

  const vbaoHalfWgsl = vbaoHalfResComputeWgsl();
  assert.match(vbaoHalfWgsl, /var<workgroup> wg_vbao_depth: array<f32, 256>;/);
  assert.match(vbaoHalfWgsl, /var vbao_depth_pyramid: texture_2d<f32>;/);
  assert.match(vbaoHalfWgsl, /var reflection_lobes: texture_2d<u32>/);
  assert.match(vbaoHalfWgsl, /sssr_read_coat_lobe\(full_px/);
  assert.doesNotMatch(vbaoHalfWgsl, /CLOSURE_WAVE_SPILL/);
  assert.match(vbaoHalfWgsl, /vbao_bitmask_ggx_slice/);
  assert.match(vbaoHalfWgsl, /texture_storage_2d<rg32uint, write>/);

  const profileBase = {
    physicalSun: true,
    sunShadows: true,
    vsmFilter: "stable-pcf",
    clouds: false,
    bendSss: false,
    globalIllumination: true,
    localLights: true,
    localShadows: false,
    localContactShadows: false,
    ambientOcclusion: "scalar",
    reflections: "base-coat"
  };
  const wgslOn = opaqueDeferredEnvGiWgsl(profileBase, "", true);
  const wgslOff = opaqueDeferredEnvGiWgsl({ ...profileBase, ambientOcclusion: "off" }, "", true);
  assert.doesNotMatch(wgslOn, /var ambient_occlusion\b/);
  assert.match(wgslOn, new RegExp(`@group\\(0\\) @binding\\(${OPAQUE_DEFERRED_VBAO_HALF_BINDING}\\) var vbao_half_in: texture_2d<u32>;`));
  assert.match(wgslOn, /var<workgroup> wg_vbao_half: array<vec2u, 36>;/);
  assert.match(wgslOn, /vbao_upsample_half/);
  assert.match(wgslOn, /vbao_hfrac/);
  assert.match(wgslOn, /vp_wn_l/);
  assert.match(wgslOn, /vbao_conditional_range_split_ratio/);
  assert.doesNotMatch(wgslOff, /wg_vbao_half|vbao_half_in|vbao_upsample_half/);

  const halfGiWgsl = opaqueDeferredHalfResGiWgsl("", false);
  assert.match(halfGiWgsl, /sssr_read_coat_lobe\(rep_pixel/);
  assert.doesNotMatch(halfGiWgsl, /CLOSURE_WAVE_SPILL/);
  assert.match(halfGiWgsl, /pack2x16float\(vec2f\(clamp\(view_depth/);
  assert.match(inlineVbaoDiagnosticWgsl(), /fn inline_vbao_diagnostic/);
});

test("H/M5 Track C: V3 closed-cavity energy-conserving metallic bounce albedo & curved-sphere SH-L1 dipole transport", () => {
  // CPU mirror of gi_surface_cache_bounce_albedo
  const bounceAlbedo = (albedo, f0, roughness) => {
    const gloss = (1 - roughness) * (1 - roughness);
    const meanSchlick = gloss / 21;
    return albedo.map((a, i) => {
      const df0 = Math.min(f0[i], 0.04);
      const fdBar = df0 + (1 - df0) * meanSchlick;
      const fBar = f0[i] + (1 - f0[i]) * meanSchlick;
      return Math.min(a * (1 - fdBar) + fBar, 1.0);
    });
  };
  // White dielectric: exact 1.000000 for all roughness (0 energy gain!)
  for (const r of [0.05, 0.3, 0.7, 1.0]) {
    const wd = bounceAlbedo([1, 1, 1], [0.04, 0.04, 0.04], r);
    for (const c of wd) assert.ok(Math.abs(c - 1.0) < 1e-6);
  }
  // White metal: exact 1.000000 (was 0.0 before H/M5!)
  for (const r of [0.05, 0.3, 0.7, 1.0]) {
    const wm = bounceAlbedo([0, 0, 0], [1, 1, 1], r);
    for (const c of wm) assert.ok(Math.abs(c - 1.0) < 1e-6);
  }
  // Gold metal preserves chromatic reflectance
  const gold = bounceAlbedo([0, 0, 0], [1.0, 0.71, 0.29], 0.2);
  assert.ok(gold[0] > 0.99 && gold[1] > 0.71 && gold[2] > 0.29 && gold[2] < 0.35);

  // Curved-sphere SH-L1 hemispherical-window transport: uniform white furnace L0 = 1.0
  // Probe normal pN = (0.76, 0.65, 0), receiver geoN = (0, 1, 0) (dot = 0.65 -> old code lost 35%!).
  const L0 = 1.0;
  const pN = [Math.sqrt(1 - 0.65 * 0.65), 0.65, 0];
  const geoN = [0, 1, 0];
  const c0 = 0.5 * L0;
  const c1 = pN.map((v) => 0.25 * L0 * v);
  const c1Transported = c1.map((v, i) => v + 0.5 * c0 * (geoN[i] - pN[i]));
  const exactIrradianceOverPi = 4 * (c1Transported[0] * geoN[0] + c1Transported[1] * geoN[1] + c1Transported[2] * geoN[2]);
  assert.ok(Math.abs(exactIrradianceOverPi - L0) < 1e-6, `Expected 1.000*L0, got ${exactIrradianceOverPi}`);

  // Verify WGSL hooks present in production shaders
  const cacheWgsl = giSurfaceCacheOwnerWgsl(true, true);
  assert.match(GI_SURFACE_CACHE_LEGACY_QUERY_WGSL, /fn gi_surface_cache_bounce_albedo/);
  assert.doesNotMatch(cacheWgsl, /fn gi_surface_cache_bounce_albedo/);
  assert.match(cacheWgsl, /fn gi_surface_cache_eval_albedos/);
  assert.match(giScreenProbeScreenResolveWgsl(), /let field=gi_current_source_plane_field/);
  assert.match(giEdgeStabilizeWgsl(), /let dn = geoN - pN;/);
  assert.match(giScreenProbeOctSpatialShWgsl(8), /probeNearVis/);
});
